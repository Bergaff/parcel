/**
 * Отсечение псевдоживого трафика: headless-фермы на резидентных прокси
 * исполняют JS-маячок и попадают в «живую» аудиторию медиакита.
 *
 * Повод — неделя 10–16.11.2026: «живые» просмотры США выросли 22→374
 * (38,1% недели), Франция 7→80, при десктопном профиле (Windows 61%),
 * 82,6% прямых заходов и глубине 5,2 страницы на «посетителя» 13 ноября.
 * Fix: маячок передаёт сигналы браузера (?s=), сервер их оценивает
 * (scoreClientSignals) и помеченные посетители дня выпадают из живых
 * агрегатов, оставаясь видимыми отдельной строкой «Отсечено автоматов».
 */
import { beforeEach, describe, expect, it } from 'vitest';

import type { Env } from '../src/types';
import {
  AUTO_SCORE, clearExcludedCountriesCache, COHORT_FARM_AUTO, COHORT_FARM_ITEMS,
  COHORT_FARM_PAGES, COHORT_MIN_VISITORS, confirmJsVisit, diagnoseCountryCohorts,
  excludedCountries, excludedCountrySql, EXCLUDED_COUNTRIES_KEY, flagGhostVisits,
  GHOST_FLAG, GHOST_MIN_VIEWS, gatherVisitStats, parseExcludedCountries,
  renderAudiencePage, renderDailyCsv, scoreClientSignals,
  type AudienceStats, type CountryCohort,
} from '../src/visit-stats';
import { gatherMediaStats } from '../src/mediakit';
import { countHumanItemViews, listMostViewed } from '../src/store';

/* Список исключённых стран читается из базы и кэшируется на минуту: каждый
   тест начинает с чистого кэша, иначе настройка одного харнесса уедет в другой. */
beforeEach(() => { clearExcludedCountriesCache(); });

const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const BOT_UA = 'Googlebot/2.1 (+http://www.google.com/bot.html)';

/** Полезная нагрузка маячка честного десктопного браузера. */
function payload(over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    wd: 0, tz: 'Europe/Minsk', tzo: -180, w: 1920, h: 1080, dpr: 1,
    lang: 'ru-BY', langs: 2, cores: 8, touch: 0, plat: 'Win32',
    ...over,
  });
}

/* ---------------- оценка сигналов ---------------- */

describe('scoreClientSignals — честные браузеры не страдают', () => {
  it('обычный десктоп — 0 баллов', () => {
    expect(scoreClientSignals(payload(), WIN_UA, 'BY').score).toBe(0);
  });

  it('настоящий iPhone — 0 (в iOS-UA «like Mac OS X» — не несовпадение платформы)', () => {
    const s = scoreClientSignals(
      payload({ w: 390, h: 844, dpr: 3, lang: 'ru', langs: 1, cores: 6, touch: 5, plat: 'iPhone' }),
      IPHONE_UA, 'BY'
    );
    expect(s.score).toBe(0);
  });

  it('нет полезной нагрузки (старый app.js из кэша, мусор) — 0: живых не режем', () => {
    for (const v of ['', null, undefined, 'не json', '{"wd":1'.padEnd(3000, '0')]) {
      expect(scoreClientSignals(v, WIN_UA, 'US').score, String(v)).toBe(0);
    }
  });

  it('один слабый сигнал — ещё не отсечение (Brave/Firefox с защитой приватности)', () => {
    expect(scoreClientSignals(payload({ cores: 0 }), WIN_UA, 'BY').score).toBeLessThan(AUTO_SCORE);
    expect(scoreClientSignals(payload({ dpr: 1, touch: 0 }), WIN_UA, 'BY').score).toBe(0);
  });

  it('UTC+0 у посетителя из Великобритании — норма, из США — подозрительно', () => {
    const gb = scoreClientSignals(payload({ tzo: 0, tz: 'Europe/London' }), WIN_UA, 'GB');
    expect(gb.score).toBe(0);
    const us = scoreClientSignals(payload({ tzo: 0, tz: '' }), WIN_UA, 'US');
    expect(us.flags).toContain('tz');
    expect(us.score).toBe(2);
  });
});

