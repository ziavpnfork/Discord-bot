/**
 * Интеграция с ur.io (URnetwork) через их HTTP API.
 *
 *  - Вход: UR_API_KEY → сохранённый токен (продлевается /auth/network-refresh) → UR_JWT → UR_AUTH_CODE (/auth/code-login).
 *  - Прокси: POST /network/auth-client с proxy_config.initial_device_state.country_code → HTTPS-прокси нужной страны.
 *  - Лимиты free-плана: 1 активный прокси и 5 созданий в минуту (Pro: 20 / 20). Бот сам ждёт, когда лимит освободится.
 */
import { fetch, ProxyAgent } from 'undici';
import { getStoredJwt, storeJwt } from './state';

const API = (process.env.UR_API_BASE || 'https://api.bringyour.com').replace(/\/+$/, '');
export const UR_TAG = 'quest-bot';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const truthy = (v?: string) => /^(1|true|yes|on)$/i.test(v ?? '');

function mask(value?: string | null) {
	if (value && process.env.GITHUB_ACTIONS === 'true') console.log(`::add-mask::${value}`);
}

interface ApiResult {
	status: number;
	data: any;
}

async function urApi(method: 'GET' | 'POST', path: string, opts: { jwt?: string; body?: unknown; timeoutMs?: number } = {}): Promise<ApiResult> {
	const res = await fetch(API + path, {
		method,
		headers: {
			'Content-Type': 'application/json',
			Accept: 'application/json',
			...(opts.jwt ? { Authorization: `Bearer ${opts.jwt}` } : {}),
		},
		body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
		signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
	});
	const text = await res.text();
	let data: any = null;
	try {
		data = text ? JSON.parse(text) : null;
	} catch {
		data = { raw: text.slice(0, 300) };
	}
	return { status: res.status, data };
}

function errorMessage(data: any): string | undefined {
	const e = data?.error;
	if (!e) return undefined;
	if (typeof e === 'string') return e;
	return e.message || (Object.keys(e).some((k) => e[k] === true) ? JSON.stringify(e) : undefined);
}

// ───────────────────────────── Авторизация ─────────────────────────────

export interface UrAuth {
	token: string | null;
	source?: 'api_key' | 'cache' | 'secret' | 'auth_code';
	warning?: string;
	error?: string;
}

async function refresh(jwt: string): Promise<{ ok: true; jwt: string } | { ok: false; network: boolean; reason: string }> {
	try {
		const r = await urApi('POST', '/auth/network-refresh', { jwt });
		const next = r.data?.by_jwt;
		if (r.status === 200 && typeof next === 'string' && next && !errorMessage(r.data)) return { ok: true, jwt: next };
		return { ok: false, network: false, reason: errorMessage(r.data) || `HTTP ${r.status}` };
	} catch (e: any) {
		return { ok: false, network: true, reason: e?.message ?? String(e) };
	}
}

/**
 * Получить рабочий токен ur.io. Каждый запуск продлевает токен ещё на 30 дней
 * и сохраняет его (кэш Actions + файл для обновления секрета UR_JWT).
 */
export async function resolveUrToken(): Promise<UrAuth> {
	const apiKey = process.env.UR_API_KEY?.trim();
	if (apiKey) {
		mask(apiKey);
		return { token: apiKey, source: 'api_key' };
	}

	const candidates: Array<[UrAuth['source'], string]> = [];
	const cached = getStoredJwt();
	if (cached) candidates.push(['cache', cached]);
	const secret = process.env.UR_JWT?.trim();
	if (secret && secret !== cached) candidates.push(['secret', secret]);

	let networkFallback: { source: UrAuth['source']; jwt: string; reason: string } | null = null;
	for (const [source, jwt] of candidates) {
		mask(jwt);
		const r = await refresh(jwt);
		if (r.ok) {
			mask(r.jwt);
			storeJwt(r.jwt);
			console.log(`[ur.io] Токен продлён (источник: ${source}).`);
			return { token: r.jwt, source };
		}
		console.warn(`[ur.io] Не удалось продлить токен (${source}): ${r.reason}`);
		if (r.network && !networkFallback) networkFallback = { source, jwt, reason: r.reason };
	}

	const code = process.env.UR_AUTH_CODE?.trim();
	if (code) {
		mask(code);
		try {
			const r = await urApi('POST', '/auth/code-login', { body: { auth_code: code } });
			const jwt = r.data?.by_jwt ?? r.data?.network?.by_jwt;
			if (typeof jwt === 'string' && jwt) {
				mask(jwt);
				storeJwt(jwt);
				console.log('[ur.io] Вошёл по UR_AUTH_CODE, токен сохранён.');
				return { token: jwt, source: 'auth_code' };
			}
			console.warn(`[ur.io] UR_AUTH_CODE не принят: ${errorMessage(r.data) || `HTTP ${r.status}`}`);
		} catch (e: any) {
			console.warn('[ur.io] Ошибка входа по коду:', e?.message);
		}
	}

	if (networkFallback) {
		// ur.io недоступен для refresh, но старый токен, возможно, ещё живой
		return { token: networkFallback.jwt, source: networkFallback.source, warning: `Токен не продлён: ${networkFallback.reason}` };
	}
	return {
		token: null,
		error: candidates.length || code
			? 'Токен ur.io не работает — создай новый auth code на ur.io и положи его в секрет UR_AUTH_CODE'
			: 'Не задан ни UR_API_KEY, ни UR_JWT, ни UR_AUTH_CODE — дубли из других стран не принимались',
	};
}

