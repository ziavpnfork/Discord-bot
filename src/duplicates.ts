/**
 * Дубли квестов из других стран (excluded_quests).
 *
 * 1. Берём excluded_quests из того же ответа /quests/@me (лишних запросов нет).
 * 2. Отбрасываем: просроченные, ещё не начавшиеся, выполненные, уже принятые, неподдерживаемые.
 *    Конфиги берём из самого ответа → api.discordquest.com/api/quests → (если нет) GET /quests/{id}.
 * 3. Страну определяем: api.discordquest.com/api/regions → ссылка → язык текста.
 * 4. Группируем по странам: 1 прокси ur.io на страну → принимаем все её квесты → удаляем прокси.
 *    Выполнение (таймеры/видео/активности) идёт дальше с обычного IP GitHub Actions параллельно.
 */
import { fetch } from 'undici';
import { createDiscordRest } from './client';
import type { ClientQuest } from './client';
import type { AllQuestsResponse } from './interface';
import { Quest } from './quest';
import { COUNTRY_TZ, guessCountries, parseRegions, type CountrySource, type RegionInfo } from './geo';
import { loadState, markEnrolled, rememberCountry } from './state';
import { resolveUrToken, UrProxyError, UrProxyManager, type UrProxy } from './urProxy';

const DQ_BASE = (process.env.DQ_API_BASE || 'https://api.discordquest.com/api').replace(/\/+$/, '');
const SUPPORTED = ['WATCH_VIDEO', 'WATCH_VIDEO_ON_MOBILE', 'PLAY_ON_DESKTOP', 'PLAY_ON_XBOX', 'PLAY_ON_PLAYSTATION', 'PLAY_ACTIVITY', 'ACHIEVEMENT_IN_ACTIVITY'];

const num = (v: string | undefined, def: number) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : def);
const CFG = {
	enabled: !/^(0|false|off|no)$/i.test(process.env.DUP_ENABLED ?? ''),
	maxPerRun: num(process.env.DUP_MAX_PER_RUN, 0), // 0 = все недостающие
	maxCountriesPerQuest: num(process.env.DUP_MAX_COUNTRIES, 3),
	// возраст по ID используется ТОЛЬКО чтобы не делать лишние GET /quests/{id} для явного старья
	maxAgeDays: num(process.env.DUP_MAX_AGE_DAYS, 180),
	maxLookups: num(process.env.DUP_MAX_LOOKUPS, 40),
	minLeftMin: num(process.env.DUP_MIN_LEFT_MIN, 30),
	// совпадает по порядку величины с ENROLL_DELAY_MS для обычных квестов — чтобы весь
	// приём (и обычные, и дубли) выглядел для Discord одинаково неспешно
	enrollDelayMs: num(process.env.DUP_ENROLL_DELAY_MS, 7000),
	enrollMaxWaitSec: num(process.env.ENROLL_MAX_WAIT_SEC, 90),
	proxyRetries: num(process.env.UR_PROXY_RETRIES, 2),
	// Общий потолок на всю фазу приёма дублей — страховка от зависшего запроса через прокси,
	// который иначе не даёт стартовать выполнению обычных квестов (фаза 2 ждёт конца этой фазы).
	phaseTimeoutSec: num(process.env.DUP_PHASE_TIMEOUT_SEC, 240),
	// прокси, который не ответил на проверку страны, считаем нерабочим и пересоздаём
	strictCountry: !/^(0|false|no)$/i.test(process.env.UR_STRICT_COUNTRY ?? ''),
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms + Math.floor(Math.random() * ms * 0.5);

export interface DupSummary {
	enabled: boolean;
	note?: string;
	excludedTotal: number;
	active: number;
	resumed: number;
	enrolled: { name: string; country: string }[];
	skipped: { name: string; reason: string }[];
	countries: string[];
	proxiesCreated: number;
	stoppedReason?: string;
	authSource?: string;
}

interface PlanItem {
	quest: Quest;
	name: string;
	countries: string[];
	source: CountrySource | null;
	tried: Set<string>;
	lastError?: string;
}

async function fetchJson(url: string): Promise<any | null> {
	try {
		const res = await fetch(url, {
			headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) quest-bot', Accept: 'application/json' },
			signal: AbortSignal.timeout(20_000),
		});
		if (!res.ok) {
			console.warn(`[Dup] ${url} → HTTP ${res.status}`);
			return null;
		}
		return await res.json();
	} catch (e: any) {
		console.warn(`[Dup] ${url} недоступен: ${e?.message}`);
		return null;
	}
}

