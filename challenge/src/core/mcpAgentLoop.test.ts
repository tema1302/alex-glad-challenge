// Тесты agent-loop (plan-01 §5.6/D9): создаются ДО рефакторинга runToolLoop.
// Фиксируют ТЕКУЩЕЕ поведение parseCall/runAgentLoop: текстовый протокол CALL/RESULT,
// неизвестный tool → error-RESULT, cap-hit → сырой lastResponse, проброс ошибок
// callTool, порядок history и stdout CLI-потребителей. Fake client + fake callTool,
// без сети (паттерн DI blogScheduleRun.test.ts).

import test from 'node:test';
import assert from 'node:assert/strict';

import { LlmClient } from './client.js';
import { McpHttpClient } from './mcpHttpClient.js';
import type { McpHttpTool } from './mcpHttpClient.js';
import type { ChatMessage, ChatParams } from './types.js';
import { parseCall, runAgentLoop, runToolLoop } from './mcpAgentLoop.js';

const TOOLS: McpHttpTool[] = [
  { name: 'echo', description: 'Эхо', inputSchema: { type: 'object', properties: { text: { type: 'string' } } } },
  { name: 'sum', description: 'Сумма', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } },
];

interface ChatCall {
  messages: ChatMessage[];
  params: ChatParams;
}

/** Скриптованный клиент: ответы по очереди, последний повторяется (cap-hit). */
function scriptedClient(responses: string[]): { client: LlmClient; calls: ChatCall[] } {
  const client = new LlmClient({ baseUrl: 'http://127.0.0.1:1', apiKey: 'test', defaultModel: 'test' });
  const calls: ChatCall[] = [];
  let i = 0;
  client.chatWithUsage = async (messages, params = {}) => {
    calls.push({ messages: [...messages], params });
    const content = responses[Math.min(i, responses.length - 1)] ?? '';
    i += 1;
    return { content, usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 } };
  };
  return { client, calls };
}

function fakeMcp(
  handler: (name: string, args: Record<string, unknown>) => Promise<string>,
): { mcp: McpHttpClient; calls: Array<{ name: string; args: Record<string, unknown> }> } {
  const mcp = new McpHttpClient('http://127.0.0.1:1');
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  mcp.callTool = async (name, args = {}) => {
    calls.push({ name, args });
    return handler(name, args);
  };
  return { mcp, calls };
}

function captureLog(): { lines: string[]; restore: () => void } {
  const lines: string[] = [];
  const original = console.log;
  console.log = (...args: unknown[]) => {
    lines.push(args.map((a) => String(a)).join(' '));
  };
  return {
    lines,
    restore: () => {
      console.log = original;
    },
  };
}

// --- parseCall (без изменений при рефакторинге) ---

test('parseCall: валидный CALL', () => {
  assert.deepEqual(parseCall('CALL: echo {"text":"hi"}'), { name: 'echo', args: { text: 'hi' } });
});

test('parseCall: битый JSON → null', () => {
  assert.equal(parseCall('CALL: echo {"text":}'), null);
});

test('parseCall: преамбула перед CALL tolerated', () => {
  assert.deepEqual(parseCall('Сначала думаю.\nCALL: echo {"a":1}'), { name: 'echo', args: { a: 1 } });
});

test('parseCall: берёт ПОСЛЕДНЕЕ вхождение CALL:', () => {
  const content = 'CALL: first {"a":1}\nRESULT: ok\nCALL: second {"b":2}';
  assert.deepEqual(parseCall(content), { name: 'second', args: { b: 2 } });
});

test('parseCall: без CALL → null (финальный ответ)', () => {
  assert.equal(parseCall('Просто финальный ответ'), null);
});

test('parseCall: хвост после JSON → null (строгий формат)', () => {
  assert.equal(parseCall('CALL: echo {"a":1} и ещё текст'), null);
});

test('parseCall: CALL без аргументов → null', () => {
  assert.equal(parseCall('CALL: echo'), null);
});

// --- runAgentLoop: текущее поведение (обёртка после рефакторинга ≡ этому) ---

