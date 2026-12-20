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
import { countHumanItemViews, itemViewWindows, listAdminBoard, listMostViewed } from '../src/store';
import { mskDayIso } from '../src/util';
import worker, { mergeViewed } from '../src/index';

interface Call { sql: string; params: unknown[] }

const HUMAN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36';
const BOT = 'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)';
const SHELL = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

/** Заглушка D1+KV: запоминает SQL и параметры. first() отвечает строкой заявки.
 *  itemChanges — сколько строк добавил INSERT OR IGNORE в stat_item_views:
 *  1 значит «первый просмотр этого человека за сутки», 0 — «строка уже была». */
function recEnv(listingRow: Record<string, unknown> | null = null, itemChanges = 1) {
  const calls: Call[] = [];
  const kv = new Map<string, string>();
  const make = (sql: string) => {
    const call: Call = { sql, params: [] };
    calls.push(call);
    const stmt = {
      bind(...params: unknown[]) { call.params = params; return stmt; },
      async run() {
        return { meta: { changes: /INSERT OR IGNORE INTO stat_item_views/.test(sql) ? itemChanges : 1 } };
      },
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
  async function callWorker(path: string, ua: string, itemChanges = 1) {
    const { env, calls } = recEnv({ ...ROW }, itemChanges);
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

  /* Сырой listings.views (его видно на доске в режиме «сырые данные») крутится
     теперь по тому же признаку, что и честный счётчик: строка stat_item_views
     добавилась — значит это первый просмотр этого человека за сутки (0.4.92). */
  const bumps = (calls: Call[]) => calls.filter((c) => /UPDATE listings SET views = views \+ 1/.test(c.sql));

  it('клик внутри сайта: первый просмотр за сутки даёт +1 к сырому счётчику', async () => {
    const { calls } = await callWorker(`/api/listings/${ROW.id}`, HUMAN, 1);
    expect(bumps(calls)).toHaveLength(1);
    expect(bumps(calls)[0]!.params[0]).toBe(ROW.id);
  });

  it('повторный клик того же человека (строка уже есть) счётчик не накручивает', async () => {
    const { calls } = await callWorker(`/api/listings/${ROW.id}`, HUMAN, 0);
    expect(itemInserts(calls), 'просмотр при этом записан (INSERT OR IGNORE)').toHaveLength(1);
    expect(bumps(calls), 'обновление страницы и повторные клики — без накрутки').toHaveLength(0);
  });

  it('прямой заход (SSR /item/:id) сырой счётчик не крутит — как и раньше', async () => {
    const { calls } = await callWorker(`/item/${ROW.id}`, HUMAN, 1);
    expect(itemInserts(calls), 'просмотр засчитан').toHaveLength(1);
    expect(bumps(calls), 'счётчик — только для клика внутри сайта').toHaveLength(0);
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
          if (/GROUP BY msk_day ORDER BY msk_day/.test(sql)) return { results: days };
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
      // сутки, итоги недели и строки — про один и тот же набор объявлений
      expect(c.sql, 'фильтр заявок во всех трёх запросах').toMatch(/l\.status IN \('published', 'expired'\)/);
      expect(c.sql).toMatch(/l\.hidden IS NULL OR l\.hidden != 1/);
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
    // в запросе два стола с колонкой day (stat_item_views и stat_js из
    // LIVE_JOIN): голое `GROUP BY day` SQLite отклоняет как ambiguous column
    const dayQ = calls.find((c) => /GROUP BY msk_day/.test(c.sql))!;
    expect(dayQ.sql).not.toMatch(/GROUP BY day/);
    expect(dayQ.sql).not.toMatch(/ORDER BY day/);
  });

  it('строки и сутки разбираются в числа: просмотры, объявления, окно по дням', async () => {
    const now = Date.now();
    const today = mskDayIso(now);
    const yesterday = mskDayIso(now - 86400000);
    const { env } = winEnv(
      [
        { msk_day: yesterday, views: 7, listings: 3 },
        { msk_day: today, views: 4, listings: 2 },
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
    const { env } = winEnv([{ msk_day: mskDayIso(now - 86400000), views: 7, listings: 3 }], [], []);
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

/* ---- тот же отчёт на настоящем SQLite ----
 * Фейковая D1 выше запоминает SQL, но не исполняет его, поэтому `GROUP BY day`
 * при двух столах с колонкой day (stat_item_views и stat_js из LIVE_JOIN)
 * уехал в прод как «ambiguous column name: day»: itemViewWindows падал,
 * `.catch(() => null)` причину глотал, и блок «Самые просматриваемые» молча
 * показывал прежнюю таблицу без окон (v0.4.80–0.4.81). Здесь SQL исполняется.
 * node:sqlite есть в Node 22.5+; на более старом Node блок пропускается, а
 * форму запросов держат проверки выше. */
type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...p: unknown[]): Array<Record<string, unknown>>;
    get(...p: unknown[]): Record<string, unknown> | undefined;
    run(...p: unknown[]): void;
  };
};
/* Через process.getBuiltinModule, а не import: vite не резолвит динамический
   import('node:sqlite'), а статический уронил бы весь файл на Node < 22.5. */
const Sqlite = (typeof (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule === 'function'
  ? ((process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule('node:sqlite') as
      { DatabaseSync?: new (p: string) => SqliteDb } | undefined)
  : undefined)?.DatabaseSync ?? null;

/** Схема — дословно как в ensureStatTables (src/visit-stats.ts). */
const SQLITE_SCHEMA = `
CREATE TABLE stat_views (id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, day TEXT NOT NULL, vid TEXT NOT NULL, kind TEXT NOT NULL,
  bot INTEGER NOT NULL DEFAULT 0, country TEXT, device TEXT, os TEXT,
  dc INTEGER NOT NULL DEFAULT 0, ref_group TEXT, ref_host TEXT);
CREATE TABLE stat_own (vid TEXT PRIMARY KEY, added_at TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE stat_js (day TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID;
CREATE TABLE stat_js_flags (day TEXT NOT NULL, vid TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0,
  flags TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID;
CREATE TABLE stat_item_views (day TEXT NOT NULL, listing_id TEXT NOT NULL, vid TEXT NOT NULL,
  bot INTEGER NOT NULL DEFAULT 0, own INTEGER NOT NULL DEFAULT 0, ts TEXT NOT NULL,
  PRIMARY KEY (day, listing_id, vid));
CREATE TABLE listings (id TEXT PRIMARY KEY, type TEXT, from_city TEXT, to_city TEXT, stops TEXT,
  status TEXT, departure_date TEXT, recurring TEXT, weight_kg REAL, price TEXT, description TEXT,
  phone TEXT, telegram TEXT, source TEXT, created_at TEXT, published_at TEXT, views INTEGER,
  by_admin INTEGER, hidden INTEGER)`;

function sqliteEnv() {
  const db = new Sqlite!(':memory:');
  db.exec(SQLITE_SCHEMA);
  const make = (sql: string) => {
    const st = {
      params: [] as unknown[],
      bind(...p: unknown[]) { st.params = p; return st; },
      async all() { return { results: db.prepare(sql).all(...st.params) }; },
      async first() { return db.prepare(sql).get(...st.params) ?? null; },
      async run() { db.prepare(sql).run(...st.params); return { meta: { changes: 1 } }; },
    };
    return st;
  };
  return { db, env: { DB: { prepare: make } } as unknown as Env };
}

describe.skipIf(!Sqlite)('itemViewWindows на настоящем SQLite (SQL исполняется)', () => {
  const iso = (daysAgo: number, hour = 12) => {
    const d = new Date(Date.now() - daysAgo * 86400000);
    return `${d.toISOString().slice(0, 11)}${String(hour).padStart(2, '0')}:00:00.000Z`;
  };
  const utcDay = (daysAgo: number, hour = 12) => iso(daysAgo, hour).slice(0, 10);

  /** Живая, архивная и скрытая заявки; четвёртую «удаляем», не заводя строку. */
  function fixture() {
    const { db, env } = sqliteEnv();
    const listing = db.prepare(
      `INSERT INTO listings (id, type, from_city, to_city, stops, status, departure_date, description,
                              source, created_at, published_at, views, by_admin, hidden)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    );
    const add = (id: string, from: string, to: string, status: string, hidden: number, daysAgo: number) =>
      listing.run(id, 'offer', from, to, '[]', status, null, 'еду', 'telegram', iso(daysAgo), iso(daysAgo), 99, 0, hidden);
    add('live', 'Прага', 'Москва', 'published', 0, 30);
    add('arch', 'Варшава', 'Брест', 'expired', 0, 20);
    add('hid', 'Минск', 'Вильнюс', 'published', 1, 10);
    const js = db.prepare('INSERT INTO stat_js (day, vid) VALUES (?,?)');
    const view = db.prepare('INSERT INTO stat_item_views (day, listing_id, vid, bot, own, ts) VALUES (?,?,?,?,?,?)');
    const put = (daysAgo: number, listingId: string, vid: string, over: { bot?: number; own?: number; hour?: number } = {}) => {
      const hour = over.hour ?? 12;
      js.run(utcDay(daysAgo, hour), vid);
      view.run(utcDay(daysAgo, hour), listingId, vid, over.bot ?? 0, over.own ?? 0, iso(daysAgo, hour));
    };
    return { db, env, put };
  }

  it('запросы исполняются без ошибки и считают только живых людей', async () => {
    const { env, put } = fixture();
    put(0, 'live', 'a1'); put(0, 'live', 'a2');
    put(0, 'live', 'bot1', { bot: 1 });   // робот по User-Agent
    put(0, 'arch', 'own1', { own: 1 });   // собственный заход владельца
    put(0, 'hid', 'h1');                  // скрытая заявка
    put(0, 'gone', 'd1');                 // заявку удалили — строки в listings нет
    const w = await itemViewWindows(env, 12);
    expect(w.today, 'сегодня: два человека на одну живую заявку').toEqual({ day: w.todayDay, views: 2, listings: 1 });
    expect(w.rows.map((r) => r.id)).toEqual(['live']);
    expect(w.rows[0]!.total).toBe(2);
  });

  it('сутки по МСК: заход в 22:00 UTC попадает в следующий день Минска', async () => {
    const { env, put } = fixture();
    put(2, 'live', 'night', { hour: 22 }); // 22:00 UTC = 01:00 МСК суток «вчера»
    put(2, 'live', 'noon', { hour: 12 });  // 12:00 UTC = 15:00 МСК, сутки «позавчера»
    const w = await itemViewWindows(env, 12);
    expect(w.yesterdayDay).toBe(mskDayIso(Date.now() - 86400000));
    expect(w.yesterday!.views, 'ночной заход уехал во вчерашние сутки МСК').toBe(1);
    const twoDaysAgo = mskDayIso(Date.now() - 2 * 86400000);
    expect(w.days.find((d) => d.day === twoDaysAgo)!.views).toBe(1);
    // сутки окна идут старые → новые, как поток заявок в админке
    const days = w.days.map((d) => d.day);
    expect(days).toEqual([...days].sort());
  });

  it('итоги недели, сутки и таблица — про один и тот же набор объявлений', async () => {
    const { env, put } = fixture();
    for (const d of [0, 1, 2, 3]) { put(d, 'live', `p${d}`); put(d, 'live', `q${d}`); }
    put(1, 'arch', 'r1');
    put(1, 'hid', 'hidden1');
    put(9, 'live', 'old1');                // вне окна 7 дней
    const w = await itemViewWindows(env, 12);
    expect(w.week).toEqual({ views: 9, listings: 2 });
    // сумма суток окна равна итогам недели — выборка одна
    expect(w.days.reduce((a, d) => a + d.views, 0)).toBe(w.week.views);
    expect(w.rows.map((r) => [r.id, r.week, r.today, r.total]))
      .toEqual([['live', 8, 2, 9], ['arch', 1, 0, 1]]);
    // скрытая заявка не попала ни в строки, ни в итоги
    expect(w.days.some((d) => d.listings > 2)).toBe(false);
    expect(w.rows.some((r) => r.id === 'hid')).toBe(false);
  });

  it('отчёт «за всё время» на том же SQLite: те же люди, те же заявки', async () => {
    const { env, put } = fixture();
    put(0, 'live', 'a1'); put(0, 'live', 'a2'); put(40, 'live', 'a3');
    put(0, 'arch', 'b1');
    put(0, 'hid', 'h1');
    put(0, 'gone', 'd1');
    put(0, 'live', 'bot1', { bot: 1 });
    const top = await listMostViewed(env, 10);
    expect(top.map((l) => [l.id, l.views])).toEqual([['live', 3], ['arch', 1]]);
    // окна суток при этом видят только последние семь дней
    const w = await itemViewWindows(env, 12);
    expect(w.rows.map((r) => [r.id, r.week, r.total])).toEqual([['live', 2, 3], ['arch', 1, 1]]);
  });

  it('старый просмотр вне окна: «сегодня» пусто, но «всего» его помнит', async () => {
    const { env, put } = fixture();
    put(30, 'live', 'ancient');
    const w = await itemViewWindows(env, 12);
    expect(w.today).toBeNull();
    expect(w.week).toEqual({ views: 0, listings: 0 });
    expect(w.rows, 'в окне строк нет: объявление смотрели месяц назад').toEqual([]);
  });
});

describe.skipIf(!Sqlite)('медиакит: просмотры карточек людьми — те же люди, что в отчёте, окно 30 дней', () => {
  const iso = (daysAgo: number, hour = 12) => {
    const d = new Date(Date.now() - daysAgo * 86400000);
    return `${d.toISOString().slice(0, 11)}${String(hour).padStart(2, '0')}:00:00.000Z`;
  };
  const utcDay = (daysAgo: number, hour = 12) => iso(daysAgo, hour).slice(0, 10);

  function fx() {
    const { db, env } = sqliteEnv();
    db.prepare(
      `INSERT INTO listings (id, type, from_city, to_city, stops, status, departure_date, description,
                              source, created_at, published_at, views, by_admin, hidden)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run('live', 'offer', 'Прага', 'Москва', '[]', 'published', null, 'еду', 'telegram', iso(40), iso(40), 0, 0, 0);
    const view = db.prepare('INSERT INTO stat_item_views (day, listing_id, vid, bot, own, ts) VALUES (?,?,?,?,?,?)');
    const js = db.prepare('INSERT INTO stat_js (day, vid) VALUES (?,?)');
    const flags = db.prepare('INSERT INTO stat_js_flags (day, vid, score, flags, updated_at) VALUES (?,?,?,?,?)');
    /** Человек: маячок исполнен (есть строка stat_js за те же сутки и vid). */
    const human = (daysAgo: number, vid: string) => {
      js.run(utcDay(daysAgo), vid);
      view.run(utcDay(daysAgo), 'live', vid, 0, 0, iso(daysAgo));
    };
    /** Загрузка карточки без JavaScript: превью ссылки в мессенджере, краулер
     *  с браузерным User-Agent — строка просмотра есть, маячка нет. */
    const noJs = (daysAgo: number, vid: string) => view.run(utcDay(daysAgo), 'live', vid, 0, 0, iso(daysAgo));
    return { db, env, human, noJs, view, flags };
  }

  it('загрузка карточки без маячка — не человек: превью ссылок не в счёт', async () => {
    // письмо владельца 09.12.2026: «просмотров карточек» стало в десятки раз
    // больше за месяц. Причина — медиакит считал строки stat_item_views без
    // джойна с маячком: каждое превью ссылки на /item в мессенджере (браузерный
    // User-Agent, JavaScript не исполняется) попадало в «людей»
    const { env, human, noJs } = fx();
    human(1, 'person1');
    noJs(1, 'tg-preview1');
    noJs(1, 'tg-preview2');
    expect(await countHumanItemViews(env, 30), 'человек один, превью — не люди').toBe(1);
  });

  it('роботы, владелец и браузерные автоматы не входят', async () => {
    const { env, human, view, flags, db } = fx();
    human(2, 'person1');
    view.run(utcDay(2), 'live', 'bot', 1, 0, iso(2));            // робот по User-Agent
    view.run(utcDay(2), 'live', 'owner', 0, 1, iso(2));          // визит владельца
    db.prepare('INSERT INTO stat_js (day, vid) VALUES (?,?)').run(utcDay(2), 'farm');
    flags.run(utcDay(2), 'farm', 4, 'webdriver,tz', iso(2));     // ферма с маячком
    view.run(utcDay(2), 'live', 'farm', 0, 0, iso(2));
    expect(await countHumanItemViews(env, 30)).toBe(1);
  });

  it('окно 30 суток: старое остаётся в отчёте, но не в медиаките', async () => {
    const { env, human } = fx();
    human(5, 'recent');
    human(40, 'old'); // заявка создана 40 дней назад, просмотр тоже давний
    expect(await countHumanItemViews(env, 30), 'медиакит — только окно').toBe(1);
    const rep = await listMostViewed(env, 10);
    expect(rep[0]!.views, 'отчёт «Самые просматриваемые» — за всё время хранения').toBe(2);
  });

  it('число медиакита равно сумме живых просмотров отчёта за окно', async () => {
    const { env, human, noJs } = fx();
    human(1, 'a'); human(1, 'b'); human(3, 'c'); noJs(2, 'p');
    const rep = await listMostViewed(env, 10);
    expect(rep[0]!.views, 'отчёт без окна: три человека').toBe(3);
    expect(await countHumanItemViews(env, 30), 'то же число за 30 дней').toBe(rep[0]!.views);
    expect(await countHumanItemViews(env, 2), 'окно 2 суток — только свежие').toBe(2);
  });
});
