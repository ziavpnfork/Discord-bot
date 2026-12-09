import { GatewayDispatchEvents } from 'discord-api-types/v10';
import { ClientQuest } from './src/client';
import { LiveReport, type QuestResult } from './src/report';
import type { Quest } from './src/quest';
import { runDuplicates, type DupSummary } from './src/duplicates';
import { markDone, saveState } from './src/state';
import { cleanupAllProxies } from './src/urProxy';

const startedAt = Date.now();
let currentUserId: string | null = null;

const client = new ClientQuest(process.env.TOKEN!);

const UNSUPPORTED: Record<string, string> = {
	STREAM_ON_DESKTOP: 'Стримы не поддерживаются в Node — выполни в приложении Discord',
};

// Общее состояние запуска (нужно и живой карточке, и обработчику остановки)
const results: QuestResult[] = [];
const running = new Set<Quest>();
const tasks: Promise<void>[] = [];
let found = 0;
let fatal: string | undefined;
let dup: DupSummary | undefined;
let phase: string | undefined = '🔍 Получаю список квестов…';

const live = new LiveReport(() => ({ phase, running: [...running], results, found, startedAt }));

/** Запускает выполнение квеста параллельно со всеми остальными. */
function runQuest(quest: Quest) {
	found++;
	running.add(quest);
	live.bump();
	tasks.push(
		(async () => {
			const t0 = Date.now();
			const questTasks = (quest as any).config?.task_config_v2?.tasks ?? {};
			const unsupported = Object.keys(UNSUPPORTED).find((k) => questTasks[k]);
			try {
				await client.questManager!.doingQuest(quest);
				const ok = client.completedQuests.has(quest.id);
				if (ok && (quest as any).isDuplicate) markDone(quest.id);
				results.push({
					quest,
					durationMs: Date.now() - t0,
					status: ok ? 'completed' : unsupported ? 'skipped' : 'failed',
					reason: ok ? undefined : unsupported ? UNSUPPORTED[unsupported] : client.questErrors.get(quest.id) ?? 'Квест не завершён — подробности в логе',
				});
			} catch (e: any) {
				results.push({ quest, status: 'failed', durationMs: Date.now() - t0, reason: e?.message ?? String(e) });
			} finally {
				running.delete(quest);
				live.bump();
			}
		})(),
	);
}

client.once(GatewayDispatchEvents.Ready, async ({ data }) => {
	currentUserId = data.user.id;
	console.log(process.env.GITHUB_ACTIONS === 'true' ? 'Logged in!' : `Logged in as @${data.user.username}`);
	await live.start();

	try {
		await client.fetchQuests(false);
		const quests = client.questManager!.filterQuestsValidToDo();
		console.log(`Found ${quests.length} valid quests to do.`);
		quests.forEach(runQuest);

		// Дубли из других стран: принимаются через ur.io, выполняются сразу после принятия
		phase = '🌍 Принимаю дубли из других стран через ur.io…';
		live.bump();
		try {
			dup = await runDuplicates(client, client.lastQuestsResponse!, runQuest);
		} catch (e: any) {
			console.error('[Dup] Ошибка:', e?.message ?? e);
			dup = {
				enabled: true, excludedTotal: 0, active: 0, resumed: 0, enrolled: [], skipped: [],
				countries: [], proxiesCreated: 0, note: 'Ошибка модуля дублей: ' + (e?.message ?? e),
			};
		}
		phase = dup?.enrolled.length ? `🌍 Принято дублей: ${dup.enrolled.length}` : undefined;
		live.bump();

		await Promise.all(tasks);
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