describe('scoreClientSignals — автоматы набирают порог', () => {
  it('navigator.webdriver — сразу отсечение', () => {
    const s = scoreClientSignals(payload({ wd: 1 }), WIN_UA, 'US');
    expect(s.score).toBeGreaterThanOrEqual(AUTO_SCORE);
    expect(s.flags).toContain('webdriver');
  });

  it('headless без экрана и плотности пикселей — отсечение', () => {
    const s = scoreClientSignals(payload({ w: 0, h: 0, dpr: 0 }), WIN_UA, 'US');
    expect(s.score).toBeGreaterThanOrEqual(AUTO_SCORE);
    expect(s.flags).toEqual(expect.arrayContaining(['screen', 'dpr']));
  });

  it('«телефон» без касаний и с пустым языком — подделка', () => {
    const s = scoreClientSignals(payload({ touch: 0, lang: '', w: 360, h: 640, dpr: 2 }), IPHONE_UA, 'US');
    expect(s.score).toBeGreaterThanOrEqual(AUTO_SCORE);
    expect(s.flags).toEqual(expect.arrayContaining(['lang', 'touch']));
  });

  it('Windows-UA поверх Linux-платформы + пустые языки — подделка', () => {
    const s = scoreClientSignals(payload({ plat: 'Linux x86_64', lang: '', langs: 0 }), WIN_UA, 'FR');
    expect(s.flags).toEqual(expect.arrayContaining(['lang', 'langs', 'plat']));
    expect(s.score).toBeGreaterThanOrEqual(AUTO_SCORE);
  });

  it('типичная ферма из разбора 10–16.11: webdriver + UTC из США', () => {
    const s = scoreClientSignals(payload({ wd: true, tzo: 0, tz: '' }), WIN_UA, 'US');
    expect(s.score).toBeGreaterThanOrEqual(AUTO_SCORE);
  });
});

/* ---------------- запись маячка ---------------- */

interface Call { sql: string; params: unknown[] }

/** Заглушка D1+KV: запоминает SQL и параметры, строк не возвращает. */
function recEnv() {
  const calls: Call[] = [];
  const kv = new Map<string, string>();
  const make = (sql: string) => {
    const call: Call = { sql, params: [] };
    calls.push(call);
    const stmt = {
      bind(...params: unknown[]) { call.params = params; return stmt; },
      async run() { return { meta: { changes: 1 } }; },
      async all() {
        if (/PRAGMA table_info/.test(sql)) return { results: [{ name: 'recurring' }] };
        return { results: [] };
      },
      async first() {
        if (/v\.vid IN \(SELECT vid FROM stat_own\)/.test(sql)) return { n: 7 };
        if (/FROM stat_bot_chats/.test(sql)) return { total: 4, active: 2, groups: 3 };
        return null;
      },
    };
    return stmt;
  };
  const env = {
    DB: { prepare: make, batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())) },
    KV: { get: async (k: string) => kv.get(k) ?? null, put: async (k: string, v: string) => { kv.set(k, v); } },
    SITE_URL: 'https://pop-utka.app',
  } as unknown as Env;
  return { env, calls };
}

describe('confirmJsVisit — метка автомата', () => {
  it('таблица stat_js_flags создаётся вместе с остальными', async () => {
    const { env, calls } = recEnv();
    await confirmJsVisit(env, { ip: '1.2.3.4', ua: WIN_UA, signals: payload(), country: 'BY' });
    expect(calls.some((c) => /CREATE TABLE IF NOT EXISTS stat_js_flags/.test(c.sql))).toBe(true);
  });

  it('честный браузер — только stat_js, без метки', async () => {
    const { env, calls } = recEnv();
    await confirmJsVisit(env, { ip: '1.2.3.4', ua: WIN_UA, signals: payload(), country: 'BY' });
    expect(calls.some((c) => /INSERT OR IGNORE INTO stat_js /.test(c.sql))).toBe(true);
    expect(calls.some((c) => /INSERT INTO stat_js_flags/.test(c.sql))).toBe(false);
  });

  it('автомат — stat_js и метка с баллами и флагами', async () => {
    const { env, calls } = recEnv();
    await confirmJsVisit(env, { ip: '5.6.7.8', ua: WIN_UA, signals: payload({ wd: 1 }), country: 'US' });
    const flag = calls.find((c) => /INSERT INTO stat_js_flags/.test(c.sql));
    expect(flag).toBeTruthy();
    // day, vid, score, flags, updated_at
    expect(Number(flag!.params[2])).toBeGreaterThanOrEqual(AUTO_SCORE);
    expect(String(flag!.params[3])).toContain('webdriver');
  });

  it('маячок без сигналов (старый кэш) — живым остаётся, метки нет', async () => {
    const { env, calls } = recEnv();
    await confirmJsVisit(env, { ip: '9.9.9.9', ua: WIN_UA, country: 'US' });
    expect(calls.some((c) => /INSERT OR IGNORE INTO stat_js /.test(c.sql))).toBe(true);
    expect(calls.some((c) => /INSERT INTO stat_js_flags/.test(c.sql))).toBe(false);
  });

  it('роботу по User-Agent маячок не пишется вовсе', async () => {
    const { env, calls } = recEnv();
    await confirmJsVisit(env, { ip: '9.9.9.9', ua: BOT_UA, signals: payload({ wd: 1 }), country: 'US' });
    expect(calls.filter((c) => /stat_js/.test(c.sql))).toHaveLength(0);
  });
});

/* ---------------- агрегаты ---------------- */

