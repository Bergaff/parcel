/**
 * Действия людей на карточке и подписки на направления (0.4.88).
 *
 * Повод — вопрос владельца 19.12.2026: «было бы круто видеть статистику,
 * сколько /watch прописали и смотрят (админы не в счёт), сколько скопировало
 * ссылку, поделилось». Просмотры считались и раньше, а что человек с заявкой
 * СДЕЛАЛ — нет: ни копирование ссылки, ни «поделиться», ни переходы по
 * еженедельному дайджесту подписок.
 *
 * Контракт:
 *  - stat_actions: одна строка на человека на заявку на вид действия в сутки
 *    (PRIMARY KEY day+kind+listing+vid, INSERT OR IGNORE), флаги bot и own;
 *  - «люди» в агрегатах те же, что во всём медиаките: маячок исполнен
 *    (stat_js), проверка сигналами пройдена (stat_js_flags), без роботов,
 *    визитов владельца и по тому же списку исключённых стран;
 *  - виды прихода по дайджесту (watch_click / watch_board) пишет ТОЛЬКО
 *    сервер по метке ?src=watch — с браузера они не принимаются, иначе
 *    «сколько смотрят дайджест» накручивалось бы одним запросом;
 *  - доставка дайджеста пишется в route_digest_sends, а подписки
 *    администраторов бота (ADMIN_IDS) считаются отдельно и в «подписчиков»
 *    не входят.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

/* src/og тянет resvg.wasm — vite в тестах wasm не грузит. */
vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));

import type { Env } from '../src/types';
import type { AudienceStats } from '../src/visit-stats';
import worker from '../src/index';
import {
  ACTION_KINDS, CLIENT_ACTION_KINDS, clearExcludedCountriesCache, EXCLUDED_COUNTRIES_KEY,
  gatherActionStats, isClientActionKind, OWN_COOKIE, renderAudiencePage, trackItemAction, WATCH_SRC,
} from '../src/visit-stats';
import { gatherWatchStats, logRouteDigest, watchRoute } from '../src/store';
import { mediaCookieValue } from '../src/mediakit';
import { readFileSync as readText } from 'node:fs';

const APP_JS = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const SSR = readFileSync(new URL('../src/ssr.ts', import.meta.url), 'utf8');

const HUMAN = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1';
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126 Safari/537.36';
const BOT = 'Mozilla/5.0 (compatible; YandexBot/3.0; +http://yandex.com/bots)';

interface Call { sql: string; params: unknown[] }

const ROW = {
  id: 'aaaaaaaa-1111-2222-3333-444444444444',
  type: 'offer', from_city: 'Минск', to_city: 'Варшава',
  departure_date: null, recurring: null, weight_kg: null, price: null,
  description: 'Еду в пятницу', phone: null, telegram: '@ivan',
  status: 'published', source: 'telegram', created_at: '2026-12-01T08:00:00.000Z',
  published_at: '2026-12-01T08:00:00.000Z', views: 9, by_admin: 0, hidden: 0,
};

/** Заглушка D1: запоминает SQL и параметры (записи видно, агрегаты — нет). */
function recEnv(over: Partial<Env> = {}) {
  const calls: Call[] = [];
  const kv = new Map<string, string>();
  const make = (sql: string) => {
    const call: Call = { sql, params: [] };
    calls.push(call);
    const stmt = {
      bind(...params: unknown[]) { call.params = params; return stmt; },
      async run() { return { meta: { changes: 1 } }; },
      async all() { return { results: [] }; },
      async first() {
        if (/FROM listings WHERE id/.test(sql)) return ROW;
        return null;
      },
    };
    return stmt;
  };
  const env = {
    DB: { prepare: make, batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())) },
    KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
    ASSETS: { fetch: async () => new Response('<html></html>', { status: 200 }) },
    SITE_URL: 'https://pop-utka.app',
    ADMIN_IDS: '42',
    ...over,
  } as unknown as Env;
  return { env, calls };
}

const actionInserts = (calls: Call[]) => calls.filter((c) => /INSERT OR IGNORE INTO stat_actions/.test(c.sql));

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

