/**
 * Вторая цифра аудитории (v0.4.73): цифры Яндекс.Метрики вносит владелец.
 *
 * Повод — тот же, что у прибора сверки (v0.4.72): за неделю 16–22.11.2026
 * медиакит показал 496 живых посетителей, Метрика 145. Держать в медиаките
 * одну непроверяемую цифру нельзя — её видят рекламные партнёры. Поэтому
 * рядом печатается цифра независимого счётчика с поправкой на методику:
 * Метрика считает уникальных за весь период, наш счётчик — сумму суточных.
 *
 * API Метрики не заводим: это отдельный OAuth-токен (владелец просил не
 * заставлять его заводить секреты ради одной функции), а числа нужны несколько
 * раз в месяц — их проще переписать из отчёта «Обзор» руками. Храним JSON
 * строкой в settings, поэтому ни деплоя, ни миграции не требуется.
 */
import { describe, expect, it, vi } from 'vitest';

import type { Env } from '../src/types';

/* src/og тянет resvg.wasm — в тестах wasm не грузится, а воркер импортируем */
vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));
vi.stubGlobal('caches', { default: { match: async () => undefined, put: async () => undefined } });

import worker from '../src/index';
import { mediaCookieValue } from '../src/mediakit';
import { METRIKA_ID } from '../src/metrika';
import {
  decodeExternalCounts, emptyExternalCounts, encodeExternalCounts, externalFor,
  METRIKA_CHECK_KEY, METRIKA_PERIODS, parseExternalCounts, periodLabel,
  renderAudiencePage, type AudienceStats,
} from '../src/visit-stats';

/* ---------------- разбор того, что ввёл владелец ---------------- */

