/**
 * «Долго на доске» — второй признак подозрительной заявки (v0.4.84).
 *
 * Повод — просьба владельца (05.12.2026): в списке подозрительных заявок на
 * вкладке «на доске» были только объявления с аномально далёкой датой выезда
 * (дальше 90 дней). Второе, что стоит показать человеку: заявки, которые лежат
 * на доске долго — больше 30 суток — и всё ещё не в архиве. Либо дата выезда
 * прошла, а ночной cron её не убрал, либо даты нет вовсе, либо это регулярный
 * рейс, который живёт сам по себе.
 *
 * SQL здесь исполняется по-настоящему (node:sqlite): фейковая D1 в остальных
 * тестах запоминает запрос, но не выполняет его, и опечатка в SQL уехала бы в
 * прод (так было с «ambiguous column name: day» в 0.4.82).
 */
import { describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

/* src/og тянет resvg.wasm — vite в тестах wasm не грузит. */
vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));

import type { ExecutionContext } from '@cloudflare/workers-types';
import type { Env } from '../src/types';
import { STALE_BOARD_DAYS, countStaleBoard, listAdminBoard } from '../src/store';
import worker from '../src/index';

const SHELL = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

/* ---------- настоящая SQLite ---------- */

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

/** Схема — как в боевой базе: listings + столы статистики (LIVE_JOIN). */
const SCHEMA = `
CREATE TABLE listings (id TEXT PRIMARY KEY, type TEXT, from_city TEXT, to_city TEXT, stops TEXT,
  status TEXT, departure_date TEXT, recurring TEXT, weight_kg REAL, price TEXT, description TEXT,
  phone TEXT, telegram TEXT, source TEXT, source_chat TEXT, source_chat_id TEXT,
  source_message_id INTEGER, source_chat_username TEXT, source_thread_id INTEGER,
  created_at TEXT, published_at TEXT, views INTEGER, by_admin INTEGER, hidden INTEGER,
  pinned_until TEXT);
CREATE TABLE stat_js (day TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID;
CREATE TABLE stat_js_flags (day TEXT NOT NULL, vid TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0,
  flags TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID;
CREATE TABLE stat_item_views (day TEXT NOT NULL, listing_id TEXT NOT NULL, vid TEXT NOT NULL,
  bot INTEGER NOT NULL DEFAULT 0, own INTEGER NOT NULL DEFAULT 0, ts TEXT NOT NULL,
  PRIMARY KEY (day, listing_id, vid));`;

/** ISO-метка «N суток назад» — так created_at/published_at лежат в базе. */
const ago = (days: number, hours = 0) =>
  new Date(Date.now() - days * 86400000 - hours * 3600000).toISOString();

