// Unit: pickTaskLlmClient (web/lib/server/llm.ts) — per-task модель задач
// расписания (план §4.7, D10; регрессионная защита R8). Прямой тест фабрики:
// во всех route-spec она замокана, здесь границы мокаются, а функция — реальная.
// Ключевой пин: local:<id> → OllamaNativeClient С МОДЕЛЬЮ В КОНСТРУКТОРЕ
// (params.model Ollama игнорирует — ловим именно аргумент конструктора).
// Без сети/реальных ключей: LlmClient/OllamaNativeClient/localLlmConfig/env-bridge
// замоканы, значения конфига — тестовые фикстуры.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const llmClientCtor = vi.fn();
  const ollamaCtor = vi.fn();
  class LlmClient {
    constructor(...args: unknown[]) {
      llmClientCtor(...args);
    }
  }
  class OllamaNativeClient {
    constructor(cfg: unknown) {
      ollamaCtor(cfg);
    }
  }
  return {
    llmClientCtor,
    ollamaCtor,
    LlmClient,
    OllamaNativeClient,
    makeLocalLlmClient: vi.fn(),
    localLlmConfig: vi.fn(),
    getModelAllowlist: vi.fn(),
    getLocalModelState: vi.fn(),
  };
});

// Фактические импорты llm.ts: '@challenge/core/client' и '@challenge/core/rag/llm'.
vi.mock('@challenge/core/client', () => ({ LlmClient: mocks.LlmClient }));
vi.mock('@challenge/core/rag/llm', () => ({
  OllamaNativeClient: mocks.OllamaNativeClient,
  localLlmConfig: mocks.localLlmConfig,
  makeLocalLlmClient: mocks.makeLocalLlmClient,
}));
vi.mock('../../lib/server/env', () => ({ getModelAllowlist: mocks.getModelAllowlist }));
vi.mock('../../lib/server/local-model-switch', () => ({
  getLocalModelState: mocks.getLocalModelState,
}));

// Тестовый конфиг local-LLM (не реальные env-значения): baseUrl/apiKey сохраняются
// spread'ом, model ОБЯЗАН быть перезаписан на <id> задачи.
const LOCAL_CFG = { baseUrl: 'http://127.0.0.1:11434/v1', model: 'base-model', apiKey: '' };

let pickTaskLlmClient: typeof import('../../lib/server/llm').pickTaskLlmClient;

beforeAll(async () => {
  ({ pickTaskLlmClient } = await import('../../lib/server/llm'));
}, 30_000);

beforeEach(() => {
  mocks.llmClientCtor.mockReset();
  mocks.ollamaCtor.mockReset();
  mocks.makeLocalLlmClient.mockReset().mockReturnValue({});
  mocks.localLlmConfig.mockReset().mockReturnValue({ ...LOCAL_CFG });
  mocks.getModelAllowlist.mockReset().mockReturnValue(['cloud:deepseek-chat', 'local:qwen3.5:4b']);
  mocks.getLocalModelState.mockReset().mockReturnValue({
    base: null,
    tuned: null,
    active: '',
    switchable: false,
  });
});