// ───────────────────────────── Прокси ─────────────────────────────

export interface UrProxy {
	clientId: string;
	country: string;
	url: string;
	agent: ProxyAgent;
	exitCountry?: string | null;
}

export type UrProxyErrorKind = 'auth' | 'no_supply' | 'cap' | 'rate' | 'network' | 'other';
export class UrProxyError extends Error {
	constructor(public kind: UrProxyErrorKind, message: string) {
		super(message);
		this.name = 'UrProxyError';
	}
}

function findCountryCode(obj: any, depth = 0): string | null {
	if (!obj || typeof obj !== 'object' || depth > 6) return null;
	for (const key of ['country_code', 'countryCode', 'country_iso', 'cc']) {
		const v = obj[key];
		if (typeof v === 'string' && /^[a-z]{2}$/i.test(v.trim())) return v.trim().toUpperCase();
	}
	for (const v of Object.values(obj)) {
		const c = findCountryCode(v, depth + 1);
		if (c) return c;
	}
	return null;
}

function collectClientRows(obj: any, out: any[] = [], depth = 0): any[] {
	if (!obj || typeof obj !== 'object' || depth > 6) return out;
	if (Array.isArray(obj)) {
		obj.forEach((x) => collectClientRows(x, out, depth + 1));
		return out;
	}
	if (typeof obj.client_id === 'string') {
		out.push(obj);
		return out;
	}
	Object.values(obj).forEach((x) => collectClientRows(x, out, depth + 1));
	return out;
}

const managers = new Set<UrProxyManager>();
/** Удалить все созданные ботом прокси (вызывается при выходе / SIGTERM). */
export async function cleanupAllProxies() {
	await Promise.allSettled([...managers].map((m) => m.removeAll()));
}

export class UrProxyManager {
	readonly pro = truthy(process.env.UR_PRO);
	readonly perMinute = Number(process.env.UR_CREATE_PER_MIN) || (this.pro ? 20 : 5);
	readonly residential = this.pro && process.env.UR_RESIDENTIAL !== '0';
	private createTimes: number[] = [];
	private active = new Set<UrProxy>();
	public created = 0;

	constructor(private readonly jwt: string) {
		managers.add(this);
	}

	/** Ждём свободный слот в минутном лимите ur.io (free: 5 прокси в минуту). */
	private async waitCreateSlot() {
		for (;;) {
			const now = Date.now();
			this.createTimes = this.createTimes.filter((t) => now - t < 60_000);
			if (this.createTimes.length < this.perMinute) {
				this.createTimes.push(now);
				return;
			}
			const wait = 60_000 - (now - this.createTimes[0]) + 1_500;
			console.log(`[ur.io] Лимит ${this.perMinute} новых прокси в минуту — жду ${Math.ceil(wait / 1000)} с и продолжаю...`);
			await sleep(wait);
		}
	}

