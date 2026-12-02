/**
 * Честные просмотры заявок («Самые просматриваемые», v0.4.54).
 *
 * Повод — сомнение владельца: топ-10 отчёта был весь из архива с 4–8
 * «просмотрами». Причина: сырой счётчик listings.views крутился только на
 * кликах внутри сайта (API), прямые/поисковые заходы на карточку не считались,
 * боты и собственные заходы не отсекались, дедупликации не было.
 *
 * Контракт теперь: stat_item_views — одна строка на человека в сутки на заявку
 * (PRIMARY KEY day+listing+vid, INSERT OR IGNORE), с флагами bot и own;
 * отчёт = COUNT(*) WHERE bot=0 AND own=0. Пишется и на SSR /item/:id
 * (мидлварь) и на API /api/listings/:id (клик внутри сайта).
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

/* src/og тянет resvg.wasm — vite в тестах wasm не грузит. */
import { vi } from 'vitest';
vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));

import type { Env } from '../src/types';
import { pruneVisitStats, trackItemView } from '../src/visit-stats';
import { itemViewWindows, listAdminBoard, listMostViewed } from '../src/store';
import { mskDayIso } from '../src/util';
import worker, { mergeViewed } from '../src/index';

interface Call { sql: string; params: unknown[] }

const HUMAN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36';
const BOT = 'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)';
const SHELL = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

/** Заглушка D1+KV: запоминает SQL и параметры. first() отвечает строкой заявки. */
function recEnv(listingRow: Record<string, unknown> | null = null) {
  const calls: Call[] = [];
  const kv = new Map<string, string>();
  const make = (sql: string) => {
    const call: Call = { sql, params: [] };
    calls.push(call);
    const stmt = {
      bind(...params: unknown[]) { call.params = params; return stmt; },
      async run() { return { meta: { changes: 1 } }; },
      async all() {
        if (/PRAGMA table_info/.test(sql)) return { results: [] };
        return { results: [] };
      },
      async first() {
        if (/FROM listings WHERE id/.test(sql)) return listingRow;
        return null;
      },
    };
    return stmt;
  };
  const env = {
    DB: { prepare: make, batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())) },
    KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
    ASSETS: { fetch: async () => new Response(SHELL, { status: 200 }) },
    SITE_URL: 'https://pop-utka.app',
  } as unknown as Env;
  return { env, calls };
}

const itemInserts = (calls: Call[]) => calls.filter((c) => /INSERT OR IGNORE INTO stat_item_views/.test(c.sql));

const ROW = {
  id: 'aaaaaaaa-1111-2222-3333-444444444444',
  type: 'offer', from_city: 'Минск', to_city: 'Варшава',
  departure_date: null, recurring: null, weight_kg: null, price: null,
  description: 'Еду в пятницу', phone: null, telegram: '@ivan',
  status: 'published', source: 'telegram', created_at: '2026-10-01T08:00:00.000Z',
  published_at: '2026-10-01T08:00:00.000Z', views: 99, by_admin: 0, hidden: 0,
};

