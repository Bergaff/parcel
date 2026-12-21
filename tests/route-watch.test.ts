/**
 * Подписка на направление и еженедельный дайджест (рычаг роста №2, 0.4.86).
 *
 * Повод: 9 054 новых заявок за 30 суток — это люди, которые уже ищут передачу,
 * но возвращаются на доску только когда вспомнят. Подписка на направление
 * («Варшава → Минск») приводит их обратно раз в неделю без поиска и без
 * рекламы: таблица route_watchers + ночной cron по понедельникам.
 *
 * Контракт:
 *  - одна строка на (chat_id, направление): повторная подписка не плодит дубли;
 *  - города хранятся и как написаны, и в нижнем регистре (поиск по базе — по _lc);
 *  - дайджест берёт только живые (published) заявки направления за окно суток;
 *  - подписки чата, заблокировавшего бота, удаляются (см. tests/notify-watch).
 */
import { describe, expect, it } from 'vitest';

import type { Env } from '../src/types';
import {
  ensureRouteWatchers, listNewListingsForRoute, listRouteWatchers, listWatchesForChat,
  removeRouteWatcherChat, unwatchRoute, watchRoute,
} from '../src/store';

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...p: unknown[]): Array<Record<string, unknown>>;
    get(...p: unknown[]): Record<string, unknown> | undefined;
    run(...p: unknown[]): { changes: number; lastInsertRowid: number | bigint };
  };
};
/* Через process.getBuiltinModule: vite не резолвит import('node:sqlite'). */
const Sqlite = (typeof (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule === 'function'
  ? ((process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule('node:sqlite') as
      { DatabaseSync?: new (p: string) => SqliteDb } | undefined)
  : undefined)?.DatabaseSync ?? null;

/* Таблицу подписок создаём сами: ensureRouteWatchers кэширует обещание на
   процесс, а харнессов в файле несколько (в прод-воркере база одна). */
const SCHEMA = `
CREATE TABLE route_watchers (chat_id TEXT NOT NULL, from_lc TEXT NOT NULL, to_lc TEXT NOT NULL,
  from_city TEXT NOT NULL, to_city TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, from_lc, to_lc)) WITHOUT ROWID;
CREATE TABLE listings (id TEXT PRIMARY KEY, type TEXT, from_city TEXT, to_city TEXT,
  from_city_lc TEXT, to_city_lc TEXT, stops TEXT, status TEXT, departure_date TEXT,
  recurring TEXT, description TEXT, source TEXT, created_at TEXT, published_at TEXT,
  views INTEGER, by_admin INTEGER, hidden INTEGER)`;

function harness() {
  const db = new Sqlite!(':memory:');
  db.exec(SCHEMA);
  const make = (sql: string) => {
    const st = {
      params: [] as unknown[],
      bind(...p: unknown[]) { st.params = p; return st; },
      async all() { return { results: db.prepare(sql).all(...st.params) }; },
      async first() { return db.prepare(sql).get(...st.params) ?? null; },
      async run() {
        // настоящее число изменённых строк: unwatchRoute отвечает по нему
        const res = db.prepare(sql).run(...st.params);
        return { meta: { changes: Number(res.changes ?? 0) } };
      },
    };
    return st;
  };
  const env = { DB: { prepare: make, batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())) } } as unknown as Env;
  /** Заявка направления; agoDays — сколько суток назад опубликована. */
  const listing = (id: string, from: string, to: string, over: { status?: string; agoDays?: number } = {}) => {
    const ago = new Date(Date.now() - (over.agoDays ?? 1) * 86400e3).toISOString();
    db.prepare(`INSERT INTO listings (id, type, from_city, to_city, from_city_lc, to_city_lc, stops, status,
                                      description, source, created_at, published_at, views, by_admin, hidden)
                VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(id, 'request', from, to, from.toLowerCase(), to.toLowerCase(), '[]', over.status ?? 'published',
        'нужно передать', 'telegram', ago, over.status === 'published' ? ago : null, 0, 0, 0);
  };
  return { db, env, listing };
}

describe.skipIf(!Sqlite)('route_watchers — подписки на направления', () => {
  it('таблица создаётся сама, подписка сохраняется с обоими написаниями городов', async () => {
    const h = harness();
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    const rows = h.db.prepare('SELECT chat_id, from_lc, to_lc, from_city, to_city FROM route_watchers').all();
    expect(rows).toEqual([{
      chat_id: '100', from_lc: 'варшава', to_lc: 'минск', from_city: 'Варшава', to_city: 'Минск',
    }]);
  });

  it('повторная подписка не плодит дубли (INSERT OR IGNORE)', async () => {
    const h = harness();
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    await watchRoute(h.env, '100', 'Минск', 'Варшава');
    const rows = await listRouteWatchers(h.env);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => `${r.fromCity}→${r.toCity}`).sort()).toEqual(['Варшава→Минск', 'Минск→Варшава']);
  });

  it('регистр города не важен: подписка и отписка находят друг друга', async () => {
    const h = harness();
    await watchRoute(h.env, '100', 'ВАРШАВА', 'Минск');
    expect(await unwatchRoute(h.env, '100', 'варшава', 'МИНСК')).toBe(true);
    expect(await listRouteWatchers(h.env)).toHaveLength(0);
    expect(await unwatchRoute(h.env, '100', 'варшава', 'минск'), 'второй раз снимать нечего').toBe(false);
  });

  it('listWatchesForChat отдаёт только подписки этого чата', async () => {
    const h = harness();
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    await watchRoute(h.env, '100', 'Брест', 'Люблин');
    await watchRoute(h.env, '200', 'Минск', 'Вильнюс');
    const mine = await listWatchesForChat(h.env, '100');
    expect(mine.map((w) => w.toCity).sort()).toEqual(['Люблин', 'Минск']);
    expect(await listWatchesForChat(h.env, '300')).toHaveLength(0);
  });

  it('removeRouteWatcherChat чистит все подписки чата, чужие не трогает', async () => {
    const h = harness();
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    await watchRoute(h.env, '100', 'Брест', 'Люблин');
    await watchRoute(h.env, '200', 'Минск', 'Вильнюс');
    await removeRouteWatcherChat(h.env, '100');
    const left = await listRouteWatchers(h.env);
    expect(left).toHaveLength(1);
    expect(left[0]!.chatId).toBe('200');
  });

  it('ensureRouteWatchers идемпотентен: повторный вызов не роняет таблицу', async () => {
    const h = harness();
    await ensureRouteWatchers(h.env);
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    await ensureRouteWatchers(h.env);
    expect(await listRouteWatchers(h.env)).toHaveLength(1);
  });
});

describe.skipIf(!Sqlite)('listNewListingsForRoute — тело дайджеста', () => {
  it('только опубликованные заявки направления, свежими вперёд', async () => {
    const h = harness();
    h.listing('new1', 'Варшава', 'Минск', { agoDays: 1 });
    h.listing('old1', 'Варшава', 'Минск', { agoDays: 5 });
    h.listing('pend', 'Варшава', 'Минск', { status: 'pending', agoDays: 1 });
    h.listing('other', 'Минск', 'Варшава', { agoDays: 1 });
    const rows = await listNewListingsForRoute(h.env, 'варшава', 'минск', 7, 10);
    expect(rows.map((r) => r.id)).toEqual(['new1', 'old1']);
  });

  it('окно суток режет старьё, лимит режет хвост', async () => {
    const h = harness();
    h.listing('fresh', 'Варшава', 'Минск', { agoDays: 1 });
    h.listing('stale', 'Варшава', 'Минск', { agoDays: 20 });
    expect((await listNewListingsForRoute(h.env, 'варшава', 'минск', 7, 10)).map((r) => r.id)).toEqual(['fresh']);
    for (const id of ['a', 'b', 'c', 'd']) h.listing(id, 'Варшава', 'Минск', { agoDays: 1 });
    const limited = await listNewListingsForRoute(h.env, 'варшава', 'минск', 7, 3);
    expect(limited).toHaveLength(3);
    expect(limited.map((r) => r.id), 'берём самые свежие').not.toContain('stale');
  });

  it('пустое направление — пустой список: дайджест в этот чат не уходит', async () => {
    const h = harness();
    h.listing('x', 'Брест', 'Люблин');
    expect(await listNewListingsForRoute(h.env, 'варшава', 'минск', 7, 3)).toEqual([]);
  });
});

import { changeRide, alertRides, parseRide, cleanRides } from '../src/ride';
import { mskTodayIso } from '../src/util';
import type { Listing } from '../src/types';

describe.skipIf(!Sqlite)('срочный поиск', () => {
  it('граница суток по Минску, календарные даты и срок', () => {
    const now = Date.parse('2026-02-27T21:00:00Z');
    expect(parseRide('Минск → Брест',now)).toMatchObject({ first:'2026-02-28',last:'2026-03-02' });
    expect(parseRide('Минск → Брест | завтра',now)?.first).toBe('2026-03-01');
    for (const date of ['2026-02-27','2026-02-29','2026-04-15']) expect(parseRide('Минск → Брест | '+date,now)).toBeNull();
  });
  it('публикация через промежуточный город, дубли, фильтр, отмена и очистка', async () => {
    const { env, db } = harness();
    const item = { id:'item1',type:'offer',fromCity:'Минск',toCity:'Варшава',stops:['Минск','Брест','Варшава'],
      departureDate:mskTodayIso(),description:'Возьму документы',status:'published' } as Listing;
    await changeRide(env,11,'Брест → Варшава | сегодня | docs');
    await changeRide(env,12,'Варшава → Брест');
    await changeRide(env,13,'Минск → Брест | сегодня | tech');
    const sent: number[] = [];
    const send = async (_env:Env,chat:number) => {sent.push(chat); return {ok:true,code:0};};
    for (const variant of [{hidden:true},{type:'request'},{departureDate:null},{status:'pending'},{sourceChatId:'11'}]) {
      await alertRides(env,{...item,...variant} as Listing,send);
    }
    expect(sent).toEqual([]);
    await Promise.all([alertRides(env,item,send),alertRides(env,item,send)]);
    expect(sent).toEqual([11]);
    await changeRide(env,11,null);
    await alertRides(env,{...item,id:'next'},send);
    expect(sent).toEqual([11]);
    db.exec("UPDATE ride_alerts SET last='2000-01-01'");
    await cleanRides(env);
    expect(db.prepare('SELECT * FROM ride_alerts').all()).toHaveLength(0);
  });
});
