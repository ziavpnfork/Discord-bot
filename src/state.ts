/**
 * Состояние между запусками GitHub Actions (хранится в кэше Actions, папка .ur-cache).
 * Токен ur.io шифруется ключом из секретов (TOKEN / UR_STATE_KEY), поэтому даже если
 * кто-то достанет кэш, без секретов репозитория токен не прочитать.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const STATE_DIR = process.env.UR_STATE_DIR || '.ur-cache';
const STATE_FILE = join(STATE_DIR, 'state.json');
/** Открытый токен для шага `gh secret set` — лежит ВНЕ кэшируемой папки. */
export const JWT_EXPORT_FILE = process.env.UR_JWT_EXPORT_FILE || join('.ur-secret', 'ur_jwt.txt');

export interface EnrolledEntry {
	country: string;
	enrolledAt: string;
	userStatus: any;
	name?: string;
}

export interface BotState {
	version: 1;
	jwtEnc?: string;
	jwtUpdatedAt?: string;
	/** Дубли, которые уже приняты через прокси, но ещё не выполнены. */
	enrolled: Record<string, EnrolledEntry>;
	/** Дубли, которые уже выполнены — больше не трогаем. */
	done: Record<string, string>;
	/** Запомненная страна квеста (чтобы не угадывать каждый раз заново). */
	countries: Record<string, string>;
}

function key(): Buffer | null {
	const secret = process.env.UR_STATE_KEY || process.env.TOKEN;
	if (!secret) return null;
	return createHash('sha256').update('ur-state:' + secret).digest();
}

function encrypt(plain: string): string | undefined {
	const k = key();
	if (!k) return undefined;
	const iv = randomBytes(12);
	const c = createCipheriv('aes-256-gcm', k, iv);
	const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
	return [iv, c.getAuthTag(), data].map((b) => b.toString('base64')).join('.');
}

function decrypt(enc?: string): string | undefined {
	const k = key();
	if (!k || !enc) return undefined;
	try {
		const [iv, tag, data] = enc.split('.').map((s) => Buffer.from(s, 'base64'));
		const d = createDecipheriv('aes-256-gcm', k, iv);
		d.setAuthTag(tag);
		return Buffer.concat([d.update(data), d.final()]).toString('utf8');
	} catch {
		return undefined;
	}
}

function empty(): BotState {
	return { version: 1, enrolled: {}, done: {}, countries: {} };
}

let current: BotState | null = null;

export function loadState(): BotState {
	if (current) return current;
	try {
		if (existsSync(STATE_FILE)) {
			const raw = JSON.parse(readFileSync(STATE_FILE, 'utf8'));
			current = { ...empty(), ...raw, enrolled: raw.enrolled ?? {}, done: raw.done ?? {}, countries: raw.countries ?? {} };
		}
	} catch (e: any) {
		console.warn('[State] Не удалось прочитать состояние, начинаю с чистого:', e?.message);
	}
	current ??= empty();
	return current;
}

export function saveState() {
	const s = loadState();
	// чистим старые записи (> 60 дней), чтобы файл не рос бесконечно
	const cutoff = Date.now() - 60 * 24 * 3600 * 1000;
	for (const [id, at] of Object.entries(s.done)) if (Date.parse(at) < cutoff) delete s.done[id];
	for (const [id, e] of Object.entries(s.enrolled)) if (Date.parse(e.enrolledAt) < cutoff) delete s.enrolled[id];
	try {
		mkdirSync(STATE_DIR, { recursive: true });
		writeFileSync(STATE_FILE, JSON.stringify(s, null, 2));
	} catch (e: any) {
		console.warn('[State] Не удалось сохранить состояние:', e?.message);
	}
}

export function getStoredJwt(): string | undefined {
	return decrypt(loadState().jwtEnc);
}

export function storeJwt(jwt: string) {
	const s = loadState();
	const enc = encrypt(jwt);
	if (enc) {
		s.jwtEnc = enc;
		s.jwtUpdatedAt = new Date().toISOString();
	}
	saveState();
	try {
		mkdirSync(dirname(JWT_EXPORT_FILE), { recursive: true });
		writeFileSync(JWT_EXPORT_FILE, jwt);
	} catch {
		/* not critical */
	}
}

export function markEnrolled(questId: string, entry: EnrolledEntry) {
	loadState().enrolled[questId] = entry;
	saveState();
}

export function markDone(questId: string) {
	const s = loadState();
	s.done[questId] = new Date().toISOString();
	delete s.enrolled[questId];
	saveState();
}

export function rememberCountry(questId: string, country: string) {
	loadState().countries[questId] = country;
	saveState();
}
