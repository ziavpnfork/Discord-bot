import { GatewayDispatchEvents } from 'discord-api-types/v10';
import { ClientQuest } from './src/client';
import { sendReport, type QuestResult } from './src/report';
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

client.once(GatewayDispatchEvents.Ready, async ({ data }) => {
	currentUserId = data.user.id;
	console.log(process.env.GITHUB_ACTIONS === 'true' ? 'Logged in!' : `Logged in as @${data.user.username}`);

	const results: QuestResult[] = [];
	const running: Promise<void>[] = [];
	let found = 0;
	let fatal: string | undefined;
	let dup: DupSummary | undefined;

	/** Запускает выполнение квеста параллельно со всеми остальными. */
	const runQuest = (quest: Quest) => {
		found++;
		running.push(
			(async () => {
				const t0 = Date.now();
				const tasks = (quest as any).config?.task_config_v2?.tasks ?? {};
				const unsupported = Object.keys(UNSUPPORTED).find((k) => tasks[k]);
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
				}
			})(),
		);
	};

	try {
		await client.fetchQuests(false);
		const quests = client.questManager!.filterQuestsValidToDo();
		console.log(`Found ${quests.length} valid quests to do.`);
		quests.forEach(runQuest);

		// Дубли из других стран: принимаются через ur.io, выполняются сразу после принятия
		try {
			dup = await runDuplicates(client, client.lastQuestsResponse!, runQuest);
		} catch (e: any) {
			console.error('[Dup] Ошибка:', e?.message ?? e);
			dup = {
				enabled: true, excludedTotal: 0, active: 0, resumed: 0, enrolled: [], skipped: [],
				countries: [], proxiesCreated: 0, note: 'Ошибка модуля дублей: ' + (e?.message ?? e),
			};
		}

		await Promise.all(running);
	} catch (e: any) {
		fatal = e?.message ?? String(e);
		console.error('Failed to process quests:', fatal);
	} finally {
		await cleanupAllProxies();
		saveState();
	}

	await sendReport({ results, found, startedAt, userId: currentUserId, fatal, dup });
	console.log('All quests processed. Disconnecting...');
	await client.destroy();
});

const shutdown = async (signal: string) => {
	console.warn(`Received ${signal} — удаляю прокси ur.io и сохраняю состояние...`);
	await cleanupAllProxies().catch(() => {});
	saveState();
	process.exit(130);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (e: any) => console.error('[Error:] Unhandled Rejection', e?.message ?? ''));
process.on('uncaughtException', (error) => console.error('Uncaught Exception:', error.message));

client.connect();