describe('trackItemView — запись просмотра заявки', () => {
  it('человек: bot=0, own=0, vid — суточный хеш, заявка — параметром', async () => {
    const { env, calls } = recEnv();
    await trackItemView(env, { listingId: 'abc-123', ip: '1.2.3.4', ua: HUMAN });
    const ins = itemInserts(calls);
    expect(ins).toHaveLength(1);
    const [day, listingId, vid, bot, own] = ins[0]!.params as unknown[];
    expect(String(day)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(listingId).toBe('abc-123');
    expect(String(vid)).toMatch(/^[0-9a-f]{32}$/);
    expect(bot).toBe(0);
    expect(own).toBe(0);
  });

  it('бот: bot=1, vid общий — отчёт его исключит', async () => {
    const { env, calls } = recEnv();
    await trackItemView(env, { listingId: 'abc-123', ip: '9.9.9.9', ua: BOT });
    const ins = itemInserts(calls);
    expect(ins).toHaveLength(1);
    const [, , vid, bot] = ins[0]!.params as unknown[];
    expect(vid).toBe('bot');
    expect(bot).toBe(1);
  });

  it('владелец сайта (куки own): own=1 — в отчёт не попадёт', async () => {
    const { env, calls } = recEnv();
    await trackItemView(env, { listingId: 'abc-123', ip: '1.2.3.4', ua: HUMAN, own: true });
    const [, , , bot, own] = itemInserts(calls)[0]!.params as unknown[];
    expect(bot).toBe(0);
    expect(own).toBe(1);
  });

  it('дедупликация — INSERT OR IGNORE (обновление страницы не накручивает)', () => {
    const { env, calls } = recEnv();
    return trackItemView(env, { listingId: 'x', ip: '1.1.1.1', ua: HUMAN }).then(() => {
      expect(itemInserts(calls)[0]!.sql).toMatch(/INSERT OR IGNORE INTO stat_item_views/);
      expect(itemInserts(calls)[0]!.sql).toMatch(/PRIMARY KEY|day, listing_id, vid/i);
    });
  });

  it('пустой id — ничего не пишем', async () => {
    const { env, calls } = recEnv();
    await trackItemView(env, { listingId: '  ', ip: '1.2.3.4', ua: HUMAN });
    expect(itemInserts(calls)).toHaveLength(0);
  });
});

describe('listMostViewed — отчёт из stat_item_views', () => {
  it('JOIN по заявкам, только живые люди, сортировка по числу просмотров', async () => {
    const { env, calls } = recEnv();
    await listMostViewed(env, 10);
    const q = calls.find((c) => /FROM stat_item_views/.test(c.sql))!;
    expect(q.sql).toMatch(/JOIN listings l ON l\.id = v\.listing_id/);
    expect(q.sql).toMatch(/v\.bot = 0 AND v\.own = 0/);
    // человек = браузер исполнил маячок (та же методика, что в медиаките):
    // ползунки с браузерными User-Agent без JavaScript в отчёт не попадают
    expect(q.sql).toMatch(/JOIN stat_js j ON j\.day = v\.day AND j\.vid = v\.vid/);
    // браузерные автоматы (headless, исполняющий JS-маячок) — не люди
    expect(q.sql).toContain('stat_js_flags');
    expect(q.sql).toMatch(/GROUP BY v\.listing_id/);
    expect(q.sql).toMatch(/ORDER BY human_views DESC/);
    expect(q.params[0]).toBe(10);
  });

  it('views в отчёте — честное число людей, а не сырой счётчик', async () => {
    // подделка возвращает строку заявки с сырым views=99 и human_views=5
    const calls: Call[] = [];
    const make = (sql: string) => {
      const call: Call = { sql, params: [] };
      calls.push(call);
      const stmt = {
        bind(...params: unknown[]) { call.params = params; return stmt; },
        async all() { return { results: [{ ...ROW, human_views: 5 }] }; },
        async first() { return null; },
        async run() { return { meta: { changes: 0 } }; },
      };
      return stmt;
    };
    const env = { DB: { prepare: make } } as unknown as Env;
    const rows = await listMostViewed(env, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.views).toBe(5);
    expect(rows[0]!.fromCity).toBe('Минск');
  });
});

describe('воркер пишет просмотр заявки на обоих путях', () => {
  async function callWorker(path: string, ua: string) {
    const { env, calls } = recEnv({ ...ROW });
    const pending: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => { pending.push(p.catch(() => undefined)); },
      passThroughOnException: () => undefined,
    };
    (globalThis as Record<string, unknown>).caches = {
      default: { match: async () => undefined, put: async () => undefined },
    };
    const fn = (worker as unknown as { fetch: (r: Request, e: Env, c: unknown) => Promise<Response> }).fetch;
    const res = await fn(new Request(`https://pop-utka.app${path}`, { headers: { 'user-agent': ua } }), env, ctx);
    await Promise.all(pending);
    delete (globalThis as Record<string, unknown>).caches;
    return { res, calls };
  }

  it('прямой заход на /item/:id (SSR) — просмотр засчитан, человек', async () => {
    const { res, calls } = await callWorker(`/item/${ROW.id}`, HUMAN);
    expect(res.status).toBe(200);
    const ins = itemInserts(calls);
    expect(ins).toHaveLength(1);
    expect(ins[0]!.params[1]).toBe(ROW.id);
    expect(ins[0]!.params[3]).toBe(0); // bot
  });

  it('YandexBot на /item/:id — записан с bot=1 (отчёт исключит)', async () => {
    const { calls } = await callWorker(`/item/${ROW.id}`, BOT);
    const ins = itemInserts(calls);
    expect(ins).toHaveLength(1);
    expect(ins[0]!.params[3]).toBe(1);
  });

  it('клик внутри сайта (API /api/listings/:id) — просмотр засчитан', async () => {
    const { res, calls } = await callWorker(`/api/listings/${ROW.id}`, HUMAN);
    expect(res.status).toBe(200);
    const ins = itemInserts(calls);
    expect(ins).toHaveLength(1);
    expect(ins[0]!.params[1]).toBe(ROW.id);
    expect(ins[0]!.params[4]).toBe(0); // own
  });

  it('404 карточки просмотр не пишет', async () => {
    const { env, calls } = recEnv(null); // заявки нет
    const pending: Array<Promise<unknown>> = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => { pending.push(p.catch(() => undefined)); }, passThroughOnException: () => undefined };
    (globalThis as Record<string, unknown>).caches = {
      default: { match: async () => undefined, put: async () => undefined },
    };
    const fn = (worker as unknown as { fetch: (r: Request, e: Env, c: unknown) => Promise<Response> }).fetch;
    await fn(new Request(`https://pop-utka.app/api/listings/${ROW.id}`, { headers: { 'user-agent': HUMAN } }), env, ctx);
    await Promise.all(pending);
    delete (globalThis as Record<string, unknown>).caches;
    expect(itemInserts(calls)).toHaveLength(0);
  });
});