describe('pickTaskLlmClient — per-task модель (§4.7, D10/R8)', () => {
  it('null → cloud-дефолт: LlmClient без аргументов; local-путь и allowlist не задействованы', () => {
    const client = pickTaskLlmClient(null);
    expect(client).toBeInstanceOf(mocks.LlmClient);
    expect(mocks.llmClientCtor).toHaveBeenCalledTimes(1);
    expect(mocks.llmClientCtor).toHaveBeenCalledWith();
    expect(mocks.ollamaCtor).not.toHaveBeenCalled();
    expect(mocks.localLlmConfig).not.toHaveBeenCalled();
    expect(mocks.getLocalModelState).not.toHaveBeenCalled();
    // null допустим всегда — membership не консультируется (пустой allowlist тоже).
    expect(mocks.getModelAllowlist).not.toHaveBeenCalled();
  });

  it('cloud:<id> → экземпляр LlmClient; модель НЕ в конструкторе (bare-id идёт в params.model раннера)', () => {
    const client = pickTaskLlmClient('cloud:deepseek-chat');
    expect(client).toBeInstanceOf(mocks.LlmClient);
    expect(client).not.toBeInstanceOf(mocks.OllamaNativeClient);
    expect(mocks.llmClientCtor).toHaveBeenCalledTimes(1);
    expect(mocks.llmClientCtor).toHaveBeenCalledWith();
    expect(mocks.ollamaCtor).not.toHaveBeenCalled();
    expect(mocks.localLlmConfig).not.toHaveBeenCalled();
  });

  it('local:<id> → OllamaNativeClient, КОНСТРУКТОР получил model:<id> поверх localLlmConfig', () => {
    const client = pickTaskLlmClient('local:qwen3.5:4b');
    expect(client).toBeInstanceOf(mocks.OllamaNativeClient);
    expect(mocks.ollamaCtor).toHaveBeenCalledTimes(1);
    // R8/D10-пин: модель задаётся конструктором (params.model Ollama игнорирует);
    // baseUrl/apiKey из конфига сохранены, base-model перезаписан на id задачи.
    expect(mocks.ollamaCtor).toHaveBeenCalledWith({
      baseUrl: LOCAL_CFG.baseUrl,
      model: 'qwen3.5:4b',
      apiKey: '',
    });
    expect(mocks.llmClientCtor).not.toHaveBeenCalled();
  });

  it('local:<другой id> → конструктор получает именно этот id (не хардкод)', () => {
    mocks.getModelAllowlist.mockReturnValue(['local:llama3.1:8b']);
    pickTaskLlmClient('local:llama3.1:8b');
    expect(mocks.ollamaCtor).toHaveBeenCalledWith({ ...LOCAL_CFG, model: 'llama3.1:8b' });
  });

  it.each([
    'gpt-4',
    'cloud:',
    'local:',
    '',
    'cloud: ',
    'CLOUD:deepseek-chat',
    'cloud deepseek-chat',
    'http://127.0.0.1:11434',
  ])('неизвестный формат %j → RangeError до проверки allowlist, клиент не сконструирован', (model) => {
    expect(() => pickTaskLlmClient(model)).toThrow(RangeError);
    expect(mocks.getModelAllowlist).not.toHaveBeenCalled();
    expect(mocks.llmClientCtor).not.toHaveBeenCalled();
    expect(mocks.ollamaCtor).not.toHaveBeenCalled();
  });

  it('модель вне allowlist → RangeError (fail-closed), клиент не сконструирован', () => {
    mocks.getModelAllowlist.mockReturnValue(['cloud:deepseek-chat']);
    expect(() => pickTaskLlmClient('cloud:unknown')).toThrow(RangeError);
    expect(() => pickTaskLlmClient('cloud:unknown')).toThrow(/allowlist/);
    expect(() => pickTaskLlmClient('local:qwen3.5:4b')).toThrow(RangeError);
    expect(mocks.llmClientCtor).not.toHaveBeenCalled();
    expect(mocks.ollamaCtor).not.toHaveBeenCalled();
  });

  it('пустой allowlist → допустим только null', () => {
    mocks.getModelAllowlist.mockReturnValue([]);
    expect(() => pickTaskLlmClient('cloud:deepseek-chat')).toThrow(RangeError);
    expect(() => pickTaskLlmClient('local:qwen3.5:4b')).toThrow(RangeError);
    const client = pickTaskLlmClient(null);
    expect(client).toBeInstanceOf(mocks.LlmClient);
    // Два отказа + null: null не добавляет обращений к allowlist.
    expect(mocks.getModelAllowlist).toHaveBeenCalledTimes(2);
  });
});
