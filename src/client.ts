import { Client, APIGatewayBotInfo, WebhooksAPI } from '@discordjs/core';
import { RequestInit } from 'undici';
import { REST, DefaultRestOptions, ResponseLike } from '@discordjs/rest';
import { WebSocketManager, WebSocketShard } from '@discordjs/ws';
import { GatewaySendPayload, GatewayOpcodes } from 'discord-api-types/v10';
import { QuestManager } from './questManager';
import { AllQuestsResponse } from './interface';
import { Constants } from './constants';
import { Utils } from './utils';
import { sendReport } from './report';
import { DEBUG, acquireIpSlot, dlog, familyOf, peekBody, rateLimitHeaders, trackRequestEnd, trackRequestStart } from './debug';

/** Короткий маршрут для логов: без query-строки и ID после них не прячем — это не токен. */
/** Сколько ждать ответ от Discord, прежде чем считать запрос зависшим (мс). */
const HTTP_TIMEOUT_MS = Number(process.env.HTTP_TIMEOUT_MS) || 20_000;

function routeOf(url: string): string {
	try {
		return new URL(url).pathname.replace(/^\/api\/v\d+/, '');
	} catch {
		return url;
	}
}

/**
 * Делает HTTP-клиент для @discordjs/rest, который пишет лог каждого запроса.
 * @param label метка источника запроса для логов и для детектора пересечения IP
 *   ('main' — основной IP, 'proxy …' — через прокси ur.io, меняется на лету через label()).
 */
function makeRequestWithLabel(label: () => string) {
	return async function makeRequest(
		url: string,
		init: RequestInit,
	): Promise<ResponseLike> {
		if (init.headers) {
			init.headers = Utils.makeHeaders(init.headers as any);
		}
		const tag = label();
		const method = (init.method ?? 'GET').toUpperCase();
		const route = routeOf(url);
		const queuedAt = Date.now();
		// Не даёт этому запросу уйти одновременно с запросом с ДРУГОГО IP (main ↔ proxy) —
		// см. src/debug.ts: именно такое пересечение Discord может счесть компрометацией сессии.
		const release = await acquireIpSlot(familyOf(tag));
		const waitMs = Date.now() - queuedAt;
		if (waitMs > 50) dlog(`[${tag}] подождал ${waitMs} мс, пока освободится другой IP`);
		const t0 = Date.now();
		const reqId = trackRequestStart(tag, method, route);
		if (DEBUG) console.log(`[HTTP→] [${tag}] ${method} ${route}`);
		// Без своего тайм-аута запрос может зависнуть НАВСЕГДА, если прокси (особенно бесплатный ur.io)
		// примет соединение, но не пришлёт ответ — @discordjs/rest это сам не обрывает.
		const ownSignal = AbortSignal.timeout(HTTP_TIMEOUT_MS);
		const signal = init.signal ? AbortSignal.any([init.signal, ownSignal]) : ownSignal;
		try {
			const res = await DefaultRestOptions.makeRequest(url, { ...init, signal });
			const ms = Date.now() - t0;
			const rl = rateLimitHeaders(res.headers as any);
			if (DEBUG || res.status >= 400) {
				console.log(`[HTTP←] [${tag}] ${method} ${route} → ${res.status} (${ms} ms)${rl ? ' ' + rl : ''}`);
				if (res.status >= 400) {
					const body = await peekBody(res);
					if (body) console.log(`[HTTP body] [${tag}] ${method} ${route} → ${body}`);
				}
			}
			return res;
		} catch (e: any) {
			const timedOut = ownSignal.aborted && !init.signal?.aborted;
			console.log(
				`[HTTP✗] [${tag}] ${method} ${route} ${timedOut ? `не ответил за ${HTTP_TIMEOUT_MS} мс (тайм-аут)` : `упал за ${Date.now() - t0} ms: ${e?.message ?? e}`}`,
			);
			throw timedOut ? Object.assign(new Error(`Request timed out after ${HTTP_TIMEOUT_MS}ms`), { code: 'UND_ERR_HEADERS_TIMEOUT' }) : e;
		} finally {
			trackRequestEnd(reqId);
			release();
		}
	};
}

/**
 * Отдельный REST-клиент с теми же заголовками/подписью, что и основной.
 * Используется для запросов, которые не должны делить состояние с основным клиентом:
 * @discordjs/rest сам стирает свой токен при HTTP 401 от Discord (защита от утечки токена) —
 * если это случится на запросе через прокси ur.io, общий клиент сломал бы и обычные квесты.
 */
export function createDiscordRest(token: string, label: () => string = () => 'main'): REST {
	const rest = new REST({
		version: '10',
		makeRequest: makeRequestWithLabel(label),
		rejectOnRateLimit: (info: any) => {
			if (info?.route?.includes('enroll')) return true;
			const waitMs = Math.max(info?.retryAfter ?? 0, info?.timeToReset ?? 0);
			return waitMs > 5_000;
		},
	}).setToken(token);
	rest.on('rateLimited', (info: any) => {
		console.warn(
			`\n[RateLimit] [${label()}]\n` +
				`  -> Route: ${info.method} ${info.route}\n` +
				`  -> Scope: ${info.scope}${info.global ? ' (Global)' : ''}\n` +
				`  -> Limit: ${info.limit} requests\n` +
				`  -> Retry after: ${info.retryAfter}ms (${(info.retryAfter / 1000).toFixed(2)}s)\n`,
		);
	});
	return rest;
}

