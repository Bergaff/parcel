/**
 * Сколько строк сайт пишет в базу (0.4.91).
 *
 * Повод — счёт Cloudflare за D1, строка «Rows Written»: платят за каждую
 * вставленную, изменённую и удалённую строку, а каждый затронутый индекс
 * добавляет ещё одну. Аудит путей записи показал, где деньги уходили впустую:
 *
 *  1. просмотры роботов писались строкой на каждый просмотр (≈88% сырых
 *     просмотров, ~3600 в сутки): строка в stat_views + строка в индексе по
 *     day, а через 90 дней ещё столько же на удаление. При этом из всех этих
 *     строк отчёту нужно ОДНО число за сутки — «отфильтровано роботов».
 *     Теперь это счётчик stat_bot_views: одна строка на сутки, без индекса
 *     (day — INTEGER PRIMARY KEY, то есть rowid) и без удаления;
 *  2. маячок сверки с Яндекс.Метрикой приходит дважды на каждый просмотр
 *     страницы и каждый раз перезаписывал строку stat_js_ym тем же значением
 *     (MAX(ok, excluded.ok)). Показание растёт только 0 → 1 — теперь строка
 *     пишется лишь когда оно действительно выросло. То же в stat_js_flags;
 *  3. засев stat_bot_chats из истории объявлений выполнялся на КАЖДОМ старте
 *     изолятора и читал всю таблицу listings (основная масса прочитанных строк
 *     в метриках D1 и лишняя задержка первого запроса). Теперь — только когда
 *     таблица пуста.
 *
 * Числа отчётов при этом не меняются, и тесты ниже проверяют именно это:
 * счётчик роботов складывается со старыми строками stat_views (bot = 1),
 * которые ещё лежат в таблице с прошлого хранения.
 *
 * Про «записанные строки»: D1 считает ещё и строки индексов, а SQLite в
 * `changes` их не показывает, поэтому счётчик ниже чуть занижает плату. Для
 * сравнения путей записи это не мешает — важно, сколько строк ПРАВКА реально
 * изменила и сколько строк осталось ХРАНИТЬСЯ в базе.
 */
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/* src/og тянет resvg.wasm — vite в тестах wasm не грузит. */
vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));

import type { Env } from '../src/types';
import {
  botDayInt, botDayStr, clearExcludedCountriesCache, confirmJsVisit, ensureStatTables,
  gatherVisitStats, pruneVisitStats, resetStatTablesReady, trackPageView,
} from '../src/visit-stats';

/** Миграция обязана создавать то же, что создаёт воркер (ensureStatTables):
 *  расхождение схемы уже стоило «no such table» на полном прогоне. */
const MIGRATION_0015 = readFileSync(
  new URL('../migrations/0015_bot_view_counts.sql', import.meta.url), 'utf8');