/* --------- вкладка «на доске»: то же число, что в отчёте (v0.4.75) --------- */

describe('listAdminBoard: колонка просмотров — люди из отчёта, а не сырой счётчик', () => {
  function boardEnv(human: number | null | 'throw') {
    const calls: Call[] = [];
    const make = (sql: string) => {
      const call: Call = { sql, params: [] };
      calls.push(call);
      const stmt = {
        bind(...params: unknown[]) { call.params = params; return stmt; },
        async all() {
          if (/PRAGMA table_info/.test(sql)) return { results: [] };
          if (/SELECT v\.listing_id, COUNT\(\*\) AS n/.test(sql)) {
            if (human === 'throw') throw new Error('статистики ещё нет');
            return { results: human == null ? [] : [{ listing_id: ROW.id, n: human }] };
          }
          if (/SELECT \* FROM listings/.test(sql)) return { results: [{ ...ROW, views: 99 }] };
          return { results: [] };
        },
        async first() { return null; },
        async run() { return { meta: { changes: 1 } }; },
      };
      return stmt;
    };
    const env = {
      DB: { prepare: make, batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())) },
      KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
      ASSETS: { fetch: async () => new Response(SHELL, { status: 200 }) },
      SITE_URL: 'https://pop-utka.app',
    } as unknown as Env;
    return { env, calls };
  }

  it('строка доски получает человеческие просмотры из stat_item_views', async () => {
    const { env, calls } = boardEnv(7);
    const rows = await listAdminBoard(env, 200);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.views, 'сырое 99 заменено честным числом людей').toBe(7);
    const q = calls.find((c) => /SELECT v\.listing_id, COUNT\(\*\) AS n/.test(c.sql))!;
    expect(q.sql).toContain('JOIN stat_js j');
    expect(q.params).toEqual([ROW.id]);
  });

  it('заявку никто не открывал — ноль, а не сырой счётчик', async () => {
    const { env } = boardEnv(null);
    expect((await listAdminBoard(env, 200))[0]!.views).toBe(0);
  });

  it('таблицы статистики ещё нет — строки не ломаются, счётчик как есть', async () => {
    const { env } = boardEnv('throw');
    expect((await listAdminBoard(env, 200))[0]!.views).toBe(99);
  });
});

describe('чистка: метки маячка живут столько, сколько просмотры заявок', () => {
  it('stat_js — 400 дней (отчёт джойнит за всё время), stat_js_ym — 90', async () => {
    const { env, calls } = recEnv();
    await pruneVisitStats(env);
    const js = calls.find((c) => /DELETE FROM stat_js WHERE/.test(c.sql))!;
    expect(js.sql).toContain('-400 days');
    const ym = calls.find((c) => /DELETE FROM stat_js_ym/.test(c.sql))!;
    expect(ym.sql).toContain('-90 days');
  });
});