test('runAgentLoop: финальный ответ с первой итерации, trim, temperature 0', async () => {
  const { client, calls } = scriptedClient(['  Финальный ответ  ']);
  const { mcp } = fakeMcp(async () => 'не должен вызываться');
  const answer = await runAgentLoop(client, mcp, TOOLS, 'Вопрос');
  assert.equal(answer, 'Финальный ответ');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.temperature, 0);
  assert.deepEqual(calls[0].messages.map((m) => m.role), ['system', 'user']);
  assert.equal(calls[0].messages[1].content, 'Вопрос');
  assert.match(calls[0].messages[0].content, /echo: Эхо/);
  assert.match(calls[0].messages[0].content, /CALL: <tool_name> <json_args>/);
});

test('runAgentLoop: цепочка CALL → RESULT → финал; порядок history', async () => {
  const { client, calls } = scriptedClient([
    'CALL: echo {"text":"привет"}',
    'Готово: привет',
  ]);
  const { mcp, calls: toolCalls } = fakeMcp(async (_n, args) => `эхо: ${String(args['text'])}`);
  const answer = await runAgentLoop(client, mcp, TOOLS, 'Скажи привет');
  assert.equal(answer, 'Готово: привет');
  assert.deepEqual(toolCalls, [{ name: 'echo', args: { text: 'привет' } }]);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(calls[1].messages[2].content, 'CALL: echo {"text":"привет"}');
  assert.equal(calls[1].messages[3].content, 'RESULT: эхо: привет');
});

test('runAgentLoop: несколько вызовов подряд — RESULT предыдущего в контексте следующего', async () => {
  const { client, calls } = scriptedClient([
    'CALL: echo {"text":"один"}',
    'CALL: sum {"a":1,"b":2}',
    'Итог: 3',
  ]);
  const { mcp, calls: toolCalls } = fakeMcp(async (name) => (name === 'echo' ? 'эхо: один' : '3'));
  const answer = await runAgentLoop(client, mcp, TOOLS, 'Посчитай');
  assert.equal(answer, 'Итог: 3');
  assert.deepEqual(toolCalls.map((c) => c.name), ['echo', 'sum']);
  assert.deepEqual(calls[2].messages.map((m) => m.role), [
    'system', 'user', 'assistant', 'user', 'assistant', 'user',
  ]);
  assert.equal(calls[2].messages[3].content, 'RESULT: эхо: один');
  assert.equal(calls[2].messages[5].content, 'RESULT: 3');
});

test('runAgentLoop: неизвестный tool → error-RESULT, callTool не вызывается', async () => {
  const { client, calls } = scriptedClient(['CALL: ghost {}', 'Не знаю такого инструмента']);
  const { mcp, calls: toolCalls } = fakeMcp(async () => 'не должен вызываться');
  const answer = await runAgentLoop(client, mcp, TOOLS, 'Вызови ghost');
  assert.equal(answer, 'Не знаю такого инструмента');
  assert.equal(toolCalls.length, 0);
  assert.equal(
    calls[1].messages[3].content,
    'RESULT: Ошибка: инструмент "ghost" не существует. Доступны: echo, sum.',
  );
});

test('runAgentLoop: cap-hit → сырой lastResponse, дефолт maxIterations=4', async () => {
  const { client, calls } = scriptedClient(['CALL: echo {"n":1}']);
  const { mcp, calls: toolCalls } = fakeMcp(async () => 'результат');
  const answer = await runAgentLoop(client, mcp, TOOLS, 'Зацикливайся');
  assert.equal(answer, 'CALL: echo {"n":1}');
  assert.equal(calls.length, 4);
  assert.equal(toolCalls.length, 4);
});

test('runAgentLoop: maxIterations из опций', async () => {
  const { client, calls } = scriptedClient(['CALL: echo {"n":1}']);
  const { mcp } = fakeMcp(async () => 'результат');
  await runAgentLoop(client, mcp, TOOLS, 'Вопрос', { maxIterations: 2 });
  assert.equal(calls.length, 2);
});

