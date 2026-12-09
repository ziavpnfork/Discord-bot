import { existsSync, readFileSync, statSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { Quest } from './quest';
import type { DupSummary } from './duplicates';
import { getQuestProgress } from './progress';

/**
 * Отчёт в вебхук Discord (Components V2), одно сообщение:
 *  - в начале запуска отправляется карточка «⏳ Выполняю квесты…» и обновляется по ходу работы;
 *  - в конце то же сообщение превращается в итоговый отчёт;
 *  - у каждого выполненного квеста свой блок с зелёной полоской, ошибки — красный блок, пропуски — серый.
 */
const IS_COMPONENTS_V2 = 1 << 15;
const C = { ROW: 1, BUTTON: 2, SECTION: 9, TEXT: 10, THUMB: 11, GALLERY: 12, SEP: 14, CONTAINER: 17 } as const;
const COLOR = { OK: 0x57f287, WARN: 0xfee75c, FAIL: 0xed4245, BRAND: 0x5865f2, SKIP: 0x4f545c };
const MAX_COMPONENTS = 40; // всего в сообщении, включая вложенные
const MAX_TEXT_CHARS = 4000; // сумма всех Text Display

export type QuestStatus = 'completed' | 'failed' | 'skipped';
export interface QuestResult {
	quest: Quest;
	status: QuestStatus;
	reason?: string;
	durationMs: number;
}

const TASK_LABEL: Record<string, string> = {
	WATCH_VIDEO: '🎬 Видео',
	WATCH_VIDEO_ON_MOBILE: '📱 Видео (моб.)',
	PLAY_ON_DESKTOP: '🎮 Игра на ПК',
	PLAY_ON_XBOX: '🟩 Xbox',
	PLAY_ON_PLAYSTATION: '🟦 PlayStation',
	STREAM_ON_DESKTOP: '📡 Стрим',
	PLAY_ACTIVITY: '🧩 Activity',
	ACHIEVEMENT_IN_ACTIVITY: '🏆 Достижение',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const num = (v: string | undefined, def: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : def);
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const esc = (s: string) => String(s ?? '').replace(/([*_`~|>\\])/g, '\\$1');
const flag = (cc: string) =>
	/^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : cc;

export function fmtDuration(ms: number) {
	const s = Math.max(0, Math.round(ms / 1000));
	const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
	return [h && `${h} ч`, m && `${m} мин`, (!h && (sec || !m)) && `${sec} с`].filter(Boolean).join(' ');
}

function plural(n: number, one: string, few: string, many: string) {
	const a = n % 10, b = n % 100;
	return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
}

function taskInfo(q: Quest) {
	const tasks = (q as any).config?.task_config_v2?.tasks ?? {};
	const key = Object.keys(TASK_LABEL).find((k) => tasks[k]) ?? Object.keys(tasks)[0];
	return { key, label: TASK_LABEL[key] ?? key ?? '—', target: tasks[key]?.target as number | undefined };
}

function reward(q: Quest) {
	const r = (q as any).config?.rewards_config?.rewards?.[0];
	if (typeof r?.orb_quantity === 'number' && r.orb_quantity > 0) return { icon: '🔮', text: `${r.orb_quantity} Orbs` };
	return { icon: '🎁', text: r?.messages?.name_with_article ?? r?.messages?.name ?? 'Награда' };
}

const questName = (q: Quest, n = 60) => esc(cut((q as any).config?.messages?.quest_name ?? 'Без названия', n));
const countryTag = (q: Quest) => ((q as any).dupCountry ? ` · ${flag((q as any).dupCountry)} ${(q as any).dupCountry}` : '');

const isPlaceholder = (s?: string | null) => !s || /placeholder/i.test(s);

function asset(q: Quest, name?: string | null) {
	if (isPlaceholder(name)) return undefined;
	if (/^https?:/.test(name!)) return name!;
	if (name!.includes('/')) return `https://cdn.discordapp.com/${name!.replace(/^\/+/, '')}`;
	return `https://cdn.discordapp.com/quests/${q.id}/${name}`;
}

const isImage = (url?: string) => !!url && !/\.(mp4|webm|mov)(\?|$)/i.test(url);

/** Миниатюра: у новых квестов game_tile/logotype = "PLACEHOLDER", настоящие картинки — в *_dark / *_light. */
function thumbOf(q: Quest): string | undefined {
	const a = (q as any).config?.assets ?? {};
	for (const key of ['game_tile_dark', 'game_tile', 'game_tile_light', 'logotype_dark', 'logotype', 'logotype_light']) {
		const url = asset(q, a[key]);
		if (isImage(url)) return url;
	}
	return undefined;
}

function runUrl() {
	const { GITHUB_SERVER_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID } = process.env;
	return GITHUB_REPOSITORY && GITHUB_RUN_ID
		? `${GITHUB_SERVER_URL ?? 'https://github.com'}/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}`
		: undefined;
}

const text = (content: string) => ({ type: C.TEXT, content: cut(content, 3900) });
const sep = (big = false) => ({ type: C.SEP, divider: true, spacing: big ? 2 : 1 });
const box = (accent: number, components: any[]) => ({ type: C.CONTAINER, accent_color: accent, components });
const gallery = (url: string) => ({ type: C.GALLERY, items: [{ media: { url }, description: 'Discord Quest' }] });
const link = (label: string, url: string, emoji?: string) => ({
	type: C.BUTTON, style: 5, label, url, ...(emoji ? { emoji: { name: emoji } } : {}),
});

function buttonsRow() {
	const buttons: any[] = [link('Квесты Discord', 'https://discord.com/quest-home', '🧭')];
	const run = runUrl();
	if (run) buttons.push(link('Лог запуска', run, '📜'));
	return { type: C.ROW, components: buttons };
}
const footerText = () =>
	text(`-# Quest Bot${process.env.GITHUB_ACTIONS === 'true' ? ' · GitHub Actions' : ' · локальный запуск'}`);

/** Считает все компоненты, включая вложенные (детей, accessory) и элементы галереи. */
function countComponents(list: any[]): number {
	return list.reduce(
		(n, c) =>
			n + 1 +
			countComponents(c?.components ?? []) +
			(c?.accessory ? countComponents([c.accessory]) : 0) +
			(Array.isArray(c?.items) ? c.items.length : 0),
		0,
	);
}

/** Сумма символов всех Text Display во всём сообщении. */
function countChars(list: any[]): number {
	return list.reduce(
		(n, c) => n + (c?.type === C.TEXT ? String(c.content ?? '').length : 0) + countChars(c?.components ?? []),
		0,
	);
}
const fits = (list: any[]) => countComponents(list) <= MAX_COMPONENTS && countChars(list) <= MAX_TEXT_CHARS;

function progressBar(p: number, width = 12) {
	const n = Math.max(0, Math.min(width, Math.round(p * width)));
	return '▰'.repeat(n) + '▱'.repeat(width - n);
}

function dupBlock(d?: DupSummary): string | null {
	if (!d || !d.enabled || (!d.excludedTotal && !d.note)) return null;
	const lines = ['### 🌍 Дубли из других стран'];
	lines.push(
		`📥 **${d.enrolled.length}** принято\u2002·\u2002🔁 **${d.resumed}** продолжено\u2002·\u2002🎯 **${d.active}** актуальных`,
		`-# Скрытых в аккаунте: ${d.excludedTotal} · прокси ur.io: ${d.proxiesCreated}`,
	);
	if (d.countries.length) lines.push(d.countries.map((c) => `${flag(c)} \`${c}\``).join('\u2002'));
	if (d.stoppedReason) lines.push(`> ⛔ ${esc(cut(d.stoppedReason, 250))}`);
	if (d.note) lines.push(`> ℹ️ ${esc(cut(d.note, 250))}`);
	if (d.skipped.length) {
		const shown = d.skipped.slice(0, 4);
		lines.push(
			shown.map((s) => `-# ⏭️ ${esc(cut(s.name, 35))} — ${esc(cut(s.reason, 90))}`).join('\n') +
				(d.skipped.length > shown.length ? `\n-# …и ещё ${d.skipped.length - shown.length} в логе` : ''),
		);
	}
	return lines.join('\n');
}

/** Свой блок с зелёной полоской для каждого выполненного квеста. */
function questCard(r: QuestResult) {
	const cfg: any = (r.quest as any).config ?? {};
	const game = esc(cut(cfg.messages?.game_title ?? cfg.application?.name ?? '—', 40));
	const { label, target } = taskInfo(r.quest);
	const rw = reward(r.quest);
	const lines = [
		`### ✅ ${questName(r.quest)}`,
		`-# ${game} · ${label}${target && !/ACHIEVEMENT/.test(taskInfo(r.quest).key ?? '') ? ` · ${fmtDuration(target * 1000)}` : ''}${countryTag(r.quest)}`,
		`${rw.icon} **${esc(cut(rw.text, 60))}**\u2002·\u2002⏱️ \`${fmtDuration(r.durationMs)}\``,
	].join('\n');
	const thumb = thumbOf(r.quest);
	const body = thumb
		? { type: C.SECTION, components: [text(lines)], accessory: { type: C.THUMB, media: { url: thumb }, description: cut(cfg.messages?.game_title ?? 'quest', 100) } }
		: text(lines);
	return box(COLOR.OK, [body]);
}

/** Ошибки / пропуски одним компактным списком. */
function listText(title: string, list: QuestResult[], maxChars: number) {
	let body = title;
	let shown = 0;
	for (const r of list) {
		const line = `\n**${questName(r.quest, 45)}**${countryTag(r.quest)}\n-# ${esc(cut(r.reason ?? 'неизвестно', 140))}`;
		if (body.length + line.length + 40 > maxChars) break;
		body += line;
		shown++;
	}
	if (list.length > shown) body += `\n-# …и ещё ${list.length - shown} в логе`;
	return body;
}

export interface ReportInput {
	results: QuestResult[];
	found: number;
	startedAt: number;
	userId?: string | null;
	fatal?: string;
	dup?: DupSummary;
}

export interface BuildOptions {
	/** Сколько карточек выполненных квестов максимум (0 = только сводка). */
	maxQuests?: number;
	/** URL баннера: https://… или attachment://banner.jpg */
	bannerUrl?: string;
	/** Упоминать пользователя при ошибках (в живом режиме пинг отправляется отдельным сообщением). */
	ping?: boolean;
}

export function needsAttention({ results, fatal, dup }: ReportInput) {
	const failed = results.some((r) => r.status === 'failed');
	const needsUrCode = !!dup?.note && /не работает/.test(dup.note);
	return !!fatal || failed || needsUrCode;
}

export function buildReport(input: ReportInput, opts: BuildOptions = {}) {
	const { results, found, startedAt, userId, fatal, dup } = input;
	const done = results.filter((r) => r.status === 'completed');
	const failed = results.filter((r) => r.status === 'failed');
	const skipped = results.filter((r) => r.status === 'skipped');
	const attention = needsAttention(input);
	const accent = fatal || (failed.length && !done.length) ? COLOR.FAIL : attention || skipped.length ? COLOR.WARN : done.length ? COLOR.OK : COLOR.BRAND;
	const now = Math.floor(Date.now() / 1000);
	const headline = fatal
		? '🚨 Запуск завершился с ошибкой'
		: !found ? '💤 Новых квестов нет'
		: failed.length || skipped.length ? '⚠️ Квесты выполнены частично' : '🎉 Все квесты выполнены';
	const dupNew = dup?.enabled ? dup.enrolled.length : 0;

	// ── Главный блок: баннер, заголовок, статистика, дубли ──
	const header: any[] = [];
	if (opts.bannerUrl) header.push(gallery(opts.bannerUrl));
	header.push(text(`## ${headline}\n-# <t:${now}:f>`));
	header.push(
		sep(),
		text(
			[
				`✅ **${done.length}** ${plural(done.length, 'выполнен', 'выполнено', 'выполнено')}\u2003❌ **${failed.length}** ${plural(failed.length, 'ошибка', 'ошибки', 'ошибок')}`,
				`⏭️ **${skipped.length}** ${plural(skipped.length, 'пропущен', 'пропущено', 'пропущено')}\u2003🌍 **${dupNew}** ${plural(dupNew, 'новый дубль', 'новых дубля', 'новых дублей')}`,
				`-# 📊 Найдено квестов: ${found}\u2002·\u2002⏱️ Время работы: ${fmtDuration(Date.now() - startedAt)}`,
			].join('\n'),
		),
	);
	if (fatal) header.push(sep(), text(`### 🚨 Критическая ошибка\n\`\`\`\n${cut(fatal, 1200)}\n\`\`\``));
	const dupText = dupBlock(dup);
	if (dupText) header.push(sep(), text(dupText));

	const ping = opts.ping !== false && attention && userId;
	const head = [...(ping ? [text(`<@${userId}> требуется внимание`)] : []), box(accent, header)];
	const tail = [buttonsRow(), footerText()];

	const assemble = (nCards: number, listChars: number) => {
		const parts: any[] = [...head, ...done.slice(0, nCards).map(questCard)];
		if (done.length > nCards) parts.push(text(`-# ✅ …и ещё ${done.length - nCards} выполненных — подробности в логе`));
		if (failed.length) parts.push(box(COLOR.FAIL, [text(listText('### ❌ Ошибки', failed, listChars))]));
		if (skipped.length) parts.push(box(COLOR.SKIP, [text(listText('### ⏭️ Пропущено', skipped, listChars))]));
		parts.push(...tail);
		return parts;
	};

	// Карточек столько, сколько влезает в лимиты Discord (40 компонентов / 4000 символов)
	const maxCards = Math.min(done.length, opts.maxQuests ?? Infinity);
	for (const listChars of [700, 350]) {
		for (let n = maxCards; n >= 0; n--) {
			const parts = assemble(n, listChars);
			if (fits(parts)) return payloadOf(parts, ping ? userId : null);
		}
	}
	// крайний случай — только главный блок
	return payloadOf([...head, ...tail], ping ? userId : null);
}

function payloadOf(components: any[], pingUser: string | null | undefined) {
	return {
		flags: IS_COMPONENTS_V2,
		components,
		allowed_mentions: { parse: [], users: pingUser ? [pingUser] : [] },
	};
}

// ───────────────────────────── Живая карточка ─────────────────────────────

export interface LiveState {
	phase?: string;
	running: Quest[];
	results: QuestResult[];
	found: number;
	startedAt: number;
}

export function buildLive(state: LiveState, opts: { bannerUrl?: string } = {}) {
	const done = state.results.filter((r) => r.status === 'completed').length;
	const failed = state.results.filter((r) => r.status === 'failed').length;
	const inner: any[] = [];
	if (opts.bannerUrl) inner.push(gallery(opts.bannerUrl));
	inner.push(
		text(
			`## ⏳ Выполняю квесты…\n-# Запущено <t:${Math.floor(state.startedAt / 1000)}:R>\u2002·\u2002обновлено <t:${Math.floor(Date.now() / 1000)}:R>` +
				(state.phase ? `\n${state.phase}` : ''),
		),
		sep(),
		text(
			`🔄 **${state.running.length}** в процессе\u2003✅ **${done}** готово\u2003❌ **${failed}** ${plural(failed, 'ошибка', 'ошибки', 'ошибок')}\n-# 📊 Найдено квестов: ${state.found}`,
		),
	);

	if (state.running.length) {
		let body = '### 🔄 В процессе';
		let shown = 0;
		const ordered = [...state.running].sort((a, b) => progressRatio(b) - progressRatio(a));
		for (const q of ordered) {
			const p = getQuestProgress(q);
			const ratio = p && p.target ? Math.min(1, p.done / p.target) : 0;
			const { label, key } = taskInfo(q);
			const left = p && !/ACHIEVEMENT/.test(key ?? '') ? Math.max(0, p.target - p.done) : 0;
			const line =
				`\n**${questName(q, 45)}**\n-# ${label}${countryTag(q)}\n` +
				`\`${progressBar(ratio)}\` **${Math.round(ratio * 100)}%**${left ? `\u2002·\u2002ещё ~${fmtDuration(left * 1000)}` : ''}`;
			if (body.length + line.length > 2300) break;
			body += line;
			shown++;
		}
		if (state.running.length > shown) body += `\n-# …и ещё ${state.running.length - shown} в процессе`;
		inner.push(sep(true), text(body));
	}

	if (state.results.length) {
		const icon = { completed: '✅', failed: '❌', skipped: '⏭️' } as const;
		const list = state.results.map((r) => `${icon[r.status]} ${questName(r.quest, 30)}`).join('\u2002·\u2002');
		inner.push(sep(), text(`### 🏁 Завершено\n-# ${cut(list, 700)}`));
	}

	return payloadOf([box(COLOR.BRAND, inner), buttonsRow(), footerText()], null);
}

function progressRatio(q: Quest) {
	const p = getQuestProgress(q);
	return p && p.target ? p.done / p.target : 0;
}

// ───────────────────────────── Отправка ─────────────────────────────

interface BannerFile {
	name: string;
	data: Buffer;
	mime: string;
}

/** Баннер: BANNER_URL (готовая ссылка) или файл assets/banner.jpg, который прикладывается к сообщению. */
function loadBanner(): BannerFile | null {
	const candidates = [
		process.env.BANNER_PATH,
		resolve(__dirname, '..', 'assets', 'banner.jpg'),
		resolve(process.cwd(), 'assets', 'banner.jpg'),
		resolve(process.cwd(), 'banner.png'),
	].filter(Boolean) as string[];
	for (const p of candidates) {
		try {
			if (!existsSync(p) || statSync(p).size > 9 * 1024 * 1024) continue;
			const ext = extname(p).toLowerCase() || '.jpg';
			const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
			return { name: 'banner' + ext, data: readFileSync(p), mime };
		} catch {
			/* следующий кандидат */
		}
	}
	return null;
}

const webhookName = () => (process.env.WEBHOOK_USERNAME ?? 'Quest Bot').replace(/discord/gi, '').trim() || 'Quest Bot';

function postUrl(): URL | null {
	if (!process.env.WEBHOOK_URL) return null;
	try {
		const u = new URL(process.env.WEBHOOK_URL);
		u.searchParams.set('with_components', 'true');
		u.searchParams.set('wait', 'true');
		return u;
	} catch {
		return null;
	}
}

function editUrl(messageId: string): URL {
	const u = new URL(process.env.WEBHOOK_URL!);
	u.pathname = u.pathname.replace(/\/+$/, '') + `/messages/${messageId}`;
	u.searchParams.delete('wait');
	u.searchParams.set('with_components', 'true'); // thread_id (если был) сохраняется
	return u;
}

function send(method: 'POST' | 'PATCH', url: URL, payload: any, file?: BannerFile | null) {
	if (!file) {
		return fetch(url, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
	}
	const form = new FormData();
	form.append('payload_json', JSON.stringify({ ...payload, attachments: [{ id: 0, filename: file.name }] }));
	form.append('files[0]', new Blob([new Uint8Array(file.data)], { type: file.mime }), file.name);
	return fetch(url, { method, body: form });
}

/** Обычная отправка нового сообщения (без живого режима). */
export async function sendReport(input: ReportInput) {
	const u = postUrl();
	if (!u) return;
	const username = webhookName();
	const bannerUrl = process.env.BANNER_URL?.trim();
	const banner = bannerUrl ? null : loadBanner();
	const ref = bannerUrl || (banner ? `attachment://${banner.name}` : undefined);
	const attempts: Array<[BuildOptions, boolean, string]> = [
		[{ bannerUrl: ref }, !!banner, 'полный'],
		[{ bannerUrl: ref, maxQuests: 0 }, !!banner, 'короткий'],
		[{ maxQuests: 0 }, false, 'короткий без баннера'],
	];
	try {
		for (const [opts, withFile, label] of attempts) {
			const res = await send('POST', u, { username, ...buildReport(input, opts) }, withFile ? banner : null);
			if (res.ok) {
				console.log(`[Webhook] Report sent (${label}).`);
				return;
			}
			console.error(`[Webhook] ${res.status} (${label}): ${(await res.text()).slice(0, 500)}`);
			if (res.status !== 400 && res.status !== 413) return; // 401/404/429 — повтор не поможет
		}
	} catch (e: any) {
		console.error('[Webhook] Failed to send report:', e?.message);
	}
}

/**
 * Живой отчёт: одно сообщение, которое обновляется по ходу запуска
 * и в конце становится итоговым отчётом. Выключается переменной LIVE_REPORT=0.
 */
export class LiveReport {
	readonly enabled = !!process.env.WEBHOOK_URL && !/^(0|false|off|no)$/i.test(process.env.LIVE_REPORT ?? '');
	private messageId: string | null = null;
	private bannerRef: string | undefined;
	private bannerCdn: string | undefined;
	private keepAttachments: any[] | undefined;
	private lastEdit = 0;
	private timer: ReturnType<typeof setInterval> | null = null;
	private pending: ReturnType<typeof setTimeout> | null = null;
	private queue: Promise<unknown> = Promise.resolve();
	private finished = false;

	constructor(private readonly getState: () => LiveState) {}

	async start() {
		const u = postUrl();
		if (!this.enabled || !u) return;
		const bannerUrl = process.env.BANNER_URL?.trim();
		const banner = bannerUrl ? null : loadBanner();
		const ref = bannerUrl || (banner ? `attachment://${banner.name}` : undefined);
		try {
			const res = await send('POST', u, { username: webhookName(), ...buildLive(this.getState(), { bannerUrl: ref }) }, banner);
			if (!res.ok) {
				console.warn(`[Webhook] Живая карточка не отправлена (${res.status}): ${(await res.text()).slice(0, 300)}`);
				return;
			}
			const msg: any = await res.json().catch(() => null);
			this.messageId = msg?.id ?? null;
			if (banner) {
				const att = (msg?.attachments ?? []).find((a: any) => a?.filename === banner.name) ?? msg?.attachments?.[0];
				if (att?.id) {
					this.keepAttachments = [{ id: att.id }];
					this.bannerCdn = att.url;
					this.bannerRef = ref;
				}
			} else this.bannerRef = ref;
			this.lastEdit = Date.now();
			if (this.messageId) {
				this.timer = setInterval(() => void this.update(), num(process.env.LIVE_INTERVAL_SEC, 20) * 1000);
				this.timer.unref?.();
				console.log('[Webhook] Живая карточка отправлена.');
			}
		} catch (e: any) {
			console.warn('[Webhook] Живая карточка не отправлена:', e?.message);
		}
	}

	/** Попросить обновление (не чаще раза в 5 с). */
	bump() {
		if (!this.messageId || this.finished || this.pending) return;
		const wait = Math.max(0, this.lastEdit + 5_000 - Date.now());
		this.pending = setTimeout(() => {
			this.pending = null;
			void this.update();
		}, wait);
		this.pending.unref?.();
	}

	update() {
		if (!this.messageId || this.finished) return Promise.resolve();
		return this.enqueue(async () => {
			if (!this.finished) await this.edit((ref) => buildLive(this.getState(), { bannerUrl: ref }));
		});
	}

	private enqueue(fn: () => Promise<unknown>) {
		this.queue = this.queue.then(fn).catch(() => {});
		return this.queue as Promise<void>;
	}

	/** PATCH сообщения; при 400 пробует другой способ показать баннер, потом без баннера. */
	private async edit(build: (bannerUrl?: string) => any): Promise<{ ok: boolean; status: number }> {
		const url = editUrl(this.messageId!);
		const variants: Array<[string | undefined, any[] | undefined]> = [];
		if (this.bannerRef) variants.push([this.bannerRef, this.keepAttachments]);
		if (this.bannerCdn && this.bannerCdn !== this.bannerRef) variants.push([this.bannerCdn, this.keepAttachments]);
		variants.push([undefined, this.keepAttachments ? [] : undefined]);
		let last = { ok: false, status: 0 };
		for (const [ref, atts] of variants) {
			try {
				const res = await send('PATCH', url, { ...build(ref), ...(atts ? { attachments: atts } : {}) });
				this.lastEdit = Date.now();
				if (res.ok) {
					if (ref !== this.bannerRef) {
						// запоминаем рабочий способ, чтобы не перебирать каждый раз
						this.bannerRef = ref;
						if (!ref) {
							this.keepAttachments = undefined;
							this.bannerCdn = undefined;
						}
					}
					return { ok: true, status: res.status };
				}
				last = { ok: false, status: res.status };
				const body = (await res.text()).slice(0, 300);
				if (res.status !== 429) console.warn(`[Webhook] Не удалось обновить карточку (${res.status}): ${body}`);
				if (res.status !== 400) break;
			} catch (e: any) {
				console.warn('[Webhook] Ошибка обновления карточки:', e?.message);
				break;
			}
		}
		return last;
	}

	/** Итог: превращает живую карточку в отчёт. Если не получилось — отправляет новый. */
	async finish(input: ReportInput) {
		if (this.finished) return;
		if (this.timer) clearInterval(this.timer);
		if (this.pending) clearTimeout(this.pending);
		await this.queue;
		this.finished = true;

		if (!this.messageId) {
			await sendReport(input);
			return;
		}
		let ok = false;
		for (const maxQuests of [Infinity, Infinity, 0]) {
			const r = await this.edit((ref) => buildReport(input, { bannerUrl: ref, maxQuests, ping: false }));
			if (r.ok) {
				ok = true;
				break;
			}
			if (r.status === 429) await sleep(3_000); // лимит — пробуем ещё раз
		}
		if (!ok) {
			console.warn('[Webhook] Карточку не удалось обновить — отправляю отчёт новым сообщением.');
			await sendReport(input);
			return;
		}
		console.log('[Webhook] Report updated.');

		// Редактирование не присылает уведомление — пингуем отдельным коротким сообщением
		const u = postUrl();
		if (u && input.userId && needsAttention(input)) {
			await send('POST', u, {
				username: webhookName(),
				content: `<@${input.userId}> требуется внимание — отчёт выше ⬆️`,
				allowed_mentions: { parse: [], users: [input.userId] },
			}).catch(() => {});
		}
	}
}
