import { existsSync, readFileSync, statSync } from 'node:fs';
import { basename, extname, resolve } from 'node:path';
import type { Quest } from './quest';
import type { DupSummary } from './duplicates';

/** Discord Components V2 webhook report — одно сообщение, баннер сверху. */
const IS_COMPONENTS_V2 = 1 << 15;
const C = { ROW: 1, BUTTON: 2, SECTION: 9, TEXT: 10, THUMB: 11, GALLERY: 12, SEP: 14, CONTAINER: 17 } as const;
const COLOR = { OK: 0x57f287, WARN: 0xfee75c, FAIL: 0xed4245, BRAND: 0x5865f2 };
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

const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const esc = (s: string) => String(s ?? '').replace(/([*_`~|>\\])/g, '\\$1');
const flag = (cc: string) =>
	/^[A-Z]{2}$/.test(cc) ? String.fromCodePoint(...[...cc].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65)) : cc;

export function fmtDuration(ms: number) {
	const s = Math.max(0, Math.round(ms / 1000));
	const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
	return [h && `${h} ч`, m && `${m} мин`, (!h && (sec || !m)) && `${sec} с`].filter(Boolean).join(' ');
}

function taskInfo(q: Quest) {
	const tasks = (q as any).config?.task_config_v2?.tasks ?? {};
	const key = Object.keys(TASK_LABEL).find((k) => tasks[k]) ?? Object.keys(tasks)[0];
	return { label: TASK_LABEL[key] ?? key ?? '—', target: tasks[key]?.target as number | undefined };
}

function reward(q: Quest) {
	const r = (q as any).config?.rewards_config?.rewards?.[0];
	if (typeof r?.orb_quantity === 'number' && r.orb_quantity > 0) return { icon: '🔮', text: `${r.orb_quantity} Orbs` };
	return { icon: '🎁', text: r?.messages?.name_with_article ?? r?.messages?.name ?? 'Награда' };
}

const isPlaceholder = (s?: string | null) => !s || /placeholder/i.test(s);

function asset(q: Quest, name?: string | null) {
	if (isPlaceholder(name)) return undefined;
	if (/^https?:/.test(name!)) return name!;
	if (name!.includes('/')) return `https://cdn.discordapp.com/${name!.replace(/^\/+/, '')}`;
	return `https://cdn.discordapp.com/quests/${q.id}/${name}`;
}

function isImage(url?: string) {
	return !!url && !/\.(mp4|webm|mov)(\?|$)/i.test(url);
}

/** Миниатюра квеста: у новых квестов game_tile/logotype = "PLACEHOLDER", настоящие картинки — в *_dark / *_light. */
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
const link = (label: string, url: string, emoji?: string) => ({
	type: C.BUTTON, style: 5, label, url, ...(emoji ? { emoji: { name: emoji } } : {}),
});

/** Карточка выполненного квеста: текст + миниатюра игры справа. */
function questCard(r: QuestResult) {
	const q: any = r.quest;
	const cfg = q.config ?? {};
	const name = esc(cut(cfg.messages?.quest_name ?? 'Без названия', 60));
	const game = esc(cut(cfg.messages?.game_title ?? cfg.application?.name ?? '—', 40));
	const { label, target } = taskInfo(r.quest);
	const rw = reward(r.quest);
	const country = q.dupCountry ? ` · ${flag(q.dupCountry)} ${q.dupCountry}` : '';
	const lines = [
		`**${name}**`,
		`-# ${game} · ${label}${target ? ` · ${fmtDuration(target * 1000)}` : ''}${country}`,
		`${rw.icon} ${esc(cut(rw.text, 60))}\u2002·\u2002⏱️ \`${fmtDuration(r.durationMs)}\``,
	].join('\n');
	const thumb = thumbOf(r.quest);
	return thumb
		? { type: C.SECTION, components: [text(lines)], accessory: { type: C.THUMB, media: { url: thumb }, description: cut(cfg.messages?.game_title ?? 'quest', 100) } }
		: text(lines);
}

function plural(n: number, one: string, few: string, many: string) {
	const a = n % 10, b = n % 100;
	return a === 1 && b !== 11 ? one : a >= 2 && a <= 4 && (b < 12 || b > 14) ? few : many;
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

/** Ошибки и пропуски — одним компактным списком (1 компонент вместо 3 на квест). */
function notDoneBlock(bad: QuestResult[], maxChars: number): { block: any | null; shown: number } {
	if (!bad.length) return { block: null, shown: 0 };
	let body = '### 🧾 Не выполнено';
	let shown = 0;
	for (const r of bad) {
		const cfg: any = (r.quest as any).config ?? {};
		const icon = r.status === 'failed' ? '❌' : '⏭️';
		const line = `\n${icon} **${esc(cut(cfg.messages?.quest_name ?? 'Без названия', 45))}**\n-# ${esc(cut(r.reason ?? 'неизвестно', 140))}`;
		if (body.length + line.length + 40 > maxChars) break;
		body += line;
		shown++;
	}
	if (bad.length > shown) body += `\n-# …и ещё ${bad.length - shown} в логе`;
	return { block: text(body), shown };
}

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
}

export function buildReport({ results, found, startedAt, userId, fatal, dup }: ReportInput, opts: BuildOptions = {}) {
	const maxQuests = opts.maxQuests ?? Infinity;
	const done = results.filter((r) => r.status === 'completed');
	const bad = [...results.filter((r) => r.status === 'failed'), ...results.filter((r) => r.status === 'skipped')];
	const failed = results.filter((r) => r.status === 'failed').length;
	const skipped = bad.length - failed;
	const needsUrCode = !!dup?.note && /не работает/.test(dup.note);
	const hasErrors = !!fatal || failed > 0 || needsUrCode;
	const accent = fatal || (failed && !done.length) ? COLOR.FAIL : hasErrors || bad.length ? COLOR.WARN : done.length ? COLOR.OK : COLOR.BRAND;
	const now = Math.floor(Date.now() / 1000);
	const headline = fatal
		? '🚨 Запуск завершился с ошибкой'
		: !found ? '💤 Новых квестов нет'
		: bad.length ? '⚠️ Квесты выполнены частично' : '🎉 Все квесты выполнены';

	// ── Шапка ──
	const inner: any[] = [];
	if (opts.bannerUrl) inner.push({ type: C.GALLERY, items: [{ media: { url: opts.bannerUrl }, description: 'Discord Quest' }] });
	inner.push(text(`## ${headline}\n-# <t:${now}:f>\u2002·\u2002⏱️ ${fmtDuration(Date.now() - startedAt)}`));

	// ── Сводка ──
	const statLines = [
		`✅ **${done.length}** ${plural(done.length, 'выполнен', 'выполнено', 'выполнено')}\u2002·\u2002❌ **${failed}** ${plural(failed, 'ошибка', 'ошибки', 'ошибок')}\u2002·\u2002⏭️ **${skipped}** ${plural(skipped, 'пропущен', 'пропущено', 'пропущено')}`,
		`-# 📊 Найдено квестов: ${found}${dup?.enabled && dup.enrolled.length ? ` · 🌍 новых дублей: ${dup.enrolled.length}` : ''}`,
	];
	inner.push(sep(), text(statLines.join('\n')));
	if (fatal) inner.push(sep(), text(`### 🚨 Критическая ошибка\n\`\`\`\n${cut(fatal, 1200)}\n\`\`\``));
	const dupText = dupBlock(dup);
	if (dupText) inner.push(sep(), text(dupText));

	// ── Низ: кнопки ──
	const buttons: any[] = [link('Квесты Discord', 'https://discord.com/quest-home', '🧭')];
	const run = runUrl();
	if (run) buttons.push(link('Лог запуска', run, '📜'));
	const footer: any[] = [
		sep(true),
		{ type: C.ROW, components: buttons.slice(0, 5) },
		text(`-# Quest Bot${process.env.GITHUB_ACTIONS === 'true' ? ' · GitHub Actions' : ' · локальный запуск'}`),
	];

	const ping = hasErrors && userId;
	const pingText = ping ? [text(`<@${userId}> требуется внимание`)] : [];

	// ── Не выполнено: компактный список, место резервируем заранее ──
	const baseChars = countChars([...pingText, ...inner, ...footer]);
	const notDone = notDoneBlock(bad, Math.min(1400, MAX_TEXT_CHARS - baseChars - 200));
	const notDoneParts = notDone.block ? [sep(true), notDone.block] : [];

	const usage = (cards: any[]) => {
		const all = [...pingText, { type: C.CONTAINER, components: [...inner, ...cards, ...notDoneParts, ...footer] }];
		return { n: countComponents(all), chars: countChars(all) };
	};

	// ── Выполненные: карточки с миниатюрой, пока влезают в лимиты ──
	const cards: any[] = [];
	let shownDone = 0;
	for (let i = 0; i < Math.min(done.length, maxQuests); i++) {
		const chunk: any[] = i === 0 ? [sep(true), text('### 🏅 Выполненные квесты')] : [sep()];
		chunk.push(questCard(done[i]));
		const reserve = i < done.length - 1 ? 1 : 0; // место под «…и ещё N»
		const u = usage([...cards, ...chunk]);
		if (u.n + reserve > MAX_COMPONENTS || u.chars + reserve * 40 > MAX_TEXT_CHARS) break;
		cards.push(...chunk);
		shownDone++;
	}
	if (done.length > shownDone) {
		if (!shownDone) cards.push(sep(true));
		cards.push(text(`-# ✅ …и ещё ${done.length - shownDone} выполненных в логе`));
	}

	const body = [...inner, ...cards, ...notDoneParts, ...footer];
	// Страховка: если что-то всё равно не влезло — убираем блоки с конца тела (кнопки остаются)
	while (body.length > footer.length + 1) {
		const all = [...pingText, { type: C.CONTAINER, components: body }];
		if (countComponents(all) <= MAX_COMPONENTS && countChars(all) <= MAX_TEXT_CHARS) break;
		body.splice(body.length - footer.length - 1, 1);
	}

	return {
		flags: IS_COMPONENTS_V2,
		components: [...pingText, { type: C.CONTAINER, accent_color: accent, components: body }],
		allowed_mentions: { parse: [], users: ping ? [userId] : [] },
	};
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
			const ext = extname(p).toLowerCase();
			const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/jpeg';
			const name = 'banner' + (ext || '.jpg');
			return { name: basename(name), data: readFileSync(p), mime };
		} catch {
			/* следующий кандидат */
		}
	}
	return null;
}

