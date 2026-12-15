/**
 * Скорость отчётов статистики (0.4.90).
 *
 * Повод — жалоба владельца 15.12.2026: «/mediakit при переключении периодов
 * 24 часа / 7 дней / 30 дней грузится пять секунд и больше». Замер на
 * локальном SQLite с объёмами, близкими к проду (stat_views ≈ 160 тыс. строк,
 * stat_item_views ≈ 300 тыс., listings ≈ 100 тыс.) показал три причины:
 *
 *  1. диагностика когорт соединяет stat_item_views с посетителем дня по паре
 *     (day, vid), а первичный ключ таблицы — (day, listing_id, vid): на каждую
 *     пару перечитывались ВСЕ просмотры суток. 659 и 344 мс на два запроса;
 *     с индексом idx_stat_item_views_day_vid — 26 и 27 мс;
 *  2. сводка доски считала окно 30 суток выражением datetime(created_at) — по
 *     выражению индекс не используется, и планировщик читал почти всю таблицу
 *     заявок (77 + 38 + 39 мс). MATERIALIZED-CTE с грубой границей по голому
 *     created_at даёт 11 + 10 + 7 мс при тех же результатах;
 *  3. агрегаты страницы шли друг за другом: сводка доски, потом аудитория,
 *     потом настройка Метрики, потом когорты. Теперь они начинаются
 *     одновременно, и страница ждёт самый долгий, а не сумму.
 *
 * Методика подсчёта не менялась: точные условия окон остались прежними,
 * грубые границы заведомо шире и только сужают объём чтения. Это и проверяют
 * тесты ниже — на граничных датах, где ошибка запаса сразу срезала бы живые
 * строки и изменила числа.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

/* src/og тянет resvg.wasm — vite в тестах wasm не грузит. */
vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));

import type { Env } from '../src/types';
import worker from '../src/index';
import {
  clearExcludedCountriesCache, diagnoseCountryCohorts, ensureStatTables,
} from '../src/visit-stats';
import { countHumanItemViews, ensureStatsTable } from '../src/store';
import { gatherMediaStats, mediaCookieValue } from '../src/mediakit';

const VISIT_STATS_SRC = readFileSync(new URL('../src/visit-stats.ts', import.meta.url), 'utf8');
const MIGRATION = readFileSync(new URL('../migrations/0014_stats_speed.sql', import.meta.url), 'utf8');

const DAY = 86400000;
const isoAgo = (ms: number) => new Date(Date.now() - ms).toISOString();
const dayOf = (ts: string) => ts.slice(0, 10);

/* ------------------------ настоящий SQLite ------------------------ */

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...p: unknown[]): Array<Record<string, unknown>>;
    get(...p: unknown[]): Record<string, unknown> | undefined;
    run(...p: unknown[]): { changes: number };
  };
};
/* Через process.getBuiltinModule: vite не резолвит import('node:sqlite'). */
const Sqlite = (typeof (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule === 'function'
  ? ((process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule('node:sqlite') as
      { DatabaseSync?: new (p: string) => SqliteDb } | undefined)
  : undefined)?.DatabaseSync ?? null;

/** Заявки — как в 0001_init.sql плюс колонки поздних миграций: без таблицы
 *  listings не отработает ensureStatTables (он засеивает stat_bot_chats из
 *  истории объявлений). Индексы тоже продные: на них смотрит планировщик. */
const LISTINGS_DDL = `
CREATE TABLE IF NOT EXISTS listings (
  id TEXT PRIMARY KEY, type TEXT NOT NULL, from_city TEXT NOT NULL, to_city TEXT NOT NULL,
  departure_date TEXT, recurring TEXT, weight_kg REAL, price TEXT, description TEXT NOT NULL,
  phone TEXT, telegram TEXT, status TEXT NOT NULL DEFAULT 'pending',
  source TEXT NOT NULL DEFAULT 'site', source_chat TEXT, source_chat_id TEXT,
  source_message_id INTEGER, source_chat_username TEXT, source_thread_id INTEGER,
  by_admin INTEGER DEFAULT 0, hidden INTEGER DEFAULT 0, created_at TEXT NOT NULL,
  published_at TEXT, views INTEGER NOT NULL DEFAULT 0, from_city_lc TEXT, to_city_lc TEXT,
  description_lc TEXT, reject_reason TEXT, stops TEXT, route_lc TEXT, from_stops_lc TEXT,
  to_stops_lc TEXT);
CREATE INDEX IF NOT EXISTS idx_listings_status ON listings (status);
CREATE INDEX IF NOT EXISTS idx_listings_type ON listings (type);
CREATE INDEX IF NOT EXISTS idx_listings_route ON listings (from_city, to_city);
CREATE INDEX IF NOT EXISTS idx_listings_created ON listings (created_at DESC);
`;

interface Call { sql: string; params: unknown[] }

let shared: { db: SqliteDb; env: Env; calls: Call[] } | null = null;
let readyPromise: Promise<{ db: SqliteDb; env: Env; calls: Call[] }> | null = null;

/** Одна база на файл: ensureStatTables запоминает готовность на процесс, поэтому
 *  схему создаём один раз и в этих же тестах её и проверяем. */
function sqliteEnv() {
  if (!Sqlite) throw new Error('node:sqlite недоступен');
  if (shared) return shared;
  const db = new Sqlite(':memory:');
  db.exec(LISTINGS_DDL);
  const calls: Call[] = [];
  const make = (sql: string) => {
    const call: Call = { sql, params: [] };
    const stmt = {
      bind(...p: unknown[]) { call.params = p; return stmt; },
      async all() { calls.push(call); return { results: db.prepare(sql).all(...call.params) }; },
      async first() { calls.push(call); return db.prepare(sql).get(...call.params) ?? null; },
      async run() { calls.push(call); db.prepare(sql).run(...call.params); return { meta: { changes: 1 } }; },
    };
    return stmt;
  };
  const kv = new Map<string, string>();
  const env = {
    DB: {
      prepare: make,
      batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())),
    },
    KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
    SITE_URL: 'https://pop-utka.app',
    ADMIN_IDS: '42',
  } as unknown as Env;
  shared = { db, env, calls };
  return shared;
}

