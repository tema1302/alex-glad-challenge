// Unit: operator-service (plan-01 §5/§8) — limiter sliding-window, state machine,
// confirm hash-recheck/single-use, K3-порядок run_now, canary-раннер, audit redaction,
// окно сессии 12. Границы замоканы (db/store/session/llm/env/баррель); tool-loop,
// parseCall, clean, schedulePayloadHash — настоящие core. Scripted fake LLM.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { schedulePayloadHash, type BlogScheduleRow } from '@challenge/core/blogSchedule';
import { ChurchCalendarError } from '@challenge/core/churchCalendar';
import {
  OPERATOR_SYSTEM,
  OperatorError,
  handleOperatorGet,
  handleOperatorPost,
  operatorRateLimit,
  resetOperatorRateLimit,
} from '../../lib/server/operator-service';

const mocks = vi.hoisted(() => ({
  getBlogBySlug: vi.fn(),
  getBlog: vi.fn(),
  listBlogs: vi.fn(),
  recentPosts: vi.fn(),
  list: vi.fn(),
  getSchedule: vi.fn(),
  createSchedule: vi.fn(),
  updateSchedule: vi.fn(),
  deleteSchedule: vi.fn(),
  updateScheduleIfUnchanged: vi.fn(),
  insertOperatorAction: vi.fn(),
  getOperatorActionByToken: vi.fn(),
  getPendingOperatorAction: vi.fn(),
  resolveOperatorAction: vi.fn(),
  updateOperatorActionResult: vi.fn(),
  sessions: new Map<
    string,
    {
      id: string;
      strategy: string;
      system: string;
      windowSize: number;
      memoryEnabled: boolean;
      messages: Array<{ role: string; content: string; ts: string }>;
      working: Map<string, string>;
      createdAt: string;
      updatedAt: string;
    }
  >(),
  sessionCounter: 0,
  actions: [] as Array<Record<string, unknown>>,
  actionCounter: 0,
  chatWithUsage: vi.fn(),
  pickLlmClient: vi.fn(),
  pickTaskLlmClient: vi.fn(),
  getKeysStatus: vi.fn(),
  getModelAllowlist: vi.fn(),
  getRule: vi.fn(),
  createBlogScheduleRunner: vi.fn(),
  runNow: vi.fn(),
  assembleSchedulePrompt: vi.fn(),
  loadChurchCalendar: vi.fn(),
}));

vi.mock('../../lib/server/db', () => ({
  getBlogDb: () => ({
    getBlogBySlug: mocks.getBlogBySlug,
    getBlog: mocks.getBlog,
    listBlogs: mocks.listBlogs,
    recentPosts: mocks.recentPosts,
  }),
  withDb: (fn: () => unknown) => fn(),
}));

vi.mock('../../lib/server/blog-schedule-service', () => ({
  getBlogScheduleStore: () => ({
    list: mocks.list,
    getSchedule: mocks.getSchedule,
    createSchedule: mocks.createSchedule,
    updateSchedule: mocks.updateSchedule,
    deleteSchedule: mocks.deleteSchedule,
    updateScheduleIfUnchanged: mocks.updateScheduleIfUnchanged,
    insertOperatorAction: mocks.insertOperatorAction,
    getOperatorActionByToken: mocks.getOperatorActionByToken,
    getPendingOperatorAction: mocks.getPendingOperatorAction,
    resolveOperatorAction: mocks.resolveOperatorAction,
    updateOperatorActionResult: mocks.updateOperatorActionResult,
  }),
  getBlogScheduleRunner: () => ({ runNow: mocks.runNow }),
}));