function sqliteEnv() {
  const db = new Sqlite!(':memory:');
  db.exec(SCHEMA);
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

/** Доска с заявками разного возраста и статуса. */
function board() {
  const { db, env } = sqliteEnv();
  const ins = db.prepare(
    `INSERT INTO listings (id, type, from_city, to_city, stops, status, departure_date, recurring,
                           description, source, created_at, published_at, views, by_admin, hidden)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
  );
  const add = (
    id: string, status: string,
    when: { created?: string; published?: string | null },
    over: { departure?: string | null; recurring?: string | null } = {}
  ) => ins.run(
    id, 'offer', 'Варшава', 'Минск', '[]', status, over.departure ?? null, over.recurring ?? null,
    'везу документы', 'telegram', when.created ?? ago(1), when.published === undefined ? ago(1) : when.published,
    3, 1, 0
  );
  // застаревшие (published, больше 30 суток)
  add('ancient', 'published', { created: ago(120), published: null }); // без published_at — считаем от создания
  add('old', 'published', { published: ago(45) }, { departure: ago(-20).slice(0, 10) }); // дата впереди
  add('passed', 'published', { published: ago(61) }, { departure: ago(10).slice(0, 10) }); // дата уже прошла
  add('weekly', 'published', { published: ago(33) }, { recurring: 'каждый четверг' });
  add('edge-over', 'published', { published: ago(30, 1) }); // 30 суток и час — уже «больше 30»
  // не застаревшие
  add('edge-under', 'published', { published: ago(29, 23) }); // чуть меньше порога
  add('fresh', 'published', { published: ago(5) });
  add('archived', 'expired', { published: ago(90) }); // в архиве — лежать и должен
  add('queue', 'pending', { published: null, created: ago(70) }); // не на доске
  add('refused', 'rejected', { published: null, created: ago(80) });
  return { db, env };
}

const ids = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

describe.skipIf(!Sqlite)('listAdminBoard(filter="stale"): только те, что долго на доске', () => {
  it('действующие старше 30 суток — самые застарелые сверху', async () => {
    const { env } = board();
    const rows = await listAdminBoard(env, 200, undefined, 'stale');
    expect(ids(rows), 'архив, очередь и свежие не попадают; порядок — от самого старого')
      .toEqual(['ancient', 'passed', 'old', 'weekly', 'edge-over']);
    expect(rows.every((r) => r.status === 'published'), 'только published').toBe(true);
  });

  it('порог — из аргумента: 7 суток берут и свежие, 60 — только древние', async () => {
    const { env } = board();
    expect(ids(await listAdminBoard(env, 200, undefined, 'stale', 7)),
      'свежая (5 суток) не проходит даже низкий порог')
      .toEqual(['ancient', 'passed', 'old', 'weekly', 'edge-over', 'edge-under']);
    expect(ids(await listAdminBoard(env, 200, undefined, 'stale', 60)),
      'ровно 60 суток — ещё не «больше 60»: порог строгий')
      .toEqual(['ancient', 'passed']);
  });

  it('порог по умолчанию — 30 суток, и он же отдаётся клиенту', async () => {
    expect(STALE_BOARD_DAYS).toBe(30);
    const { env } = board();
    const rows = await listAdminBoard(env, 200, undefined, 'stale');
    const { days } = await countStaleBoard(env);
    expect(days, 'число в надписи «больше 30 дней» — то же, что в SQL').toBe(STALE_BOARD_DAYS);
    expect(rows).toHaveLength(5);
  });

  it('без published_at возраст считается от created_at', async () => {
    const { env } = board();
    const rows = await listAdminBoard(env, 200, undefined, 'stale');
    const ancient = rows.find((r) => r.id === 'ancient')!;
    expect(ancient.publishedAt, 'строка без даты публикации').toBeNull();
    expect(ancient.createdAt.slice(0, 10)).toBe(ago(120).slice(0, 10));
  });

  it('архив не считается: «лежит на доске» — это только published', async () => {
    const { env } = board();
    const rows = await listAdminBoard(env, 200, undefined, 'stale');
    expect(ids(rows)).not.toContain('archived');
    expect(ids(rows)).not.toContain('queue');
    expect(ids(rows)).not.toContain('refused');
  });

  it('filter=true по-прежнему значит «аномальная дата выезда» (старые вызовы)', async () => {
    const { db, env } = board();
    db.prepare(`UPDATE listings SET departure_date = date('now', '+200 days') WHERE id = 'old'`).run();
    const legacyTrue = await listAdminBoard(env, 200, undefined, true);
    const farNamed = await listAdminBoard(env, 200, undefined, 'far');
    expect(ids(legacyTrue)).toEqual(['old']);
    expect(ids(farNamed), 'то же самое строкой').toEqual(['old']);
    // и это НЕ застаревшие: фильтры не смешиваются
    expect(ids(legacyTrue)).not.toEqual(ids(await listAdminBoard(env, 200, undefined, 'stale')));
  });

  it('обычная доска (без фильтра) по-прежнему показывает действующие и архив', async () => {
    const { env } = board();
    const rows = await listAdminBoard(env, 200);
    expect(rows.length, 'очередь и отклонённые не на доске').toBe(8);
    expect(ids(rows)).toContain('archived');
    expect(ids(rows)).toContain('fresh');
  });
});

describe.skipIf(!Sqlite)('countStaleBoard: числа для строки «⏳ Больше 30 дней на доске»', () => {
  it('сколько таких и сколько суток самому старому', async () => {
    const { env } = board();
    const c = await countStaleBoard(env);
    expect(c.total, 'пять действующих старше 30 суток').toBe(5);
    expect(c.days).toBe(30);
    // 120 суток назад: floor может дать 119 или 120 (прошли миллисекунды)
    expect(c.oldestDays!).toBeGreaterThanOrEqual(119);
    expect(c.oldestDays!).toBeLessThanOrEqual(120);
  });

  it('застаревших нет — ноль и null, а не выдуманное число', async () => {
    const { db, env } = board();
    db.prepare(`UPDATE listings SET published_at = datetime('now', '-1 day')`).run();
    db.prepare(`UPDATE listings SET created_at = datetime('now', '-1 day') WHERE published_at IS NULL`).run();
    const c = await countStaleBoard(env);
    expect(c.total).toBe(0);
    expect(c.oldestDays, 'возраста нет — значит нет, не 0 и не NaN').toBeNull();
  });

  it('свой порог: 7 суток видят и свежие, 200 — никого', async () => {
    const { env } = board();
    expect((await countStaleBoard(env, 7)).total, 'все действующие, кроме свежей').toBe(6);
    expect((await countStaleBoard(env, 200)).total).toBe(0);
  });

  it('архивные не считаются, сколько бы ни лежали', async () => {
    const { db, env } = board();
    db.prepare(`UPDATE listings SET status = 'expired' WHERE id IN ('old', 'passed')`).run();
    const c = await countStaleBoard(env);
    expect(c.total, 'остались ancient, weekly и edge-over').toBe(3);
    expect(c.oldestDays!).toBeGreaterThanOrEqual(119);
  });
});

/* ---------- API: что уезжает админке ---------- */

interface Call { sql: string; params: unknown[] }

/** Заглушка D1 для проверки связки index.ts → store.ts (SQL не исполняем). */
function recEnv() {
  const calls: Call[] = [];
  const row = {
    id: 'aaaaaaaa-1111-2222-3333-444444444444', type: 'offer', from_city: 'Варшава', to_city: 'Минск',
    stops: '[]', status: 'published', departure_date: null, recurring: null, description: 'везу',
    source: 'telegram', created_at: ago(45), published_at: ago(45), views: 4, by_admin: 1, hidden: 0,
  };
  const make = (sql: string) => {
    const call: Call = { sql, params: [] };
    calls.push(call);
    const stmt = {
      bind(...params: unknown[]) { call.params = params; return stmt; },
      async all() {
        if (/PRAGMA table_info/.test(sql)) return { results: [{ name: 'pinned_until' }, { name: 'recurring' }] };
        if (/SELECT v\.listing_id, COUNT\(\*\) AS n/.test(sql)) return { results: [] };
        if (/SELECT \* FROM listings/.test(sql)) return { results: [row] };
        return { results: [] };
      },
      async first() {
        if (/MIN\(COALESCE\(published_at, created_at\)\)/.test(sql)) return { n: 12, oldest: ago(77) };
        if (/SUM\(CASE WHEN status = 'published'/.test(sql)) return { published: 3, archived: 4 };
        return null;
      },
      async run() { return { meta: { changes: 1 } }; },
    };
    return stmt;
  };
  const kv = new Map<string, string>();
  const env = {
    DB: { prepare: make, batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())) },
    KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); }, delete: async (k: string) => { kv.delete(k); } },
    ASSETS: { fetch: async () => new Response(SHELL, { status: 200 }) },
    ADMIN_API_TOKEN: 'testkey',
    SITE_URL: 'https://pop-utka.app',
  } as unknown as Env;
  return { env, calls };
}

async function getBoard(query: string) {
  const { env, calls } = recEnv();
  vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => undefined } });
  const res = await worker.fetch(
    new Request(`https://pop-utka.app/api/admin/listings?tab=board${query}`, { headers: { Authorization: 'Bearer testkey' } }),
    env,
    { waitUntil: async (p: Promise<unknown>) => { await p; } } as unknown as ExecutionContext
  );
  vi.unstubAllGlobals();
  return { body: await res.json() as Record<string, unknown>, calls };
}

describe('GET /api/admin/listings?tab=board: застаревшие в ответе', () => {
  it('полная доска: счётчик, возраст самого старого и порог с сервера', async () => {
    const { body, calls } = await getBoard('');
    expect(body.staleCount, 'COUNT с сервера, а не длина списка').toBe(12);
    expect(body.staleDays, 'порог приезжает вместе со счётчиком').toBe(30);
    expect(body.staleOldestDays, '77 суток назад').toBeGreaterThanOrEqual(76);
    expect(body.staleOldestDays).toBeLessThanOrEqual(77);
    expect(body.farCount, 'прежний признак не потерялся').toBe(3);
    expect(body.farArchived).toBe(4);
    const stale = calls.find((c) => /MIN\(COALESCE\(published_at, created_at\)\)/.test(c.sql))!;
    expect(stale.sql).toContain(`status = 'published'`);
    expect(stale.sql).toContain(`datetime('now', '-30 days')`);
  });

  it('stale=1 — список собирается фильтром «долго на доске»', async () => {
    const { calls } = await getBoard('&stale=1');
    const list = calls.find((c) => /SELECT \* FROM listings/.test(c.sql))!;
    expect(list.sql).toContain(`status = 'published'`);
    expect(list.sql).toContain(`datetime('now', '-30 days')`);
    expect(list.sql).toContain('ORDER BY datetime(COALESCE(published_at, created_at)) ASC');
    expect(list.sql, 'это не запрос аномальных дат').not.toContain(`'+90 days'`);
  });

  it('odd=1 — по-прежнему аномальные даты, застаревшие туда не подмешиваются', async () => {
    const { calls } = await getBoard('&odd=1');
    const list = calls.find((c) => /SELECT \* FROM listings/.test(c.sql))!;
    expect(list.sql).toContain(`departure_date > date('now', '+90 days')`);
    expect(list.sql).not.toContain(`'-30 days'`);
  });

  it('без ключа админки счётчики не отдаются', async () => {
    const { env } = recEnv();
    const res = await worker.fetch(
      new Request('https://pop-utka.app/api/admin/listings?tab=board'),
      env,
      { waitUntil: async (p: Promise<unknown>) => { await p; } } as unknown as ExecutionContext
    );
    expect(res.status).toBe(401);
  });
});

import { listRoutePairs } from '../src/store';
it.skipIf(!Sqlite)('сводка маршрута учитывает свежий архив, исключает скрытые и отделяет выезды от просьб',async()=>{
  const {env,db}=sqliteEnv();
  db.exec(`INSERT INTO listings (from_city,to_city,type,status,departure_date,published_at,hidden) VALUES
    ('Минск','Брест','offer','published',date('now','+3 hours'),datetime('now'),0),
    ('Минск','Брест','offer','published',date('now','+3 hours','+1 day'),datetime('now'),1),
    ('Минск','Брест','request','published',date('now','+3 hours','+1 day'),datetime('now'),0),
    ('Минск','Брест','offer','expired',date('now','-12 days'),datetime('now','-13 days'),0)`);
  expect((await listRoutePairs(env))[0]).toMatchObject({active:2,total:2,recent:{week:2,month:3,today:1,tomorrow:0}});
});

import { saveRouteDays } from '../src/store';
it.skipIf(!Sqlite)('срез до очистки переживает удаление и повторный запуск без двойного подсчёта',async()=>{
  const {env,db}=sqliteEnv();
  let value='';
  env.KV={get:async()=>value ? JSON.parse(value) : null,put:async(_k:string,v:string)=>{value=v;}} as unknown as Env['KV'];
  db.exec(`INSERT INTO listings (id,from_city,to_city,type,status,departure_date,published_at,hidden) VALUES
    ('live','Минск','Брест','offer','published',date('now','+3 hours'),datetime('now'),0),
    ('old','Минск','Брест','offer','expired',date('now','-12 days'),datetime('now','-13 days'),0)`);
  await saveRouteDays(env);
  expect((await listRoutePairs(env))[0]?.recent?.month).toBe(2);
  db.exec("DELETE FROM listings WHERE id='old'");
  await saveRouteDays(env);
  expect((await listRoutePairs(env))[0]?.recent).toMatchObject({week:1,month:2,partial:true});
});

it.skipIf(!Sqlite)('SEO восстанавливает таблицы 0008 и переживает ошибку одного источника',async()=>{
  const {env,db}=sqliteEnv();
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY,value TEXT NOT NULL)');
  Object.assign(env.DB,{batch:async (queries:{run:()=>Promise<unknown>}[])=>Promise.all(queries.map(q=>q.run()))});
  Object.assign(env,{ADMIN_API_TOKEN:'key',GSC_CLIENT_ID:'id',GSC_CLIENT_SECRET:'test',KV:{get:async()=>null}});
  const get=async (path='seo',auth='key')=>worker.fetch(new Request('https://pop-utka.app/api/admin/'+path,
    {headers:{Authorization:'Bearer '+auth}}),env,{waitUntil(){}} as unknown as ExecutionContext);
  expect((await get('google/status','bad')).status).toBe(401);
  const first=await get();
  expect(first.status).toBe(200);
  expect(await first.json()).toMatchObject({warnings:[],google:{configured:true},ai:{runs:[]}});
  expect(db.prepare('SELECT * FROM serp_queries').all()).toHaveLength(20);
  db.exec("INSERT INTO ai_runs VALUES ('test','commoncrawl','one',7,'broken','2026-01-02')");
  expect(await (await get()).json()).toMatchObject({ai:{runs:[{pages:7,urls:[]}]}});
  db.exec('ALTER TABLE serp_checks RENAME COLUMN checked_at TO old_date');
  const partial=await get();
  expect(partial.status).toBe(200);
  expect(await partial.json()).toMatchObject({google:{configured:true},warnings:['История позиций'],ai:{runs:[{pages:7}]}});
  expect(await (await get('google/status')).json()).toMatchObject({configured:true});
});