export async function sendReport(input: ReportInput) {
	const url = process.env.WEBHOOK_URL;
	if (!url) return;
	const u = new URL(url);
	u.searchParams.set('with_components', 'true');
	u.searchParams.set('wait', 'true');
	const username = (process.env.WEBHOOK_USERNAME ?? 'Quest Bot').replace(/discord/gi, '').trim() || 'Quest Bot';
	const bannerUrl = process.env.BANNER_URL?.trim();
	const banner = bannerUrl ? null : loadBanner();

	const post = (opts: BuildOptions, withFile: boolean) => {
		const payload: any = { username, ...buildReport(input, opts) };
		if (!withFile || !banner) {
			return fetch(u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
		}
		payload.attachments = [{ id: 0, filename: banner.name }];
		const form = new FormData();
		form.append('payload_json', JSON.stringify(payload));
		form.append('files[0]', new Blob([new Uint8Array(banner.data)], { type: banner.mime }), banner.name);
		return fetch(u, { method: 'POST', body: form });
	};

	const fileUrl = banner ? `attachment://${banner.name}` : undefined;
	const attempts: Array<[BuildOptions, boolean, string]> = [
		[{ bannerUrl: bannerUrl || fileUrl }, !!banner, 'полный'],
		[{ bannerUrl: bannerUrl || fileUrl, maxQuests: 0 }, !!banner, 'короткий'],
		[{ maxQuests: 0 }, false, 'короткий без баннера'],
	];
	try {
		for (const [opts, withFile, label] of attempts) {
			const res = await post(opts, withFile);
			if (res.ok) {
				console.log(`[Webhook] Report sent (${label}).`);
				return;
			}
			const body = (await res.text()).slice(0, 500);
			console.error(`[Webhook] ${res.status} (${label}): ${body}`);
			if (res.status !== 400 && res.status !== 413) return; // 401/404/429 — повтор не поможет
		}
	} catch (e: any) {
		console.error('[Webhook] Failed to send report:', e?.message);
	}
}