function envReady() {
  if (!readyPromise) {
    readyPromise = (async () => {
      const ctx = sqliteEnv();
      await ensureStatTables(ctx.env);
      // stats_daily/stats_months создаёт хранилище отдельно (ensureStatsTable)
      await ensureStatsTable(ctx.env);
      return ctx;
    })();
  }
  return readyPromise;
}

/** Живой человек: просмотр страницы + маячок, без провала проверки сигналами. */
function humanItemView(db: SqliteDb, msAgo: number, vid: string, listing = 'l1') {
  const ts = isoAgo(msAgo);
  const day = dayOf(ts);
  db.prepare('INSERT OR IGNORE INTO stat_js (day, vid) VALUES (?,?)').run(day, vid);
  db.prepare('INSERT OR IGNORE INTO stat_item_views (day, listing_id, vid, bot, own, ts) VALUES (?,?,?,?,?,?)')
    .run(day, listing, vid, 0, 0, ts);
}

function listing(db: SqliteDb, id: string, msAgo: number, over: Record<string, unknown> = {}) {
  const ts = isoAgo(msAgo);
  db.prepare(
    `INSERT OR IGNORE INTO listings (id, type, from_city, to_city, status, source, created_at,
       published_at, description, from_city_lc, to_city_lc, description_lc, stops)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`
  ).run(
    id, String(over.type ?? 'offer'), String(over.fromCity ?? 'Минск'), String(over.toCity ?? 'Варшава'),
    String(over.status ?? 'published'), String(over.source ?? 'telegram'), ts,
    over.status === 'rejected' ? null : ts, 'посылка', String(over.fromCity ?? 'Минск').toLowerCase(),
    String(over.toCity ?? 'Варшава').toLowerCase(), 'посылка', '[]'
  );
}

beforeEach(async () => {
  clearExcludedCountriesCache();
  if (!Sqlite) return;
  const { db, calls } = await envReady();
  calls.length = 0;
  for (const t of ['listings', 'stat_views', 'stat_js', 'stat_js_flags', 'stat_js_ym',
    'stat_item_views', 'stat_own', 'stats_daily', 'stat_actions']) {
    db.exec(`DELETE FROM ${t}`);
  }
});

/* ------------------------------------------------------------------ */
/* Индекс для соединения «просмотр карточки ↔ посетитель дня»          */
/* ------------------------------------------------------------------ */

