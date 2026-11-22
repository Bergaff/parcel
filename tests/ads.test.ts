/**
 * Боковые рекламные слоты (v0.4.71, src/ads.ts).
 *
 * Три вещи, которые тест держит:
 *  1. Деплой безопасен: пока в переменных нет сниппета сети, на сайте нет ни
 *     блоков, ни единого слова про рекламу — страница байт в байт как раньше.
 *  2. Тексты не врут: когда блоки включены, плашка про cookies и /privacy
 *     говорят про стороннюю сеть; числа в тексте — те же константы, что рисуют
 *     блоки (и те же, что в CSS).
 *  3. Сниппет сети вставляется дословно: в нём может встретиться «$&», а
 *     String.replace трактует это как подстановку — блок бы сломался.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it, vi } from 'vitest';

/* src/og тянет resvg.wasm — vite в тестах wasm не грузит. */
vi.mock('../src/og', () => ({
  renderOgImage: async () => new Uint8Array(),
  renderRouteOg: async () => new Uint8Array(),
}));

import {
  AD_COOKIE_SENTENCE, AD_MIN_VIEWPORT, AD_OFFSET_FROM_CENTER, AD_SLOT_HEIGHT, AD_SLOT_WIDTH,
  adPrivacyBlock, adSlotsHtml, adsEnabled, adsTxt,
} from '../src/ads';
import { renderShell } from '../src/ssr';
import { seoPageShell } from '../src/seo-routes';
import worker from '../src/index';
import type { Env } from '../src/types';

const read = (name: string) => readFileSync(new URL(`../public/${name}`, import.meta.url), 'utf8');
const indexHtml = read('index.html');
const cssSource = read('styles.css');
const tomlSource = readFileSync(new URL('../wrangler.toml', import.meta.url), 'utf8');
const readmeSource = readFileSync(new URL('../README.md', import.meta.url), 'utf8');

/** Сниппет «как из панели сети»: script + div, плюс ловушки для replace. */
const SNIPPET = '<ins class="adsbygoogle" data-ad-client="ca-pub-1"></ins><script>(adsbygoogle=window.adsbygoogle||[]).push({});</script>';
const TRICKY = '<div data-tpl="$& $\' $`">$&</div>';

function envWith(over: Partial<Env> = {}): Env {
  return {
    DB: {
      prepare: () => ({
        bind: () => ({ run: async () => ({}), all: async () => ({ results: [] }), first: async () => null }),
      }),
      batch: async (stmts: Array<{ run: () => Promise<unknown> }>) => Promise.all(stmts.map((s) => s.run())),
    },
    KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
    ASSETS: { fetch: async () => new Response(indexHtml, { headers: { 'Content-Type': 'text/html' } }) },
    SITE_URL: 'https://pop-utka.app',
    ...over,
  } as unknown as Env;
}

/** Оболочка доски/статической страницы: то, что реально уходит в браузер. */
async function shell(env: Env, view: 'list' | 'admin' | 'privacy' = 'list') {
  return renderShell(env, {
    view, title: 'т', description: 'д', canonical: 'https://pop-utka.app/', origin: 'https://pop-utka.app',
  });
}

/* ----------------------------- рубильник ----------------------------- */