/** Время создания квеста из snowflake ID — позволяет отсеять старьё без запросов. */
function snowflakeTime(id: string): number {
	try {
		return Number(BigInt(id) / BigInt(4194304)) + 1420070400000;
	} catch {
		return Date.now();
	}
}

function configOf(item: any): any | null {
	if (!item || typeof item !== 'object') return null;
	if (item.config && typeof item.config === 'object' && item.config.task_config_v2) return item.config;
	if (item.task_config_v2) return item;
	return null;
}

function listOf(raw: any): any[] {
	if (Array.isArray(raw)) return raw;
	if (raw && typeof raw === 'object') for (const k of ['quests', 'data', 'items']) if (Array.isArray(raw[k])) return raw[k];
	return [];
}

/** null = квест годится; иначе причина пропуска. */
function inactiveReason(cfg: any, now: number): string | null {
	const starts = Date.parse(cfg?.starts_at ?? '');
	const expires = Date.parse(cfg?.expires_at ?? '');
	if (!Number.isNaN(starts) && starts > now) return 'upcoming';
	if (Number.isNaN(expires) || expires <= now) return 'expired';
	if (expires - now < CFG.minLeftMin * 60_000) return 'Истекает меньше чем через ' + CFG.minLeftMin + ' мин';
	const tasks = Object.keys(cfg?.task_config_v2?.tasks ?? {});
	if (!tasks.some((t) => SUPPORTED.includes(t))) return `Тип задания не поддерживается (${tasks.join(', ') || '—'})`;
	return null;
}

function parseOverrides(): Record<string, string | string[]> {
	try {
		return process.env.DUP_COUNTRY_OVERRIDES ? JSON.parse(process.env.DUP_COUNTRY_OVERRIDES) : {};
	} catch {
		console.warn('[Dup] DUP_COUNTRY_OVERRIDES — неверный JSON, игнорирую.');
		return {};
	}
}

type EnrollErrKind = 'rate' | 'captcha' | 'blocked' | 'already' | 'network' | 'unknown' | 'unauthorized' | 'region';
function classifyEnrollError(err: any): { kind: EnrollErrKind; retryMs: number; message: string } {
	const raw = err?.rawError ?? {};
	const status: number | undefined = err?.status ?? err?.statusCode;
	const message = String(raw?.message ?? err?.message ?? err);
	if (err?.name === 'RateLimitError' || status === 429 || /rate limit/i.test(message)) {
		const retryMs =
			typeof err?.retryAfter === 'number' ? err.retryAfter
			: typeof err?.timeToReset === 'number' ? err.timeToReset
			: typeof raw?.retry_after === 'number' ? raw.retry_after * 1000
			: 60_000;
		return { kind: 'rate', retryMs, message };
	}
	if (raw?.captcha_key || raw?.captcha_sitekey) return { kind: 'captcha', retryMs: 0, message: 'Discord запросил капчу' };
	if (/enrollment.*blocked|blocked until|suspend/i.test(message)) return { kind: 'blocked', retryMs: 0, message };
	if (/already/i.test(message)) return { kind: 'already', retryMs: 0, message };
	if (/unknown quest/i.test(message)) return { kind: 'unknown', retryMs: 0, message: 'Discord: Unknown quest (не отдаёт этот квест аккаунту)' };
	// @discordjs/rest сам стирает токен при HTTP 401 — обычно отвечает так на запрос через прокси другой страны
	if (/expected token to be set/i.test(message)) return { kind: 'unauthorized', retryMs: 0, message: 'Discord ответил 401 на запрос через прокси (сессия через другую страну выглядит подозрительно)' };
	const code = String(err?.code ?? err?.cause?.code ?? '');
	if (
		(typeof status === 'number' && [407, 502, 503, 504].includes(status)) ||
		/ECONN|ETIMEDOUT|EAI_AGAIN|UND_ERR|EPROTO|ENOTFOUND|socket|tunnel|proxy|fetch failed|aborted|timeout/i.test(`${code} ${message}`)
	) {
		return { kind: 'network', retryMs: 0, message };
	}
	return { kind: 'region', retryMs: 0, message };
}