vi.mock('../../lib/server/web-session-store', () => ({
  getWebSessionStore: () => ({
    createSession: (opts: {
      idPrefix?: string;
      strategy?: string;
      system?: string;
      windowSize?: number;
      memoryEnabled?: boolean;
    }) => {
      mocks.sessionCounter += 1;
      const hex = mocks.sessionCounter.toString(16).padStart(8, '0');
      const id = `${opts.idPrefix ?? 's'}-${hex}-0000-4000-8000-000000000000`;
      const now = new Date().toISOString();
      mocks.sessions.set(id, {
        id,
        strategy: opts.strategy ?? 'full',
        system: opts.system ?? '',
        windowSize: opts.windowSize ?? 10,
        memoryEnabled: opts.memoryEnabled ?? false,
        messages: [],
        working: new Map(),
        createdAt: now,
        updatedAt: now,
      });
      return id;
    },
    load: (id: string) => {
      const s = mocks.sessions.get(id);
      if (!s) return null;
      return {
        id: s.id,
        strategy: s.strategy,
        system: s.system,
        activeProfile: null,
        windowSize: s.windowSize,
        memoryEnabled: s.memoryEnabled,
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        messages: [...s.messages],
        working: Object.fromEntries(s.working),
        task: null,
      };
    },
    appendMessage: (id: string, role: string, content: string) => {
      mocks.sessions.get(id)?.messages.push({ role, content, ts: new Date().toISOString() });
    },
    upsertWorking: (id: string, key: string, value: string) => {
      mocks.sessions.get(id)?.working.set(key, value);
    },
    deleteWorking: (id: string, key: string) => mocks.sessions.get(id)?.working.delete(key) ?? false,
    listSessions: (prefix?: string) =>
      [...mocks.sessions.values()]
        .filter((s) => !prefix || s.id.startsWith(prefix))
        .map((s) => ({
          id: s.id,
          strategy: s.strategy,
          system: s.system,
          memoryEnabled: s.memoryEnabled,
          messageCount: s.messages.length,
          createdAt: s.createdAt,
          updatedAt: s.updatedAt,
        })),
  }),
}));

vi.mock('../../lib/server/automation-service', () => ({
  getAutomation: () => ({ getRule: mocks.getRule }),
}));

vi.mock('../../lib/server/llm', () => ({
  pickLlmClient: mocks.pickLlmClient,
  pickTaskLlmClient: mocks.pickTaskLlmClient,
}));

vi.mock('../../lib/server/env', () => ({
  getKeysStatus: mocks.getKeysStatus,
  getModelAllowlist: mocks.getModelAllowlist,
}));

vi.mock('../../lib/server/challenge', async () => {
  const agentLoop = await import('@challenge/core/mcpAgentLoop');
  const sanitize = await import('@challenge/core/sanitize');
  const strategy = await import('@challenge/core/strategy');
  const blogSchedule = await import('@challenge/core/blogSchedule');
  const schedulePrompt = await import('@challenge/core/agents/schedulePrompt');
  const churchCalendar = await import('@challenge/core/churchCalendar');
  return {
    runToolLoop: agentLoop.runToolLoop,
    parseCall: agentLoop.parseCall,
    clean: sanitize.clean,
    SlidingWindow: strategy.SlidingWindow,
    schedulePayloadHash: blogSchedule.schedulePayloadHash,
    autoPublishFromColumn: blogSchedule.autoPublishFromColumn,
    autoPublishToColumn: blogSchedule.autoPublishToColumn,
    AUTO_PUBLISH_INHERIT: blogSchedule.AUTO_PUBLISH_INHERIT,
    DEFAULT_TIMEZONE: blogSchedule.DEFAULT_TIMEZONE,
    ScheduleConflictError: blogSchedule.ScheduleConflictError,
    ScheduleNotFoundError: blogSchedule.ScheduleNotFoundError,
    nextOccurrenceLocalDate: schedulePrompt.nextOccurrenceLocalDate,
    createChurchCalendarLookup: churchCalendar.createChurchCalendarLookup,
    ChurchCalendarError: churchCalendar.ChurchCalendarError,
    loadChurchCalendar: mocks.loadChurchCalendar,
    assembleSchedulePrompt: mocks.assembleSchedulePrompt,
    createBlogScheduleRunner: mocks.createBlogScheduleRunner,
  };
});

const BLOG = { id: 7, slug: 'nevsky-hram', name: 'Невский храм', archived_at: null };

const ROW: BlogScheduleRow = {
  id: 3,
  blog_id: 7,
  day_of_week: 6,
  time_local: '10:00',
  timezone: 'Europe/Moscow',
  topic: 'Субботняя заметка',
  title: 'Субботний пост',
  instructions: 'Пиши дословно.',
  model: null,
  preset_key: null,
  variants: 1,
  enabled: 1,
  auto_publish: 0,
  angle: null,
  created_at: '2026-10-01 10:00:00',
  updated_at: '2026-10-01 10:00:00',
};