describe('itemViewWindows — сколько объявлений посмотрели сегодня / вчера / за 7 дней', () => {
  /** Подделка D1: три запроса функции отвечают своими строками. */
  function winEnv(days: unknown[], week: unknown[], rows: unknown[]) {
    const calls: Call[] = [];
    const make = (sql: string) => {
      const call: Call = { sql, params: [] };
      calls.push(call);
      const stmt = {
        bind(...params: unknown[]) { call.params = params; return stmt; },
        async all() {
          if (/GROUP BY day ORDER BY day/.test(sql)) return { results: days };
          if (/COUNT\(\*\) AS views, COUNT\(DISTINCT v\.listing_id\) AS listings/.test(sql)) return { results: week };
          return { results: rows };
        },
        async first() { return null; },
        async run() { return { meta: { changes: 0 } }; },
      };
      return stmt;
    };
    const env = { DB: { prepare: make } } as unknown as Env;
    return { env, calls };
  }

  const DAY_ROWS = [
    { id: 'aaa', from_city: 'Минск', to_city: 'Варшава', status: 'published', departure_date: '2030-05-20', created_at: '2026-10-01T08:00:00.000Z', today: 4, yesterday: 7, week: 21, total: 142 },
    { id: 'bbb', from_city: 'Брест', to_city: 'Тересполь', status: 'expired', departure_date: null, created_at: '2026-10-02T08:00:00.000Z', today: 0, yesterday: 1, week: 3, total: 8 },
  ];

  it('сутки — по Минску (МСК), а не по UTC-дню хранения', async () => {
    const { env, calls } = winEnv([], [], []);
    const now = Date.now();
    const w = await itemViewWindows(env, 12);
    // stat_item_views.day пишется по UTC: окно берётся из ts со сдвигом +3
    for (const c of calls) {
      expect(c.sql).toContain("date(v.ts, '+3 hours')");
      expect(c.sql).toMatch(/v\.bot = 0 AND v\.own = 0/);
    }
    expect(w.todayDay).toBe(mskDayIso(now));
    expect(w.yesterdayDay).toBe(mskDayIso(now - 86400000));
    expect(w.sinceDay).toBe(mskDayIso(now - 6 * 86400000));
    // колонки «сегодня» и «вчера» в строках — те же МСК-сутки, а не v.day
    const rowQ = calls.find((c) => /GROUP BY l\.id/.test(c.sql))!;
    for (const col of ['today', 'yesterday']) {
      expect(rowQ.sql, `колонка ${col} по МСК`).toMatch(
        new RegExp(`CASE WHEN date\\(v\\.ts, '\\+3 hours'\\) = \\? THEN 1 ELSE 0 END\\), 0\\) AS ${col}`)
      );
    }
    expect(rowQ.sql.split("date(v.ts, '+3 hours')").length - 1, 'сдвигов МСК в запросе строк').toBe(3);
  });

  it('люди — в смысле медиакита (LIVE_JOIN), без скрытых и удалённых заявок', async () => {
    const { env, calls } = winEnv([], [], []);
    await itemViewWindows(env, 12);
    for (const c of calls) {
      expect(c.sql).toMatch(/JOIN stat_js j ON j\.day = v\.day AND j\.vid = v\.vid/);
      expect(c.sql).toContain('stat_js_flags');
    }
    const rows = calls.find((c) => /GROUP BY l\.id/.test(c.sql))!;
    expect(rows.sql).toMatch(/l\.status IN \('published', 'expired'\)/);
    expect(rows.sql).toMatch(/l\.hidden IS NULL OR l\.hidden != 1/);
    // «всего за время» считается тем же джойном, но по своему алиасу
    expect(rows.sql).toMatch(/FROM stat_item_views v2 JOIN stat_js j ON j\.day = v2\.day/);
  });

  it('окна дня: сегодня и вчера выделены из семи суток, параметры — границы окна', async () => {
    const { env, calls } = winEnv([], [], []);
    const w = await itemViewWindows(env, 12);
    const rows = calls.find((c) => /GROUP BY l\.id/.test(c.sql))!;
    expect(rows.params).toEqual([w.todayDay, w.yesterdayDay, w.sinceDay, 12]);
    expect(rows.sql).toMatch(/ORDER BY week DESC, today DESC, total DESC/);
  });

  it('строки и сутки разбираются в числа: просмотры, объявления, окно по дням', async () => {
    const now = Date.now();
    const today = mskDayIso(now);
    const yesterday = mskDayIso(now - 86400000);
    const { env } = winEnv(
      [
        { day: yesterday, views: 7, listings: 3 },
        { day: today, views: 4, listings: 2 },
      ],
      [{ views: 24, listings: 5 }],
      DAY_ROWS
    );
    const w = await itemViewWindows(env, 12);
    expect(w.today).toEqual({ day: today, views: 4, listings: 2 });
    expect(w.yesterday).toEqual({ day: yesterday, views: 7, listings: 3 });
    expect(w.week).toEqual({ views: 24, listings: 5 });
    // сутки окна идут старые → новые, как поток заявок в админке
    expect(w.days.map((d) => d.day)).toEqual([yesterday, today]);
    expect(w.rows).toHaveLength(2);
    expect(w.rows[0]).toEqual({
      id: 'aaa', fromCity: 'Минск', toCity: 'Варшава', status: 'published',
      departureDate: '2030-05-20', createdAt: '2026-10-01T08:00:00.000Z',
      today: 4, yesterday: 7, week: 21, total: 142,
    });
    expect(w.rows[1]!.departureDate).toBeNull();
  });

  it('за сегодня живых просмотров не было — today null, а не «нет данных»', async () => {
    const now = Date.now();
    const { env } = winEnv([{ day: mskDayIso(now - 86400000), views: 7, listings: 3 }], [], []);
    const w = await itemViewWindows(env, 12);
    expect(w.today).toBeNull();
    expect(w.yesterday!.views).toBe(7);
    expect(w.rows).toEqual([]);
  });

  it('лимит зажат: 200 строк не отдаём, 0 не просим', async () => {
    const { env, calls } = winEnv([], [], []);
    await itemViewWindows(env, 200);
    const rowQ = calls.find((c) => /GROUP BY l\.id/.test(c.sql))!;
    expect(rowQ.params[3]).toBe(50);
    calls.length = 0;
    await itemViewWindows(env, 0);
    expect(calls.find((c) => /GROUP BY l\.id/.test(c.sql))!.params[3]).toBe(1);
  });
});