test('runAgentLoop: ошибка callTool пробрасывается (текущее поведение)', async () => {
  const { client } = scriptedClient(['CALL: echo {}']);
  const { mcp } = fakeMcp(async () => {
    throw new Error('boom');
  });
  await assert.rejects(runAgentLoop(client, mcp, TOOLS, 'Вопрос'), /boom/);
});

test('runAgentLoop: битый CALL сейчас трактуется как финальный ответ (сырой текст)', async () => {
  const { client, calls } = scriptedClient(['CALL: echo {битый json']);
  const { mcp } = fakeMcp(async () => 'не должен вызываться');
  const answer = await runAgentLoop(client, mcp, TOOLS, 'Вопрос');
  assert.equal(answer, 'CALL: echo {битый json');
  assert.equal(calls.length, 1);
});

test('runAgentLoop: extraSystem добавляется в system-промпт', async () => {
  const { client, calls } = scriptedClient(['Ответ']);
  const { mcp } = fakeMcp(async () => '');
  await runAgentLoop(client, mcp, TOOLS, 'Вопрос', { extraSystem: 'ДОП-БЛОК' });
  assert.match(calls[0].messages[0].content, /ДОП-БЛОК$/);
});

test('runAgentLoop: stdout CLI-потребителей сохраняется дословно', async () => {
  const log = captureLog();
  try {
    const { client } = scriptedClient(['CALL: echo {"text":"привет"}', 'Готово']);
    const { mcp } = fakeMcp(async () => 'эхо: привет\nвторая строка');
    await runAgentLoop(client, mcp, TOOLS, 'Вопрос');
    assert.deepEqual(log.lines, [
      '[итерация 1] LLM → CALL: echo {"text":"привет"}',
      '  → MCP-вызов... эхо: привет',
      '[итерация 2] LLM → финальный ответ',
    ]);
  } finally {
    log.restore();
  }
});

test('runAgentLoop: stdout финального ответа и неизвестного tool', async () => {
  const log = captureLog();
  try {
    const { client } = scriptedClient(['CALL: ghost {}', 'Финал']);
    const { mcp } = fakeMcp(async () => '');
    await runAgentLoop(client, mcp, TOOLS, 'Вопрос');
    assert.deepEqual(log.lines, [
      '[итерация 1] LLM → CALL: ghost {}',
      '[итерация 2] LLM → финальный ответ',
    ]);
  } finally {
    log.restore();
  }
});

// --- runToolLoop: generic-опции (§5.6) ---

test('runToolLoop: дефолты ≡ прежнее поведение (cap-hit сырой, ошибка пробрасывается, logger noop)', async () => {
  const log = captureLog();
  try {
    const { client, calls } = scriptedClient(['CALL: echo {"n":1}']);
    const answer = await runToolLoop(client, TOOLS, 'Вопрос', async () => 'результат');
    assert.equal(answer, 'CALL: echo {"n":1}');
    assert.equal(calls.length, 4);
    assert.deepEqual(log.lines, []);
  } finally {
    log.restore();
  }
  const { client } = scriptedClient(['CALL: echo {}']);
  await assert.rejects(
    runToolLoop(client, TOOLS, 'Вопрос', async () => {
      throw new Error('boom');
    }),
    /boom/,
  );
});

test('runToolLoop: forceFinalOnCap — доп. запрос финала, не сырой CALL', async () => {
  const { client, calls } = scriptedClient([
    'CALL: echo {"n":1}',
    'CALL: echo {"n":2}',
    'Финал по собранным данным',
  ]);
  const answer = await runToolLoop(client, TOOLS, 'Вопрос', async () => 'результат', {
    maxIterations: 2,
    forceFinalOnCap: true,
  });
  assert.equal(answer, 'Финал по собранным данным');
  assert.equal(calls.length, 3);
  assert.match(calls[2].messages[calls[2].messages.length - 1].content, /Лимит вызовов инструментов исчерпан/);
});

