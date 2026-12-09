/**
 * Еженедельный дайджест подписчикам направлений запускается из cron (0.4.86).
 *
 * Cron один и ежедневный (0 21 * * * в wrangler.toml), поэтому день недели
 * проверяет сам обработчик: дайджест уходит по понедельникам с окном 7 суток —
 * ровно раз в неделю, без пропусков и без ежедневного спама. Тест дёргает
 * worker.scheduled так же, как это делает Cloudflare, и смотрит, позвали ли
 * sendRouteDigests.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/types';

/* src/og тянет resvg.wasm — в тестах wasm не грузится, а воркер импортируем */
vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));

const tg = vi.hoisted(() => ({
  sendRouteDigests: vi.fn(async (_env: unknown, _days: number) => ({ chats: 0, sent: 0, dropped: 0 })),
}));
vi.mock('../src/telegram', () => ({
  sendRouteDigests: tg.sendRouteDigests,
  forumReachStats: async () => null,
  handleTelegramUpdate: async () => undefined,
  notifyAdmins: async () => undefined,
  notifyAdminsConflict: async () => undefined,
  notifyAdminsDigest: async () => undefined,
  notifyAdminsHiddenRequest: async () => undefined,
  notifyAdminsReport: async () => undefined,
  notifyListingPublished: async () => undefined,
}));

const vs = vi.hoisted(() => ({
  flagGhostVisits: vi.fn(async () => ({ flagged: 0, views: 0 })),
  pruneVisitStats: vi.fn(async () => undefined),
}));
vi.mock('../src/visit-stats', () => ({
  flagGhostVisits: vs.flagGhostVisits,
  pruneVisitStats: vs.pruneVisitStats,
  confirmJsVisit: async () => undefined,
  decodeExternalCounts: () => null,
  diagnoseCountryCohorts: async () => [],
  encodeExternalCounts: () => '',
  externalFor: () => null,
  gatherVisitStats: async () => null,
  isTrackablePage: () => false,
  METRIKA_CHECK_KEY: 'metrika:check',
  metrikaFlag: () => undefined,
  OWN_COOKIE: 'own',
  parseExternalCounts: () => null,
  renderAudiencePage: () => '',
  renderDailyCsv: () => '',
  setOwnVisitor: async () => undefined,
  trackItemView: async () => undefined,
  trackPageView: async () => undefined,
}));

/* SEO-замеры в cron ходят в сеть (Common Crawl, SerpApi) — в тесте не нужны */
vi.mock('../src/seo-watch', () => ({
  runAiVisibilityCheck: async () => ({ cc: [], wayback: { pages: 0 } }),
  runSerpCheck: async () => ({ checked: 0, found: 0, errors: [] }),
  siteDomain: () => 'pop-utka.app',
}));

import worker from '../src/index';

/** Пустая база: cron-шаги получают пустые выборки и ничего не ломают. */
function stubEnv(): Env {
  const make = (sql: string) => {
    const st = {
      params: [] as unknown[],
      bind(...p: unknown[]) { st.params = p; return st; },
      async all() { return { results: [] }; },
      async first() { return null; },
      async run() { return { meta: { changes: 0 } }; },
    };
    void sql;
    return st;
  };
  return {
    DB: { prepare: make, batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())) },
    KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    SITE_URL: 'https://pop-utka.app',
    BOT_TOKEN: 'test-token',
  } as unknown as Env;
}

async function runCron(iso: string) {
  vi.setSystemTime(new Date(iso));
  const controller = { cron: '0 21 * * *', scheduledTime: Date.now(), noRetry: () => undefined } as unknown as ScheduledController;
  await worker.scheduled(controller, stubEnv(), { waitUntil: async () => undefined } as unknown as ExecutionContext);
}

beforeEach(() => {
  tg.sendRouteDigests.mockClear();
  vs.flagGhostVisits.mockClear();
  vs.pruneVisitStats.mockClear();
  vi.useFakeTimers({ toFake: ['Date'] });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('cron: дайджест раз в неделю', () => {
  it('понедельник — дайджест уходит, окно 7 суток', async () => {
    await runCron('2026-12-14T21:00:05Z'); // понедельник
    expect(tg.sendRouteDigests).toHaveBeenCalledTimes(1);
    expect(tg.sendRouteDigests.mock.calls[0]![1]).toBe(7);
  });

  it('вторник и воскресенье — тишина: подписчики не получают писем каждый день', async () => {
    await runCron('2026-12-15T21:00:05Z'); // вторник
    await runCron('2026-12-20T21:00:05Z'); // воскресенье
    expect(tg.sendRouteDigests).not.toHaveBeenCalled();
  });

  it('сбой рассылки не рвёт остальные шаги cron', async () => {
    tg.sendRouteDigests.mockRejectedValueOnce(new Error('telegram down'));
    await expect(runCron('2026-12-21T21:00:05Z')).resolves.toBeUndefined();
    expect(tg.sendRouteDigests).toHaveBeenCalledTimes(1);
  });
});

describe('cron: ночная перепроверка автоматов и чистка сырых данных', () => {
  it('дожим фильтра автоматов запускается каждую ночь, а не только по понедельникам', async () => {
    await runCron('2026-12-15T21:00:05Z'); // вторник: дайджеста нет, перепроверка есть
    expect(tg.sendRouteDigests).not.toHaveBeenCalled();
    expect(vs.flagGhostVisits).toHaveBeenCalledTimes(1);
    expect(vs.pruneVisitStats).toHaveBeenCalledTimes(1);
  });

  it('сбой перепроверки не рвёт cron: чистка данных всё равно идёт', async () => {
    vs.flagGhostVisits.mockRejectedValueOnce(new Error('D1 down'));
    await expect(runCron('2026-12-16T21:00:05Z')).resolves.toBeUndefined();
    expect(vs.pruneVisitStats).toHaveBeenCalledTimes(1);
  });
});