describe('живые агрегаты режут автоматов', () => {
  it('каждый живой запрос содержит NOT EXISTS по stat_js_flags', async () => {
    const { env, calls } = recEnv();
    await gatherVisitStats(env, 7);
    const live = calls.filter((c) => /JOIN stat_js j/.test(c.sql));
    expect(live.length).toBeGreaterThanOrEqual(8);
    for (const c of live) {
      expect(c.sql, c.sql.slice(0, 70)).toContain('NOT EXISTS');
      expect(c.sql).toContain('stat_js_flags');
    }
  });

  it('срез автоматов — отдельный запрос по дням, с исключением «своих»', async () => {
    const { env, calls } = recEnv();
    await gatherVisitStats(env, 7);
    const auto = calls.find((c) => /JOIN stat_js_flags f/.test(c.sql) && /COUNT\(DISTINCT v\.vid\) AS visitors/.test(c.sql));
    expect(auto).toBeTruthy();
    expect(auto!.sql).toContain('NOT IN (SELECT vid FROM stat_own)');
    expect(auto!.sql).toContain('GROUP BY v.day');
  });

  it('пустая база — нули в autoViews/autoVisitors и в днях', async () => {
    const { env } = recEnv();
    const stats = await gatherVisitStats(env, 7);
    expect(stats.autoViews).toBe(0);
    expect(stats.autoVisitors).toBe(0);
    expect(stats.daily.every((d) => d.auto === 0)).toBe(true);
  });

  it('«просмотров карточек людьми» в медиаките — SQL режет автоматов и считает только людей с маячком', async () => {
    const { env, calls } = recEnv();
    await gatherMediaStats(env).catch(() => undefined);
    const q = calls.find((c) => /FROM stat_item_views/.test(c.sql));
    expect(q).toBeTruthy();
    expect(q!.sql).toContain('stat_js_flags');
    expect(q!.sql).toMatch(/v\.bot = 0 AND v\.own = 0/);
    // без джойна с маячком в «людей» попадали превью ссылок в мессенджерах
    // (загрузка /item без JavaScript) — причина письма владельца 09.12.2026
    expect(q!.sql).toContain('JOIN stat_js j ON j.day = v.day AND j.vid = v.vid');
    expect(q!.sql, 'окно 30 суток, а не «за всё время»').toContain(`'-30 days'`);
  });
});

/* ---------- срез по списку стран: Китай не живой (решение 14.12.2026) ---------- */