	async create(country: string): Promise<UrProxy> {
		let cleaned = false;
		let residential = this.residential;
		for (let attempt = 0; attempt < 5; attempt++) {
			await this.waitCreateSlot();
			const body = {
				description: `${UR_TAG} ${country}`,
				device_spec: UR_TAG,
				proxy_config: {
					initial_device_state: { country_code: country },
					...(residential ? { exit_class: 'residential' } : {}),
				},
			};
			let r: ApiResult;
			try {
				r = await urApi('POST', '/network/auth-client', { jwt: this.jwt, body, timeoutMs: 30_000 });
			} catch (e: any) {
				console.warn(`[ur.io] Сеть: ${e?.message}`);
				await sleep(3_000);
				continue;
			}
			if (r.status === 401 || r.status === 403) throw new UrProxyError('auth', `ur.io отклонил токен (HTTP ${r.status})`);
			if (r.status === 402) throw new UrProxyError('cap', 'ur.io требует Pro для этого запроса');
			const err = r.data?.error;
			const msg = errorMessage(r.data) ?? '';
			if (err && (msg || (typeof err === 'object' && Object.values(err).some((v) => v === true)))) {
				if (/minute/i.test(msg)) {
					// отказ тоже засчитывается в минуту — ждём полную минуту
					this.createTimes = Array(this.perMinute).fill(Date.now());
					continue;
				}
				if (err.no_residential_supply || /residential/i.test(msg)) {
					if (residential) {
						console.warn(`[ur.io] ${country}: нет домашних IP, пробую без exit_class.`);
						residential = false;
						continue;
					}
					throw new UrProxyError('no_supply', msg);
				}
				if (/invalid location/i.test(msg)) throw new UrProxyError('no_supply', `ur.io не знает страну ${country}`);
				if (err.client_limit_exceeded || /active prox|client limit/i.test(msg)) {
					if (!cleaned) {
						cleaned = true;
						await this.cleanupStale();
						continue;
					}
					throw new UrProxyError('cap', msg || 'Достигнут лимит активных прокси ur.io');
				}
				throw new UrProxyError('other', msg || JSON.stringify(err).slice(0, 200));
			}
			const res = r.data?.proxy_config_result ?? {};
			const clientId: string | undefined = r.data?.client_id ?? res.client_id;
			const url: string | undefined =
				res.https_proxy_url ||
				(res.auth_token && res.proxy_host && res.https_proxy_port
					? `https://${res.auth_token}.${res.proxy_host}:${res.https_proxy_port}`
					: undefined) ||
				res.http_proxy_url;
			if (!clientId || !url) throw new UrProxyError('other', 'ur.io не вернул адрес прокси');
			mask(url);
			mask(res.auth_token);
			mask(r.data?.by_client_jwt);
			this.created++;
			// бесплатные выходы ur.io медленные — стандартных 10 с на соединение не хватает
			const proxy: UrProxy = {
				clientId, country, url,
				agent: new ProxyAgent({ uri: url, requestTls: { timeout: 30_000 } as any, proxyTls: { timeout: 30_000 } as any }),
			};
			this.active.add(proxy);
			console.log(`[ur.io] Создан прокси ${country} (${this.created} за запуск).`);
			return proxy;
		}
		throw new UrProxyError('rate', `ur.io: не удалось создать прокси ${country}`);
	}

	/** Реальная страна выхода прокси (прокси может подняться не сразу — несколько попыток). */
	async exitCountry(proxy: UrProxy): Promise<string | null> {
		const endpoints = ['https://api.bringyour.com/my-ip-info', 'https://ipwho.is/', 'https://ipinfo.io/json'];
		// Общий лимит на проверку, чтобы медленный прокси не вешал запись на минуты
		const deadline = Date.now() + (Number(process.env.UR_EXIT_CHECK_SEC) || 40) * 1000;
		for (let attempt = 1; Date.now() < deadline; attempt++) {
			for (const url of endpoints) {
				const left = deadline - Date.now();
				if (left <= 1_000) break;
				try {
					const res = await fetch(url, { dispatcher: proxy.agent, signal: AbortSignal.timeout(Math.min(10_000, left)) });
					if (!res.ok) continue;
					const json: any = await res.json().catch(() => null);
					const cc = findCountryCode(json) ?? (typeof json?.country === 'string' && /^[a-z]{2}$/i.test(json.country) ? json.country.toUpperCase() : null);
					if (cc) {
						proxy.exitCountry = cc;
						return cc;
					}
				} catch {
					/* прокси ещё поднимается */
				}
			}
			if (Date.now() < deadline - 3_000) {
				console.log(`[ur.io] ${proxy.country}: прокси пока не отвечает (попытка ${attempt}), жду...`);
				await sleep(3_000);
			} else break;
		}
		console.warn(`[ur.io] ${proxy.country}: прокси не ответил за отведённое время.`);
		return null;
	}

	async remove(proxy: UrProxy | null | undefined) {
		if (!proxy || !this.active.has(proxy)) return;
		this.active.delete(proxy);
		await proxy.agent.close().catch(() => {});
		await this.removeClient(proxy.clientId);
	}

	private async removeClient(clientId: string) {
		try {
			const r = await urApi('POST', '/network/remove-client', { jwt: this.jwt, body: { client_id: clientId } });
			const msg = errorMessage(r.data);
			if (r.status !== 200 || msg) console.warn(`[ur.io] Не удалось удалить прокси: ${msg || `HTTP ${r.status}`}`);
		} catch (e: any) {
			console.warn('[ur.io] Ошибка удаления прокси:', e?.message);
		}
	}

	async removeAll() {
		await Promise.allSettled([...this.active].map((p) => this.remove(p)));
	}

	/** Удаляет прокси, которые бот оставил после упавшего/отменённого запуска (только с меткой quest-bot). */
	async cleanupStale() {
		try {
			const r = await urApi('GET', '/network/proxies', { jwt: this.jwt });
			if (r.status !== 200) return;
			const mine = new Set(
				collectClientRows(r.data)
					.filter((row) => JSON.stringify([row.description, row.device_spec, row.device_name, row.name]).includes(UR_TAG))
					.map((row) => row.client_id as string),
			);
			for (const p of this.active) mine.delete(p.clientId);
			for (const id of mine) await this.removeClient(id);
			if (mine.size) console.log(`[ur.io] Удалено старых прокси бота: ${mine.size}`);
		} catch (e: any) {
			console.warn('[ur.io] Не удалось проверить старые прокси:', e?.message);
		}
	}
}