let currentRow: BlogScheduleRow | null = null;

function scriptLlm(...responses: string[]): void {
  let i = 0;
  mocks.chatWithUsage.mockImplementation(async () => {
    const content = responses[Math.min(i, responses.length - 1)] ?? '';
    i += 1;
    return { content, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
  });
}

beforeEach(() => {
  resetOperatorRateLimit();
  mocks.sessions.clear();
  mocks.sessionCounter = 0;
  mocks.actions.length = 0;
  mocks.actionCounter = 0;
  currentRow = { ...ROW };

  mocks.getBlogBySlug.mockReset().mockReturnValue(BLOG);
  mocks.getBlog.mockReset().mockReturnValue(BLOG);
  mocks.listBlogs.mockReset().mockReturnValue([BLOG]);
  mocks.recentPosts.mockReset().mockReturnValue([]);
  mocks.list.mockReset().mockImplementation(() => (currentRow ? [currentRow] : []));
  mocks.getSchedule.mockReset().mockImplementation(() => currentRow);
  mocks.createSchedule.mockReset().mockImplementation((_blogId: number, input: Record<string, unknown>) => ({
    ...ROW,
    id: 10,
    preset_key: null,
    title: (input['title'] as string | undefined) ?? '',
    instructions: (input['instructions'] as string | undefined) ?? '',
  }));
  mocks.updateSchedule.mockReset().mockImplementation((_blogId: number, _id: number, patch: Record<string, unknown>) => {
    if (!currentRow) return null;
    currentRow = {
      ...currentRow,
      instructions:
        patch['instructions'] !== undefined ? ((patch['instructions'] as string | null) ?? '') : currentRow.instructions,
      enabled: patch['enabled'] !== undefined ? (patch['enabled'] ? 1 : 0) : currentRow.enabled,
    };
    return currentRow;
  });
  mocks.deleteSchedule.mockReset().mockImplementation(() => {
    if (!currentRow) return false;
    currentRow = null;
    return true;
  });
  mocks.updateScheduleIfUnchanged.mockReset().mockImplementation(
    (_blogId: number, _id: number, patch: Record<string, unknown>, expected: { updatedAt: string; payloadHash: string }) => {
      if (!currentRow) return { changed: false, row: null };
      if (
        currentRow.updated_at !== expected.updatedAt ||
        schedulePayloadHash(currentRow) !== expected.payloadHash
      ) {
        return { changed: false, row: currentRow };
      }
      currentRow = {
        ...currentRow,
        enabled: patch['enabled'] !== undefined ? (patch['enabled'] ? 1 : 0) : currentRow.enabled,
      };
      return { changed: true, row: currentRow };
    },
  );

  mocks.insertOperatorAction.mockReset().mockImplementation((a: Record<string, unknown>) => {
    mocks.actionCounter += 1;
    mocks.actions.push({
      id: mocks.actionCounter,
      session_id: a['sessionId'],
      tool: a['tool'],
      args_redacted: a['argsRedacted'] ?? '',
      args_hash: a['argsHash'] ?? '',
      payload_hash: a['payloadHash'] ?? null,
      status: a['status'],
      result: a['result'] ?? '',
      confirm_token: a['confirmToken'] ?? null,
      expires_at: a['expiresAt'] ?? null,
      created_at: a['createdAt'],
      confirmed_at: null,
    });
    return mocks.actionCounter;
  });
  mocks.getOperatorActionByToken.mockReset().mockImplementation(
    (token: string) => mocks.actions.find((a) => a['confirm_token'] === token) ?? null,
  );
  mocks.getPendingOperatorAction.mockReset().mockImplementation(
    (sid: string) =>
      [...mocks.actions].reverse().find((a) => a['session_id'] === sid && a['status'] === 'pending') ?? null,
  );
  mocks.resolveOperatorAction.mockReset().mockImplementation(
    (token: string, status: string, result: string, now: Date) => {
      const a = mocks.actions.find((x) => x['confirm_token'] === token && x['status'] === 'pending');
      if (!a) return false;
      a['status'] = status;
      a['result'] = result;
      a['confirmed_at'] = now.toISOString();
      return true;
    },
  );
  mocks.updateOperatorActionResult.mockReset().mockImplementation((id: number, result: string) => {
    const a = mocks.actions.find((x) => x['id'] === id);
    if (a) a['result'] = result;
  });

  mocks.pickLlmClient.mockReset().mockReturnValue({ chatWithUsage: mocks.chatWithUsage });
  mocks.pickTaskLlmClient.mockReset().mockReturnValue({});
  mocks.chatWithUsage.mockReset();
  scriptLlm('Финал');
  mocks.getKeysStatus.mockReset().mockReturnValue({
    cloud: { configured: true },
    local: { configured: false },
    embed: { configured: false },
    mtproto: { configured: false },
    botApi: { configured: false, channelLabel: null },
    activeModel: 'test-model',
    activeProvider: 'Test',
  });
  mocks.getModelAllowlist.mockReset().mockReturnValue(['cloud:deepseek-chat']);
  mocks.getRule.mockReset().mockReturnValue({
    blog_id: 7,
    enabled: 0,
    interval_minutes: 360,
    auto_publish: 1,
    last_run_at: null,
    next_run_at: null,
    created_at: '',
    updated_at: '',
  });
  mocks.createBlogScheduleRunner.mockReset().mockReturnValue({ runNow: mocks.runNow });
  mocks.runNow.mockReset().mockResolvedValue({
    scheduleId: 3,
    blogId: 7,
    slotKey: 'manual:3:1',
    status: 'success',
    postId: 55,
    message: 'Создано вариантов: 1 (черновики)',
  });
  mocks.assembleSchedulePrompt.mockReset().mockReturnValue({
    system: 'SYS',
    user: 'USER',
    renderMode: 'verbatim',
    channel: 'Невский храм',
    topic: 'T',
    blessing: null,
    calendarStatus: 'pending',
    instructionsHash: 'abcd1234',
  });
  mocks.loadChurchCalendar.mockReset().mockImplementation(() => {
    throw new ChurchCalendarError('Данные не утверждены (issue #353)', 'pending');
  });
});

async function deletePending(): Promise<{ sessionId: string; token: string }> {
  scriptLlm('CALL: schedule_delete {"slug":"nevsky-hram","id":3}', 'Подтвердите удаление');
  const res = await handleOperatorPost({ text: 'удали задачу 3' });
  return { sessionId: res.sessionId, token: res.pending?.token ?? '' };
}

describe('operatorRateLimit — sliding-window 10/мин (§5.7)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('10 запросов ok, 11-й blocked c retryAfterSec=60', () => {
    for (let i = 0; i < 10; i++) expect(operatorRateLimit('k').ok).toBe(true);
    const r = operatorRateLimit('k');
    expect(r.ok).toBe(false);
    expect(r.retryAfterSec).toBe(60);
  });

  it('окно скользит: через 61с снова ok', () => {
    for (let i = 0; i < 10; i++) operatorRateLimit('k');
    vi.advanceTimersByTime(61_000);
    expect(operatorRateLimit('k').ok).toBe(true);
  });

  it('retryAfter уменьшается со временем', () => {
    for (let i = 0; i < 10; i++) operatorRateLimit('k');
    vi.advanceTimersByTime(30_000);
    const r = operatorRateLimit('k');
    expect(r.ok).toBe(false);
    expect(r.retryAfterSec).toBe(30);
  });

  it('изоляция ключей', () => {
    for (let i = 0; i < 10; i++) operatorRateLimit('a');
    expect(operatorRateLimit('a').ok).toBe(false);
    expect(operatorRateLimit('b').ok).toBe(true);
  });
});