/** Схема — дословно как в ensureStatTables и ensureRouteWatchers. */
const SCHEMA = `
CREATE TABLE stat_actions (day TEXT NOT NULL, kind TEXT NOT NULL, listing_id TEXT NOT NULL DEFAULT '',
  vid TEXT NOT NULL, bot INTEGER NOT NULL DEFAULT 0, own INTEGER NOT NULL DEFAULT 0,
  ts TEXT NOT NULL, PRIMARY KEY (day, kind, listing_id, vid)) WITHOUT ROWID;
CREATE TABLE stat_views (id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, day TEXT NOT NULL,
  vid TEXT NOT NULL, kind TEXT NOT NULL, bot INTEGER NOT NULL DEFAULT 0, country TEXT,
  device TEXT, os TEXT, dc INTEGER NOT NULL DEFAULT 0, ref_group TEXT, ref_host TEXT);
CREATE TABLE stat_js (day TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID;
CREATE TABLE stat_js_flags (day TEXT NOT NULL, vid TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0,
  flags TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID;
CREATE TABLE stat_js_ym (day TEXT NOT NULL, vid TEXT NOT NULL, ok INTEGER NOT NULL,
  updated_at TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID;
CREATE TABLE stat_item_views (day TEXT NOT NULL, listing_id TEXT NOT NULL, vid TEXT NOT NULL,
  bot INTEGER NOT NULL DEFAULT 0, own INTEGER NOT NULL DEFAULT 0, ts TEXT NOT NULL,
  PRIMARY KEY (day, listing_id, vid));
CREATE TABLE stat_bot_chats (chat_id TEXT PRIMARY KEY, last_seen TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE stat_bot_views (day INTEGER PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL);
CREATE TABLE stat_own (vid TEXT PRIMARY KEY, added_at TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;
CREATE TABLE route_watchers (chat_id TEXT NOT NULL, from_lc TEXT NOT NULL, to_lc TEXT NOT NULL,
  from_city TEXT NOT NULL, to_city TEXT NOT NULL, created_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, from_lc, to_lc)) WITHOUT ROWID;
CREATE TABLE route_digest_sends (day TEXT NOT NULL, chat_id TEXT NOT NULL,
  routes INTEGER NOT NULL DEFAULT 0, items INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1, ts TEXT NOT NULL, PRIMARY KEY (day, chat_id)) WITHOUT ROWID;
CREATE TABLE listings (id TEXT PRIMARY KEY, type TEXT, from_city TEXT, to_city TEXT, stops TEXT,
  status TEXT, departure_date TEXT, recurring TEXT, description TEXT, source TEXT,
  created_at TEXT, published_at TEXT, views INTEGER, by_admin INTEGER, hidden INTEGER)`;

const iso = (daysAgo: number, hour = 12) => {
  const d = new Date(Date.now() - daysAgo * 86400000);
  return `${d.toISOString().slice(0, 11)}${String(hour).padStart(2, '0')}:00:00.000Z`;
};
const utcDay = (daysAgo: number) => iso(daysAgo).slice(0, 10);

function sqlEnv(over: Partial<Env> = {}) {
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
  const kv = new Map<string, string>();
  const env = {
    DB: {
      prepare: make,
      batch: async (s: Array<{ run: () => Promise<unknown> }>) => Promise.all(s.map((x) => x.run())),
    },
    KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
    SITE_URL: 'https://pop-utka.app',
    ADMIN_IDS: '42',
    ...over,
  } as unknown as Env;
  /** Живой посетитель дня: просмотр + маячок (+ признаки, если сказано). */
  const live = (vid: string, day: string, opts: { country?: string | null; auto?: boolean; bot?: boolean; own?: boolean } = {}) => {
    db.prepare('INSERT INTO stat_views (ts, day, vid, kind, bot, country) VALUES (?,?,?,?,?,?)')
      .run(`${day}T12:00:00.000Z`, day, vid, 'item', opts.bot ? 1 : 0, opts.country ?? 'BY');
    if (!opts.bot) db.prepare('INSERT OR IGNORE INTO stat_js (day, vid) VALUES (?,?)').run(day, vid);
    if (opts.auto) {
      db.prepare('INSERT INTO stat_js_flags (day, vid, score, flags, updated_at) VALUES (?,?,?,?,?)')
        .run(day, vid, 5, 'webdriver', `${day}T12:00:00.000Z`);
    }
    if (opts.own) db.prepare('INSERT INTO stat_own (vid, added_at) VALUES (?,?)').run(vid, `${day}T12:00:00.000Z`);
  };
  /** Действие: день, вид, заявка, человек. */
  const act = (vid: string, day: string, kind: string, listingId = 'l1', flags: { bot?: number; own?: number } = {}) => {
    db.prepare('INSERT OR IGNORE INTO stat_actions (day, kind, listing_id, vid, bot, own, ts) VALUES (?,?,?,?,?,?,?)')
      .run(day, kind, listingId, vid, flags.bot ?? 0, flags.own ?? 0, `${day}T12:00:00.000Z`);
  };
  const setting = (key: string, value: string) => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
  };
  return { db, env, live, act, setting };
}

beforeEach(() => { clearExcludedCountriesCache(); });