describe('слоты включаются переменными, а не кодом', () => {
  it('переменных нет — реклама выключена: деплой ничего не меняет на сайте', () => {
    expect(adsEnabled(envWith())).toBe(false);
    expect(adSlotsHtml(envWith())).toBe('');
  });

  it('сниппет есть — слоты есть; AD_ENABLED="0" снимает всё без деплоя', () => {
    expect(adsEnabled(envWith({ AD_LEFT: SNIPPET }))).toBe(true);
    expect(adsEnabled(envWith({ AD_LEFT: SNIPPET, AD_ENABLED: '0' }))).toBe(false);
    expect(adSlotsHtml(envWith({ AD_LEFT: SNIPPET, AD_ENABLED: '0' }))).toBe('');
    // пробел вместо сниппета — не сниппет
    expect(adsEnabled(envWith({ AD_LEFT: '   ' }))).toBe(false);
  });

  it('сниппет задан только с одной стороны — пустой рамки с другой нет', () => {
    const html = adSlotsHtml(envWith({ AD_LEFT: SNIPPET }));
    expect(html).toContain('ad-slot-left');
    expect(html).not.toContain('ad-slot-right');
    expect(html).toContain(SNIPPET); // дословно, без экранирования
    expect(html).toContain('aria-label="Реклама"'); // скринридер знает, что это вставка
  });

  it('оба блока — два aside, каждый со своим сниппетом', () => {
    const html = adSlotsHtml(envWith({ AD_LEFT: '<b>левый</b>', AD_RIGHT: '<b>правый</b>' }));
    expect(html.match(/<aside /g)).toHaveLength(2);
    expect(html).toContain('<b>левый</b>');
    expect(html).toContain('<b>правый</b>');
  });
});

/* ------------------------------ оболочки ------------------------------ */

describe('страница доски: слоты, плашка и приватность говорят правду', () => {
  it('реклама выключена — плейсхолдеров и слов про сеть нет вовсе', async () => {
    const html = await shell(envWith(), 'list');
    expect(html).not.toContain('<!--ADS:');   // плейсхолдеры убраны, а не оставлены комментарием
    expect(html).not.toContain('ad-slot');
    expect(html).not.toContain('Реклама на сайте'); // раздела нет, пока блоков нет
    // плашка про cookies — ровно та, что была до рекламы
    expect(html).toContain('Яндекс.Метрику (cookies, запись сессий); localStorage нужен только для работы доски.');
  });

  it('включена — блоки перед </body>, фраза про сеть в плашке', async () => {
    const html = await shell(envWith({ AD_LEFT: SNIPPET, AD_RIGHT: SNIPPET }), 'list');
    expect(html).toContain('<aside class="ad-slot ad-slot-left"');
    expect(html).toContain('<aside class="ad-slot ad-slot-right"');
    expect(html.indexOf('ad-slot')).toBeLessThan(html.indexOf('</body>'));
    expect(html).toContain(`(cookies, запись сессий)${AD_COOKIE_SENTENCE}; localStorage`);
    expect(html).toContain('сторонняя сеть');
  });

  it('в админке блоков нет: это рабочий инструмент, а не витрина', async () => {
    const html = await shell(envWith({ AD_LEFT: SNIPPET, AD_RIGHT: SNIPPET }), 'admin');
    expect(html).not.toContain('ad-slot');
    expect(html).not.toContain('<!--ADS:');
  });

  it('/privacy: раздел «Реклама на сайте» появляется вместе с блоками', async () => {
    const env = envWith({ AD_LEFT: SNIPPET });
    const withAds = await shell(env, 'privacy');
    expect(withAds).toContain('Реклама на сайте');
    expect(withAds).toContain(`шире ${AD_MIN_VIEWPORT}px`);
    expect(withAds).toContain(`${AD_SLOT_WIDTH}×${AD_SLOT_HEIGHT}`);
    expect(withAds).toContain('/fallback.js');
    // место на доске не продаётся — это обещание остаётся в силе
    expect(withAds).toContain('место на доске не продаётся');

    const without = await shell(envWith(), 'privacy');
    expect(without).not.toContain('Реклама на сайте');
    expect(without).not.toContain('<!--ADS:PRIVACY-->');
  });

  it('сниппет с «$&» доезжает целым: replace не делает подстановку', async () => {
    const html = await shell(envWith({ AD_LEFT: TRICKY }), 'list');
    expect(html).toContain(TRICKY);
  });
});

