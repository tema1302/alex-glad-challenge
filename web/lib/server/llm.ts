// Резолв LLM-клиента по preference. Зеркало cli.ts makeRagLlmClient:
//   'cloud' → LlmClient (DeepSeek/OpenRouter через env.ts accessors)
//   'local' → OllamaNativeClient на конфиге localLlmConfig с активной моделью
//             из runtime-переключателя (day-10): без override — дефолт env.
import 'server-only';
import { LlmClient } from '@challenge/core/client';
import { makeLocalLlmClient } from '@challenge/core/rag/llm';
import { localLlmConfig, OllamaNativeClient } from '@challenge/core/rag/llm';
import { getModelAllowlist } from './env';
import { getLocalModelState } from './local-model-switch';

export type LlmPref = 'local' | 'cloud';

export function pickLlmClient(pref: LlmPref): LlmClient {
  if (pref === 'cloud') return new LlmClient();
  const cfg = localLlmConfig();
  const { active, switchable } = getLocalModelState();
  if (!switchable || !active || active === cfg.model) {
    return makeLocalLlmClient();
  }
  return new OllamaNativeClient({ ...cfg, model: active });
}

// Per-task модель задач расписания (church-tasks §4.7, D10):
//   null        → pickLlmClient('cloud') (текущий дефолт);
//   cloud:<id>  → new LlmClient() — bare-id раннер передаёт в ChatParams.model;
//   local:<id>  → OllamaNativeClient с моделью В КОНСТРУКТОРЕ (params.model
//                 Ollama игнорирует — rag/llm.ts).
// Неизвестный формат или модель вне allowlist → RangeError (fail-closed: раннер
// превращает отказ фабрики в error-run без поста). Membership на границе (route)
// проверяется отдельно через web-env bridge.
export function pickTaskLlmClient(model: string | null): LlmClient {
  if (model === null) return pickLlmClient('cloud');
  const match = /^(cloud|local):(\S+)$/.exec(model);
  const kind = match?.[1];
  const id = match?.[2];
  if (!kind || !id) throw new RangeError(`invalid model format: ${model}`);
  if (!getModelAllowlist().includes(model)) {
    throw new RangeError(`model not in allowlist: ${model}`);
  }
  if (kind === 'cloud') return new LlmClient();
  return new OllamaNativeClient({ ...localLlmConfig(), model: id });
}
