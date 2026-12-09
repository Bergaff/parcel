/**
 * Исключение стран из живых цифр — настройка владельца, а не хардкод (0.4.87).
 *
 * В 0.4.86 Китай был зашит в код (`EXCLUDED_COUNTRIES = ['CN']`) после отчёта
 * 09.12.2026, где когорта дала 238 просмотров за неделю. Владелец решение
 * отменил: на доске есть заявки с китайскими городами, люди оттуда заходят
 * по-настоящему, а «Яндекс.Метрика не загрузилась» доказательством не является
 * (блокировщики, недоступность mc.yandex.ru из страны). Поэтому по умолчанию
 * по стране не срезан никто, автоматы режутся по поведению, а исключение —
 * настройка в админке, которая действует сразу и раскрыта сноской.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';

import type { Env } from '../src/types';

vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));

import worker from '../src/index';
import { clearExcludedCountriesCache, excludedCountries, EXCLUDED_COUNTRIES_KEY } from '../src/visit-stats';

const APP_JS = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const CSS = readFileSync(new URL('../public/styles.css', import.meta.url), 'utf8');

type Stub = { env: Env; store: Record<string, string> };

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
const URL_API = 'https://pop-utka.app/api/admin/excluded-countries';

beforeEach(() => { clearExcludedCountriesCache(); });

describe('/api/admin/excluded-countries', () => {
  it('без ключа — 401: кто срезает аудиторию, решает только владелец', async () => {
    const { env } = envWith();
    expect((await call(env, URL_API)).status).toBe(401);
    expect((await call(env, URL_API, { method: 'POST', body: '{}' })).status).toBe(401);
  });

  it('по умолчанию список пуст — по стране не срезан никто', async () => {
    const { env } = envWith();
    const res = await call(env, URL_API, { headers: ADMIN });
    expect(res.status).toBe(200);
    expect((await res.json() as { countries: string[] }).countries).toEqual([]);
    expect(await excludedCountries(env)).toEqual([]);
  });

  it('сохранение: код приводится к верхнему регистру и ложится в settings', async () => {
    const { env, store } = envWith();
    // читаем ДО сохранения: кэш списка уже заполнен пустым значением, и
    // без сброса в обработчике срез включился бы только через минуту
    expect(await excludedCountries(env)).toEqual([]);
    const res = await call(env, URL_API, { method: 'POST', headers: ADMIN, body: JSON.stringify({ countries: 'cn, ru' }) });
    expect(res.status).toBe(200);
    expect((await res.json() as { ok: boolean; countries: string[] }).countries).toEqual(['CN', 'RU']);
    expect(store[EXCLUDED_COUNTRIES_KEY]).toBe('CN,RU');
    // кэш сброшен: срез действует сразу, без деплоя и без минуты ожидания
    expect(await excludedCountries(env)).toEqual(['CN', 'RU']);
  });

  it('мусор не сохраняется, а пустой ответ чистит настройку', async () => {
    const { env, store } = envWith({ [EXCLUDED_COUNTRIES_KEY]: 'CN' });
    const garbage = await call(env, URL_API, { method: 'POST', headers: ADMIN, body: JSON.stringify({ countries: 'RUS, 12, Китай' }) });
    expect((await garbage.json() as { countries: string[] }).countries).toEqual([]);
    expect(store[EXCLUDED_COUNTRIES_KEY], 'пустой список не хранят').toBeUndefined();

    store[EXCLUDED_COUNTRIES_KEY] = 'CN';
    clearExcludedCountriesCache();
    const empty = await call(env, URL_API, { method: 'POST', headers: ADMIN, body: JSON.stringify({ countries: '   ' }) });
    expect((await empty.json() as { countries: string[] }).countries).toEqual([]);
    expect(store[EXCLUDED_COUNTRIES_KEY]).toBeUndefined();
    expect(await excludedCountries(env)).toEqual([]);
  });

  it('принимает и массив кодов', async () => {
    const { env, store } = envWith();
    const res = await call(env, URL_API, { method: 'POST', headers: ADMIN, body: JSON.stringify({ countries: ['pl', 'PL', 'lt'] }) });
    expect((await res.json() as { countries: string[] }).countries).toEqual(['PL', 'LT']);
    expect(store[EXCLUDED_COUNTRIES_KEY]).toBe('PL,LT');
  });

  it('больше десяти стран — отказ: список исключение, а не вторая география', async () => {
    const { env, store } = envWith();
    const res = await call(env, URL_API, {
      method: 'POST', headers: ADMIN,
      body: JSON.stringify({ countries: 'CN RU BY PL LT LV EE UA CZ DE FR' }),
    });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toContain('Не больше 10');
    expect(store[EXCLUDED_COUNTRIES_KEY]).toBeUndefined();
  });
});

describe('админка: карточка исключения стран', () => {
  it('вкладка настроек читает список и рисует карточку', () => {
    expect(APP_JS).toContain("adminApi('/api/admin/excluded-countries')");
    expect(APP_JS).toContain('excludedCountriesCard(excluded)');
    expect(APP_JS).toContain('Исключение стран из живых цифр');
    expect(APP_JS).toContain("id: 'excluded-countries'");
  });

  it('карточка объясняет, что по умолчанию никто не срезан и что Метрика — не приговор', () => {
    expect(APP_JS).toContain('список пуст — по стране не срезан никто');
    expect(APP_JS).toContain('Автоматы отсекаются по поведению, независимо от страны');
    expect(APP_JS).toContain('доказательством не считается');
    expect(APP_JS).toContain('Диагностика когорт по странам');
  });

  it('сохранение проверяет код страны до отправки', () => {
    expect(APP_JS).toContain('/^[A-Za-z]{2}$/.test(part.trim())');
    expect(APP_JS).toContain('не похоже на код страны');
    expect(APP_JS).toContain("adminApi('/api/admin/excluded-countries', {");
  });

  it('кнопка очистки возвращает «никто не срезан»', () => {
    expect(APP_JS).toContain('очистить (никто не срезан)');
    expect(APP_JS).toContain('Список пуст — по стране никто не срезан.');
  });
});

describe('«поделиться» — только на телефоне', () => {
  it('CSS прячет кнопку на экранах шире мобильного', () => {
    expect(CSS).toContain('@media (min-width: 641px)');
    expect(CSS).toMatch(/@media \(min-width: 641px\) \{\s*\n\s*\.share-btn \{ display: none; \}/);
  });

  it('класс стоит и на серверной, и на клиентской кнопке', () => {
    expect(APP_JS).toContain("class: 'btn btn-line btn-lg share-btn'");
    expect(APP_JS).toContain("text: 'поделиться'");
  });

  it('«скопировать ссылку» остаётся на компьютере', () => {
    expect(APP_JS).not.toContain("class: 'btn btn-line btn-lg share-btn',\n      text: 'скопировать ссылку'");
    expect(APP_JS).toContain("text: 'скопировать ссылку'");
    const css = CSS.slice(CSS.indexOf('@media (min-width: 641px)'));
    expect(css.slice(0, css.indexOf('}')), 'прячется только .share-btn').not.toContain('copy');
  });
});
