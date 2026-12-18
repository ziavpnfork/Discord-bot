/**
 * Отладочные логи HTTP и шлюза.
 * DEBUG=1 включает подробный лог каждого запроса к Discord (метод, маршрут, статус, время,
 * заголовки лимитов, тело ошибки) и событий шлюза (WebSocket).
 *
 * Детектор пересечения включён ВСЕГДА (не только при DEBUG=1), потому что это и есть
 * главная проверка твоей гипотезы: один токен используется одновременно с двух разных IP
 * (обычный IP GitHub Actions и IP прокси ur.io другой страны). Discord может расценить
 * это как компрометацию сессии и завершить её — именно это выглядит как "выкидывает из
 * активной сессии в приложении".
 */

export const DEBUG = /^(1|true|yes|on)$/i.test(process.env.DEBUG ?? '');

interface ActiveReq {
	id: number;
	label: string;
	method: string;
	route: string;
	start: number;
}

const active = new Map<number, ActiveReq>();
let nextId = 1;

/** "main" (основной IP) vs "proxy" (ur.io) — пересечение ищем только МЕЖДУ этими группами. */
export function familyOf(label: string): 'main' | 'proxy' {
	return label.startsWith('proxy') ? 'proxy' : 'main';
}

type Family = 'main' | 'proxy';

/**
 * Замок, который не даёт запросам с основного IP и через прокси идти ОДНОВРЕМЕННО —
 * одна "семья" может работать параллельно сама с собой (несколько видео/heartbeat-циклов —
 * это нормально), но вторая ждёт, пока первая полностью освободится, и только тогда стартует.
 * Это убирает саму возможность того пересечения, которое логирует trackRequestStart ниже.
 */
let currentFamily: Family | null = null;
let activeCount = 0;
const waiters: Array<{ family: Family; resolve: () => void }> = [];

function wakeNext() {
	if (activeCount > 0) return;
	if (!waiters.length) {
		// Никто не ждёт — "семья" ничья, а не чья-то. Без этого currentFamily застревал на
		// последней использованной семье НАВСЕГДА, и если следующей нужна была другая семья,
		// а новых запросов в её пользу никто не делал (чтобы своим release() разбудить очередь),
		// acquireIpSlot зависал бы без единого шанса когда-либо продолжиться.
		currentFamily = null;
		return;
	}
	const chosen = waiters[0].family;
	currentFamily = chosen;
	for (let i = waiters.length - 1; i >= 0; i--) {
		if (waiters[i].family === chosen) {
			activeCount++;
			const [w] = waiters.splice(i, 1);
			w.resolve();
		}
	}
}

/** Сколько максимум ждать своей очереди, прежде чем пройти принудительно (страховка от бага в самом замке). */
const IP_LOCK_TIMEOUT_MS = Number(process.env.IP_LOCK_TIMEOUT_MS) || 90_000;

/** Дождаться своей очереди и вернуть функцию освобождения слота (вызвать в finally). */
export function acquireIpSlot(family: Family): Promise<() => void> {
	return new Promise((resolve) => {
		const release = () => {
			activeCount--;
			wakeNext();
		};
		if (currentFamily === null || currentFamily === family) {
			currentFamily = family;
			activeCount++;
			resolve(release);
			return;
		}
		const waiter = { family, resolve: () => resolve(release) };
		waiters.push(waiter);
		// Аварийный выход: если это когда-нибудь зависнет из-за ещё не найденного бага в замке —
		// лучше принудительно пройти через лимит времени, чем стоять вечно, как сегодня.
		setTimeout(() => {
			const idx = waiters.indexOf(waiter);
			if (idx === -1) return; // уже получил слот штатно
			waiters.splice(idx, 1);
			console.warn(
				`[IP-lock] Ждал слот "${family}" дольше ${IP_LOCK_TIMEOUT_MS} мс — прохожу принудительно (это баг в замке, сообщи о нём).`,
			);
			currentFamily = family;
			activeCount++;
			resolve(release);
		}, IP_LOCK_TIMEOUT_MS).unref?.();
	});
}

export function trackRequestStart(label: string, method: string, route: string): number {
	const id = nextId++;
	for (const other of active.values()) {
		if (familyOf(other.label) !== familyOf(label)) {
			// После acquireIpSlot это больше не должно случаться — если видишь это, замок где-то обойдён.
			const ago = Date.now() - other.start;
			console.warn(
				`\n🚨 [Пересечение IP] (неожиданно — замок должен был это предотвратить)\n` +
					`   [${other.label}] ${other.method} ${other.route} — начат ${ago} мс назад, ещё не завершён\n` +
					`   [${label}] ${method} ${route} — начинается сейчас\n`,
			);
		}
	}
	active.set(id, { id, label, method, route, start: Date.now() });
	return id;
}

export function trackRequestEnd(id: number) {
	active.delete(id);
}

export function dlog(...args: unknown[]) {
	if (DEBUG) console.log('[debug]', ...args);
}

/** Коротко вытаскивает заголовки лимитов Discord, если они есть. */
export function rateLimitHeaders(headers: { get(name: string): string | null } | undefined): string {
	if (!headers) return '';
	const pick = (name: string) => headers.get(name);
	const parts = [
		['remaining', pick('x-ratelimit-remaining')],
		['limit', pick('x-ratelimit-limit')],
		['reset-after', pick('x-ratelimit-reset-after')],
		['retry-after', pick('retry-after')],
		['bucket', pick('x-ratelimit-bucket')],
		['scope', pick('x-ratelimit-scope')],
	].filter(([, v]) => v != null);
	return parts.length ? `{ ${parts.map(([k, v]) => `${k}: ${v}`).join(', ')} }` : '';
}

/** Настоящий текст ошибки Discord из объекта, который кидает @discordjs/rest (DiscordAPIError). */
export function discordErrorText(e: any): string {
	const raw = e?.rawError;
	if (raw?.message) return `${raw.message}${raw.code ? ` (code ${raw.code})` : ''}`;
	if (raw && typeof raw === 'object' && Object.keys(raw).length) return JSON.stringify(raw).slice(0, 300);
	const status = e?.status ?? e?.statusCode;
	return `${e?.message ?? String(e)}${status ? ` (HTTP ${status})` : ''}`;
}

/** Читает тело ответа для лога, не ломая основной поток чтения ResponseLike. */
export async function peekBody(res: any): Promise<string> {
	try {
		if (typeof res?.clone === 'function') return (await res.clone().text()).slice(0, 500);
	} catch {
		/* тело уже не клонируется — пропускаем */
	}
	return '';
}
