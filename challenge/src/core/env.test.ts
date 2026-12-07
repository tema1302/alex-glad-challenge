// Тесты getLlmModelAllowlist: CSV-формат, дефолты из настроек провайдеров,
// дедупликация, пустой allowlist. Значения инжектируются в process.env и
// восстанавливаются (паттерн automationRun.test.ts); реальные ключи не читаются.

import test from 'node:test';
import assert from 'node:assert/strict';

import { getLlmModelAllowlist } from './env.js';

const ENV_KEYS = [
  'LLM_MODEL_ALLOWLIST',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_MODEL',
  'OPENROUTER_API_KEY',
  'OPENROUTER_MODEL',
  'LOCAL_LLM_BASE_URL',
  'LOCAL_LLM_MODEL',
] as const;

/** Выставляет тестовые значения env (undefined = удалить), возвращает restore. */
function setEnv(values: Partial<Record<(typeof ENV_KEYS)[number], string>>): () => void {
  const saved = new Map<string, string | undefined>();
  for (const key of ENV_KEYS) {
    saved.set(key, process.env[key]);
    const value = values[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return () => {
    for (const key of ENV_KEYS) {
      const value = saved.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
}

test('allowlist: CSV cloud/local записи, невалидные игнорируются', () => {
  const restore = setEnv({
    LLM_MODEL_ALLOWLIST: 'cloud:a, local:b ,bogus,cloud:,:x,cloud:c d,local:e',
  });
  try {
    assert.deepEqual(getLlmModelAllowlist(), ['cloud:a', 'local:b', 'local:e']);
  } finally {
    restore();
  }
});

test('allowlist: дефолт cloud при наличии ключа (DeepSeek приоритет, override модели)', () => {
  const restore = setEnv({ DEEPSEEK_API_KEY: 'test-fake-key' });
  try {
    assert.deepEqual(getLlmModelAllowlist(), ['cloud:deepseek-chat']);
  } finally {
    restore();
  }
  const restore2 = setEnv({ DEEPSEEK_API_KEY: 'test-fake-key', DEEPSEEK_MODEL: 'my-model' });
  try {
    assert.deepEqual(getLlmModelAllowlist(), ['cloud:my-model']);
  } finally {
    restore2();
  }
  const restore3 = setEnv({ OPENROUTER_API_KEY: 'test-fake-key' });
  try {
    assert.deepEqual(getLlmModelAllowlist(), ['cloud:google/gemini-3.5-flash']);
  } finally {
    restore3();
  }
});

test('allowlist: дефолт local при настройке; union с CSV и дедупликация', () => {
  const restore = setEnv({
    LOCAL_LLM_BASE_URL: 'http://127.0.0.1:11434',
    LOCAL_LLM_MODEL: 'qwen-test',
  });
  try {
    assert.deepEqual(getLlmModelAllowlist(), ['local:qwen-test']);
  } finally {
    restore();
  }
  const restore2 = setEnv({
    LLM_MODEL_ALLOWLIST: 'cloud:deepseek-chat,local:qwen-test,cloud:extra',
    DEEPSEEK_API_KEY: 'test-fake-key',
    LOCAL_LLM_BASE_URL: 'http://127.0.0.1:11434',
    LOCAL_LLM_MODEL: 'qwen-test',
  });
  try {
    const list = getLlmModelAllowlist();
    assert.deepEqual(list, ['cloud:deepseek-chat', 'local:qwen-test', 'cloud:extra']);
    assert.equal(new Set(list).size, list.length, 'дедупликация');
  } finally {
    restore2();
  }
});

test('allowlist: пустой CSV и нет настроек → пустой список (допустим только null)', () => {
  const restore = setEnv({ LLM_MODEL_ALLOWLIST: ' , bogus, ' });
  try {
    assert.deepEqual(getLlmModelAllowlist(), []);
  } finally {
    restore();
  }
  const restore2 = setEnv({});
  try {
    assert.deepEqual(getLlmModelAllowlist(), []);
  } finally {
    restore2();
  }
});