describe('parseExternalCounts — ввод из админки', () => {
  it('целые числа и строки цифр принимаются, пустое поле — «не вносил»', () => {
    const r = parseExternalCounts({ periods: { 7: { visitors: 145, views: '263' }, 1: { visitors: '', views: null } } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.periods[7]).toEqual({ visitors: 145, views: 263 });
    expect(r.periods[1]).toEqual({ visitors: null, views: null });
    expect(r.periods[30]).toEqual({ visitors: null, views: null });
    expect(r.empty).toBe(false);
  });

  it('нуль — это число, а не «не вносил»', () => {
    const r = parseExternalCounts({ periods: { 1: { visitors: 0 } } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.periods[1]!.visitors).toBe(0);
    expect(r.empty).toBe(false);
  });

  it('пусто везде — empty: сервер уберёт цифры, а не напишет нули', () => {
    for (const body of [{}, { periods: {} }, null, 'мусор', { periods: { 7: { visitors: '', views: '' } } }]) {
      const r = parseExternalCounts(body);
      expect(r.ok, JSON.stringify(body)).toBe(true);
      if (r.ok) expect(r.empty, JSON.stringify(body)).toBe(true);
    }
  });

  it('дробь, минус, мусор и опечатка в нуле — ошибка с названием периода', () => {
    const bad = [
      { periods: { 7: { visitors: 12.5 } } },
      { periods: { 7: { visitors: -5 } } },
      { periods: { 7: { visitors: 'abc' } } },
      { periods: { 7: { visitors: '1e3' } } },
      { periods: { 30: { views: 100_000_001 } } },
      { periods: { 1: { visitors: {} } } },
      { periods: { 1: { visitors: [145] } } },
    ];
    for (const body of bad) {
      const r = parseExternalCounts(body);
      expect(r.ok, JSON.stringify(body)).toBe(false);
      if (!r.ok) expect(r.error).toMatch(/24 часа|7 дней|30 дней/);
    }
    const month = parseExternalCounts({ periods: { 30: { views: 100_000_001 } } });
    expect(!month.ok && month.error).toContain('30 дней');
  });

  it('чужие периоды не принимаются — только 24 часа, 7 и 30 дней', () => {
    const r = parseExternalCounts({ periods: { 90: { visitors: 900 }, 7: { visitors: 145 } } });
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(Object.keys(r.periods).sort()).toEqual([...METRIKA_PERIODS].map(String).sort());
    expect(r.periods[7]!.visitors).toBe(145);
  });
});

describe('хранение в settings', () => {
  it('ключ и запись/чтение без потерь', () => {
    expect(METRIKA_CHECK_KEY).toBe('metrika_check');
    const periods = {
      1: { visitors: 21, views: 38 },
      7: { visitors: 145, views: 263 },
      30: { visitors: null, views: null },
    };
    const back = decodeExternalCounts(encodeExternalCounts(periods, '2026-11-22T09:30:00.000Z'));
    expect(back.at).toBe('2026-11-22T09:30:00.000Z');
    expect(back.periods[1]).toEqual({ visitors: 21, views: 38 });
    expect(back.periods[7]).toEqual({ visitors: 145, views: 263 });
    expect(back.periods[30]).toEqual({ visitors: null, views: null });
  });

  it('мусор в настройках читается как «ничего не внесено» — страница не падает', () => {
    for (const raw of [null, undefined, '', 'не json', '{"periods":5}', '[1,2]', '{"at":7,"periods":{"7":{"visitors":"x"}}}']) {
      const d = decodeExternalCounts(raw);
      expect(d.periods[7], String(raw)).toEqual({ visitors: null, views: null });
      expect(externalFor(d, 7), String(raw)).toBeNull();
    }
  });

  it('пустой снимок — все периоды с null', () => {
    expect(emptyExternalCounts().periods[30]).toEqual({ visitors: null, views: null });
    expect(emptyExternalCounts().at).toBeNull();
  });

  it('externalFor берёт цифры того периода, что открыт в медиаките', () => {
    const all = decodeExternalCounts(encodeExternalCounts({
      1: { visitors: null, views: null }, 7: { visitors: 145, views: 263 }, 30: { visitors: null, views: null },
    }, '2026-11-22T09:30:00.000Z'));
    expect(externalFor(all, 7)).toEqual({ visitors: 145, views: 263, at: '2026-11-22T09:30:00.000Z' });
    expect(externalFor(all, 1)).toBeNull();
    expect(externalFor(all, 30)).toBeNull();
  });

  it('подписи периодов — как на кнопках медиакита', () => {
    expect(periodLabel(1)).toBe('24 часа');
    expect(periodLabel(7)).toBe('7 дней');
    expect(periodLabel(30)).toBe('30 дней');
  });
});

/* ---------------- страница медиакита ---------------- */

const audience: AudienceStats = {
  days: 7, generatedAt: '2026-11-22T09:40:00Z', coveredDays: 7, avgUniques: 79, views: 595,
  rawViews: 21881, uniquesSum: 496, pagesPerVisitor: '1,2', botsFiltered: 21286,
  autoViews: 0, autoVisitors: 0, countryCutViews: 0, countryCutVisitors: 0,
    ghostViews: 0,
    ghostVisitors: 0,
  daily: [{ day: '2026-11-21', uniques: 64, views: 79, bots: 2937, auto: 0 }],
  countries: [{ country: 'BY', views: 300, share: 50.4 }], dcViews: 12, ownViews: 0,
  devices: [{ name: 'Телефон', views: 400, share: 67.2 }],
  os: [{ name: 'Android', views: 380, share: 63.9 }],
  sources: [{ name: 'Напрямую', views: 500, share: 84 }],
  referrers: [{ host: 't.me', views: 40, share: 6.7 }],
  pages: [{ name: 'Главная', views: 200, share: 33.6 }],
  bot: { total: 59, active: 14, groups: 7, privates: 52 },
};

describe('медиакит печатает обе цифры', () => {
  it('настоящая неделя 16–22.11.2026: наш счётчик против Метрики', () => {
    const html = renderAudiencePage({
      audience, board: null,
      external: { visitors: 145, views: 263, at: '2026-11-22T09:30:00.000Z' },
    });
    expect(html).toContain('Сверка с Яндекс.Метрикой');
    expect(html).toContain(`Яндекс.Метрика (${METRIKA_ID})`);
    expect(html).toContain('За 7 дней');
    // сопоставимая строка — среднее в день: у нас 79, у Метрики 145/7 = 21
    expect(html).toContain('<td>79</td>');
    expect(html).toContain('<td>21</td>');
    // несопоставимая строка помечена, чтобы цифру не вырывали из контекста
    expect(html).toContain('496 — сумма суточных');
    expect(html).toContain('145 — без дублей за период');
    expect(html).toContain('<td>595</td>');
    expect(html).toContain('<td>263</td>');
    // когда владелец снял цифры
    expect(html).toContain('22 ноя 2026');
    // методика сравнения объяснена
    expect(html).toContain('сумму суточных уникальных');
    expect(html).toContain('/admin и «страница не найдена»');
  });

  it('период 24 часа: среднее в день равно цифре Метрики', () => {
    const html = renderAudiencePage({
      audience: { ...audience, days: 1, coveredDays: 1, avgUniques: 23, uniquesSum: 23, views: 30 },
      board: null,
      external: { visitors: 13, views: null, at: '2026-11-22T09:30:00.000Z' },
    });
    expect(html).toContain('За 24 часа');
    expect(html).toContain('<td>23</td>'); // наш счётчик
    expect(html).toContain('<td>13</td>'); // Метрика: за сутки среднее = сама цифра
    expect(html).toContain('13 — без дублей за период');
    // просмотры не внесены — прочерк, а не выдуманный нуль
    expect(html).toContain('<td>—</td>');
  });

  it('цифры не внесены — страница зовёт в админку и не выдумывает число', () => {
    const html = renderAudiencePage({ audience, board: null });
    expect(html).toContain('Сверка с Яндекс.Метрикой');
    expect(html).toContain('Независимая цифра Яндекс.Метрики не внесена');
    expect(html).toContain('настройки');
    expect(html).not.toContain('без дублей за период');
    expect(html).not.toContain('NaN');
  });

  it('сравнение живёт рядом с прибором (почему цифры расходятся)', () => {
    const html = renderAudiencePage({
      audience: { ...audience, metrika: checked() }, board: null,
      external: { visitors: 145, views: 263, at: '2026-11-22T09:30:00.000Z' },
    });
    // сначала обе цифры, потом объяснение расхождения прибором
    expect(html.indexOf('145 — без дублей за период')).toBeLessThan(html.indexOf('Как читать'));
    expect(html).toContain('Метрика загрузилась</th>');
  });
});

/** Показания прибора сверки (v0.4.72) — цифры настоящей недели. */
function checked() {
  return {
    total: 496, loaded: 145, blocked: 351, unknown: 0,
    loadedViews: 263, blockedViews: 332, loadedDcViews: 4, blockedDcViews: 210,
    loadedCountries: [{ country: 'BY', visitors: 100 }],
    blockedCountries: [{ country: 'US', visitors: 200 }],
    loadedDevices: [{ name: 'Телефон', visitors: 110 }],
    blockedDevices: [{ name: 'Компьютер', visitors: 300 }],
    loadedSources: [{ name: 'Telegram', visitors: 80 }],
    blockedSources: [{ name: 'Напрямую', visitors: 340 }],
  };
}

/* ---------------- роуты воркера ---------------- */

interface Stub { env: Env; store: Record<string, string> }

function envWith(store: Record<string, string> = {}, over: Partial<Env> = {}): Stub {
  const env = {
    DB: {
      prepare: (sql: string) => {
        const params: unknown[] = [];
        const stmt = {
          bind(...p: unknown[]) { params.push(...p); return stmt; },
          async run() {
            const q = sql.trim();
            if (/^INSERT INTO settings/.test(q)) store[String(params[0])] = String(params[1]);
            else if (/^DELETE FROM settings/.test(q)) delete store[String(params[0])];
            return { meta: { changes: 1 } };
          },
          async all() { return { results: [] }; },
          async first() {
            if (/SELECT value FROM settings WHERE key/.test(sql)) {
              const v = store[String(params[0])];
              return v === undefined ? null : { value: v };
            }
            return null;
          },
        };
        return stmt;
      },
      batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())),
    },
    KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response('', { status: 404 }) },
    SITE_URL: 'https://pop-utka.app',
    ADMIN_API_TOKEN: 'testkey',
    MEDIA_LOGIN: 'admin',
    MEDIA_PASSWORD: 'mediapass',
    ...over,
  } as unknown as Env;
  return { env, store };
}