describe('handleOperatorPost — правила и сессии', () => {
  it('без text/confirmToken/cancel → OperatorError 400', async () => {
    await expect(handleOperatorPost({})).rejects.toBeInstanceOf(OperatorError);
    await expect(handleOperatorPost({})).rejects.toMatchObject({ status: 400 });
  });

  it('cancel/confirmToken без sessionId → 400', async () => {
    await expect(handleOperatorPost({ cancel: true })).rejects.toMatchObject({ status: 400 });
    await expect(handleOperatorPost({ confirmToken: 'a'.repeat(64) })).rejects.toMatchObject({ status: 400 });
  });

  it('неизвестная сессия → 404', async () => {
    await expect(
      handleOperatorPost({ sessionId: 'o-ffffffff-0000-4000-8000-000000000000', text: 'x' }),
    ).rejects.toMatchObject({ status: 404 });
  });

  it('сессия o-: sliding, windowSize 12, memory off, system OPERATOR_SYSTEM', async () => {
    scriptLlm('Ответ');
    const res = await handleOperatorPost({ text: 'привет' });
    expect(res.sessionId).toMatch(/^o-[0-9a-f-]{36}$/);
    const s = mocks.sessions.get(res.sessionId);
    expect(s?.strategy).toBe('sliding');
    expect(s?.windowSize).toBe(12);
    expect(s?.memoryEnabled).toBe(false);
    expect(s?.system).toBe(OPERATOR_SYSTEM);
  });

  it('окно сессии 12: в LLM уходит system + последние 12 + вопрос', async () => {
    scriptLlm('Ответ');
    const first = await handleOperatorPost({ text: 'старт' });
    const s = mocks.sessions.get(first.sessionId);
    for (let i = 0; i < 14; i++) {
      s?.messages.push({ role: i % 2 === 0 ? 'user' : 'assistant', content: `реплика ${i}`, ts: '' });
    }
    mocks.chatWithUsage.mockClear();
    scriptLlm('Ответ');
    await handleOperatorPost({ sessionId: first.sessionId, text: 'новый вопрос' });
    const messages = mocks.chatWithUsage.mock.calls[0][0] as Array<{ role: string; content: string }>;
    expect(messages).toHaveLength(14); // system + 12 окно + вопрос
    expect(messages[0].role).toBe('system');
    expect(messages[0].content).toContain(OPERATOR_SYSTEM);
    expect(messages[0].content).toContain('schedule_preview');
    expect(messages[1].content).toBe('реплика 2');
    expect(messages[13].content).toBe('новый вопрос');
  });

  it('LLM-провайдер упал → OperatorError 502', async () => {
    mocks.chatWithUsage.mockRejectedValue(new Error('LLM API error 503'));
    await expect(handleOperatorPost({ text: 'привет' })).rejects.toMatchObject({ status: 502 });
  });

  it('callTool не бросает: ошибка store → error-действие, HTTP-уровень 200', async () => {
    mocks.createSchedule.mockImplementation(() => {
      throw new Error('duplicate schedule slot: 6:10:00');
    });
    scriptLlm(
      'CALL: schedule_create {"slug":"nevsky-hram","title":"X","instructions":"i","dayOfWeek":6,"timeLocal":"10:00"}',
      'Не вышло',
    );
    const res = await handleOperatorPost({ text: 'создай' });
    expect(res.answer).toBe('Не вышло');
    expect(res.actions).toEqual([{ tool: 'schedule_create', status: 'error', result: 'duplicate schedule slot: 6:10:00' }]);
  });
});