function fallbackUserStatus(questId: string) {
	const now = new Date().toISOString();
	return { user_id: '', quest_id: questId, enrolled_at: now, completed_at: null, claimed_at: null, progress: {} };
}

/**
 * Находит, принимает и передаёт на выполнение дубли из других стран.
 * @param onReady вызывается для каждого квеста, который можно выполнять (сразу после принятия)
 */
export async function runDuplicates(
	client: ClientQuest,
	response: AllQuestsResponse,
	onReady: (quest: Quest) => void,
): Promise<DupSummary> {
	const summary: DupSummary = {
		enabled: CFG.enabled, excludedTotal: 0, active: 0, resumed: 0,
		enrolled: [], skipped: [], countries: [], proxiesCreated: 0,
	};
	if (!CFG.enabled) {
		summary.note = 'Дубли выключены (DUP_ENABLED=0)';
		return summary;
	}

	const state = loadState();
	const now = Date.now();
	const own = new Set((response.quests ?? []).map((q) => q.id));
	const excluded = (response.excluded_quests ?? []).filter((q: any) => q?.id && !own.has(q.id));
	summary.excludedTotal = excluded.length;
	console.log(`[Dup] В excluded_quests: ${excluded.length}`);
	if (!excluded.length) return summary;

	// Отсев без запросов: только уже выполненные. Дату в ID НЕ используем как «просрочен»:
	// региональные копии создаются за 2–3 месяца до конца кампании (Werwulf DE/FR/IT… — ID от сентября, живут до 22.12).
	const maxAgeMs = CFG.maxAgeDays * 24 * 3600 * 1000;
	const fresh = excluded.filter((e: any) => !state.done[e.id]);

	const needConfig = fresh.some((e: any) => !configOf(e));
	const [dqRaw, regionsRaw] = await Promise.all([
		needConfig ? fetchJson(`${DQ_BASE}/quests`) : Promise.resolve(null),
		fetchJson(`${DQ_BASE}/regions`),
	]);
	const dqMap = new Map<string, any>();
	for (const item of listOf(dqRaw)) {
		const id = item?.id ?? item?.config?.id;
		if (id) dqMap.set(String(id), item);
	}
	const regions: Map<string, RegionInfo> = parseRegions(regionsRaw);
	console.log(`[Dup] discordquest: квестов ${dqMap.size}, регионов ${regions.size}`);

	const overrides = parseOverrides();
	const items: PlanItem[] = [];
	let lookups = 0;
	let upcoming = 0;
	let expired = 0;

	for (const entry of fresh as any[]) {
		const id: string = entry.id;
		let cfg = configOf(entry) ?? configOf(dqMap.get(id));
		if (!cfg && lookups < CFG.maxLookups && now - snowflakeTime(id) < maxAgeMs) {
			lookups++;
			try {
				cfg = configOf(await client.rest.get(`/quests/${id}`));
			} catch (e: any) {
				console.warn(`[Dup] Не удалось получить квест ${id}: ${e?.message}`);
			}
		}
		if (!cfg) continue;

		const name: string = cfg.messages?.quest_name ?? id;
		const reason = inactiveReason(cfg, now);
		if (reason === 'upcoming') { upcoming++; continue; }
		if (reason === 'expired') { expired++; continue; }
		if (reason) { summary.skipped.push({ name, reason }); continue; }

		const quest = Quest.create({
			id,
			config: cfg,
			user_status: null,
			targeted_content: 0,
			preview: false,
			traffic_metadata_raw: entry.traffic_metadata_raw,
			traffic_metadata_sealed: entry.traffic_metadata_sealed,
		} as any);
		(quest as any).isExcluded = true;
		(quest as any).isDuplicate = true;
		client.questManager?.upsert(quest);

		// Уже принят в прошлый запуск через прокси → просто выполняем
		const saved = state.enrolled[id];
		if (saved?.userStatus) {
			quest.updateUserStatus(saved.userStatus);
			(quest as any).dupCountry = saved.country;
			summary.resumed++;
			summary.active++;
			console.log(`[Dup] "${name}" уже принят ранее (${saved.country}) — выполняю.`);
			onReady(quest);
			continue;
		}

		const guess = guessCountries(id, cfg, regions, overrides);
		const remembered = state.countries[id];
		const countries = Array.from(new Set([...(remembered ? [remembered] : []), ...guess.countries])).slice(0, CFG.maxCountriesPerQuest);
		summary.active++;
		if (!countries.length) {
			summary.skipped.push({ name, reason: 'Страна не определена (добавь в DUP_COUNTRY_OVERRIDES)' });
			continue;
		}
		console.log(`[Dup] "${name}" → ${countries.join('/')} (${guess.source ?? 'state'})`);
		items.push({ quest, name, countries, source: guess.source ?? 'state', tried: new Set() });
	}
	console.log(`[Dup] Активных к принятию: ${items.length}, продолжено: ${summary.resumed}, просрочено: ${expired}, ещё не начались: ${upcoming}`);

	let queue = items;
	if (CFG.maxPerRun > 0 && queue.length > CFG.maxPerRun) {
		for (const it of queue.slice(CFG.maxPerRun)) summary.skipped.push({ name: it.name, reason: `Лимит DUP_MAX_PER_RUN=${CFG.maxPerRun} — в следующий запуск` });
		queue = queue.slice(0, CFG.maxPerRun);
	}
	if (!queue.length) return summary;

	if (response.quest_enrollment_blocked_until) {
		summary.stoppedReason = `Discord заблокировал запись до ${response.quest_enrollment_blocked_until}`;
		return summary;
	}
	if (client.sessionDead) {
		summary.stoppedReason = `${client.sessionDead} — дубли в этот запуск не принимались`;
		for (const it of queue) summary.skipped.push({ name: it.name, reason: summary.stoppedReason });
		return summary;
	}

	const auth = await resolveUrToken();
	if (!auth.token) {
		summary.note = auth.error;
		for (const it of queue) summary.skipped.push({ name: it.name, reason: 'Нет доступа к ur.io' });
		return summary;
	}
	summary.authSource = auth.source;
	if (auth.warning) summary.note = auth.warning;

	const mgr = new UrProxyManager(auth.token);
	// Отдельный REST-клиент для принятия через прокси: @discordjs/rest стирает свой токен при HTTP 401,
	// изоляция не даёт такому сбою сломать параллельно выполняющиеся обычные квесты.
	// Метка 'proxy <страна>' нужна детектору пересечения IP в src/debug.ts.
	const dupLabel = { value: 'proxy (страна не выбрана)' };
	const dupRest = createDiscordRest(client.token, () => dupLabel.value);
	const ctx = { stop: undefined as string | undefined };
	try {
		await mgr.cleanupStale();
		const deadline = Date.now() + CFG.phaseTimeoutSec * 1000;
		while (queue.length && !ctx.stop) {
			if (client.sessionDead) {
				ctx.stop = `${client.sessionDead} — приём дублей остановлен`;
				break;
			}
			if (Date.now() > deadline) {
				ctx.stop = `Истёк общий лимит времени на приём дублей (${CFG.phaseTimeoutSec} с) — остальные примутся в следующий запуск`;
				break;
			}
			// у кого кончились страны — в пропущенные
			for (const it of queue) {
				if (!it.countries.some((c) => !it.tried.has(c))) {
					summary.skipped.push({ name: it.name, reason: it.lastError ?? 'Не удалось записаться' });
				}
			}
			queue = queue.filter((it) => it.countries.some((c) => !it.tried.has(c)));
			if (!queue.length) break;

			// следующая страна — та, что подходит наибольшему числу ожидающих квестов
			// (так один прокси закрывает сразу несколько квестов с общим списком стран)
			const groups = new Map<string, { items: PlanItem[]; score: number }>();
			for (const it of queue) {
				it.countries.filter((x) => !it.tried.has(x)).forEach((c, idx) => {
					const g = groups.get(c) ?? { items: [], score: 0 };
					g.items.push(it);
					g.score += idx === 0 ? 1.01 : 1; // при равенстве — основная страна квеста
					groups.set(c, g);
				});
			}
			const [country, { items: group }] = [...groups.entries()].sort((a, b) => b[1].score - a[1].score)[0];
			group.forEach((it) => it.tried.add(country));
			dupLabel.value = `proxy ${country}`;

			const enrolledIds = await enrollCountry(client, mgr, dupRest, country, group, summary, ctx, onReady);
			queue = queue.filter((it) => !enrolledIds.has(it.quest.id));
		}
		if (ctx.stop) {
			summary.stoppedReason = ctx.stop;
			for (const it of queue) summary.skipped.push({ name: it.name, reason: 'Запись остановлена — в следующий запуск' });
		}
	} catch (e: any) {
		summary.stoppedReason = e instanceof UrProxyError ? `ur.io: ${e.message}` : `Ошибка: ${e?.message ?? e}`;
		console.error('[Dup]', summary.stoppedReason);
	} finally {
		await mgr.removeAll();
		summary.proxiesCreated = mgr.created;
	}
	return summary;
}