test('runToolLoop: forceFinalOnCap — финал всё ещё CALL → fallback-текст', async () => {
  const { client } = scriptedClient(['CALL: echo {"n":1}']);
  const answer = await runToolLoop(client, TOOLS, 'Вопрос', async () => 'результат', {
    maxIterations: 1,
    forceFinalOnCap: true,
    rejectBrokenCall: true,
  });
  assert.equal(answer, 'Не удалось завершить запрос за отведённые итерации');
});

test('runToolLoop: catchToolErrors — ошибка callTool → error-RESULT, цикл продолжается', async () => {
  const { client, calls } = scriptedClient(['CALL: echo {}', 'Учёл ошибку, финал']);
  const answer = await runToolLoop(client, TOOLS, 'Вопрос', async () => {
    throw new Error('boom');
  }, { catchToolErrors: true });
  assert.equal(answer, 'Учёл ошибку, финал');
  assert.equal(calls[1].messages[3].content, 'RESULT: Ошибка вызова echo: boom.');
});

test('runToolLoop: rejectBrokenCall — битый CALL → error-RESULT и продолжение', async () => {
  const { client, calls } = scriptedClient(['CALL: echo {битый json', 'Исправляюсь: готово']);
  const answer = await runToolLoop(client, TOOLS, 'Вопрос', async () => 'не должен вызываться', {
    rejectBrokenCall: true,
  });
  assert.equal(answer, 'Исправляюсь: готово');
  assert.equal(calls.length, 2);
  assert.match(calls[1].messages[3].content, /RESULT: Ошибка: вызов инструмента не распознан/);
});

test('runToolLoop: history — multi-turn окно между system и вопросом', async () => {
  const { client, calls } = scriptedClient(['Финал']);
  const history: ChatMessage[] = [
    { role: 'user', content: 'ранний вопрос' },
    { role: 'assistant', content: 'ранний ответ' },
  ];
  await runToolLoop(client, TOOLS, 'Новый вопрос', async () => '', { history });
  assert.deepEqual(calls[0].messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.equal(calls[0].messages[1].content, 'ранний вопрос');
  assert.equal(calls[0].messages[2].content, 'ранний ответ');
  assert.equal(calls[0].messages[3].content, 'Новый вопрос');
});

test('runToolLoop: logger-опция собирает строки; неизвестный tool → error-RESULT', async () => {
  const lines: string[] = [];
  const { client } = scriptedClient(['CALL: ghost {}', 'Финал']);
  const answer = await runToolLoop(client, TOOLS, 'Вопрос', async () => '', {
    logger: (line) => lines.push(line),
  });
  assert.equal(answer, 'Финал');
  assert.deepEqual(lines, [
    '[итерация 1] LLM → CALL: ghost {}',
    '[итерация 2] LLM → финальный ответ',
  ]);
});

test('runAgentLoop ≡ runToolLoop с mcp.callTool и logger=console (эквивалентность обёртки)', async () => {
  const script = ['CALL: echo {"text":"x"}', 'CALL: sum {"a":1,"b":2}', 'Итог'];
  const handler = async (name: string): Promise<string> => (name === 'echo' ? 'эхо: x' : '3');

  const a = scriptedClient(script);
  const mcpA = fakeMcp(handler);
  const logA = captureLog();
  let answerA: string;
  try {
    answerA = await runAgentLoop(a.client, mcpA.mcp, TOOLS, 'Вопрос');
  } finally {
    logA.restore();
  }

  const b = scriptedClient(script);
  const callsB: Array<{ name: string; args: Record<string, unknown> }> = [];
  const linesB: string[] = [];
  const answerB = await runToolLoop(
    b.client,
    TOOLS,
    'Вопрос',
    async (name, args) => {
      callsB.push({ name, args });
      return handler(name);
    },
    { logger: (line) => linesB.push(line) },
  );

  assert.equal(answerA, answerB);
  assert.deepEqual(logA.lines, linesB);
  assert.deepEqual(mcpA.calls, callsB);
  assert.deepEqual(
    a.calls.map((c) => c.messages),
    b.calls.map((c) => c.messages),
  );
});