describe('state machine (§5.2)', () => {
  it('create без instructions → KV awaiting_instructions; инструкции → idle', async () => {
    scriptLlm(
      'CALL: schedule_create {"slug":"nevsky-hram","title":"X","dayOfWeek":6,"timeLocal":"10:00"}',
      'Пришлите инструкции',
    );
    const first = await handleOperatorPost({ text: 'создай' });
    const kv = mocks.sessions.get(first.sessionId)?.working;
    expect(kv?.get('op_state')).toBe('awaiting_instructions');
    const pendingArgs = JSON.parse(kv?.get('op_pending_args') ?? '{}') as { tool: string };
    expect(pendingArgs.tool).toBe('schedule_create');
    expect(kv?.has('op_pending_action_id')).toBe(false);

    const second = await handleOperatorPost({ sessionId: first.sessionId, text: '  текст\x07  ' });
    expect(second.state).toBe('idle');
    expect(mocks.createSchedule).toHaveBeenCalledWith(7, expect.objectContaining({ instructions: 'текст' }));
    expect(kv?.get('op_state')).toBe('idle');
    expect(kv?.has('op_pending_args')).toBe(false);
  });

  it('«без инструкций» → пустая строка', async () => {
    scriptLlm(
      'CALL: schedule_create {"slug":"nevsky-hram","title":"X","dayOfWeek":6,"timeLocal":"10:00"}',
      'Пришлите инструкции',
    );
    const first = await handleOperatorPost({ text: 'создай' });
    await handleOperatorPost({ sessionId: first.sessionId, text: 'без инструкций' });
    expect(mocks.createSchedule).toHaveBeenCalledWith(7, expect.objectContaining({ instructions: '' }));
  });

  it('update title-only БЕЗ флага → сразу idle, instructions не затронуты (уточнение W2)', async () => {
    scriptLlm('CALL: schedule_update {"slug":"nevsky-hram","id":3,"patch":{"title":"Новый"}}', 'Обновил');
    const res = await handleOperatorPost({ text: 'переименуй' });
    expect(res.state).toBe('idle');
    expect(mocks.updateSchedule).toHaveBeenCalledWith(7, 3, { title: 'Новый' });
    expect(currentRow?.instructions).toBe(ROW.instructions);
    expect(mocks.sessions.get(res.sessionId)?.working.get('op_state')).toBe('idle');
  });

  it('update awaitInstructions=true → KV awaiting_instructions → инструкции → исполнение', async () => {
    scriptLlm(
      'CALL: schedule_update {"slug":"nevsky-hram","id":3,"patch":{"title":"Новый"},"awaitInstructions":true}',
      'Пришлите инструкции',
    );
    const first = await handleOperatorPost({ text: 'смени инструкции' });
    expect(first.state).toBe('awaiting_instructions');
    const kv = mocks.sessions.get(first.sessionId)?.working;
    const pendingArgs = JSON.parse(kv?.get('op_pending_args') ?? '{}') as {
      tool: string;
      args: { awaitInstructions?: boolean };
    };
    expect(pendingArgs.tool).toBe('schedule_update');
    expect(pendingArgs.args.awaitInstructions).toBe(true);
    const second = await handleOperatorPost({ sessionId: first.sessionId, text: 'новый текст инструкций' });
    expect(second.state).toBe('idle');
    expect(mocks.updateSchedule).toHaveBeenCalledWith(7, 3, {
      title: 'Новый',
      instructions: 'новый текст инструкций',
    });
  });

  it('destructive → KV awaiting_confirmation + op_pending_action_id; confirm → idle', async () => {
    const { sessionId, token } = await deletePending();
    const kv = mocks.sessions.get(sessionId)?.working;
    expect(kv?.get('op_state')).toBe('awaiting_confirmation');
    expect(Number(kv?.get('op_pending_action_id'))).toBeGreaterThan(0);
    const res = await handleOperatorPost({ sessionId, confirmToken: token });
    expect(res.state).toBe('idle');
    expect(kv?.get('op_state')).toBe('idle');
    expect(kv?.has('op_pending_args')).toBe(false);
    expect(kv?.has('op_pending_action_id')).toBe(false);
  });

  it('новый text в awaiting_confirmation отменяет pending (audit cancelled)', async () => {
    const { sessionId, token } = await deletePending();
    scriptLlm('Финал');
    const res = await handleOperatorPost({ sessionId, text: 'другой запрос' });
    expect(res.state).toBe('idle');
    expect(mocks.resolveOperatorAction).toHaveBeenCalledWith(token, 'cancelled', 'отменено новым запросом', expect.any(Date));
    expect(mocks.deleteSchedule).not.toHaveBeenCalled();
  });

  it('cancel в awaiting_instructions → idle без мутаций', async () => {
    scriptLlm(
      'CALL: schedule_create {"slug":"nevsky-hram","title":"X","dayOfWeek":6,"timeLocal":"10:00"}',
      'Пришлите инструкции',
    );
    const first = await handleOperatorPost({ text: 'создай' });
    const res = await handleOperatorPost({ sessionId: first.sessionId, cancel: true });
    expect(res.state).toBe('idle');
    expect(mocks.createSchedule).not.toHaveBeenCalled();
  });
});

