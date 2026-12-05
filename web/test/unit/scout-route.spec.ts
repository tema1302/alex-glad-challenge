// Unit: POST /api/blog/scout (SSE) — Twitter-refresh до withDb, стадия sources,
// topics в done.agents, безопасные ошибки/URL, окно popularity. Границы замоканы:
// chokepoint, db, llm, blogs.
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => {
  const dbState = { depth: 0, fetchDepth: -1 };
  return {
    dbState,
    fetchTwitterTimelines: vi.fn(),
    persistTwitterTimelines: vi.fn(),
    runSourceAgents: vi.fn(),
    pickLlmClient: vi.fn(() => ({})),
  };
});

vi.mock('../../lib/server/challenge', () => ({
  fetchTwitterTimelines: mocks.fetchTwitterTimelines,
  persistTwitterTimelines: mocks.persistTwitterTimelines,
  runSourceAgents: mocks.runSourceAgents,
}));

vi.mock('../../lib/server/db', () => ({
  getBlogDb: vi.fn(() => ({ name: 'fake-blog-db' })),
  withDb: vi.fn(async (fn: () => unknown) => {
    mocks.dbState.depth += 1;
    try {
      return await fn();
    } finally {
      mocks.dbState.depth -= 1;
    }
  }),
}));

vi.mock('../../lib/server/llm', () => ({
  pickLlmClient: mocks.pickLlmClient,
}));

vi.mock('../../lib/server/blogs', () => ({
  resolveBlog: vi.fn(() => ({ blog: null, error: 'blog not found' })),
  blogArchivedError: vi.fn(() => null),
}));

let POST: (req: NextRequest) => Promise<Response>;
beforeAll(async () => {
  ({ POST } = await import('../../app/api/blog/scout/route'));
});