const originalSend = WebSocketShard.prototype.send;
WebSocketShard.prototype.send = async function (payload: GatewaySendPayload) {
	if (payload.op === GatewayOpcodes.Identify) {
		payload.d = {
			token: payload.d.token,
			properties: {
				...Constants.Properties,
				is_fast_connect: false,
				gateway_connect_reasons: 'AppSkeleton',
			},
			capabilities: 0,
			presence: payload.d.presence,
			compress: payload.d.compress,
			client_state: {
				guild_versions: {},
			},
		} as any;
	}
	return originalSend.call(this, payload);
};

export class ClientQuest extends Client {
	public questManager: QuestManager | null = null;
	/** Сырой токен (нужен, чтобы при необходимости поднять независимый REST-клиент, см. createDiscordRest). */
	public token = '';
	/** Если не null — Discord по-настоящему аннулировал токен (не просто локальная очистка в
	 * @discordjs/rest). Дальнейшие запросы бессмысленны — см. использование в bot.ts/duplicates.ts. */
	public sessionDead: string | null = null;
	/** Сырой ответ /quests/@me последнего запроса (нужен для excluded_quests). */
	public lastQuestsResponse: AllQuestsResponse | null = null;
	public websocketManager: WebSocketManager;
	public webhook = new WebhooksAPI(new REST());
	public readonly completedQuests = new Set<string>();
	public readonly questErrors = new Map<string, string>();
	#webhookId: string | null = null;
	#webhookToken: string | null = null;
	constructor(token: string) {
		if (!token) {
			throw new Error('Token is required to initialize the client.');
		}
		const rest = createDiscordRest(token);
		const gateway = new WebSocketManager({
			token: token,
			intents: 0,
			rest,
			readyTimeout: 120_000,
		});
		gateway.fetchGatewayInformation = (
			force?: boolean,
		): Promise<APIGatewayBotInfo> => {
			return Promise.resolve({
				url: 'wss://gateway.discord.gg',
				shards: 1,
				session_start_limit: {
					total: 1000,
					remaining: 1000,
					reset_after: 14400000,
					max_concurrency: 1,
				},
			});
		};
		super({ rest, gateway });
		this.token = token;
		this.websocketManager = gateway;
		// События шлюза: при DEBUG=1 видно всё; closed/invalidSession/error важны всегда —
		// именно так Discord сигналит о разрыве/компрометации сессии. Коды 4004/4003 и Invalid
		// Session означают, что токен ДЕЙСТВИТЕЛЬНО аннулирован Discord — не локальная проверка
		// @discordjs/rest, а настоящая блокировка. Дальше пытаться нечего, только сообщить об этом.
		(gateway as any).on('error', (err: any) => {
			console.error('[WS error]', err?.message ?? err);
			if (/auth/i.test(String(err?.message ?? err))) this.sessionDead ??= `Discord: ${err?.message ?? err}`;
		});
		(gateway as any).on('closed', (code: any) => {
			const c = code?.code ?? code;
			console.warn(`[WS closed] shard ${code?.shardId ?? ''} code ${c}`);
			if (c === 4004 || c === 4003) this.sessionDead ??= `Discord закрыл сессию с кодом ${c} (токен аннулирован)`;
		});
		(gateway as any).on('invalidSession', () => {
			console.warn('[WS] Discord прислал Invalid Session — сессию признали недействительной.');
			this.sessionDead ??= 'Discord прислал Invalid Session — сессия признана недействительной';
		});
		(gateway as any).on('resumed', () => dlog('WS resumed'));
		(gateway as any).on('debug', (msg: any) => dlog('WS', msg));
	}
	connect() {
		return Promise.allSettled([
			Utils.updateLatestBuildVersion(),
			this.setupWebhook(),
		]).then(() => this.websocketManager.connect()).catch((e) => {
			console.error('Error during client connection:', e.message);
			return sendReport({ results: [], found: 0, startedAt: Date.now(), fatal: 'Ошибка подключения: ' + e.message });
		});
	}
	destroy() {
		return this.websocketManager.destroy();
	}
	setupWebhook() {
		return Utils.extractWebhookInfo().then((info) => {
			if (info) {
				this.#webhookId = info.id;
				this.#webhookToken = info.token;
				console.log('Webhook setup complete.');
			}
		});
	}
	fetchQuests(fetchExcludedQuests = false) {
		return this.rest
			.get('/quests/@me')
			.then((response) => {
				this.lastQuestsResponse = response as AllQuestsResponse;
				return QuestManager.fromResponse(
					this,
					response as AllQuestsResponse,
					fetchExcludedQuests,
				);
			})
			.then((manager) => {
				this.questManager = manager;
				return manager;
			});
	}
	sendWebhookMessage(content: string) {
		if (this.#webhookId && this.#webhookToken) {
			this.webhook
				.execute(this.#webhookId, this.#webhookToken, {
					content,
				})
				.catch(() => {});
		}
	}
	setQuestError(questId: string, reason: string) {
		this.questErrors.set(questId, reason);
	}
	emitQuestCompleted(questId: string) {
		// Webhook report is sent once at the end of the run (see src/report.ts)
		this.completedQuests.add(questId);
	}
}