type SqliteDb = {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...p: unknown[]): Array<Record<string, unknown>>;
    get(...p: unknown[]): Record<string, unknown> | undefined;
    run(...p: unknown[]): void;
  };
};
/* Через process.getBuiltinModule: vite не резолвит import('node:sqlite'). */
const Sqlite = (typeof (process as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule === 'function'
  ? ((process as unknown as { getBuiltinModule: (id: string) => unknown }).getBuiltinModule('node:sqlite') as
      { DatabaseSync?: new (p: string) => SqliteDb } | undefined)
  : undefined)?.DatabaseSync ?? null;

/** Схема — дословно как в ensureStatTables (src/visit-stats.ts). */
const SCHEMA = `
CREATE TABLE stat_views (id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL, day TEXT NOT NULL, vid TEXT NOT NULL, kind TEXT NOT NULL,
  bot INTEGER NOT NULL DEFAULT 0, country TEXT, device TEXT, os TEXT,
  dc INTEGER NOT NULL DEFAULT 0, ref_group TEXT, ref_host TEXT);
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
CREATE TABLE listings (id TEXT PRIMARY KEY, type TEXT, from_city TEXT, to_city TEXT, stops TEXT,
  status TEXT, departure_date TEXT, recurring TEXT, description TEXT, source TEXT,
  created_at TEXT, published_at TEXT, views INTEGER, by_admin INTEGER, hidden INTEGER)`;

function cutEnv() {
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
  const batch = async (stmts: Array<{ run: () => Promise<unknown> }>) =>
    Promise.all(stmts.map((x) => x.run()));
  const day = new Date().toISOString().slice(0, 10);
  const ts = new Date().toISOString();
  // listMostViewed джойнит listings: без строки объявления отчёт пуст
  db.prepare(`INSERT INTO listings (id, type, from_city, to_city, stops, status, description, source,
                                    created_at, published_at, views, by_admin, hidden)
              VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run('l1', 'offer', 'Варшава', 'Минск', '[]', 'published', 'везу', 'telegram', ts, ts, 0, 0, 0);
  /** Просмотр страницы + маячок (живой кандидат) указанной страной. */
  const visit = (vid: string, country: string | null) => {
    db.prepare('INSERT INTO stat_views (ts, day, vid, kind, bot, country) VALUES (?,?,?,?,?,?)')
      .run(ts, day, vid, 'item', 0, country);
    db.prepare('INSERT INTO stat_js (day, vid) VALUES (?,?)').run(day, vid);
  };
  /** Несколько просмотров страниц одного посетителя за сутки. */
  const pageViews = (vid: string, country: string | null, n: number) => {
    for (let i = 0; i < n; i += 1) {
      db.prepare('INSERT INTO stat_views (ts, day, vid, kind, bot, country) VALUES (?,?,?,?,?,?)')
        .run(ts, day, vid, i === 0 ? 'home' : 'route', 0, country);
    }
    db.prepare('INSERT INTO stat_js (day, vid) VALUES (?,?)').run(day, vid);
  };
  /** Показание прибора Яндекс.Метрики: загрузилась (ok=1) или нет (ok=0). */
  const ym = (vid: string, ok: 0 | 1) =>
    db.prepare('INSERT INTO stat_js_ym (day, vid, ok, updated_at) VALUES (?,?,?,?)')
      .run(day, vid, ok, ts);
  /** Робот с браузерным User-Agent: маячка нет, в живые не попадает. */
  const rawView = (vid: string, country: string | null) =>
    db.prepare('INSERT INTO stat_views (ts, day, vid, kind, bot, country) VALUES (?,?,?,?,?,?)')
      .run(ts, day, vid, 'item', 0, country);
  const markOwn = (vid: string) =>
    db.prepare('INSERT INTO stat_own (vid, added_at) VALUES (?,?)').run(vid, ts);
  /** Настройка владельца (settings) — там живёт список исключённых стран. */
  const setSetting = (key: string, value: string) => {
    db.prepare('INSERT INTO settings (key, value) VALUES (?,?)').run(key, value);
    clearExcludedCountriesCache();
  };
  const itemView = (vid: string, listing = 'l1') =>
    db.prepare('INSERT INTO stat_item_views (day, listing_id, vid, bot, own, ts) VALUES (?,?,?,?,?,?)')
      .run(day, listing, vid, 0, 0, ts);
  return {
    db, env: { DB: { prepare: make, batch } } as unknown as Env,
    day, visit, pageViews, itemView, ym, rawView, markOwn, setSetting,
  };
}

describe('список исключённых стран — данные, а не код', () => {
  it('парсер: регистр не важен, разделители любые, мусор отбрасывается', () => {
    expect(parseExcludedCountries('cn, ru')).toEqual(['CN', 'RU']);
    expect(parseExcludedCountries(' CN  PL;LV ')).toEqual(['CN', 'PL', 'LV']);
    expect(parseExcludedCountries('CN CN')).toEqual(['CN']);
    expect(parseExcludedCountries('RUS, 12, C, , Китай')).toEqual([]);
    expect(parseExcludedCountries(null)).toEqual([]);
    expect(parseExcludedCountries(undefined)).toEqual([]);
  });

  it('SQL-фрагмент: пустой список — пустая строка (никто не срезан)', () => {
    expect(excludedCountrySql([])).toBe('');
    expect(excludedCountrySql(['CN'])).toContain("s.country IN ('CN')");
    expect(excludedCountrySql(['CN', 'RU'])).toContain("s.country IN ('CN', 'RU')");
    // мусор не доезжает до SQL даже в обход парсера
    expect(excludedCountrySql(["CN' OR 1=1 --"])).toBe('');
  });
});

describe.skipIf(!Sqlite)('исключение стран из живых цифр — на настоящем SQLite', () => {
  it('по умолчанию срезан никто: китайские посетители считаются живыми', async () => {
    const h = cutEnv();
    h.visit('by1', 'BY'); h.visit('cn1', 'CN'); h.visit('cn2', 'CN');
    h.itemView('by1'); h.itemView('cn1'); h.itemView('cn2');
    expect(await excludedCountries(h.env), 'настройки нет — список пуст').toEqual([]);
    const stats = await gatherVisitStats(h.env, 7);
    expect(stats.uniquesSum).toBe(3);
    expect(stats.views).toBe(3);
    expect(stats.countryCutViews).toBe(0);
    expect(stats.excludedCountries).toEqual([]);
    expect(stats.countries.map((c) => c.country).sort(), 'Китай в географии есть').toEqual(['BY', 'CN']);
    expect(await countHumanItemViews(h.env, 30)).toBe(3);
    expect((await listMostViewed(h.env, 10))[0]!.views).toBe(3);
  });

  it('список владельца включает срез: те же визиты уходят из живых цифр', async () => {
    const h = cutEnv();
    h.setSetting(EXCLUDED_COUNTRIES_KEY, 'cn');
    h.visit('by1', 'BY'); h.visit('cn1', 'CN'); h.visit('cn2', 'CN');
    h.itemView('by1'); h.itemView('cn1'); h.itemView('cn2');
    expect(await excludedCountries(h.env)).toEqual(['CN']);
    const stats = await gatherVisitStats(h.env, 7);
    expect(stats.uniquesSum, 'живой — только BY').toBe(1);
    expect(stats.countryCutViews, 'срез раскрыт числом').toBe(2);
    expect(stats.countryCutVisitors).toBe(2);
    expect(stats.excludedCountries).toEqual(['CN']);
    expect(stats.countries.map((c) => c.country)).toEqual(['BY']);
    expect(await countHumanItemViews(h.env, 30), 'отчёт и медиакит режут одинаково').toBe(1);
    expect((await listMostViewed(h.env, 10))[0]!.views).toBe(1);
  });

  it('мусор в настройке не режет никого', async () => {
    const h = cutEnv();
    h.setSetting(EXCLUDED_COUNTRIES_KEY, 'RUS, 12, Китай');
    h.visit('cn1', 'CN'); h.itemView('cn1');
    const stats = await gatherVisitStats(h.env, 7);
    expect(stats.uniquesSum).toBe(1);
    expect(stats.countryCutViews).toBe(0);
  });

  it('автомат, срезанный сигналами, не дублируется в сноске про страны', async () => {
    const h = cutEnv();
    h.setSetting(EXCLUDED_COUNTRIES_KEY, 'CN');
    h.visit('cn-farm', 'CN');
    h.db.prepare('INSERT INTO stat_js_flags (day, vid, score, flags, updated_at) VALUES (?,?,?,?,?)')
      .run(h.day, 'cn-farm', 4, 'webdriver', new Date().toISOString());
    const stats = await gatherVisitStats(h.env, 7);
    expect(stats.autoViews, 'считается как автомат').toBe(1);
    expect(stats.countryCutViews, 'дважды не срезано').toBe(0);
    expect(stats.uniquesSum).toBe(0);
  });

  it('сноска говорит, что список задаётся в админке, а методика — что по умолчанию никто не срезан', () => {
    const html = renderAudiencePage({
      audience: { ...audience, countryCutViews: 238, countryCutVisitors: 141, excludedCountries: ['CN'] },
      board: null,
    });
    expect(html).toContain('Отсечено по вашему списку стран (CN)');
    expect(html).toContain('238');
    expect(html).toContain('Исключение стран из живых цифр');
    expect(html, 'методика объясняет, что хардкода больше нет').toContain('По стране не срезается никто');
    expect(html).not.toContain('решением владельца (14.12.2026)');
  });

  it('страны вне списка не страдают', async () => {
    const h = cutEnv();
    h.setSetting(EXCLUDED_COUNTRIES_KEY, 'CN');
    for (const c of ['BY', 'PL', 'DE', 'US', 'CN']) h.visit(`v-${c}`, c);
    const stats = await gatherVisitStats(h.env, 7);
    expect(stats.uniquesSum).toBe(4);
    expect(stats.countryCutViews).toBe(1);
  });
});

/* ---------- дожим фильтра автоматов (рычаг №4, 0.4.86) ---------- */

describe('часовой пояс против страны: новый сигнал проверки', () => {
  // tzo — как его отдаёт браузер: Date.getTimezoneOffset(), восток — минус
  const sig = (tzo: number, country: string | null) =>
    scoreClientSignals(JSON.stringify({ w: 1366, h: 768, dpr: 1, cores: 8, lang: 'ru', langs: 2, touch: 0, plat: 'Win32', tzo }), WIN_UA, country);

  it('китайский пояс у белорусского IP — +2 балла и флаг tz-country', () => {
    const r = sig(-480, 'BY');
    expect(r.flags).toContain('tz-country');
    expect(r.score).toBe(2);
    expect(r.score, 'один промах живого человека не отсекает').toBeLessThan(AUTO_SCORE);
  });

  it('правдоподобный пояс не наказывает', () => {
    expect(sig(-180, 'BY').flags).not.toContain('tz-country');
    expect(sig(-480, 'CN').flags, 'китайцу в Китае пояс положен').not.toContain('tz-country');
    expect(sig(-60, 'PL').flags).not.toContain('tz-country');
    expect(sig(-120, 'PL').flags, 'летнее время тоже правдоподобно').not.toContain('tz-country');
    expect(sig(-60, 'FR').flags, 'метрополия').not.toContain('tz-country');
    expect(sig(180, 'FR').flags, 'заморская территория Франции').not.toContain('tz-country');
  });

  it('стран с большим разбросом поясов в списке нет', () => {
    expect(sig(420, 'RU').flags, 'Россия: промах слишком вероятен и у людей').not.toContain('tz-country');
    expect(sig(-330, 'KZ').flags).not.toContain('tz-country');
    expect(sig(-600, 'AU').flags).not.toContain('tz-country');
  });

  it('в паре с ещё одним сигналом когорта отсекается', () => {
    const both = scoreClientSignals(
      JSON.stringify({ w: 1366, h: 768, dpr: 1, cores: 8, lang: '', langs: 2, touch: 0, plat: 'Win32', tzo: -480 }),
      WIN_UA, 'BY'
    );
    expect(both.flags).toEqual(expect.arrayContaining(['lang', 'tz-country']));
    expect(both.score).toBeGreaterThanOrEqual(AUTO_SCORE);
  });
});

describe.skipIf(!Sqlite)('ночная перепроверка «призрачных» визит-суток', () => {
  it('много страниц, ни одной карточки, Метрика не загрузилась — помечается', async () => {
    const h = cutEnv();
    h.pageViews('farm1', 'BY', GHOST_MIN_VIEWS);
    const res = await flagGhostVisits(h.env);
    expect(res.flagged).toBe(1);
    expect(res.views, 'число срезанных просмотров возвращается для лога cron').toBe(GHOST_MIN_VIEWS);
    const flagged = h.db.prepare('SELECT day, score, flags FROM stat_js_flags WHERE vid = ?').get('farm1') as
      { day: string; score: number; flags: string };
    expect(flagged.day).toBe(h.day);
    expect(flagged.score, 'порог тот же, что у проверки сигналами').toBe(AUTO_SCORE);
    expect(flagged.flags).toContain(GHOST_FLAG);
  });

  it('живой человек не помечается: карточка, Метрика, мало страниц, владелец, робот', async () => {
    const h = cutEnv();
    h.pageViews('human', 'BY', GHOST_MIN_VIEWS); h.itemView('human');       // открыл карточку
    h.pageViews('blocker', 'PL', 3); h.ym('blocker', 0);                    // блокировщик и три страницы
    h.pageViews('fewpages', 'DE', GHOST_MIN_VIEWS - 1);                     // страниц мало
    h.pageViews('own', 'BY', GHOST_MIN_VIEWS); h.markOwn('own');            // владелец
    h.rawView('nobeacon', 'BY');                                            // без маячка — и так не живой
    const res = await flagGhostVisits(h.env);
    expect(res.flagged).toBe(0);
    const all = h.db.prepare('SELECT vid FROM stat_js_flags').all();
    expect(all).toEqual([]);
  });

  it('Метрика загрузилась — человек: даже глубокое листание без карточек не режем', async () => {
    const h = cutEnv();
    h.pageViews('reader', 'BY', GHOST_MIN_VIEWS + 4); h.ym('reader', 1);
    h.pageViews('farm1', 'BY', GHOST_MIN_VIEWS + 4);
    const res = await flagGhostVisits(h.env);
    expect(res.flagged, 'помечен только тот, у кого прибора нет').toBe(1);
    const vids = h.db.prepare('SELECT vid FROM stat_js_flags').all().map((r) => r.vid);
    expect(vids).toEqual(['farm1']);
    expect(vids, 'читателя с загрузившейся Метрикой не режем').not.toContain('reader');
  });

  it('блокировщик рекламы сам по себе не улика: нужны страницы без карточек', async () => {
    const h = cutEnv();
    h.pageViews('blocker', 'PL', 3); h.ym('blocker', 0);
    h.pageViews('deep', 'PL', GHOST_MIN_VIEWS); h.ym('deep', 0);
    const res = await flagGhostVisits(h.env);
    expect(res.flagged, 'помечен только тот, кто листал страницы и не открыл ни карточки').toBe(1);
    const vids = h.db.prepare('SELECT vid FROM stat_js_flags').all().map((r) => r.vid);
    expect(vids).toEqual(['deep']);
  });

  it('повторный прогон не дублирует и не снижает оценку', async () => {
    const h = cutEnv();
    h.pageViews('farm1', 'CN', GHOST_MIN_VIEWS + 2);
    await flagGhostVisits(h.env);
    const again = await flagGhostVisits(h.env);
    expect(again.flagged, 'уже помеченных второй раз не берём').toBe(0);
    const rows = h.db.prepare('SELECT score, flags FROM stat_js_flags WHERE vid = ?').all('farm1');
    expect(rows).toHaveLength(1);
    expect((rows[0] as { flags: string }).flags.split(GHOST_FLAG)).toHaveLength(2);
  });

  it('помеченный визит уходит из живых цифр и попадает в строку про автоматы', async () => {
    const h = cutEnv();
    h.pageViews('farm1', 'BY', GHOST_MIN_VIEWS);
    h.pageViews('human', 'BY', 2); h.itemView('human');
    await flagGhostVisits(h.env);
    const stats = await gatherVisitStats(h.env, 7);
    expect(stats.views, 'живые — только человек').toBe(2);
    expect(stats.uniquesSum).toBe(1);
    expect(stats.autoViews, 'срез раскрыт числом').toBe(GHOST_MIN_VIEWS);
    expect(stats.ghostViews).toBe(GHOST_MIN_VIEWS);
    expect(stats.ghostVisitors).toBe(1);
    const html = renderAudiencePage({ audience: { ...stats }, board: null });
    expect(html).toContain('ночная перепроверка отсекла');
    expect(html).toContain('ни одного просмотра карточки');
  });
});

describe.skipIf(!Sqlite)('диагностика когорт по странам', () => {
  it('ферма видна по признакам, целевая аудитория — нет', async () => {
    const h = cutEnv();
    // CN: 6 посетителей × 6 страниц, ни одной карточки (Метрика тоже не
    // загрузилась — но в вердикте это справка, а не доказательство)
    for (const v of ['cn1', 'cn2', 'cn3', 'cn4', 'cn5', 'cn6']) h.pageViews(v, 'CN', 6);
    // BY: живые люди — карточки, Метрика загрузилась
    for (const v of ['by1', 'by2', 'by3', 'by4', 'by5']) { h.pageViews(v, 'BY', 2); h.itemView(v); h.ym(v, 1); }
    const rows = await diagnoseCountryCohorts(h.env, 7);
    const cn = rows.find((r) => r.country === 'CN') as CountryCohort;
    const by = rows.find((r) => r.country === 'BY') as CountryCohort;
    expect(cn.views).toBe(36);
    expect(cn.visitors).toBe(6);
    expect(cn.ymOk).toBe(0);
    expect(cn.itemViews, 'джойн страны не размножает строки').toBe(0);
    expect(cn.suspect, '6 страниц на посетителя и ноль карточек — обходчик').toBe(true);
    expect(cn.excluded, 'по умолчанию по стране никто не срезан').toBe(false);
    expect(cn.verdict).toBe('похоже на ферму — кандидат на срез');
    expect(by.suspect).toBe(false);
    expect(by.itemViews).toBe(5);
    expect(by.ymOk).toBe(5);
    expect(by.viewsPerVisitor).toBe('2,0');
    expect(by.verdict, 'пара страниц и открытая карточка — человек').toBe('признаков автоматов нет');
  });

  it('концентрация на одной заявке видна, но карточки — признак человека', async () => {
    const h = cutEnv();
    // PL: 5 посетителей долбятся в одну карточку, Метрика не загрузилась вовсе
    for (const v of ['pl1', 'pl2', 'pl3', 'pl4', 'pl5']) { h.pageViews(v, 'PL', 4); h.itemView(v, 'l1'); h.ym(v, 0); }
    const rows = await diagnoseCountryCohorts(h.env, 7);
    const pl = rows.find((r) => r.country === 'PL') as CountryCohort;
    expect(pl.itemViews).toBe(5);
    expect(pl.topListingShare, 'все просмотры одной заявки').toBe(1);
    expect(pl.ymOk, 'Метрика не загрузилась ни у кого…').toBe(0);
    expect(pl.suspect, '…но карточки открыты: блокировщик, а не ферма').toBe(false);
    expect(pl.verdict).toBe('признаков автоматов нет');
  });

  it('когорта из уже отсечённых автоматов подозрительна по доле, а не по Метрике', async () => {
    const h = cutEnv();
    for (const v of ['v1', 'v2', 'v3', 'v4', 'v5', 'v6']) {
      h.pageViews(v, 'VN', 2); h.itemView(v); h.ym(v, 1);
    }
    // троих из шести проверка сигналами уже срезала
    for (const v of ['v1', 'v2', 'v3']) {
      h.db.prepare('INSERT INTO stat_js_flags (day, vid, score, flags, updated_at) VALUES (?,?,?,?,?)')
        .run(h.day, v, 4, 'webdriver', new Date().toISOString());
    }
    const vn = (await diagnoseCountryCohorts(h.env, 7)).find((r) => r.country === 'VN') as CountryCohort;
    expect(vn.autoVisitors).toBe(3);
    expect(vn.suspect, `доля автоматов ${COHORT_FARM_AUTO} и выше`).toBe(true);
    expect(vn.ymOk, 'Метрика загрузилась у всех — и всё равно подозрительны').toBeGreaterThan(0);
  });

  it('срезанная вашим списком когорта помечена как срезанная', async () => {
    const h = cutEnv();
    h.setSetting(EXCLUDED_COUNTRIES_KEY, 'cn');
    for (const v of ['cn1', 'cn2', 'cn3', 'cn4', 'cn5', 'cn6']) h.pageViews(v, 'CN', 6);
    const cn = (await diagnoseCountryCohorts(h.env, 7)).find((r) => r.country === 'CN') as CountryCohort;
    expect(cn.excluded).toBe(true);
    expect(cn.verdict).toBe('срезана вашим списком');
  });

  it('отскок на одну страницу без карточки — не ферма: люди так тоже ходят', async () => {
    const h = cutEnv();
    // 5 посетителей × 1 страница, карточку не открыли, Метрика не загрузилась:
    // типичный заход из поиска — одна страница и закрыли. Резать нельзя.
    for (const v of ['lv1', 'lv2', 'lv3', 'lv4', 'lv5']) { h.pageViews(v, 'LV', 1); h.ym(v, 0); }
    const lv = (await diagnoseCountryCohorts(h.env, 7)).find((r) => r.country === 'LV') as CountryCohort;
    expect(lv.visitors).toBe(5);
    expect(lv.itemViews).toBe(0);
    expect(lv.ymOk).toBe(0);
    expect(lv.viewsPerVisitor).toBe('1,0');
    expect(lv.suspect, 'страниц на посетителя меньше порога').toBe(false);
    expect(lv.verdict).toBe('признаков автоматов нет');
  });

  it('малую когорту не диагностируем: шума больше, чем сигнала', async () => {
    const h = cutEnv();
    h.pageViews('lt1', 'LT', 10);
    h.pageViews('lt2', 'LT', 10);
    h.pageViews('lt3', 'LT', 10);
    h.pageViews('lt4', 'LT', 10);
    const rows = await diagnoseCountryCohorts(h.env, 7);
    const lt = rows.find((r) => r.country === 'LT') as CountryCohort;
    expect(lt.visitors).toBeLessThan(COHORT_MIN_VISITORS);
    expect(lt.suspect).toBe(false);
    expect(lt.verdict).toBe('мало посетителей для вывода');
  });

  it('секция диагностики печатается на странице и объясняет пороги', async () => {
    const h = cutEnv();
    for (const v of ['cn1', 'cn2', 'cn3', 'cn4', 'cn5']) h.pageViews(v, 'CN', 6);
    for (const v of ['by1', 'by2', 'by3', 'by4', 'by5']) { h.pageViews(v, 'BY', 2); h.itemView(v); h.ym(v, 1); }
    const cohorts = await diagnoseCountryCohorts(h.env, 7);
    const html = renderAudiencePage({ audience: await gatherVisitStats(h.env, 7), board: null, cohorts });
    expect(html).toContain('Диагностика когорт по странам');
    expect(html).toContain('Метрика загрузилась');
    expect(html, 'когорта-ферма названа кандидатом').toContain('Кандидаты на срез');
    expect(html).toContain('справка, а не приговор');
    expect(html, 'методика описывает перепроверку').toContain('Ночная перепроверка');
    expect(html).toContain(GHOST_FLAG);
  });

  it('без когорт секции нет, а кандидат на срез назван по имени', () => {
    const plain = renderAudiencePage({ audience, board: null });
    expect(plain).not.toContain('Диагностика когорт по странам');
    const cohorts: CountryCohort[] = [{
      country: 'VN', views: 40, visitors: 5, viewsPerVisitor: '8,0', dcViews: 0,
      ymOk: 0, ymBlocked: 0, autoVisitors: 0, ghostVisitors: 0, itemViews: 0,
      topListingShare: 0, excluded: false, suspect: true, verdict: 'похоже на ферму — кандидат на срез',
    }];
    const html = renderAudiencePage({ audience, board: null, cohorts });
    expect(html).toContain('Кандидаты на срез');
    expect(html).toContain('VN');
    expect(html).toContain('Исключение стран');
  });
});

/* ---------------- страница и CSV ---------------- */

const audience: AudienceStats = {
  days: 7, generatedAt: '2026-11-16T06:08:00Z', coveredDays: 7, avgUniques: 65, views: 982,
  rawViews: 24334, uniquesSum: 456, pagesPerVisitor: '2,2', botsFiltered: 19913,
  autoViews: 681, autoVisitors: 41, countryCutViews: 0, countryCutVisitors: 0,
  ghostViews: 0, ghostVisitors: 0,
  daily: [
    { day: '2026-11-13', uniques: 77, views: 404, bots: 2575, auto: 260 },
    { day: '2026-11-14', uniques: 59, views: 147, bots: 2874, auto: 421 },
  ],
  countries: [{ country: 'US', views: 374, share: 38.1 }],
  dcViews: 32, ownViews: 5,
  devices: [{ name: 'Компьютер', views: 669, share: 68.1 }],
  os: [{ name: 'Windows', views: 598, share: 60.9 }],
  sources: [{ name: 'Напрямую', views: 811, share: 82.6 }],
  referrers: [{ host: 'yandex.by', views: 26, share: 2.6 }],
  pages: [{ name: 'Карточки', views: 386, share: 39.3 }],
  bot: { total: 59, active: 14, groups: 7, privates: 52 },
};

describe('страница медиакита показывает срез честно', () => {
  it('примечание про автоматы — с числами, когда срез был', () => {
    const html = renderAudiencePage({ audience, board: null });
    expect(html).toContain('Отсечено как браузерные автоматы');
    expect(html).toContain('681 просмотр');
    expect(html).toContain('41 псевдопосетителя');
    expect(html).toContain('в живые цифры они не входят');
  });

  it('колонок и чисел нет, когда автоматов не резали', () => {
    const html = renderAudiencePage({ audience: { ...audience, autoViews: 0, autoVisitors: 0 }, board: null });
    expect(html).not.toContain('Отсечено как браузерные автоматы');
    // столбец дневной таблицы остаётся — методика прозрачная
    expect(html).toContain('Отсечено автоматов');
  });

  it('дневная таблица — столбец «Отсечено автоматов» и числа по дням', () => {
    const html = renderAudiencePage({ audience, board: null });
    expect(html).toContain('<th>Отсечено автоматов</th>');
    expect(html).toContain('<td class="mono">2026-11-13</td><td>77</td><td>404</td><td>260</td><td>2575</td>');
  });

  it('методика объясняет проверку сигналами', () => {
    const html = renderAudiencePage({ audience, board: null });
    expect(html).toContain('navigator.webdriver');
    expect(html).toContain('Проверка сигналами');
    expect(html).toContain('фермы на резидентных прокси');
  });

  it('CSV — колонка auto_cut', () => {
    const csv = renderDailyCsv(audience.daily);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('day;visitors_live;views_live;auto_cut;bots_filtered');
    expect(csv).toContain('2026-11-13;77;404;260;2575');
  });
});