describe.skipIf(!Sqlite)('индекс stat_item_views(day, vid)', () => {
  it('его создаёт и воркер, и миграция — иначе деплой оставит страницу медленной', () => {
    const ddl = 'CREATE INDEX IF NOT EXISTS idx_stat_item_views_day_vid ON stat_item_views(day, vid)';
    expect(VISIT_STATS_SRC, 'ensureStatTables создаёт индекс сам').toContain(ddl);
    expect(MIGRATION, 'миграция 0014 применяет его при деплое').toContain(ddl);
  });

  it('после ensureStatTables индекс есть в базе', async () => {
    const { db } = await envReady();
    const names = db.prepare(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'stat_item_views'"
    ).all().map((r) => String(r.name));
    expect(names).toContain('idx_stat_item_views_day_vid');
  });

  it('запросы когорт идут по индексу, а не перечитывают сутки на каждого посетителя', async () => {
    const { db, env, calls } = await envReady();
    // объём, на котором планировщик уже выбирает индекс: 200 суток истории
    db.exec('BEGIN');
    for (let d = 0; d < 200; d += 1) {
      for (let i = 0; i < 40; i += 1) humanItemView(db, d * DAY + i * 60000, `v${d}_${i}`, `l${i % 50}`);
    }
    db.exec('COMMIT');
    calls.length = 0;
    await diagnoseCountryCohorts(env, 7);
    const item = calls.filter((c) => /stat_item_views iv/.test(c.sql));
    expect(item.length, 'два запроса когорт про просмотры карточек').toBe(2);
    for (const c of item) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${c.sql}`).all(...c.params)
        .map((r) => String(r.detail)).join(' | ');
      expect(plan, `план запроса:\n${c.sql}`).toContain('idx_stat_item_views_day_vid');
      expect(plan, 'первичный ключ (day, listing_id, vid) не заменяет поиск по vid').not.toMatch(/SCAN iv/);
    }
  });
});

/* ------------------------------------------------------------------ */
/* Грубая граница окна: чисел не меняет                                */
/* ------------------------------------------------------------------ */

describe.skipIf(!Sqlite)('грубая граница окна не режет живые строки', () => {
  it('просмотры карточек людьми: граница ровно там, где и была', async () => {
    const { db, env, calls } = await envReady();
    humanItemView(db, 29 * DAY, 'recent');                     // в окне
    humanItemView(db, 30 * DAY - 4 * 3600000, 'edge');         // на самой границе 30 суток
    humanItemView(db, 31 * DAY, 'old');                        // за окном
    humanItemView(db, 40 * DAY, 'ancient');                    // далеко за окном
    expect(await countHumanItemViews(env, 30), 'граница окна и запас в двое суток').toBe(2);

    const q = calls.find((c) => /FROM stat_item_views/.test(c.sql))!;
    expect(q.sql, 'точное окно по ts осталось — методика не изменилась')
      .toContain(`datetime(v.ts) >= datetime('now', '-30 days')`);
    expect(q.sql, 'рядом появилась грубая граница по индексируемому day').toContain('v.day >= ?');
    expect(q.params, 'запас границы шире окна').toHaveLength(1);
    const coarse = String(q.params[0]);
    expect(coarse).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(coarse <= dayOf(isoAgo(31 * DAY)), 'граница не позже самого старого дня окна').toBe(true);
    expect(coarse <= dayOf(isoAgo(30 * DAY - 4 * 3600000)), 'пограничная строка не отрезана').toBe(true);
  });

  it('сводка доски: окно 30 суток то же, заявки вне окна не считаются', async () => {
    const { db, env, calls } = await envReady();
    listing(db, 'in-window', 29 * DAY, { fromCity: 'Минск', toCity: 'Варшава' });
    // заявка на самой границе окна: точное условие — now минус 30 суток плюс 3 часа
    listing(db, 'edge', 30 * DAY - 4 * 3600000, { fromCity: 'Брест', toCity: 'Люблин', status: 'expired' });
    // между грубой границей (33 суток) и точным окном (30 суток + 3 часа):
    // строка попадает в выборку CTE, но НЕ должна попасть в числа окна. Без
    // неё «забыли точное условие» осталось бы незамеченным
    listing(db, 'just-outside', 32 * DAY, { fromCity: 'Полоцк', toCity: 'Вильнюс' });
    listing(db, 'old', 40 * DAY, { fromCity: 'Москва', toCity: 'Рига' });
    listing(db, 'rejected', 5 * DAY, { fromCity: 'Гродно', toCity: 'Белосток', status: 'rejected' });

    const stats = await gatherMediaStats(env);
    expect(stats.last30.cities, 'города только из окна: Минск, Варшава, Брест, Люблин').toBe(4);
    expect(stats.topDirections.map((d) => `${d.from}→${d.to}`).sort())
      .toEqual(['Брест→Люблин', 'Минск→Варшава']);
    expect(stats.sources.reduce((a, s) => a + s.n, 0), 'заявок в окне две').toBe(2);

    const cityQ = calls.find((c) => /COUNT\(\*\) AS n FROM \(/.test(c.sql))!;
    expect(cityQ.sql, 'точный отбор окна остался').toContain(`datetime(created_at) >= datetime('now', '-30 days', '+3 hours')`);
    expect(cityQ.sql, 'сначала грубый диапазон по индексируемому created_at')
      .toContain('WITH recent AS MATERIALIZED');
    expect(cityQ.sql).toContain('created_at >= ?');
    expect(String(cityQ.params[0]), 'запас границы шире окна').toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(String(cityQ.params[0]) <= dayOf(isoAgo(31 * DAY))).toBe(true);
    // все три запроса окна читают одну и ту же выборку
    expect(calls.filter((c) => /WITH recent AS MATERIALIZED/.test(c.sql)).length).toBe(3);
  });
});

/* ------------------------------------------------------------------ */
/* Страница ждёт самый долгий агрегат, а не сумму                       */
/* ------------------------------------------------------------------ */

describe('агрегаты /mediakit начинаются одновременно', () => {
  /** Заглушка D1 с вентилем: тяжёлые запросы не отвечают, пока их не отпустят.
   *  Так видно, кто уже начал работу, а кто ещё ждёт своей очереди. */
  function gateEnv(over: Partial<Env> = {}) {
    const issued: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const heavy = (sql: string) => /FROM (stat_views|listings|stat_item_views)/.test(sql);
    const make = (sql: string) => {
      const stmt = {
        bind() { return stmt; },
        async all() { issued.push(sql); if (heavy(sql)) await gate; return { results: [] }; },
        async first() { issued.push(sql); if (heavy(sql)) await gate; return null; },
        async run() { issued.push(sql); return { meta: { changes: 1 } }; },
      };
      return stmt;
    };
    const kv = new Map<string, string>();
    const env = {
      DB: {
        prepare: make,
        batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())),
      },
      KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
      ASSETS: { fetch: async () => new Response('<html></html>', { status: 200 }) },
      SITE_URL: 'https://pop-utka.app',
      ADMIN_IDS: '42',
      MEDIA_LOGIN: 'partner',
      MEDIA_PASSWORD: 's3cret',
      ...over,
    } as unknown as Env;
    return { env, issued, release };
  }

  async function callWorker(env: Env, url: string, init: RequestInit = {}) {
    const pending: Array<Promise<unknown>> = [];
    const ctx = {
      waitUntil: (p: Promise<unknown>) => { pending.push(p.catch(() => undefined)); },
      passThroughOnException: () => undefined,
    };
    (globalThis as Record<string, unknown>).caches = {
      default: { match: async () => undefined, put: async () => undefined },
    };
    const fn = (worker as unknown as { fetch: (r: Request, e: Env, c: unknown) => Promise<Response> }).fetch;
    const res = await fn(new Request(url, init), env, ctx);
    await Promise.all(pending);
    delete (globalThis as Record<string, unknown>).caches;
    return res;
  }

  it('сводка доски, аудитория и когорты идут в одном заходе', async () => {
    // ensureStatTables запоминает готовность на процесс: сначала создаём схему
    // в SQLite-базе выше, чтобы вентиль не перехватил её создание здесь
    if (Sqlite) await envReady();
    clearExcludedCountriesCache();
    const { env, issued, release } = gateEnv();
    const cookie = `media=${await mediaCookieValue('partner', 's3cret')}`;
    const page = callWorker(env, 'https://pop-utka.app/mediakit?days=7', {
      headers: { cookie },
    });
    // даём всем агрегатам дойти до своих запросов, но не отпускаем их
    await new Promise((r) => setTimeout(r, 40));
    expect(issued.some((s) => /AS n FROM listings/.test(s)), 'сводка доски началась').toBe(true);
    expect(issued.some((s) => /SUM\(bot\) AS bots FROM stat_views/.test(s)), 'аудитория началась').toBe(true);
    expect(issued.some((s) => /stat_item_views iv/.test(s)), 'когорты начались').toBe(true);
    release();
    const res = await page;
    expect(res.status, 'страница собралась').toBe(200);
    const html = await res.text();
    expect(html).toContain('статистика аудитории');
  });

  it('сбой сводки доски не уносит страницу: аудитория печатается', async () => {
    if (Sqlite) await envReady();
    clearExcludedCountriesCache();
    const { env } = gateEnv();
    // заявки недоступны (например, колонки ещё не созданы) — сводка падает
    (env.DB as unknown as { prepare: (sql: string) => unknown }).prepare = ((sql: string) => {
      const stmt = {
        bind() { return stmt; },
        async all() {
          if (/FROM listings/.test(sql)) throw new Error('D1_ERROR: no such column: recurring');
          return { results: [] };
        },
        async first() {
          if (/FROM listings/.test(sql)) throw new Error('D1_ERROR: no such column: recurring');
          return null;
        },
        async run() { return { meta: { changes: 1 } }; },
      };
      return stmt;
    }) as never;
    const cookie = `media=${await mediaCookieValue('partner', 's3cret')}`;
    const res = await callWorker(env, 'https://pop-utka.app/mediakit?days=30', { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html, 'аудитория на месте').toContain('статистика аудитории');
  });
});