describe('confirm: hash-recheck и single-use (§5.3)', () => {
  it('hash-mismatch → 409 без выполнения, аудит cancelled', async () => {
    const { sessionId, token } = await deletePending();
    currentRow = { ...ROW, instructions: 'другие инструкции' };
    await expect(handleOperatorPost({ sessionId, confirmToken: token })).rejects.toMatchObject({ status: 409 });
    expect(mocks.deleteSchedule).not.toHaveBeenCalled();
    const action = mocks.actions.find((a) => a['confirm_token'] === token);
    expect(action?.['status']).toBe('cancelled');
  });

  it('single-use: повторный confirm → 409, мутация один раз', async () => {
    const { sessionId, token } = await deletePending();
    await handleOperatorPost({ sessionId, confirmToken: token });
    await expect(handleOperatorPost({ sessionId, confirmToken: token })).rejects.toMatchObject({ status: 409 });
    expect(mocks.deleteSchedule).toHaveBeenCalledTimes(1);
  });

  it('expired → 409, 0 мутаций', async () => {
    const { sessionId, token } = await deletePending();
    const action = mocks.actions.find((a) => a['confirm_token'] === token);
    action!['expires_at'] = new Date(Date.now() - 1).toISOString();
    await expect(handleOperatorPost({ sessionId, confirmToken: token })).rejects.toMatchObject({ status: 409 });
    expect(mocks.deleteSchedule).not.toHaveBeenCalled();
  });

  it('условный UPDATE changed=false → 409 stale (set_enabled)', async () => {
    scriptLlm('CALL: schedule_set_enabled {"slug":"nevsky-hram","id":3,"enabled":false}', 'Подтвердите');
    const first = await handleOperatorPost({ text: 'выключи' });
    const token = first.pending?.token ?? '';
    mocks.updateScheduleIfUnchanged.mockReturnValue({ changed: false, row: currentRow });
    await expect(
      handleOperatorPost({ sessionId: first.sessionId, confirmToken: token }),
    ).rejects.toMatchObject({ status: 409 });
  });
});

