/** Текущий прогресс квестов для живого отчёта в вебхуке. */
const progress = new Map<string, { done: number; target: number }>();

const TASK_ORDER = [
	'WATCH_VIDEO',
	'PLAY_ON_DESKTOP',
	'PLAY_ON_XBOX',
	'PLAY_ON_PLAYSTATION',
	'STREAM_ON_DESKTOP',
	'PLAY_ACTIVITY',
	'WATCH_VIDEO_ON_MOBILE',
	'ACHIEVEMENT_IN_ACTIVITY',
];

export function setQuestProgress(questId: string, done: number, target: number) {
	progress.set(questId, { done, target });
}

/** Прогресс квеста: из видео-цикла или из user_status (heartbeat-квесты). */
export function getQuestProgress(quest: any): { done: number; target: number; key?: string } | null {
	const tasks = quest?.config?.task_config_v2?.tasks ?? {};
	const key = TASK_ORDER.find((k) => tasks[k]) ?? Object.keys(tasks)[0];
	const saved = progress.get(quest?.id);
	if (saved) return { ...saved, key };
	if (!key) return null;
	const target = Number(tasks[key]?.target) || 0;
	const done = Number(quest?.userStatus?.progress?.[key]?.value) || 0;
	return target ? { done, target, key } : null;
}