/* ------------------------------------------------------------------ */
/* Виды действий и паритет клиента с сервером                          */
/* ------------------------------------------------------------------ */

describe('виды действий', () => {
  it('браузер сообщает только про копирование, «поделиться» и уход в бота', () => {
    expect([...CLIENT_ACTION_KINDS]).toEqual([
      'copy', 'copy_prompt', 'share', 'share_copy', 'share_prompt', 'watch_start',
    ]);
    expect(isClientActionKind('copy')).toBe(true);
    expect(isClientActionKind('share_prompt')).toBe(true);
    expect(isClientActionKind('watch_start')).toBe(true);
  });

  it('приход по дайджесту — серверный вид: с браузера не принимается', () => {
    expect(isClientActionKind('watch_click'), 'иначе «смотрят дайджест» накручивается запросом').toBe(false);
    expect(isClientActionKind('watch_board')).toBe(false);
    expect(isClientActionKind('мусор')).toBe(false);
    expect(isClientActionKind('')).toBe(false);
    expect((ACTION_KINDS as readonly string[]).includes('watch_click')).toBe(true);
    expect(WATCH_SRC).toBe('watch');
  });

  it('app.js шлёт маячок /api/item-action на каждый клиентский исход', () => {
    expect(APP_JS).toContain('/api/item-action?k=');
    for (const kind of CLIENT_ACTION_KINDS) {
      expect(APP_JS, `вид ${kind} отправляется в статистику`).toContain(`trackAction('${kind}'`);
    }
  });

  it('копирование и «поделиться» поднимают цели Метрики (независимая сверка)', () => {
    expect(APP_JS).toContain("metrikaGoal('link_copy')");
    expect(APP_JS).toContain("metrikaGoal('item_share')");
  });

  it('кнопка «подписаться на направление» несёт id заявки — и в серверной, и в клиентской карточке', () => {
    expect(SSR).toContain('class="btn btn-line btn-lg subscribe-link"');
    expect(SSR).toContain('data-item="${escapeHtml(l.id)}"');
    expect(APP_JS).toContain("'data-item': l.id");
    expect(APP_JS).toContain("trackAction('watch_start', hit.dataset.item");
  });
});

/* ------------------------------------------------------------------ */
/* trackItemAction                                                     */
/* ------------------------------------------------------------------ */