describe('run_now K3: синхронный переход ДО генерации, итог ПОСЛЕ', () => {
  it('порядок: resolve(done) → runNow → updateOperatorActionResult; canary-конфиг', async () => {
    scriptLlm('CALL: schedule_run_now {"slug":"nevsky-hram","id":3}', 'Подтвердите запуск');
    const first = await handleOperatorPost({ text: 'запусти' });
    const token = first.pending?.token ?? '';
    const res = await handleOperatorPost({ sessionId: first.sessionId, confirmToken: token });
    expect(res.actions[0]).toMatchObject({ tool: 'schedule_run_now', status: 'done' });

    const resolveOrder = mocks.resolveOperatorAction.mock.invocationCallOrder[0];
    const runNowOrder = mocks.runNow.mock.invocationCallOrder[0];
    const updateOrder = mocks.updateOperatorActionResult.mock.invocationCallOrder[0];
    expect(resolveOrder).toBeLessThan(runNowOrder);
    expect(runNowOrder).toBeLessThan(updateOrder);
    expect(mocks.updateOperatorActionResult).toHaveBeenCalledWith(
      expect.any(Number),
      'draft run postId=55 status=success',
    );

    const opts = mocks.createBlogScheduleRunner.mock.calls[0][0] as {
      getRule: (id: number) => { auto_publish: number };
      publish: (content: string, blog: unknown, postId: number) => Promise<unknown>;
    };
    expect(opts.getRule(7).auto_publish).toBe(0);
    await expect(opts.publish('текст', BLOG, 1)).rejects.toThrow(/canary/);
  });
});

