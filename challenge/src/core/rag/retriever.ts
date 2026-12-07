// Ретривер: вопрос -> эмбеддинг -> косинусный поиск top-K чанков из индекса.

import type { ChatSourceFilter, ChunkingStrategy, Embedder, ScoredChunk } from './types.js';
import type { RagStore } from './store.js';

export class Retriever {
  constructor(
    private readonly store: RagStore,
    private readonly embedder: Embedder,
    private readonly strategy: ChunkingStrategy,
    private readonly sourceFilter?: ChatSourceFilter,
  ) {}

  async retrieve(
    query: string,
    k = 4,
    sync: <T>(fn: () => T) => Promise<T> = (fn) => Promise.resolve().then(fn),
  ): Promise<ScoredChunk[]> {
    const [queryVec] = await this.embedder.embed([query]);
    if (!queryVec) return [];
    // Сетевой embedding — снаружи sync; синхронный поиск по SQLite — внутри, чтобы
    // web-очередь withDb не держалась на время эмбеддинга (B2).
    return sync(() => this.store.search(this.strategy, queryVec, k, this.sourceFilter));
  }
}
