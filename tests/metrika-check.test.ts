/**
 * Сверка с Яндекс.Метрикой (v0.4.72).
 *
 * Повод — неделя 16–22.11.2026, первое сравнение двух счётчиков за один
 * период: наш медиакит насчитал 496 живых посетителей и 595 просмотров,
 * Яндекс.Метрика (114285172) — 145 посетителей, 165 визитов и 263 просмотра.
 * Расхождение 2,3–3,3×, и оно не постоянное: 17–19.11 ровно 2,3×, а 20–21.11
 * наш счётчик стоял (81→82 посетителя), пока Метрика падала (34→25→22).
 *
 * Причина в устройстве счётчиков: наш маячок /api/visit-confirm живёт в том же
 * домене и не вырезается ничем, а Метрика грузится с mc.yandex.ru — её режут и
 * блокировщики рекламы у людей, и браузеры-автоматы (stealth-настройки
 * headless-ферм блокируют известную аналитику). Разделить эти две причины по
 * чужим цифрам нельзя, поэтому маячок сам докладывает, загрузилась ли Метрика
 * (?ym=1|0), а медиакит показывает обе группы в разрезе стран, устройств,
 * дата-центров и глубины просмотра.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { JSDOM, VirtualConsole } from 'jsdom';

import type { Env } from '../src/types';
import {
  confirmJsVisit, gatherVisitStats, lastDays, metrikaFlag, pruneVisitStats,
  renderAudiencePage, type AudienceStats, type MetrikaCheck,
} from '../src/visit-stats';
import { buildRoutePage } from '../src/seo-routes';
import { METRIKA_ID } from '../src/metrika';

const WIN_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';
const IPHONE_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1';
const BOT_UA = 'Googlebot/2.1 (+http://www.google.com/bot.html)';

interface Call { sql: string; params: unknown[] }

/** Заглушка D1+KV: запоминает SQL, строки возвращает по совпадению с шаблоном. */
function stubEnv(rows: Record<string, unknown[]> = {}) {
  const calls: Call[] = [];
  const kv = new Map<string, string>();
  const pick = (sql: string): unknown[] | null => {
    for (const [re, out] of Object.entries(rows)) {
      if (new RegExp(re).test(sql)) return out;
    }
    return null;
  };
  const make = (sql: string) => {
    const call: Call = { sql, params: [] };
    calls.push(call);
    const stmt = {
      bind(...params: unknown[]) { call.params = params; return stmt; },
      async run() { return { meta: { changes: 1 } }; },
      async all() {
        if (/PRAGMA table_info/.test(sql)) return { results: [{ name: 'recurring' }] };
        return { results: pick(sql) ?? [] };
      },
      async first() {
        if (/v\.vid IN \(SELECT vid FROM stat_own\)/.test(sql)) return { n: 0 };
        if (/FROM stat_bot_chats/.test(sql)) return { total: 0, active: 0, groups: 0 };
        const one = pick(sql);
        return one && one.length > 0 ? one[0] : null;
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

/* ---------------- разбор ?ym= ---------------- */

describe('metrikaFlag — что маячок сказал о Метрике', () => {
  it('1 — загрузилась, 0 — нет', () => {
    expect(metrikaFlag('1')).toBe(true);
    expect(metrikaFlag('0')).toBe(false);
  });

  it('нет параметра или мусор — «не измерено», а не «заблокировано»', () => {
    for (const v of [undefined, null, '', '2', 'true', 'yes', '-1', '01']) {
      expect(metrikaFlag(v as string | null | undefined), String(v)).toBeNull();
    }
  });
});

/* ---------------- запись показания ---------------- */

describe('confirmJsVisit — показание прибора', () => {
  it('таблица stat_js_ym создаётся вместе с остальными', async () => {
    const { env, calls } = stubEnv();
    await confirmJsVisit(env, { ip: '1.2.3.4', ua: WIN_UA, metrika: true });
    expect(calls.some((c) => /CREATE TABLE IF NOT EXISTS stat_js_ym/.test(c.sql))).toBe(true);
  });

  it('ym=1 — строка с ok=1, ym=0 — с ok=0', async () => {
    for (const [flag, want] of [[true, 1], [false, 0]] as const) {
      const { env, calls } = stubEnv();
      await confirmJsVisit(env, { ip: '1.2.3.4', ua: WIN_UA, metrika: flag });
      const row = calls.find((c) => /INSERT INTO stat_js_ym/.test(c.sql));
      expect(row, String(flag)).toBeTruthy();
      expect(Number(row!.params[2])).toBe(want);
    }
  });

  it('«загрузилась» перевешивает «не загрузилась»: ok растёт и не перезаписывается зря', async () => {
    const { env, calls } = stubEnv();
    await confirmJsVisit(env, { ip: '1.2.3.4', ua: WIN_UA, metrika: false });
    const row = calls.find((c) => /INSERT INTO stat_js_ym/.test(c.sql));
    expect(row!.sql).toContain('ON CONFLICT(day, vid) DO UPDATE SET');
    // 0.4.91: прежний MAX(ok, excluded.ok) перезаписывал строку на каждом
    // маячке (прибор шлёт показание дважды на каждый просмотр страницы), а D1
    // считает каждую перезаписанную строку. Теперь строка пишется только
    // тогда, когда показание действительно выросло (0 → 1); «загрузилась»
    // по-прежнему перевешивает «не загрузилась».
    expect(row!.sql).toContain('ok = excluded.ok');
    expect(row!.sql).toContain('WHERE ok < excluded.ok');
  });

  it('нет показания — строки нет: «не измерено» не превращается в «заблокировано»', async () => {
    for (const v of [undefined, null]) {
      const { env, calls } = stubEnv();
      await confirmJsVisit(env, { ip: '1.2.3.4', ua: WIN_UA, metrika: v as null | undefined, signals: null });
      expect(calls.some((c) => /INSERT INTO stat_js_ym/.test(c.sql)), String(v)).toBe(false);
    }
  });

  it('роботу по User-Agent прибор не пишется (как и сам маячок)', async () => {
    const { env, calls } = stubEnv();
    await confirmJsVisit(env, { ip: '9.9.9.9', ua: BOT_UA, metrika: true });
    expect(calls.filter((c) => /stat_js/.test(c.sql))).toHaveLength(0);
  });

  it('чистка сырых данных удаляет и показания прибора (90 дней)', async () => {
    const { env, calls } = stubEnv();
    await pruneVisitStats(env);
    const q = calls.find((c) => /DELETE FROM stat_js_ym/.test(c.sql));
    expect(q).toBeTruthy();
    expect(q!.sql).toContain("-90 days");
  });
});

/* ---------------- агрегаты ---------------- */

/** SQL-запросы сверки: шаблон для заглушки (RegExp-строки). */
const SQL = {
  ymSummary: 'COUNT\\(DISTINCT v\\.vid\\) AS visitors,[\\s\\S]*?GROUP BY ok\\s*$',
  ymCountry: "COALESCE\\(v\\.country, '—'\\) AS name[\\s\\S]*?GROUP BY ok, name",
  ymDevice: "COALESCE\\(v\\.device, '—'\\) AS name[\\s\\S]*?GROUP BY ok, name",
  ymSource: 'v\\.ref_group AS name[\\s\\S]*?GROUP BY ok, name',
  liveByDay: 'SELECT v\\.day, COUNT\\(DISTINCT v\\.vid\\) AS uniques',
};

describe('агрегаты сверки', () => {
  it('запросы считаются только по живой аудитории и без «своих»', async () => {
    const { env, calls } = stubEnv();
    await gatherVisitStats(env, 7);
    const ym = calls.filter((c) => /stat_js_ym y/.test(c.sql));
    expect(ym.length).toBe(4);
    for (const c of ym) {
      // живой срез: маячок исполнен и автоматы отсечены
      expect(c.sql, c.sql.slice(0, 80)).toContain('JOIN stat_js j');
      expect(c.sql).toContain('NOT EXISTS');
      expect(c.sql).toContain('stat_js_flags');
      // посетитель без показания остаётся в выборке — иначе доля загрузок
      // считалась бы только по досидевшим до проверки
      expect(c.sql).toContain('LEFT JOIN stat_js_ym');
      expect(c.sql).toContain('NOT IN (SELECT vid FROM stat_own)');
      expect(c.sql).toContain('v.bot = 0');
    }
  });

  it('числа раскладываются по группам, доли не врут', async () => {
    const { env } = stubEnv({
      // день берём из окна периода: хардкод даты сломался бы на часах песочницы
      [SQL.liveByDay]: [{ day: lastDays(7)[3]!, uniques: 100, views: 240 }],
      [SQL.ymSummary]: [
        { ok: 1, visitors: 30, views: 84, dc: 3 },
        { ok: 0, visitors: 10, views: 11, dc: 8 },
        { ok: -1, visitors: 60, views: 145, dc: 0 },
      ],
      [SQL.ymCountry]: [
        { ok: 1, name: 'BY', visitors: 22 }, { ok: 1, name: 'RU', visitors: 8 },
        { ok: 0, name: 'US', visitors: 7 }, { ok: 0, name: 'BY', visitors: 3 },
        { ok: -1, name: 'FR', visitors: 60 },
      ],
      [SQL.ymDevice]: [
        { ok: 1, name: 'Телефон', visitors: 20 }, { ok: 1, name: 'Компьютер', visitors: 10 },
        { ok: 0, name: 'Компьютер', visitors: 9 }, { ok: 0, name: 'Телефон', visitors: 1 },
      ],
      [SQL.ymSource]: [
        { ok: 1, name: 'Telegram', visitors: 18 }, { ok: 1, name: 'Напрямую', visitors: 12 },
        { ok: 0, name: 'Напрямую', visitors: 10 },
      ],
    });
    const m = (await gatherVisitStats(env, 7)).metrika!;
    expect(m.loaded).toBe(30);
    expect(m.blocked).toBe(10);
    expect(m.unknown).toBe(60);
    expect(m.total).toBe(100);
    // инвариант: группы не теряют и не дублируют посетителей
    expect(m.loaded + m.blocked + m.unknown).toBe(m.total);
    expect(m.loadedViews).toBe(84);
    expect(m.blockedViews).toBe(11);
    expect(m.loadedDcViews).toBe(3);
    expect(m.blockedDcViews).toBe(8);
    expect(m.loadedCountries[0]).toEqual({ country: 'BY', visitors: 22 });
    expect(m.blockedCountries[0]).toEqual({ country: 'US', visitors: 7 });
    // «не измерено» в разрез не попадает: там нечего сравнивать
    expect(m.loadedCountries.concat(m.blockedCountries).some((c) => c.country === 'FR')).toBe(false);
    expect(m.loadedDevices[0]).toEqual({ name: 'Телефон', visitors: 20 });
    expect(m.blockedSources[0]).toEqual({ name: 'Напрямую', visitors: 10 });
  });

  it('топ групп ограничен: 5 стран, 3 устройства, 4 источника', async () => {
    const many = (ok: number) => Array.from({ length: 12 }, (_, i) => ({ ok, name: `X${i}`, visitors: 12 - i }));
    const { env } = stubEnv({
      [SQL.ymCountry]: [...many(1), ...many(0)],
      [SQL.ymDevice]: [...many(1), ...many(0)],
      [SQL.ymSource]: [...many(1), ...many(0)],
    });
    const m = (await gatherVisitStats(env, 7)).metrika!;
    expect(m.loadedCountries).toHaveLength(5);
    expect(m.blockedCountries).toHaveLength(5);
    expect(m.loadedDevices).toHaveLength(3);
    expect(m.blockedDevices).toHaveLength(3);
    expect(m.loadedSources).toHaveLength(4);
    expect(m.blockedSources).toHaveLength(4);
  });

  it('пустая база — нули, без деления на ноль', async () => {
    const { env } = stubEnv();
    const m = (await gatherVisitStats(env, 7)).metrika!;
    expect(m).toMatchObject({ total: 0, loaded: 0, blocked: 0, unknown: 0, loadedViews: 0, blockedViews: 0 });
    expect(m.loadedCountries).toEqual([]);
  });
});

/* ---------------- страница медиакита ---------------- */

const base: AudienceStats = {
  days: 7, generatedAt: '2026-11-22T09:00:00Z', coveredDays: 7, avgUniques: 79, views: 595,
  rawViews: 21881, uniquesSum: 496, pagesPerVisitor: '1,2', botsFiltered: 21286,
  autoViews: 0, autoVisitors: 0, countryCutViews: 0, countryCutVisitors: 0,
    ghostViews: 0,
    ghostVisitors: 0,
  daily: [{ day: '2026-11-21', uniques: 64, views: 79, bots: 2937, auto: 0 }],
  countries: [{ country: 'BY', views: 300, share: 50.4 }],
  dcViews: 12, ownViews: 0,
  devices: [{ name: 'Телефон', views: 400, share: 67.2 }],
  os: [{ name: 'Android', views: 380, share: 63.9 }],
  sources: [{ name: 'Напрямую', views: 500, share: 84 }],
  referrers: [{ host: 't.me', views: 40, share: 6.7 }],
  pages: [{ name: 'Главная', views: 200, share: 33.6 }],
  bot: { total: 59, active: 14, groups: 7, privates: 52 },
};

function check(over: Partial<MetrikaCheck> = {}): MetrikaCheck {
  return {
    total: 496, loaded: 145, blocked: 351, unknown: 0,
    loadedViews: 263, blockedViews: 332, loadedDcViews: 4, blockedDcViews: 210,
    loadedCountries: [{ country: 'BY', visitors: 100 }],
    blockedCountries: [{ country: 'US', visitors: 200 }],
    loadedDevices: [{ name: 'Телефон', visitors: 110 }],
    blockedDevices: [{ name: 'Компьютер', visitors: 300 }],
    loadedSources: [{ name: 'Telegram', visitors: 80 }],
    blockedSources: [{ name: 'Напрямую', visitors: 340 }],
    ...over,
  };
}

describe('медиакит показывает сверку честно', () => {
  it('раздел есть, числа и доли — из данных', () => {
    const html = renderAudiencePage({ audience: { ...base, metrika: check() }, board: null });
    expect(html).toContain('Сверка с Яндекс.Метрикой');
    expect(html).toContain(String(METRIKA_ID));
    expect(html).toContain('mc.yandex.ru');
    expect(html).toContain('<b>145</b>');
    expect(html).toContain('<b>351</b>');
    // доля — от измеренных (145 + 351 = 496): 29,2% и 70,8%
    expect(html).toContain('29,2%');
    expect(html).toContain('70,8%');
    // разрез группы «не загрузилась»
    expect(html).toContain('🇺🇸 Соединенные Штаты 200');
    expect(html).toContain('🇧🇾 Беларусь 100');
    expect(html).toContain('Компьютер 300');
    expect(html).toContain('Напрямую 340');
    // глубина просмотра по группам: 263/145 = 1,8 против 332/351 = 0,9
    expect(html).toContain('1,8');
    expect(html).toContain('0,9');
    // дата-центры: 4 из 263 = 2% против 210 из 332 = 63%
    expect(html).toContain('2%');
    expect(html).toContain('63%');
    expect(html).toContain('Как читать');
  });

  it('доля считается от измеренных, а не от всех: «не измерено» её не занижает', () => {
    const html = renderAudiencePage({
      audience: { ...base, metrika: check({ total: 496, loaded: 30, blocked: 10, unknown: 456 }) },
      board: null,
    });
    expect(html).toContain('75%'); // 30 из 40 измеренных, а не 6% от 496
    expect(html).toContain('25%');
    expect(html).toContain('Не измерено: 456');
    expect(html).toContain('из 496');
  });

  it('показаний нет — раздел объясняет почему, без NaN и процентов', () => {
    const html = renderAudiencePage({
      audience: { ...base, metrika: check({ loaded: 0, blocked: 0, loadedViews: 0, blockedViews: 0, unknown: 12 }) },
      board: null,
    });
    expect(html).toContain('Сверка с Яндекс.Метрикой');
    expect(html).toContain('Показаний прибора пока нет: 12');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Метрика загрузилась</th>');
  });

  it('старый снимок без прибора (поля metrika нет) — раздел без таблицы', () => {
    const html = renderAudiencePage({ audience: base, board: null });
    expect(html).toContain('Сверка с Яндекс.Метрикой');
    expect(html).toContain('Показаний ещё нет');
    expect(html).not.toContain('NaN');
    expect(html).not.toContain('Метрика загрузилась</th>');
  });

  it('методика подсчёта описывает прибор', () => {
    const html = renderAudiencePage({ audience: { ...base, metrika: check() }, board: null });
    expect(html).toContain('ленту ресурсов браузера');
    expect(html).toContain('не измерено');
  });
});

/* ---------------- маячок на SEO-страницах ---------------- */

const ORIGIN = 'https://pop-utka.app';

function seoEnv(): Env {
  const { env } = stubEnv();
  return env;
}

describe('прибор на SEO-страницах (app.js там нет)', () => {
  /** Страница витринного маршрута рендерится всегда — даже без заявок. */
  async function routeHtml(): Promise<string> {
    const html = await buildRoutePage(seoEnv(), 'varshava-minsk', ORIGIN);
    expect(html, 'страница /r/varshava-minsk должна рендериться').toBeTruthy();
    return html ?? '';
  }

  it('инлайн-маячок докладывает о Метрике двумя проверками', async () => {
    const html = await routeHtml();
    expect(html).toContain("/api/visit-confirm?ym='");
    expect(html).toContain('__ymProbe(false)');
    expect(html).toContain('__ymProbe(true)');
    expect(html).toContain("indexOf('//mc.yandex.')");
    // пустая и переполненная лента — не повод сообщать «заблокировано»
    expect(html).toContain('res.length >= 250');
  });

  it('инлайн-скрипт страницы синтаксически цел (регулярки не разъехались)', async () => {
    const html = await routeHtml();
    const bodies = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1] ?? '');
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) {
      expect(() => new Function(body), body.slice(0, 120)).not.toThrow();
    }
  });
});

/* ---------------- настоящий app.js в jsdom ---------------- */

const read = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const htmlSource = read('index.html');
const appSource = read('app.js');

interface Resource { name: string; responseEnd?: number; transferSize?: number; duration?: number }

const TAG_JS: Resource = { name: 'https://mc.yandex.ru/metrika/tag.js?id=114285172', responseEnd: 412, transferSize: 96543, duration: 380 };
const WATCH: Resource = { name: 'https://mc.yandex.ru/watch/114285172?wmode=7', responseEnd: 900, transferSize: 431, duration: 120 };
const CSS: Resource = { name: 'https://pop-utka.app/styles.css', responseEnd: 60, transferSize: 41000, duration: 55 };
/** Запрос, который блокировщик оборвал: в ленте он нулевой. */
const BLOCKED: Resource = { name: 'https://mc.yandex.ru/metrika/tag.js?id=114285172', responseEnd: 0, transferSize: 0, duration: 0 };

/** Загрузить настоящий index.html + app.js, перехватив таймеры и fetch. */
function bootApp(resources: Resource[] | null) {
  const calls: string[] = [];
  const timers: Array<{ ms: number; fn: () => void }> = [];
  const vc = new VirtualConsole();
  vc.on('jsdomError', () => { /* init() может споткнуться о пустые данные — нужен только прибор */ });
  const dom = new JSDOM(htmlSource, {
    url: 'https://pop-utka.app/', runScripts: 'outside-only', pretendToBeVisual: true, virtualConsole: vc,
  });
  const win = dom.window as unknown as Record<string, any>;
  win.fetch = (url: string) => {
    calls.push(String(url));
    return Promise.resolve({
      ok: true, status: 200,
      json: async () => ({ siteName: 'попутка.', botUsername: null, botLink: null, items: [], listings: [], total: 0, hasMore: false }),
      text: async () => '',
    });
  };
  win.setTimeout = (fn: () => void, ms?: number) => { timers.push({ ms: ms ?? 0, fn }); return timers.length; };
  if (resources !== null) {
    win.performance.getEntriesByType = (type: string) => (type === 'resource' ? resources : []);
  } else {
    win.performance.getEntriesByType = () => { throw new Error('Not implemented'); };
  }
  win.eval(appSource);
  return {
    calls, timers, win,
    run(ms: number) { for (const t of timers.filter((x) => x.ms === ms)) t.fn(); },
    ymCalls: () => calls.filter((u) => u.includes('visit-confirm?ym=')),
  };
}

describe('app.js: прибор сверки в настоящем браузере (jsdom)', () => {
  it('маячок уходит сразу, прибор — двумя проверками (3 с и 12 с)', () => {
    const app = bootApp([CSS, TAG_JS]);
    expect(app.calls.some((u) => u.startsWith('/api/visit-confirm?s=')), 'основной маячок').toBe(true);
    expect(app.timers.some((t) => t.ms === 3000)).toBe(true);
    expect(app.timers.some((t) => t.ms === 12000)).toBe(true);
    // до проверок прибор молчит
    expect(app.ymCalls()).toEqual([]);
  });

  it('Метрика загрузилась — ym=1 уже на первой проверке, второй не дублирует', () => {
    const app = bootApp([CSS, TAG_JS, WATCH]);
    app.run(3000);
    expect(app.ymCalls()).toEqual(['/api/visit-confirm?ym=1']);
    app.run(12000);
    expect(app.ymCalls()).toHaveLength(1);
  });

  it('Метрики в ленте нет — на 3 с молчим, на 12 с сообщаем ym=0', () => {
    const app = bootApp([CSS]);
    app.run(3000);
    expect(app.ymCalls()).toEqual([]);
    app.run(12000);
    expect(app.ymCalls()).toEqual(['/api/visit-confirm?ym=0']);
  });

  it('оборванный блокировщиком запрос (нулевая лента) — не загрузка', () => {
    const app = bootApp([CSS, BLOCKED]);
    app.run(3000);
    expect(app.ymCalls()).toEqual([]);
    app.run(12000);
    expect(app.ymCalls()).toEqual(['/api/visit-confirm?ym=0']);
  });

  it('домен Метрики на другом зеркале тоже считается', () => {
    const app = bootApp([{ name: 'https://mc.yandex.com/metrika/tag_ww.js', responseEnd: 300, transferSize: 90000, duration: 250 }]);
    app.run(3000);
    expect(app.ymCalls()).toEqual(['/api/visit-confirm?ym=1']);
  });

  it('лента пуста или переполнена — не измеряем и не сообщаем ложное «заблокировано»', () => {
    const empty = bootApp([]);
    empty.run(12000);
    expect(empty.ymCalls()).toEqual([]);

    const full = bootApp(Array.from({ length: 250 }, (_, i) => ({ name: `https://cdn.example/${i}.png`, responseEnd: 10 + i, transferSize: 100, duration: 5 })));
    full.run(12000);
    expect(full.ymCalls()).toEqual([]);
  });

  it('performance.getEntriesByType недоступен — прибор молчит, сайт работает', () => {
    const app = bootApp(null);
    app.run(3000);
    app.run(12000);
    expect(app.ymCalls()).toEqual([]);
    expect(app.calls.some((u) => u.startsWith('/api/visit-confirm?s='))).toBe(true);
  });

  it('код прибора есть и синтаксически цел', () => {
    expect(() => new Function(appSource)).not.toThrow();
    expect(appSource).toContain('function reportMetrikaLoad(final)');
    expect(appSource).toContain('/api/visit-confirm?ym=');
    expect(appSource).toContain('entries.length >= 250');
  });
});

/* ---------------- маршрут воркера ---------------- */

describe('/api/visit-confirm передаёт показание прибора', () => {
  it('параметр ym читается из query', async () => {
    const { env, calls } = stubEnv();
    const seen: Array<{ metrika?: boolean | null }> = [];
    // проверяем связку «query → confirmJsVisit» тем же путём, что и воркер
    for (const raw of ['1', '0', undefined]) {
      const url = raw === undefined ? '/api/visit-confirm' : `/api/visit-confirm?ym=${raw}`;
      const q = new URL(url, 'https://pop-utka.app').searchParams.get('ym');
      const metrika = metrikaFlag(q);
      seen.push({ metrika });
      await confirmJsVisit(env, { ip: '1.2.3.4', ua: IPHONE_UA, metrika });
    }
    expect(seen.map((s) => s.metrika)).toEqual([true, false, null]);
    const ym = calls.filter((c) => /INSERT INTO stat_js_ym/.test(c.sql));
    expect(ym).toHaveLength(2);
    expect(ym.map((c) => Number(c.params[2]))).toEqual([1, 0]);
  });
});