function postReq(body: unknown): NextRequest {
  return new NextRequest('http://127.0.0.1:3000/api/blog/scout', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

interface AgentTopic {
  title: string;
  url: string | null;
  source: string;
}
interface AgentRow {
  agent: string;
  count: number;
  error: string | null;
  topics?: AgentTopic[];
}
interface RankedRow {
  title: string;
  url: string | null;
}
interface SseEvent {
  type: string;
  step?: string;
  message?: string;
  ranked?: RankedRow[];
  agents?: AgentRow[];
}

async function readEvents(res: Response): Promise<{ text: string; events: SseEvent[] }> {
  const text = await res.text();
  const events = text
    .split('\n\n')
    .filter((chunk) => chunk.startsWith('data: '))
    .map((chunk) => JSON.parse(chunk.slice('data: '.length)) as SseEvent);
  return { text, events };
}

interface RawAgentTopic extends AgentTopic {
  description: string;
  hypeScore: number;
  hypeReason: string;
}

function twitterRawResult(): {
  ranked: unknown[];
  rawResults: Array<{ agent: string; topics: RawAgentTopic[]; error?: string }>;
} {
  return {
    ranked: [
      {
        title: 'Hype topic',
        source: 'twitter/markrstats',
        hypeScore: 90,
        hypeReason: 'views 100 · avg 10 · ×10',
        orchestratorScore: 9,
        orchestratorReason: 'hot',
        url: 'https://x.com/markrstats/status/1',
      },
    ],
    rawResults: [
      {
        agent: 'twitter',
        topics: [
          {
            title: 'Hype topic',
            description: 'desc',
            source: 'twitter/markrstats',
            url: 'https://x.com/markrstats/status/1',
            hypeScore: 90,
            hypeReason: 'views 100 · avg 10 · ×10',
          },
        ],
      },
      { agent: 'rss', topics: [] },
    ],
  };
}

beforeEach(() => {
  mocks.dbState.depth = 0;
  mocks.dbState.fetchDepth = -1;
  mocks.fetchTwitterTimelines.mockReset().mockResolvedValue([]);
  mocks.persistTwitterTimelines
    .mockReset()
    .mockReturnValue({ inserted: 0, updated: 0, authors: 0 });
  mocks.runSourceAgents.mockReset().mockResolvedValue({ ranked: [], rawResults: [] });
  mocks.pickLlmClient.mockReset().mockReturnValue({});
});

describe('POST /api/blog/scout', () => {
  it('enableTwitter без handles → 400 до SSE, refresh не зван', async () => {
    const res = await POST(postReq({ enableTwitter: true, twitterHandles: [] }));
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({
      error: 'Добавьте хотя бы одного блогера X (Twitter)',
    });
    expect(mocks.fetchTwitterTimelines).not.toHaveBeenCalled();
    expect(mocks.runSourceAgents).not.toHaveBeenCalled();
  });

  it('refresh до withDb, persist+runSourceAgents внутри, done.agents[].topics', async () => {
    mocks.fetchTwitterTimelines.mockImplementation(async () => {
      mocks.dbState.fetchDepth = mocks.dbState.depth;
      return [{ handle: 'markrstats', tweets: [] }];
    });
    mocks.runSourceAgents.mockResolvedValue(twitterRawResult());

    const res = await POST(
      postReq({ enableTwitter: true, twitterHandles: ['markrstats'], twitterRefresh: true }),
    );
    expect(res.status).toBe(200);

    // Сеть — вне withDb; затем persist и прогон — в одной сериализованной секции.
    expect(mocks.dbState.fetchDepth).toBe(0);
    expect(mocks.fetchTwitterTimelines).toHaveBeenCalledWith(
      ['markrstats'],
      undefined,
      expect.objectContaining({ windowDays: 3, limit: 20, concurrency: 2 }),
    );
    expect(mocks.persistTwitterTimelines).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'fake-blog-db' }),
      [{ handle: 'markrstats', tweets: [] }],
      null,
    );
    expect(mocks.runSourceAgents).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'fake-blog-db' }),
      {},
      expect.objectContaining({
        enableTwitter: true,
        twitterHandles: ['markrstats'],
        twitterRanking: 'authorHype',
        twitterWindowDays: 3,
      }),
    );

    const { text, events } = await readEvents(res);
    expect(text).toContain('"step":"twitter"');
    expect(text).toContain('"step":"sources"');
    expect(events[0]).toEqual({ type: 'stage', step: 'start' });
    expect(events[1]).toEqual({ type: 'stage', step: 'twitter' });
    expect(events[2]).toEqual({ type: 'stage', step: 'sources' });
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    const twitter = done?.agents?.find((a) => a.agent === 'twitter');
    expect(twitter?.topics?.[0]).toEqual({
      title: 'Hype topic',
      url: 'https://x.com/markrstats/status/1',
      source: 'twitter/markrstats',
    });
  });

  it('ошибка refresh по handle → 200 done, ошибка в twitter-агенте, не в error-event', async () => {
    mocks.fetchTwitterTimelines.mockResolvedValue([
      {
        handle: 'markrstats',
        tweets: [],
        error:
          'twitter timeline @markrstats: FxTwitter v2 недоступен (fetch https://api.fxtwitter.com/2/profile/markrstats/statuses failed)',
      },
    ]);
    mocks.runSourceAgents.mockResolvedValue(twitterRawResult());

    const res = await POST(
      postReq({ enableTwitter: true, twitterHandles: ['markrstats'], twitterRefresh: true }),
    );
    expect(res.status).toBe(200);

    const { text, events } = await readEvents(res);
    expect(text).not.toContain('"type":"error"');
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    const twitter = done?.agents?.find((a) => a.agent === 'twitter');
    expect(twitter?.error).toMatch(/^timeline: @markrstats — /);
    expect(twitter?.error).not.toMatch(/https?:\/\//);
    // Прочие агенты сводку refresh'а не получают.
    expect(done?.agents?.find((a) => a.agent === 'rss')?.error).toBeNull();
  });

  it('без Twitter → refresh не зван, нет stage twitter, enableTwitter false', async () => {
    const res = await POST(postReq({ hours: 24 }));
    expect(res.status).toBe(200);

    expect(mocks.fetchTwitterTimelines).not.toHaveBeenCalled();
    expect(mocks.persistTwitterTimelines).not.toHaveBeenCalled();
    expect(mocks.runSourceAgents).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ enableTwitter: false }),
    );

    const { events } = await readEvents(res);
    expect(events.some((e) => e.step === 'twitter')).toBe(false);
    expect(events.some((e) => e.step === 'sources')).toBe(true);
    expect(events.at(-1)?.type).toBe('done');
  });

  it('twitterRefresh:false → refresh/persist не званы, агент работает по ингестнутым', async () => {
    const res = await POST(
      postReq({ enableTwitter: true, twitterHandles: ['markrstats'], twitterRefresh: false }),
    );
    expect(res.status).toBe(200);

    expect(mocks.fetchTwitterTimelines).not.toHaveBeenCalled();
    expect(mocks.persistTwitterTimelines).not.toHaveBeenCalled();
    expect(mocks.runSourceAgents).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ enableTwitter: true, twitterHandles: ['markrstats'] }),
    );

    const { events } = await readEvents(res);
    expect(events.some((e) => e.step === 'twitter')).toBe(false);
    expect(events.some((e) => e.step === 'sources')).toBe(true);
  });

  it('явные popularity + windowDays 7 → уходят в агента и refresh', async () => {
    const res = await POST(
      postReq({
        enableTwitter: true,
        twitterHandles: ['markrstats'],
        twitterRefresh: true,
        twitterRanking: 'popularity',
        twitterWindowDays: 7,
      }),
    );
    expect(res.status).toBe(200);

    expect(mocks.fetchTwitterTimelines).toHaveBeenCalledWith(
      ['markrstats'],
      undefined,
      expect.objectContaining({ windowDays: 7 }),
    );
    expect(mocks.runSourceAgents).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      expect.objectContaining({ twitterRanking: 'popularity', twitterWindowDays: 7 }),
    );
  });

  it('popularity без windowDays → refresh берёт окно из hours, агент — без окна', async () => {
    const res = await POST(
      postReq({
        enableTwitter: true,
        twitterHandles: ['markrstats'],
        twitterRefresh: true,
        twitterRanking: 'popularity',
        hours: 48,
      }),
    );
    expect(res.status).toBe(200);

    expect(mocks.fetchTwitterTimelines).toHaveBeenCalledWith(
      ['markrstats'],
      undefined,
      expect.objectContaining({ windowDays: 2 }),
    );
    const opts = mocks.runSourceAgents.mock.calls.at(-1)?.[2] as {
      twitterRanking?: string;
      twitterWindowDays?: number;
    };
    expect(opts.twitterRanking).toBe('popularity');
    expect(opts.twitterWindowDays).toBeUndefined();
  });

  it('error агента маскирует URL и ключ (safeMessage)', async () => {
    mocks.runSourceAgents.mockResolvedValue({
      ranked: [],
      rawResults: [
        {
          agent: 'rss',
          topics: [],
          error: 'rss: fetch https://feed.example.com/rss failed, key sk-abcdefgh12345678',
        },
      ],
    });

    const res = await POST(postReq({ hours: 24 }));
    expect(res.status).toBe(200);

    const { text, events } = await readEvents(res);
    expect(text).not.toContain('feed.example.com');
    expect(text).not.toContain('sk-abcdefgh12345678');
    const rss = events.at(-1)?.agents?.find((a) => a.agent === 'rss');
    expect(rss?.error).toBe('rss: fetch <url> failed, key sk-***');
  });

  it('url в done — только http(s), небезопасные → null', async () => {
    mocks.runSourceAgents.mockResolvedValue({
      ranked: [
        {
          title: 'js',
          source: 'rss',
          hypeScore: 1,
          hypeReason: '',
          orchestratorScore: 1,
          orchestratorReason: '',
          url: 'javascript:alert(1)',
        },
        {
          title: 'ok',
          source: 'rss',
          hypeScore: 1,
          hypeReason: '',
          orchestratorScore: 1,
          orchestratorReason: '',
          url: '  https://example.com/a  ',
        },
      ],
      rawResults: [
        {
          agent: 'rss',
          topics: [
            {
              title: 'js',
              description: '',
              source: 'rss',
              url: 'javascript:alert(1)',
              hypeScore: 0,
              hypeReason: '',
            },
            {
              title: 'ok',
              description: '',
              source: 'rss',
              url: 'https://example.com/b',
              hypeScore: 0,
              hypeReason: '',
            },
          ],
        },
      ],
    });

    const res = await POST(postReq({ hours: 24 }));
    const done = (await readEvents(res)).events.at(-1);
    expect(done?.ranked?.map((r) => r.url)).toEqual([null, 'https://example.com/a']);
    expect(done?.agents?.[0]?.topics?.map((t) => t.url)).toEqual([null, 'https://example.com/b']);
  });
});