async function call(env: Env, url: string, init: RequestInit = {}) {
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };
  const fn = (worker as unknown as { fetch: (r: Request, e: Env, c: unknown) => Promise<Response> }).fetch;
  return fn(new Request(url, init), env, ctx);
}

const ADMIN = { Authorization: 'Bearer testkey', 'Content-Type': 'application/json' };

describe('/api/admin/metrika-check', () => {
  it('без ключа — 401: цифры аудитории не для всех', async () => {
    const { env } = envWith();
    expect((await call(env, 'https://pop-utka.app/api/admin/metrika-check')).status).toBe(401);
    expect((await call(env, 'https://pop-utka.app/api/admin/metrika-check', { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('пусто — все периоды с null', async () => {
    const { env } = envWith();
    const res = await call(env, 'https://pop-utka.app/api/admin/metrika-check', { headers: ADMIN });
    expect(res.status).toBe(200);
    const data = await res.json() as { at: string | null; periods: Record<string, { visitors: number | null }> };
    expect(data.at).toBeNull();
    expect(data.periods['7']).toEqual({ visitors: null, views: null });
  });

  it('сохранение ложится в settings одной строкой и возвращается обратно', async () => {
    const { env, store } = envWith();
    const res = await call(env, 'https://pop-utka.app/api/admin/metrika-check', {
      method: 'POST', headers: ADMIN,
      body: JSON.stringify({ periods: { 7: { visitors: 145, views: 263 }, 1: { visitors: 21, views: '' } } }),
    });
    expect(res.status).toBe(200);
    const saved = await res.json() as { ok: boolean; at: string };
    expect(saved.ok).toBe(true);
    expect(saved.at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(store[METRIKA_CHECK_KEY]).toContain('"visitors":145');
    const back = await call(env, 'https://pop-utka.app/api/admin/metrika-check', { headers: ADMIN });
    const data = await back.json() as { at: string | null; periods: Record<string, { visitors: number | null; views: number | null }> };
    expect(data.at).toBe(saved.at);
    expect(data.periods['7']).toEqual({ visitors: 145, views: 263 });
    expect(data.periods['1']).toEqual({ visitors: 21, views: null });
  });

  it('мусор — 400 с человеческой ошибкой, settings не тронут', async () => {
    const { env, store } = envWith();
    const res = await call(env, 'https://pop-utka.app/api/admin/metrika-check', {
      method: 'POST', headers: ADMIN, body: JSON.stringify({ periods: { 7: { visitors: 'много' } } }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('7 дней');
    expect(store[METRIKA_CHECK_KEY]).toBeUndefined();
  });

  it('reset и «всё пусто» убирают цифры — нули не выдумываются', async () => {
    const { env, store } = envWith({
      [METRIKA_CHECK_KEY]: encodeExternalCounts({ 7: { visitors: 145, views: 263 } }, '2026-11-22T09:30:00.000Z'),
    });
    const res = await call(env, 'https://pop-utka.app/api/admin/metrika-check', {
      method: 'POST', headers: ADMIN, body: JSON.stringify({ reset: true }),
    });
    expect(res.status).toBe(200);
    expect((await res.json() as { at: string | null }).at).toBeNull();
    expect(store[METRIKA_CHECK_KEY]).toBeUndefined();

    store[METRIKA_CHECK_KEY] = encodeExternalCounts({ 7: { visitors: 145, views: 263 } }, '2026-11-22T09:30:00.000Z');
    const empty = await call(env, 'https://pop-utka.app/api/admin/metrika-check', {
      method: 'POST', headers: ADMIN, body: JSON.stringify({ periods: { 7: { visitors: '', views: '' } } }),
    });
    expect(empty.status).toBe(200);
    expect(store[METRIKA_CHECK_KEY]).toBeUndefined();
  });
});

describe('/mediakit печатает внесённые цифры', () => {
  it('под паролем — сравнение на странице, период берётся из ?days=', async () => {
    const { env, store } = envWith();
    store[METRIKA_CHECK_KEY] = encodeExternalCounts({
      1: { visitors: 21, views: 38 }, 7: { visitors: 145, views: 263 }, 30: { visitors: null, views: null },
    }, '2026-11-22T09:30:00.000Z');
    const cookie = `media=${await mediaCookieValue('admin', 'mediapass')}`;
    const res = await call(env, 'https://pop-utka.app/mediakit?days=7', { headers: { Cookie: cookie } });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Сверка с Яндекс.Метрикой');
    expect(html).toContain('За 7 дней');
    expect(html).toContain('145 — без дублей за период');
    // период без цифр — сравнения нет, но раздел на месте
    const m30 = await call(env, 'https://pop-utka.app/mediakit?days=30', { headers: { Cookie: cookie } });
    const html30 = await m30.text();
    expect(html30).toContain('Сверка с Яндекс.Метрикой');
    expect(html30).not.toContain('145 — без дублей за период');
    expect(html30).toContain('Независимая цифра Яндекс.Метрики не внесена');
  });

  it('без пароля — страница входа, цифр аудитории не видно', async () => {
    const { env, store } = envWith();
    store[METRIKA_CHECK_KEY] = encodeExternalCounts({ 7: { visitors: 145, views: 263 } }, '2026-11-22T09:30:00.000Z');
    const html = await (await call(env, 'https://pop-utka.app/mediakit')).text();
    expect(html).not.toContain('145 — без дублей за период');
  });
});
