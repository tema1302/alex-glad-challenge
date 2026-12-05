// Стабильные id углов подачи поста. Хранятся в расписании/разовых постах и
// маппятся на порядок TOPIC_VARIANTS в topicWriter. Метка для UI — отдельно,
// чтобы переименование текста не ломало сохранённые настройки.

export const TOPIC_ANGLE_IDS = ['human', 'short', 'reflection'] as const;

export type TopicAngleId = (typeof TOPIC_ANGLE_IDS)[number];

export function isTopicAngleId(value: string): value is TopicAngleId {
  return (TOPIC_ANGLE_IDS as readonly string[]).includes(value);
}

/**
 * undefined — сохранить прежнее значение слота (PUT старого клиента);
 * null/''/'auto' — автоматический угол (текущее поведение);
 * неизвестный id — RangeError, чтобы не публиковать не тот угол молча.
 */
export function normalizeTopicAngle(
  value: string | null | undefined,
): TopicAngleId | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed === '' || trimmed === 'auto') return null;
  if (!isTopicAngleId(trimmed)) throw new RangeError(`invalid angle: ${trimmed}`);
  return trimmed;
}