describe('SEO-оболочка (маршруты, города, каталоги, итоги): те же правила', () => {
  const opts = {
    title: 'т', description: 'д', canonical: 'https://pop-utka.app/r/x', origin: 'https://pop-utka.app', body: '<p>текст</p>',
  };

  it('без adsHtml — ни блоков, ни фразы про сеть', () => {
    const html = seoPageShell(opts);
    expect(html).not.toContain('ad-slot');
    expect(html).not.toContain('сторонняя сеть');
    expect(html).toContain('(cookies, запись сессий); localStorage');
  });

  it('с adsHtml — блоки в конце body и честная плашка', () => {
    const ads = adSlotsHtml(envWith({ AD_RIGHT: SNIPPET }));
    const html = seoPageShell({ ...opts, adsHtml: ads });
    expect(html).toContain('<aside class="ad-slot ad-slot-right"');
    expect(html.indexOf('ad-slot')).toBeLessThan(html.indexOf('</body>'));
    expect(html).toContain(`(cookies, запись сессий)${AD_COOKIE_SENTENCE}; localStorage`);
  });
});

/* ------------------------------- /ads.txt ------------------------------- */

async function getAdsTxt(env: Env) {
  const req = new Request('https://pop-utka.app/ads.txt');
  const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };
  const fn = (worker as unknown as { fetch: (r: Request, e: Env, c: unknown) => Promise<Response> }).fetch;
  return fn(req, env, ctx);
}

describe('GET /ads.txt — издательский ID сети', () => {
  it('задан — отдаётся текстом, с переводом строки в конце', async () => {
    const res = await getAdsTxt(envWith({ ADS_TXT: 'google.com, pub-1234, DIRECT, f08c47fec0942fa0' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('Content-Type')).toContain('text/plain');
    expect(await res.text()).toBe('google.com, pub-1234, DIRECT, f08c47fec0942fa0\n');
  });

  it('не задан — 404, а не пустой файл (пустой сеть читает как ошибку)', async () => {
    expect(adsTxt(envWith())).toBe('');
    expect((await getAdsTxt(envWith())).status).toBe(404);
    expect((await getAdsTxt(envWith({ ADS_TXT: '   ' }))).status).toBe(404);
  });

  it('путь в run_worker_first: иначе ответит assets-слой своей 404-страницей', () => {
    const m = /run_worker_first\s*=\s*\[([\s\S]*?)\]/.exec(tomlSource);
    expect(m, 'run_worker_first в wrangler.toml').not.toBeNull();
    expect(m![1]).toContain('"/ads.txt"');
  });
});

/* --------------------------- числа не расходятся --------------------------- */

describe('размер блока один и тот же в коде, в CSS и в тексте приватности', () => {
  it('CSS: зарезервированный размер, порог экрана и отступ от центра', () => {
    expect(cssSource).toMatch(/\.ad-slot \{ display: none; \}/); // узкий экран — рекламы нет
    expect(cssSource).toContain(`@media (min-width: ${AD_MIN_VIEWPORT}px)`);
    expect(cssSource).toMatch(new RegExp(`width: ${AD_SLOT_WIDTH}px;`));
    expect(cssSource).toMatch(new RegExp(`height: ${AD_SLOT_HEIGHT}px;`));
    // 500 (полколонки) + 16 (поле) + ширина блока — иначе блок налезет на текст
    expect(AD_OFFSET_FROM_CENTER).toBe(500 + 16 + AD_SLOT_WIDTH);
    expect(cssSource).toContain(`left: calc(50% - ${AD_OFFSET_FROM_CENTER}px)`);
    expect(cssSource).toContain(`right: calc(50% - ${AD_OFFSET_FROM_CENTER}px)`);
  });

  it('текст приватности берёт числа из тех же констант', () => {
    const block = adPrivacyBlock();
    expect(block).toContain(String(AD_MIN_VIEWPORT));
    expect(block).toContain(`${AD_SLOT_WIDTH}×${AD_SLOT_HEIGHT}`);
  });

  it('обещания «без рекламы и трекеров» на сайте больше нет', () => {
    expect(indexHtml).not.toContain('Внешних трекеров нет');
    expect(indexHtml).not.toContain('Сайт работает без cookies для рекламы и аналитики');
    expect(readmeSource).not.toContain('без рекламы, комиссий и платы');
  });
});
