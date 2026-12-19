import { GatewayDispatchEvents } from 'discord-api-types/v10';
import { fetch } from 'undici';
import { ClientQuest } from './src/client';
import { LiveReport, type QuestResult } from './src/report';
import type { Quest } from './src/quest';
import { runDuplicates, type DupSummary } from './src/duplicates';
import { markDone, saveState } from './src/state';
import { cleanupAllProxies } from './src/urProxy';
import { discordErrorText } from './src/debug';

const startedAt = Date.now();
let currentUserId: string | null = null;

const client = new ClientQuest(process.env.TOKEN!);

const UNSUPPORTED: Record<string, string> = {
	STREAM_ON_DESKTOP: 'Стримы не поддерживаются в Node — выполни в приложении Discord',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms + Math.floor(Math.random() * ms * 0.5);
// Пауза между принятием ОБЫЧНЫХ квестов (не считая тех, что уже были приняты раньше —
// для них сети вообще нет). Без неё Discord видит десятки /enroll почти одновременно
// и может посчитать это автоматизацией — именно так один раз реально аннулировало токен.
const ENROLL_DELAY_MS = Number(process.env.ENROLL_DELAY_MS) || 7_000;

// Общее состояние запуска (нужно и живой карточке, и обработчику остановки)
const results: QuestResult[] = [];
const running = new Set<Quest>();
/** Квесты, успешно принятые (обычные + дубли) — ждут фазы выполнения. */
const toExecute: Quest[] = [];
let found = 0;
let fatal: string | undefined;
let dup: DupSummary | undefined;
let phase: string | undefined = '🔍 Получаю список квестов…';

const live = new LiveReport(() => ({ phase, running: [...running], results, found, startedAt }));

/** Квест принят — ставим в очередь на выполнение (фаза 1 → фаза 2, см. executeAll). */
function queueForExecution(quest: Quest) {
	found++;
	toExecute.push(quest);
	live.bump();
}

/**
 * Фаза 2: выполняет ВСЕ принятые квесты параллельно, только с основного IP GitHub Actions.
 * К этому моменту принятие (и обычных квестов, и дублей через прокси ur.io) уже полностью
 * завершено, поэтому запросы с основного IP и через прокси никогда не идут одновременно.
 */
async function executeAll(): Promise<void> {
	if (client.sessionDead) {
		// Токен реально мёртв — пробовать нечего, не плодим десятки одинаковых ошибок.
		for (const quest of toExecute) results.push({ quest, status: 'failed', durationMs: 0, reason: client.sessionDead });
		return;
	}
	const tasks = toExecute.map((quest) =>
		(async () => {
			running.add(quest);
			live.bump();
			const t0 = Date.now();
			const questTasks = (quest as any).config?.task_config_v2?.tasks ?? {};
			const unsupported = Object.keys(UNSUPPORTED).find((k) => questTasks[k]);
			try {
				await client.questManager!.executeQuest(quest);
				const ok = client.completedQuests.has(quest.id);
				if (ok && (quest as any).isDuplicate) markDone(quest.id);
				results.push({
					quest,
					durationMs: Date.now() - t0,
					status: ok ? 'completed' : unsupported ? 'skipped' : 'failed',
					reason: ok ? undefined : unsupported ? UNSUPPORTED[unsupported] : client.questErrors.get(quest.id) ?? 'Квест не завершён — подробности в логе',
				});
			} catch (e: any) {
				const reason = discordErrorText(e);
				console.error(`[Exec] "${(quest as any).config?.messages?.quest_name ?? quest.id}" упал: ${reason}`);
				results.push({ quest, status: 'failed', durationMs: Date.now() - t0, reason });
			} finally {
				running.delete(quest);
				live.bump();
			}
		})(),
	);
	await Promise.all(tasks);
}

client.once(GatewayDispatchEvents.Ready, async ({ data }) => {
	currentUserId = data.user.id;
	console.log(process.env.GITHUB_ACTIONS === 'true' ? 'Logged in!' : `Logged in as @${data.user.username}`);
	// Справочно для детектора пересечения IP: с какого адреса/страны реально вышел этот запуск.
	fetch('https://api.bringyour.com/my-ip-info', { signal: AbortSignal.timeout(8_000) })
		.then((r) => r.json())
		.then((j: any) => console.log(`[IP] Основной IP запуска: ${j?.info?.ip ?? '?'} (${j?.info?.location?.country_code ?? j?.info?.country ?? '?'})`))
		.catch(() => console.log('[IP] Не удалось определить основной IP (не критично).'));
	await live.start();

	try {
		await client.fetchQuests(false);
		const quests = client.questManager!.filterQuestsValidToDo();
		console.log(`Found ${quests.length} valid quests to do.`);

		// ФАЗА 1а: принимаем ВСЕ обычные квесты (основной IP) ПО ОДНОМУ, с паузой между теми,
		// кого реально приходится записывать (уже принятые квесты сети не дёргают — без паузы).
		// Пачка /enroll почти одновременно — именно то, на чём Discord один раз аннулировал токен.
		phase = `📝 Принимаю обычные квесты (${quests.length})…`;
		live.bump();
		for (let i = 0; i < quests.length; i++) {
			if (client.sessionDead) {
				for (const q of quests.slice(i)) {
					found++;
					results.push({ quest: q, status: 'failed', durationMs: 0, reason: client.sessionDead });
				}
				live.bump();
				break;
			}
			const quest = quests[i];
			const needsNetwork = !quest.isEnrolledQuest();
			if (await client.questManager!.ensureEnrolled(quest)) {
				queueForExecution(quest);
			} else {
				found++;
				results.push({
					quest,
					status: 'failed',
					durationMs: 0,
					reason: client.questErrors.get(quest.id) ?? 'Не удалось записаться',
				});
				live.bump();
			}
			if (needsNetwork && i < quests.length - 1) await sleep(jitter(ENROLL_DELAY_MS));
		}

		// ФАЗА 1б: принимаем дубли из других стран через прокси ur.io. Основной IP в это время
		// запросов к Discord не шлёт — обычные квесты уже приняты, а выполнять начнём только после.
		phase = '🌍 Принимаю дубли из других стран через ur.io…';
		live.bump();
		try {
			dup = await runDuplicates(client, client.lastQuestsResponse!, queueForExecution);
		} catch (e: any) {
			console.error('[Dup] Ошибка:', e?.message ?? e);
			dup = {
				enabled: true, excludedTotal: 0, active: 0, resumed: 0, enrolled: [], skipped: [],
				countries: [], proxiesCreated: 0, note: 'Ошибка модуля дублей: ' + (e?.message ?? e),
			};
		}

		// ФАЗА 2: принятие полностью закончено (прокси больше не используется) — выполняем
		// все принятые квесты параллельно, с основного IP GitHub Actions.
		phase = `🚀 Выполняю ${toExecute.length} квестов…`;
		live.bump();
		await executeAll();
	} catch (e: any) {
		fatal = e?.message ?? String(e);
		console.error('Failed to process quests:', fatal);
	} finally {
		await cleanupAllProxies();
		saveState();
	}

	await live.finish({ results, found, startedAt, userId: currentUserId, fatal, dup });
	console.log('All quests processed. Disconnecting...');
	await client.destroy();
});

let stopping = false;
const shutdown = async (signal: string) => {
	if (stopping) return;
	stopping = true;
	console.warn(`Received ${signal} — удаляю прокси ur.io, сохраняю состояние и отправляю отчёт...`);
	await cleanupAllProxies().catch(() => {});
	saveState();
	await Promise.race([
		live.finish({
			results, found, startedAt, userId: currentUserId, dup,
			fatal: fatal ?? `Запуск прерван (${signal}) — отмена или таймаут GitHub Actions`,
		}),
		new Promise((r) => setTimeout(r, 8_000)),
	]).catch(() => {});
	process.exit(130);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (e: any) => console.error('[Error:] Unhandled Rejection', e?.message ?? ''));
process.on('uncaughtException', (error) => console.error('Uncaught Exception:', error.message));

client.connect();