describe('mergeViewed — топ «за всё время» и окно «сегодня / вчера / 7 дней» в одной таблице', () => {
  const all = (id: string, views: number) => ({
    id, fromCity: 'Минск', toCity: 'Варшава', views, status: 'published',
    departureDate: null, createdAt: '2026-10-01T08:00:00.000Z',
  });
  const win = (id: string, over: Record<string, number> = {}) => ({
    id, fromCity: 'Брест', toCity: 'Тересполь', status: 'published', departureDate: null,
    createdAt: '2026-10-02T08:00:00.000Z', today: 0, yesterday: 0, week: 0, total: 0, ...over,
  });

  it('сверху — кого смотрят на этой неделе, даже если за всё время он не в топе', () => {
    const rows = mergeViewed(
      [all('old-hit', 400), all('quiet', 5)],
      { rows: [win('old-hit', { week: 1 }), win('fresh', { week: 9, today: 3, total: 9 })] } as never
    );
    expect(rows.map((r) => r.id)).toEqual(['fresh', 'old-hit', 'quiet']);
    expect(rows[0]!.week).toBe(9);
    expect(rows[0]!.today).toBe(3);
    expect(rows[0]!.path).toBe('/item/fresh');
    // заявка из топа «за всё время» не потерялась, её окна подставились
    expect(rows[1]!.views).toBe(400);
    expect(rows[1]!.week).toBe(1);
  });

  it('«всего» из окна свежее топа: одинаковый джойн, одно число', () => {
    const rows = mergeViewed([all('x', 12)], { rows: [win('x', { week: 2, total: 15 })] } as never);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.views).toBe(15);
    expect(rows[0]!.week).toBe(2);
  });

  it('нулевое «всего» из окна не затирает топ (иначе число обнулилось бы)', () => {
    const rows = mergeViewed([all('x', 12)], { rows: [win('x', { week: 2, total: 0 })] } as never);
    expect(rows[0]!.views).toBe(12);
  });

  it('окна не приехали (сервер старше сборки) — топ как есть, нули в колонках', () => {
    const rows = mergeViewed([all('x', 12), all('y', 3)], null);
    expect(rows.map((r) => [r.id, r.views, r.week])).toEqual([['x', 12, 0], ['y', 3, 0]]);
  });

  it('таблица не резиновая: больше 15 строк не отдаём', () => {
    const many = Array.from({ length: 20 }, (_, i) => all(`id-${i}`, 100 - i));
    expect(mergeViewed(many, null)).toHaveLength(15);
  });
});