const HUMAN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
const BOT = 'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)';

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...p: unknown[]): Array<Record<string, unknown>>;
    get(...p: unknown[]): Record<string, unknown> | undefined;
    run(...p: unknown[]): { changes: number | bigint };
  };
};
/* Через process.getBuiltinModule: vite не резолвит import('node:sqlite'). */
const Sqlite = (typeof (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule === 'function'
  ? ((process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule('node:sqlite') as
      { DatabaseSync?: new (p: string) => SqliteDb } | undefined)
  : undefined)?.DatabaseSync ?? null;

/** Только то, что нужно ensureStatTables до создания своих таблиц: засев
 *  stat_bot_chats смотрит в историю объявлений. */
const LISTINGS_DDL = `
CREATE TABLE IF NOT EXISTS listings (
  id TEXT PRIMARY KEY, type TEXT, from_city TEXT, to_city TEXT, status TEXT, source TEXT,
  source_chat_id TEXT, created_at TEXT, published_at TEXT, departure_date TEXT, hidden INTEGER,
  views INTEGER DEFAULT 0);
`;

interface Call { sql: string; params: unknown[]; changes: number }

interface Ctx { db: SqliteDb; env: Env; calls: Call[]; written: () => number }

let shared: Ctx | null = null;
let bootPromise: Promise<Ctx> | null = null;

function sqliteEnv(): Ctx {
  if (!Sqlite) throw new Error('node:sqlite недоступен');
  if (shared) return shared;
  const db = new Sqlite(':memory:');
  db.exec(LISTINGS_DDL);
  const calls: Call[] = [];
  const make = (sql: string) => {
    const call: Call = { sql, params: [], changes: 0 };
    const stmt = {
      bind(...p: unknown[]) { call.params = p; return stmt; },
      async all() { calls.push(call); return { results: db.prepare(sql).all(...call.params) }; },
      async first() { calls.push(call); return db.prepare(sql).get(...call.params) ?? null; },
      async run() {
        calls.push(call);
        call.changes = Number(db.prepare(sql).run(...call.params).changes ?? 0);
        return { meta: { changes: call.changes } };
      },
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
  shared = { db, env, calls, written: () => calls.reduce((a, c) => a + c.changes, 0) };
  return shared;
}

/** Схема — из прод-кода (ensureStatTables), а не руками: расхождение схем
 *  теста и прода раньше уже стоило «no such table» на полном прогоне. */
function boot(): Promise<Ctx> {
  if (!bootPromise) {
    bootPromise = (async () => {
      const ctx = sqliteEnv();
      // готовность схемы кэшируется на процесс (как в проде, на изолятор),
      // а ниже есть тесты с заглушкой D1 — перед настоящей базой кэш снимаем
      resetStatTablesReady();
      await ensureStatTables(ctx.env);
      return ctx;
    })();
  }
  return bootPromise;
}

/** Сколько строк база реально изменила за текущий тест (счётчик D1 видит ещё
 *  и строки индексов — их SQLite в `changes` не показывает, см. шапку файла). */
function ctxWritten(): number {
  return shared!.calls.reduce((a, c) => a + c.changes, 0);
}

const utcDay = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString().slice(0, 10);
const iso = (msAgo = 0) => new Date(Date.now() - msAgo).toISOString();

/** Робот на контентной странице — так это делает мидлварь воркера. */
const botView = (env: Env, path = '/item/aaa', ip = '9.9.9.9') =>
  trackPageView(env, { path, ip, ua: BOT, country: null, asOrg: null, referer: null });

beforeEach(async () => {
  clearExcludedCountriesCache();
  if (!Sqlite) return;
  const { db, calls } = await boot();
  calls.length = 0;
  for (const t of ['stat_views', 'stat_js', 'stat_js_flags', 'stat_js_ym', 'stat_bot_views',
    'stat_item_views', 'stat_own', 'stat_bot_chats']) {
    db.exec(`DELETE FROM ${t}`);
  }
});

describe.skipIf(!Sqlite)('просмотры роботов — счётчик суток, а не строка на просмотр', () => {
  it('тысяча просмотров робота — одна строка в базе и ни одной в stat_views', async () => {
    const { db, env, calls } = await boot();
    calls.length = 0;
    for (let i = 0; i < 1000; i += 1) await botView(env, `/item/l${i % 50}`, `9.9.9.${i % 250}`);
    const stored = db.prepare('SELECT COUNT(*) AS n FROM stat_bot_views').get() as { n: number };
    expect(Number(stored.n), 'строк в базе — одна на сутки').toBe(1);
    const views = db.prepare('SELECT COUNT(*) AS n FROM stat_views').get() as { n: number };
    expect(Number(views.n), 'сырые просмотры роботов больше не складываются поштучно').toBe(0);
    const row = db.prepare('SELECT day, views FROM stat_bot_views').get() as { day: number; views: number };
    expect(Number(row.views), 'число роботов то же — 1000').toBe(1000);
    expect(botDayStr(Number(row.day))).toBe(utcDay());
    // каждое прибавление меняет ровно одну строку (и ни одной — в индексе:
    // day это INTEGER PRIMARY KEY, то есть rowid, отдельного индекса нет)
    expect(calls.filter((c) => /INSERT INTO stat_bot_views/.test(c.sql)).length).toBe(1000);
    expect(ctxWritten(), 'записанных строк на 1000 просмотров робота').toBe(1000);
    expect(calls.every((c) => !/INSERT INTO stat_bot_views/.test(c.sql) || c.changes === 1)).toBe(true);
  });

  it('просмотр человека пишется строкой, как раньше', async () => {
    const { db, env } = await boot();
    await trackPageView(env, {
      path: '/r/varshava-minsk', ip: '1.2.3.4', ua: HUMAN, country: 'BY',
      asOrg: 'BELTELECOM', referer: 'https://www.google.by/',
    });
    const rows = db.prepare('SELECT day, vid, kind, bot, country, ref_group FROM stat_views').all();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ day: utcDay(), kind: 'Маршруты', bot: 0, country: 'BY', ref_group: 'Поиск' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM stat_bot_views').all()[0]!.n).toBe(0);
  });

  it('цифры медиакита не меняются: счётчик и старые строки bot=1 складываются', async () => {
    const { db, env } = await boot();
    const day = utcDay();
    // старые строки роботов, записанные до 0.4.91, ещё лежат в таблице
    const legacy = db.prepare(
      'INSERT INTO stat_views (ts, day, vid, kind, bot, country) VALUES (?,?,?,?,?,?)');
    legacy.run(iso(), day, 'bot', 'item', 1, null);
    legacy.run(iso(), day, 'bot', 'board', 1, null);
    // новые просмотры роботов — счётчиком
    for (let i = 0; i < 5; i += 1) await botView(env);
    // живой человек: маячок + просмотр
    db.prepare('INSERT INTO stat_js (day, vid) VALUES (?,?)').run(day, 'person');
    await trackPageView(env, {
      path: '/item/aaa', ip: '5.6.7.8', ua: IPHONE, country: 'PL', asOrg: null, referer: null,
    });
    db.prepare("UPDATE stat_views SET vid = 'person' WHERE vid != 'bot'").run();

    const stats = await gatherVisitStats(env, 7);
    expect(stats.rawViews, 'сырых просмотров: 2 старых робота + 5 новых + 1 человек').toBe(8);
    expect(stats.botsFiltered, 'отфильтровано роботов: те же 7').toBe(7);
    const today = stats.daily.find((d) => d.day === day)!;
    expect(today.bots, 'роботы в динамике по дням').toBe(7);
    expect(today.views, 'живой просмотр один').toBe(1);
  });

  it('сутки счётчика — тот же формат, что и у stat_views.day', () => {
    expect(botDayInt('2026-12-15')).toBe(20261215);
    expect(botDayStr(20261215)).toBe('2026-12-15');
    expect(botDayStr(123)).toBe(''); // мусор не превращается в дату
  });

  it('ночная чистка не трогает счётчик роботов 90 дней: он живёт 800', async () => {
    const { db, env } = await boot();
    const day = utcDay();
    const mid = utcDay(120 * 86400000);   // пережил бы чистку сырых просмотров
    const old = utcDay(900 * 86400000);   // за пределами хранения счётчика
    const put = db.prepare('INSERT INTO stat_bot_views (day, views, updated_at) VALUES (?,?,?)');
    put.run(botDayInt(old), 40, iso(900 * 86400000));
    put.run(botDayInt(mid), 40, iso(120 * 86400000));
    put.run(botDayInt(day), 7, iso());
    // старые сырые строки роботов (120 суток) — их хранение 90 дней
    db.prepare('INSERT INTO stat_views (ts, day, vid, kind, bot) VALUES (?,?,?,?,1)')
      .run(iso(120 * 86400000), mid, 'bot', 'item');
    await pruneVisitStats(env);
    const left = db.prepare('SELECT day FROM stat_bot_views ORDER BY day').all().map((r) => Number(r.day));
    expect(left, 'счётчик за 120 суток пережил чистку сырых просмотров').toEqual([botDayInt(mid), botDayInt(day)]);
    expect(db.prepare('SELECT COUNT(*) AS n FROM stat_views').all()[0]!.n).toBe(0);
  });
});

describe.skipIf(!Sqlite)('маячки не перезаписывают строку тем же значением', () => {
  it('прибор Метрики: повторное показание ничего не пишет, рост 0 → 1 пишет', async () => {
    const { db, env, calls } = await boot();
    await confirmJsVisit(env, { ip: '1.2.3.4', ua: HUMAN, metrika: false });
    const afterFirst = calls.filter((c) => /stat_js_ym/.test(c.sql)).pop()!;
    expect(afterFirst.changes, 'первое показание записано').toBe(1);

    calls.length = 0;
    await confirmJsVisit(env, { ip: '1.2.3.4', ua: HUMAN, metrika: false });
    expect(calls.filter((c) => /stat_js_ym/.test(c.sql)).reduce((a, c) => a + c.changes, 0),
      'повтор того же показания — ноль записанных строк').toBe(0);

    calls.length = 0;
    await confirmJsVisit(env, { ip: '1.2.3.4', ua: HUMAN, metrika: true });
    expect(calls.filter((c) => /stat_js_ym/.test(c.sql)).reduce((a, c) => a + c.changes, 0),
      '«загрузилась» вместо «не загрузилась» — пишем').toBe(1);
    expect(db.prepare('SELECT ok FROM stat_js_ym').all()[0]!.ok).toBe(1);

    calls.length = 0;
    await confirmJsVisit(env, { ip: '1.2.3.4', ua: HUMAN, metrika: false });
    expect(db.prepare('SELECT ok FROM stat_js_ym').all()[0]!.ok, '«загрузилась» перевешивает').toBe(1);
    expect(calls.filter((c) => /stat_js_ym/.test(c.sql)).reduce((a, c) => a + c.changes, 0),
      'убывающее показание строку не переписывает').toBe(0);
  });

  it('проверка сигналами: та же оценка строку не переписывает, рост — переписывает', async () => {
    const { db, env, calls } = await boot();
    // сигналы автомата: navigator.webdriver — оценка 4 (порог AUTO_SCORE = 3)
    const autoSignals = JSON.stringify({ wd: 1 });
    await confirmJsVisit(env, { ip: '2.2.2.2', ua: HUMAN, signals: autoSignals, country: 'CN' });
    const first = calls.filter((c) => /stat_js_flags/.test(c.sql)).pop();
    expect(first, 'первая оценка записана').toBeTruthy();
    const score = Number((db.prepare('SELECT score FROM stat_js_flags').all()[0] ?? { score: 0 }).score);
    expect(score, 'оценка автомата').toBeGreaterThanOrEqual(3);

    calls.length = 0;
    await confirmJsVisit(env, { ip: '2.2.2.2', ua: HUMAN, signals: autoSignals, country: 'CN' });
    expect(calls.filter((c) => /stat_js_flags/.test(c.sql)).reduce((a, c) => a + c.changes, 0),
      'повторная та же оценка — ноль записанных строк').toBe(0);
    expect(Number((db.prepare('SELECT score FROM stat_js_flags').all()[0] ?? { score: 0 }).score)).toBe(score);

    // худшее поведение за день оценку поднимает — такую строку пишем
    calls.length = 0;
    await confirmJsVisit(env, {
      ip: '2.2.2.2', ua: HUMAN, country: 'CN',
      signals: JSON.stringify({ wd: 1, dpr: 0 }),
    });
    expect(calls.filter((c) => /stat_js_flags/.test(c.sql)).reduce((a, c) => a + c.changes, 0),
      'оценка выросла — строка переписана').toBe(1);
    expect(Number((db.prepare('SELECT score FROM stat_js_flags').all()[0] ?? { score: 0 }).score),
      'новая оценка выше прежней').toBeGreaterThan(score);
  });
});

describe('засев списка чатов бота не читает всю таблицу объявлений', () => {
  /** Заглушка D1, которая считает, сколько чатов уже известно. */
  function fakeEnv(chats: number) {
    const calls: Array<{ sql: string }> = [];
    const stmt = (sql: string) => ({
      bind() { return this; },
      async all() { calls.push({ sql }); return { results: [] }; },
      async first() {
        calls.push({ sql });
        return /COUNT\(\*\) AS n FROM stat_bot_chats/.test(sql) ? { n: chats } : null;
      },
      async run() { calls.push({ sql }); return { meta: { changes: 0 } }; },
    });
    const env = {
      DB: {
        prepare: (sql: string) => stmt(sql),
        batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())),
      },
    } as unknown as Env;
    return { env, calls };
  }

  const seeding = (calls: Array<{ sql: string }>) =>
    calls.filter((c) => /INSERT OR IGNORE INTO stat_bot_chats/.test(c.sql));

  it('в таблице есть чаты — скана объявлений нет', async () => {
    resetStatTablesReady();
    const { env, calls } = fakeEnv(12);
    await ensureStatTables(env);
    expect(calls.some((c) => /COUNT\(\*\) AS n FROM stat_bot_chats/.test(c.sql)), 'спросили, пусто ли').toBe(true);
    expect(seeding(calls), 'засев не выполнялся').toHaveLength(0);
  });

  it('таблица пуста — засев из истории объявлений выполняется', async () => {
    resetStatTablesReady();
    const { env, calls } = fakeEnv(0);
    await ensureStatTables(env);
    expect(seeding(calls), 'счётчик чатов не начинают с нуля').toHaveLength(1);
    expect(seeding(calls)[0]!.sql).toContain('SELECT DISTINCT source_chat_id');
  });

  it('схема создаёт счётчик роботов — и воркер, и миграция', async () => {
    resetStatTablesReady();
    const { env, calls } = fakeEnv(3);
    await ensureStatTables(env);
    expect(calls.some((c) => /CREATE TABLE IF NOT EXISTS stat_bot_views/.test(c.sql))).toBe(true);
    expect(calls.some((c) => /day INTEGER PRIMARY KEY/.test(c.sql)),
      'сутки целым числом и PRIMARY KEY: отдельный индекс не пишется').toBe(true);
    const migration = MIGRATION_0015;
    expect(migration).toContain('CREATE TABLE IF NOT EXISTS stat_bot_views');
    expect(migration).toContain('day INTEGER PRIMARY KEY');
  });
});