describe('trackItemAction — запись действия', () => {
  it('человек: день, заявка, вид, bot=0, own=0, vid — суточный хеш', async () => {
    const { env, calls } = recEnv();
    await trackItemAction(env, { listingId: 'abc-123', kind: 'copy', ip: '1.2.3.4', ua: HUMAN });
    const ins = actionInserts(calls);
    expect(ins).toHaveLength(1);
    const [day, listingId, vid, kind, bot, own] = ins[0]!.params as unknown[];
    expect(String(day)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(listingId).toBe('abc-123');
    expect(String(vid)).toMatch(/^[0-9a-f]{32}$/);
    expect(kind).toBe('copy');
    expect(bot).toBe(0);
    expect(own).toBe(0);
  });

  it('неизвестный вид не пишем: мусор в параметре не должен плодить строки', async () => {
    const { env, calls } = recEnv();
    await trackItemAction(env, { listingId: 'x', kind: 'DROP TABLE', ip: '1.2.3.4', ua: HUMAN });
    await trackItemAction(env, { listingId: 'x', kind: '', ip: '1.2.3.4', ua: HUMAN });
    expect(actionInserts(calls)).toHaveLength(0);
  });

  it('робот пишется с bot=1 и общим vid — в цифры людей не попадёт', async () => {
    const { env, calls } = recEnv();
    await trackItemAction(env, { listingId: 'x', kind: 'share', ip: '9.9.9.9', ua: BOT });
    const [, , vid, , bot] = actionInserts(calls)[0]!.params as unknown[];
    expect(vid).toBe('bot');
    expect(bot).toBe(1);
  });

  it('владелец сайта (куки own) — own=1: свои проверки цифру не накручивают', async () => {
    const { env, calls } = recEnv();
    await trackItemAction(env, { listingId: 'x', kind: 'copy', ip: '1.2.3.4', ua: HUMAN, own: true });
    const [, , , , bot, own] = actionInserts(calls)[0]!.params as unknown[];
    expect(bot).toBe(0);
    expect(own).toBe(1);
  });

  it('повторные нажатия не плодят людей: INSERT OR IGNORE по (день, вид, заявка, человек)', async () => {
    const { env, calls } = recEnv();
    await trackItemAction(env, { listingId: 'x', kind: 'copy', ip: '1.2.3.4', ua: HUMAN });
    expect(actionInserts(calls)[0]!.sql).toMatch(/INSERT OR IGNORE INTO stat_actions/);
    expect(actionInserts(calls)[0]!.sql).toMatch(/day, listing_id, vid, kind/i);
  });
});

/* ------------------------------------------------------------------ */
/* Маячок /api/item-action                                             */
/* ------------------------------------------------------------------ */

describe('GET /api/item-action', () => {
  const URL_BASE = 'https://pop-utka.app/api/item-action';

  it('копирование ссылки с телефона: 204 и строка в stat_actions', async () => {
    const { env, calls } = recEnv();
    const res = await callWorker(env, `${URL_BASE}?k=copy&id=abc`, { headers: { 'user-agent': HUMAN } });
    expect(res.status).toBe(204);
    const ins = actionInserts(calls);
    expect(ins).toHaveLength(1);
    expect(ins[0]!.params[1]).toBe('abc');
    expect(ins[0]!.params[3]).toBe('copy');
  });

  it('«поделиться» без системного шеринга — отдельный вид, а не тот же', async () => {
    const { env, calls } = recEnv();
    await callWorker(env, `${URL_BASE}?k=share_copy&id=abc`, { headers: { 'user-agent': HUMAN } });
    expect(actionInserts(calls)[0]!.params[3]).toBe('share_copy');
  });

  it('серверные виды с браузера не принимаются', async () => {
    const { env, calls } = recEnv();
    const res = await callWorker(env, `${URL_BASE}?k=watch_click&id=abc`, { headers: { 'user-agent': HUMAN } });
    expect(res.status, 'ответ тот же — не подсказываем, что именно не так').toBe(204);
    expect(actionInserts(calls), 'приход по дайджесту накрутить нельзя').toHaveLength(0);
  });

  it('мусор в виде и пустой вид — мимо', async () => {
    const { env, calls } = recEnv();
    await callWorker(env, `${URL_BASE}?k=DROP&id=abc`, { headers: { 'user-agent': HUMAN } });
    await callWorker(env, `${URL_BASE}?id=abc`, { headers: { 'user-agent': HUMAN } });
    expect(actionInserts(calls)).toHaveLength(0);
  });

  it('куки владельца помечает действие как своё', async () => {
    const { env, calls } = recEnv();
    await callWorker(env, `${URL_BASE}?k=copy&id=abc`, {
      headers: { 'user-agent': HUMAN, cookie: `${OWN_COOKIE}=1` },
    });
    expect(actionInserts(calls)[0]!.params[5]).toBe(1);
  });

  it('робот помечен bot=1', async () => {
    const { env, calls } = recEnv();
    await callWorker(env, `${URL_BASE}?k=copy&id=abc`, { headers: { 'user-agent': BOT } });
    expect(actionInserts(calls)[0]!.params[4]).toBe(1);
  });
});

/* ------------------------------------------------------------------ */
/* Метка дайджеста ?src=watch                                          */
/* ------------------------------------------------------------------ */

describe('переход по ссылке дайджеста (?src=watch)', () => {
  it('карточка заявки: пишем watch_click вместе с просмотром', async () => {
    const { env, calls } = recEnv();
    const res = await callWorker(env, `https://pop-utka.app/item/${ROW.id}?src=watch`, {
      headers: { 'user-agent': HUMAN },
    });
    expect(res.status).toBe(200);
    expect(calls.filter((c) => /INSERT OR IGNORE INTO stat_item_views/.test(c.sql)), 'просмотр карточки').toHaveLength(1);
    const ins = actionInserts(calls);
    expect(ins).toHaveLength(1);
    expect(ins[0]!.params[1]).toBe(ROW.id);
    expect(ins[0]!.params[3]).toBe('watch_click');
  });

  it('ссылка «все по направлению» ведёт на доску: watch_board без заявки', async () => {
    const { env, calls } = recEnv();
    await callWorker(env, 'https://pop-utka.app/?from=%D0%9C%D0%B8%D0%BD%D1%81%D0%BA&to=%D0%92%D0%B0%D1%80%D1%88%D0%B0%D0%B2%D0%B0&src=watch', {
      headers: { 'user-agent': HUMAN },
    });
    const ins = actionInserts(calls);
    expect(ins).toHaveLength(1);
    expect(ins[0]!.params[1]).toBe('');
    expect(ins[0]!.params[3]).toBe('watch_board');
  });

  it('без метки действий нет: обычный заход — это только просмотр', async () => {
    const { env, calls } = recEnv();
    await callWorker(env, `https://pop-utka.app/item/${ROW.id}`, { headers: { 'user-agent': HUMAN } });
    expect(actionInserts(calls)).toHaveLength(0);
  });

  it('чужая метка (src=ads) за приход по дайджесту не считается', async () => {
    const { env, calls } = recEnv();
    await callWorker(env, `https://pop-utka.app/item/${ROW.id}?src=ads`, { headers: { 'user-agent': HUMAN } });
    expect(actionInserts(calls)).toHaveLength(0);
  });

  it('ссылки дайджеста несут метку (см. tests/notify-watch) — паритет держит проверка сервера', async () => {
    const { env, calls } = recEnv();
    await callWorker(env, `https://pop-utka.app/item/${ROW.id}?src=${WATCH_SRC}`, { headers: { 'user-agent': HUMAN } });
    expect(actionInserts(calls)[0]!.params[3]).toBe('watch_click');
  });
});

/* ------------------------------------------------------------------ */
/* gatherActionStats — агрегаты на настоящем SQLite                    */
/* ------------------------------------------------------------------ */

describe.skipIf(!Sqlite)('gatherActionStats (SQL исполняется)', () => {
  it('события и люди по группам: копирование, «поделиться», приход по дайджесту', async () => {
    const h = sqlEnv();
    const day = utcDay(0);
    h.live('p1', day); h.live('p2', day); h.live('p3', day); h.live('p4', day); h.live('p5', day);
    h.act('p1', day, 'copy');
    h.act('p2', day, 'copy_prompt');
    h.act('p3', day, 'share');
    h.act('p4', day, 'share_copy');
    h.act('p5', day, 'share_prompt');
    h.act('p3', day, 'watch_click');
    h.act('p3', day, 'watch_board', '');
    const s = await gatherActionStats(h.env, 7);
    expect(s.copy).toEqual({ events: 2, people: 2 });
    expect(s.copyOk).toEqual({ events: 1, people: 1 });
    // «нажали поделиться» — все три исхода вместе, иначе цифра врала бы:
    // на телефоне шеринг есть, на компьютере текст уходит в буфер
    expect(s.share).toEqual({ events: 3, people: 3 });
    expect(s.shareSystem).toEqual({ events: 1, people: 1 });
    expect(s.shareCopy).toEqual({ events: 1, people: 1 });
    expect(s.watchArrivals).toEqual({ events: 2, people: 1 });
    expect(s.watchClicks).toEqual({ events: 1, people: 1 });
  });

  it('один человек на одну заявку в сутки — один раз, две заявки — два', async () => {
    const h = sqlEnv();
    const day = utcDay(0);
    h.live('p1', day);
    h.act('p1', day, 'copy', 'l1');
    h.act('p1', day, 'copy', 'l1');
    h.act('p1', day, 'copy', 'l2');
    const s = await gatherActionStats(h.env, 7);
    expect(s.copy).toEqual({ events: 2, people: 1 });
  });

  it('роботы, владелец и браузерные автоматы в цифры людей не входят', async () => {
    const h = sqlEnv();
    const day = utcDay(0);
    h.live('human', day);
    h.live('botv', day, { bot: true });
    h.live('ownv', day, { own: true });
    h.live('auto', day, { auto: true });
    h.live('nolive', day); // маячка нет — «живым» не считается
    h.db.prepare('DELETE FROM stat_js WHERE vid = ?').run('nolive');
    h.act('human', day, 'copy');
    h.act('botv', day, 'copy', 'l1', { bot: 1 });
    h.act('ownv', day, 'copy', 'l1', { own: 1 });
    h.act('auto', day, 'copy');
    h.act('nolive', day, 'copy');
    const s = await gatherActionStats(h.env, 7);
    expect(s.copy, 'только живой человек').toEqual({ events: 1, people: 1 });
  });

  it('окно периода: действия старше окна не считаются', async () => {
    const h = sqlEnv();
    const fresh = utcDay(1);
    const old = utcDay(20);
    h.live('p1', fresh); h.live('p2', old);
    h.act('p1', fresh, 'share');
    h.act('p2', old, 'share');
    const week = await gatherActionStats(h.env, 7);
    expect(week.share).toEqual({ events: 1, people: 1 });
    const month = await gatherActionStats(h.env, 30);
    expect(month.share).toEqual({ events: 2, people: 2 });
  });

  it('срез по списку стран владельца применяется и к действиям', async () => {
    const h = sqlEnv();
    const day = utcDay(0);
    h.live('by', day, { country: 'BY' });
    h.live('cn', day, { country: 'CN' });
    h.act('by', day, 'copy');
    h.act('cn', day, 'copy');
    expect((await gatherActionStats(h.env, 7)).copy, 'пока списка нет — считают всех').toEqual({ events: 2, people: 2 });
    h.setting(EXCLUDED_COUNTRIES_KEY, 'CN');
    clearExcludedCountriesCache();
    expect((await gatherActionStats(h.env, 7)).copy, 'методика та же, что у просмотров').toEqual({ events: 1, people: 1 });
  });

  it('пустая база — нули, а не ошибка', async () => {
    const h = sqlEnv();
    const s = await gatherActionStats(h.env, 7);
    expect(s).toMatchObject({
      days: 7,
      copy: { events: 0, people: 0 },
      share: { events: 0, people: 0 },
      watchArrivals: { events: 0, people: 0 },
      watchStart: { events: 0, people: 0 },
    });
  });
});

/* ------------------------------------------------------------------ */
/* Журнал доставки дайджеста и подписки                                */
/* ------------------------------------------------------------------ */

describe.skipIf(!Sqlite)('logRouteDigest и gatherWatchStats (SQL исполняется)', () => {
  it('доставка пишется одной строкой на чат в сутки, «доставлено» перекрывает потерю', async () => {
    const h = sqlEnv();
    await logRouteDigest(h.env, { chatId: '100', routes: 3, items: 7, ok: true });
    await logRouteDigest(h.env, { chatId: '100', routes: 1, items: 2, ok: false });
    const rows = h.db.prepare('SELECT day, chat_id, routes, items, ok FROM route_digest_sends').all();
    expect(rows, 'одна строка на чат в сутки').toHaveLength(1);
    // повторный прогон cron не превращает доставленное в потерянное и не
    // уменьшает число направлений/заявок
    expect(rows[0]).toMatchObject({ chat_id: '100', routes: 3, items: 7, ok: 1 });
  });

  it('подписчики без админов: админские считаются отдельно', async () => {
    const h = sqlEnv({ ADMIN_IDS: '42, 777' } as Partial<Env>);
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    await watchRoute(h.env, '200', 'Варшава', 'Минск');
    await watchRoute(h.env, '200', 'Брест', 'Люблин');
    await watchRoute(h.env, '42', 'Минск', 'Вильнюс');
    const s = await gatherWatchStats(h.env, 7);
    expect(s.watchers, 'два живых чата').toBe(2);
    expect(s.routes, 'три направления у людей').toBe(3);
    expect(s.adminWatchers, 'админская подписка видна отдельно').toBe(1);
    expect(s.top).toEqual([
      { from: 'Варшава', to: 'Минск', watchers: 2 },
      { from: 'Брест', to: 'Люблин', watchers: 1 },
    ]);
  });

  it('новые подписки за 7 дней — только свежие', async () => {
    const h = sqlEnv();
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    h.db.prepare('UPDATE route_watchers SET created_at = ? WHERE chat_id = ?')
      .run(iso(20), '100');
    await watchRoute(h.env, '200', 'Брест', 'Люблин');
    const s = await gatherWatchStats(h.env, 7);
    expect(s.watchers).toBe(2);
    expect(s.newRoutes7, 'подписка двадцатидневной давности — не новая').toBe(1);
  });

  it('доставленные дайджесты: сколько, кому, направлений и заявок в них', async () => {
    const h = sqlEnv();
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    await watchRoute(h.env, '200', 'Брест', 'Люблин');
    await watchRoute(h.env, '42', 'Минск', 'Вильнюс'); // админ
    const day = utcDay(0);
    h.db.prepare('INSERT INTO route_digest_sends (day, chat_id, routes, items, ok, ts) VALUES (?,?,?,?,?,?)')
      .run(day, '100', 2, 5, 1, `${day}T06:00:00.000Z`);
    h.db.prepare('INSERT INTO route_digest_sends (day, chat_id, routes, items, ok, ts) VALUES (?,?,?,?,?,?)')
      .run(day, '42', 1, 3, 1, `${day}T06:00:00.000Z`);
    const s = await gatherWatchStats(h.env, 7);
    expect(s.digestsSent, 'админский дайджест не в счёт').toBe(1);
    expect(s.digestChats).toBe(1);
    expect(s.digestRoutes).toBe(2);
    expect(s.digestItems).toBe(5);
    expect(s.dropped).toBe(0);
  });

  it('потерянный чат (заблокировал бота) виден, а доставленный ему же — нет', async () => {
    const h = sqlEnv();
    const day = utcDay(1);
    h.db.prepare('INSERT INTO route_digest_sends (day, chat_id, routes, items, ok, ts) VALUES (?,?,?,?,?,?)')
      .run(day, '300', 1, 1, 0, `${day}T06:00:00.000Z`);
    h.db.prepare('INSERT INTO route_digest_sends (day, chat_id, routes, items, ok, ts) VALUES (?,?,?,?,?,?)')
      .run(day, '400', 1, 1, 0, `${day}T06:00:00.000Z`);
    // чат 400 в тот же период получил дайджест — потерянным не считается
    h.db.prepare('INSERT INTO route_digest_sends (day, chat_id, routes, items, ok, ts) VALUES (?,?,?,?,?,?)')
      .run(utcDay(0), '400', 1, 2, 1, iso(0));
    const s = await gatherWatchStats(h.env, 7);
    expect(s.dropped).toBe(1);
    expect(s.digestsSent).toBe(1);
  });

  it('мусор в ADMIN_IDS не ломает SQL: в список идут только числа', async () => {
    const h = sqlEnv({ ADMIN_IDS: "42, '); DROP TABLE route_watchers; --" } as Partial<Env>);
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    const s = await gatherWatchStats(h.env, 7);
    expect(s.watchers).toBe(1);
    expect(h.db.prepare('SELECT COUNT(*) AS n FROM route_watchers').get()).toMatchObject({ n: 1 });
  });

  it('подписок нет — нули (вкладка «аудитория» печатает честную пустоту)', async () => {
    const h = sqlEnv();
    const s = await gatherWatchStats(h.env, 7);
    expect(s).toMatchObject({ watchers: 0, adminWatchers: 0, routes: 0, digestsSent: 0, dropped: 0, top: [] });
  });
});

/* ------------------------------------------------------------------ */
/* Куда переехали цифры: админка вместо медиакита (0.4.89)             */
/* ------------------------------------------------------------------ */

/** Снимок аудитории для проверки рендерера страницы /mediakit. */
const base: AudienceStats = {
  days: 7, generatedAt: '2026-12-19T09:00:00Z', coveredDays: 7, avgUniques: 80, views: 900,
  rawViews: 20000, uniquesSum: 560, pagesPerVisitor: '1,6', botsFiltered: 19000,
  autoViews: 0, autoVisitors: 0, countryCutViews: 0, countryCutVisitors: 0,
  ghostViews: 0, ghostVisitors: 0,
  daily: [{ day: '2026-12-18', uniques: 80, views: 130, bots: 2700, auto: 0 }],
  countries: [{ country: 'BY', views: 400, share: 44.4 }],
  dcViews: 4, ownViews: 0,
  devices: [{ name: 'Телефон', views: 600, share: 66.7 }],
  os: [{ name: 'Android', views: 500, share: 55.6 }],
  sources: [{ name: 'Напрямую', views: 700, share: 77.8 }],
  referrers: [{ host: 't.me', views: 60, share: 6.7 }],
  pages: [{ name: 'Главная', views: 300, share: 33.3 }],
  bot: { total: 60, active: 15, groups: 8, privates: 52 },
};

const INDEX_HTML = readText(new URL('../public/index.html', import.meta.url), 'utf8');

/** SQLite-окружение с доступами: админский ключ и пара медиакита. */
function authedEnv() {
  const h = sqlEnv({
    ADMIN_API_TOKEN: 'testkey',
    MEDIA_LOGIN: 'partner',
    MEDIA_PASSWORD: 's3cret',
  } as Partial<Env>);
  return h;
}

describe('GET /api/admin/engagement — цифры для вкладки «аудитория»', () => {
  const URL_API = 'https://pop-utka.app/api/admin/engagement';
  const ADMIN = { Authorization: 'Bearer testkey' };

  it('без админского ключа — 401: рабочие цифры не публичные', async () => {
    const { env } = authedEnv();
    expect((await callWorker(env, URL_API)).status).toBe(401);
  });

  it('период 1/7/30 проходит, мусор возвращается к 7 дням', async () => {
    const { env } = authedEnv();
    for (const days of [1, 7, 30]) {
      const res = await callWorker(env, `${URL_API}?days=${days}`, { headers: ADMIN });
      expect(res.status).toBe(200);
      expect((await res.json() as { days: number }).days).toBe(days);
    }
    const junk = await callWorker(env, `${URL_API}?days=9999`, { headers: ADMIN });
    expect((await junk.json() as { days: number }).days, 'неизвестный период — неделя').toBe(7);
  });

  it('отдаёт действия и подписки, посчитанные по настоящим данным', async () => {
    const h = authedEnv();
    const day = utcDay(0);
    h.live('p1', day); h.live('p2', day); h.live('botv', day, { bot: true });
    h.act('p1', day, 'copy');
    h.act('p2', day, 'copy_prompt');
    h.act('p1', day, 'share');
    h.act('p1', day, 'watch_click');
    h.act('botv', day, 'copy', 'l1', { bot: 1 });
    await watchRoute(h.env, '100', 'Варшава', 'Минск');
    await watchRoute(h.env, '200', 'Брест', 'Люблин');
    await watchRoute(h.env, '42', 'Минск', 'Вильнюс'); // админ бота
    await logRouteDigest(h.env, { chatId: '100', routes: 1, items: 3, ok: true });
    await logRouteDigest(h.env, { chatId: '200', routes: 1, items: 1, ok: false });
    // доставка трёхдневной давности: в окне недели видна, в окне суток — нет
    h.db.prepare('INSERT INTO route_digest_sends (day, chat_id, routes, items, ok, ts) VALUES (?,?,?,?,?,?)')
      .run(utcDay(3), '100', 1, 2, 1, iso(3));

    const res = await callWorker(h.env, `${URL_API}?days=7`, { headers: ADMIN });
    const data = await res.json() as {
      days: number;
      actions: { copy: { events: number; people: number }; share: { events: number }; watchClicks: { events: number } };
      watch: { watchers: number; adminWatchers: number; routes: number; digestsSent: number; dropped: number; top: Array<{ from: string; to: string; watchers: number }> };
    };
    expect(data.days).toBe(7);
    expect(data.actions.copy, 'робот не в людях').toEqual({ events: 2, people: 2 });
    expect(data.actions.share).toEqual({ events: 1, people: 1 });
    expect(data.actions.watchClicks).toEqual({ events: 1, people: 1 });
    expect(data.watch.watchers, 'админы не в счёт').toBe(2);
    expect(data.watch.adminWatchers).toBe(1);
    expect(data.watch.routes).toBe(2);
    expect(data.watch.digestsSent, 'доставка сегодня и три дня назад').toBe(2);
    expect(data.watch.dropped).toBe(1);
    // при равном числе подписчиков порядок стабильный — по названию направления
    expect(data.watch.top).toEqual([
      { from: 'Брест', to: 'Люблин', watchers: 1 },
      { from: 'Варшава', to: 'Минск', watchers: 1 },
    ]);

    // окно периода действует и на журнал доставки, а не только на действия
    const day1 = await callWorker(h.env, `${URL_API}?days=1`, { headers: ADMIN });
    const d1 = await day1.json() as { days: number; watch: { digestsSent: number } };
    expect(d1.days).toBe(1);
    expect(d1.watch.digestsSent, 'трёхдневная доставка за сутки не видна').toBe(1);
  });
});

describe('/mediakit — витрина рекламодателя без рабочих цифр', () => {
  it('страница не печатает перенесённые секции и говорит, где они', async () => {
    const h = authedEnv();
    const cookie = `media=${await mediaCookieValue('partner', 's3cret')}`;
    const res = await callWorker(h.env, 'https://pop-utka.app/mediakit', { headers: { cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html, 'страница аудитории на месте').toContain('Статистика аудитории');
    expect(html, 'действия людей уехали в админку').not.toContain('<h2 class="rule-head">Действия людей на карточках</h2>');
    expect(html, 'подписки уехали в админку').not.toContain('<h2 class="rule-head">Подписки на направления (/watch)</h2>');
    expect(html).toContain('видны в админке, вкладка «аудитория»');
  });

  it('рендерер страницы больше не принимает эти данные', () => {
    const html = renderAudiencePage({ audience: base, board: null });
    expect(html).not.toContain('Действия людей на карточках</h2>');
    expect(html).not.toContain('Подписки на направления (/watch)</h2>');
    expect(html).toContain('Статистика аудитории');
  });
});

describe('вкладка «аудитория» в админке', () => {
  it('кнопка вкладки есть рядом с «итоги»', () => {
    expect(INDEX_HTML).toContain('<button id="admin-tab-audience" class="admin-tab" type="button">аудитория</button>');
  });

  it('app.js спрашивает /api/admin/engagement с периодом и рисует обе карточки', () => {
    expect(APP_JS).toContain("adminApi(`/api/admin/engagement?days=${adminAudienceDays}`)");
    expect(APP_JS).toContain("switchAdminTab('audience')");
    expect(APP_JS).toContain('Действия людей на карточках');
    expect(APP_JS).toContain('Подписки на направления (/watch)');
    expect(APP_JS).toContain('Нажатие «поделиться» не равно отправке в чат');
    expect(APP_JS).toContain('Telegram не сообщает, прочитано ли сообщение');
    expect(APP_JS).toContain('Подписок пока нет');
    // периоды те же, что на странице аудитории: 24 часа / 7 / 30 дней
    expect(APP_JS).toContain("seg(1, '24 часа'), seg(7, '7 дней'), seg(30, '30 дней')");
  });
});