describe('audit redaction (§5.4)', () => {
  it('update: instructions только len+sha256 в args_redacted; args_hash — полный payload', async () => {
    scriptLlm(
      'CALL: schedule_update {"slug":"nevsky-hram","id":3,"patch":{"instructions":"секретные инструкции"}}',
      'Обновил',
    );
    await handleOperatorPost({ text: 'обнови инструкции' });
    expect(mocks.insertOperatorAction).toHaveBeenCalledTimes(1);
    const audit = mocks.insertOperatorAction.mock.calls[0][0] as Record<string, unknown>;
    const redacted = JSON.parse(audit['argsRedacted'] as string) as { patch: Record<string, unknown> };
    expect(JSON.stringify(redacted)).not.toContain('секретные инструкции');
    expect(redacted.patch['instructions']).toEqual({
      instructionsLen: 'секретные инструкции'.length,
      instructionsSha256: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(audit['argsHash']).toMatch(/^[0-9a-f]{64}$/);
    expect(audit['status']).toBe('done');
    expect(audit['confirmToken']).toBeNull();
  });

  it('read-инструменты не аудируются', async () => {
    scriptLlm('CALL: blogs_list {}', 'Блоги');
    await handleOperatorPost({ text: 'покажи блоги' });
    expect(mocks.insertOperatorAction).not.toHaveBeenCalled();
  });
});

describe('SEC-1: create autoPublish=true через confirm', () => {
  const CREATE_AP =
    'CALL: schedule_create {"slug":"nevsky-hram","title":"X","instructions":"i","dayOfWeek":6,"timeLocal":"10:00","autoPublish":true}';

  it('pending: payload_hash NULL, diff after.autoPublish=true; confirm → createSchedule; single-use', async () => {
    scriptLlm(CREATE_AP, 'Подтвердите');
    const first = await handleOperatorPost({ text: 'создай с автопубликацией' });
    expect(first.state).toBe('awaiting_confirmation');
    expect(first.pending?.diff.before).toBeNull();
    expect(first.pending?.diff.after?.autoPublish).toBe(true);
    expect(mocks.createSchedule).not.toHaveBeenCalled();
    const audit = mocks.insertOperatorAction.mock.calls[0][0] as Record<string, unknown>;
    expect(audit['payloadHash']).toBeNull();
    expect(audit['status']).toBe('pending');

    const token = first.pending?.token ?? '';
    const res = await handleOperatorPost({ sessionId: first.sessionId, confirmToken: token });
    expect(res.actions[0]).toMatchObject({ tool: 'schedule_create', status: 'done', result: 'created id=10' });
    expect(mocks.createSchedule).toHaveBeenCalledWith(7, expect.objectContaining({ autoPublish: true }));
    await expect(handleOperatorPost({ sessionId: first.sessionId, confirmToken: token })).rejects.toMatchObject({
      status: 409,
    });
    expect(mocks.createSchedule).toHaveBeenCalledTimes(1);
  });

  it('autoPublish=null при правиле блога=1 → без confirm, аудит done без токена', async () => {
    scriptLlm(
      'CALL: schedule_create {"slug":"nevsky-hram","title":"X","instructions":"i","dayOfWeek":6,"timeLocal":"10:00","autoPublish":null}',
      'Создал',
    );
    const res = await handleOperatorPost({ text: 'создай' });
    expect(res.state).toBe('idle');
    expect(mocks.createSchedule).toHaveBeenCalledWith(7, expect.objectContaining({ autoPublish: null }));
    expect(mocks.insertOperatorAction).toHaveBeenCalledTimes(1);
    const audit = mocks.insertOperatorAction.mock.calls[0][0] as Record<string, unknown>;
    expect(audit['status']).toBe('done');
    expect(audit['confirmToken']).toBeNull();
  });

  it('autoPublish=false → без confirm', async () => {
    scriptLlm(
      'CALL: schedule_create {"slug":"nevsky-hram","title":"X","instructions":"i","dayOfWeek":6,"timeLocal":"10:00","autoPublish":false}',
      'Создал',
    );
    const res = await handleOperatorPost({ text: 'создай' });
    expect(res.state).toBe('idle');
    expect(mocks.createSchedule).toHaveBeenCalledWith(7, expect.objectContaining({ autoPublish: false }));
  });
});

describe('handleOperatorGet', () => {
  it('без sessionId → только o-сессии', async () => {
    scriptLlm('Ответ');
    const res = await handleOperatorPost({ text: 'привет' });
    const list = await handleOperatorGet();
    expect(list).toMatchObject({ ok: true });
    if ('sessions' in list) {
      expect(list.sessions.map((s) => s.id)).toEqual([res.sessionId]);
    }
  });

  it('с sessionId → messages user/assistant, state, pending с токеном', async () => {
    const { sessionId, token } = await deletePending();
    const res = await handleOperatorGet(sessionId);
    if (!('messages' in res)) throw new Error('ожидался session-ответ');
    expect(res.state).toBe('awaiting_confirmation');
    expect(res.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(res.pending?.token).toBe(token);
    expect(res.pending?.diff.before?.id).toBe(3);
    expect(res.pending?.diff.after).toBeNull();
  });

  it('неизвестная сессия → 404', async () => {
    await expect(handleOperatorGet('o-ffffffff-0000-4000-8000-000000000000')).rejects.toMatchObject({ status: 404 });
  });
});