async function enrollCountry(
	client: ClientQuest,
	mgr: UrProxyManager,
	dupRest: ReturnType<typeof createDiscordRest>,
	country: string,
	group: PlanItem[],
	summary: DupSummary,
	ctx: { stop?: string },
	onReady: (quest: Quest) => void,
): Promise<Set<string>> {
	const enrolled = new Set<string>();
	let proxyFailures = 0;

	const getProxy = async (): Promise<UrProxy | null> => {
		while (proxyFailures < CFG.proxyRetries) {
			let p: UrProxy | null = null;
			try {
				p = await mgr.create(country);
				const exit = await mgr.exitCountry(p);
				if (exit && exit !== country) {
					console.warn(`[ur.io] Прокси ${country} вышел через ${exit} — пересоздаю.`);
					proxyFailures++;
					await mgr.remove(p);
					continue;
				}
				if (!exit) {
					if (CFG.strictCountry) {
						proxyFailures++;
						await mgr.remove(p);
						continue;
					}
					console.warn(`[ur.io] Не удалось проверить страну выхода ${country}, продолжаю.`);
				} else console.log(`[ur.io] Выход подтверждён: ${exit}.`);
				return p;
			} catch (e: any) {
				await mgr.remove(p);
				if (e instanceof UrProxyError && (e.kind === 'auth' || e.kind === 'cap')) throw e;
				if (e instanceof UrProxyError && e.kind === 'no_supply') {
					console.warn(`[ur.io] ${country}: ${e.message}`);
					return null;
				}
				console.warn(`[ur.io] ${country}: ${e?.message}`);
				proxyFailures++;
			}
		}
		return null;
	};

	let proxy = await getProxy();
	if (!proxy) {
		group.forEach((it) => (it.lastError = `${country}: нет рабочего прокси`));
		return enrolled;
	}
	if (!summary.countries.includes(country)) summary.countries.push(country);

	try {
		for (const it of group) {
			if (ctx.stop || !proxy) break;
			const tasks = it.quest.config.task_config_v2.tasks as any;
			const isAndroid = Boolean(tasks.WATCH_VIDEO_ON_MOBILE) && !tasks.WATCH_VIDEO;
			let attempts = 0;
			for (;;) {
				try {
					console.log(`[Dup] Принимаю "${it.name}" через ${country}...`);
					await client.questManager!.acceptQuest(it.quest, isAndroid, {
						dispatcher: proxy.agent,
						timezone: COUNTRY_TZ[country],
						rest: dupRest,
					});
					if (!it.quest.isEnrolledQuest()) it.quest.updateUserStatus(fallbackUserStatus(it.quest.id) as any);
					break;
				} catch (err: any) {
					const e = classifyEnrollError(err);
					if (e.kind === 'already') {
						it.quest.updateUserStatus(fallbackUserStatus(it.quest.id) as any);
						break;
					}
					if (e.kind === 'rate') {
						const sec = Math.ceil(e.retryMs / 1000);
						if (e.retryMs <= CFG.enrollMaxWaitSec * 1000 && attempts < 2) {
							attempts++;
							console.warn(`[Dup] Лимит Discord на запись — жду ${sec} с.`);
							await sleep(e.retryMs + 1_000);
							continue;
						}
						ctx.stop = `Лимит Discord на запись (${sec} с) — оставшиеся дубли примутся в следующий запуск`;
						break;
					}
					if (e.kind === 'captcha' || e.kind === 'blocked') {
						ctx.stop = `${e.message} — принятие дублей остановлено`;
						break;
					}
					if (e.kind === 'network' && attempts < 2) {
						attempts++;
						console.warn(`[Dup] Сеть/прокси: ${e.message} — пересоздаю прокси.`);
						await mgr.remove(proxy);
						proxy = await getProxy();
						if (!proxy) break;
						continue;
					}
					if (e.kind === 'unknown') {
						// Discord вообще не отдаёт квест — другие страны пробовать бесполезно
						it.countries.forEach((c) => it.tried.add(c));
						it.lastError = e.message;
						console.warn(`[Dup] "${it.name}": ${e.message} — пропускаю без других стран.`);
						break;
					}
					if (e.kind === 'unauthorized') {
						// @discordjs/rest стёр токен на этом клиенте — вернём его на случай, если решим не
						// останавливаться, но дальше пробовать страны почти наверняка бесполезно: Discord
						// явно отклоняет сессию, пришедшую через другой IP, пока не кончился основной прогон.
						dupRest.setToken(client.token);
						ctx.stop = `${e.message} — дубли остановлены на этот запуск, обычные квесты продолжают выполняться`;
						break;
					}
					it.lastError = `${country}: ${e.message}`;
					console.warn(`[Dup] "${it.name}" не принят через ${country}: ${e.message}`);
					break;
				}
			}
			if (it.quest.isEnrolledQuest()) {
				enrolled.add(it.quest.id);
				(it.quest as any).dupCountry = country;
				markEnrolled(it.quest.id, {
					country,
					enrolledAt: new Date().toISOString(),
					userStatus: it.quest.userStatus,
					name: it.name,
				});
				rememberCountry(it.quest.id, country);
				summary.enrolled.push({ name: it.name, country });
				console.log(`[Dup] ✅ "${it.name}" принят (${country}).`);
				onReady(it.quest);
			}
			if (!ctx.stop) await sleep(jitter(CFG.enrollDelayMs));
		}
	} finally {
		await mgr.remove(proxy);
	}
	return enrolled;
}
