/**
 * Шапка одна на все страницы (v0.4.78): главная (public/index.html), витринные
 * страницы (оболочка seoPageShell в src/seo-routes.ts) и 404 (public/404.html)
 * обязаны показывать один и тот же набор вкладок.
 *
 * Повод — жалоба владельца: на главной не было вкладки «Что передают»
 * (/peredat), а на остальных страницах она была. Ссылку добавили в оболочку
 * витрины и забыли в статичной шапке; такое расхождение не видно ни в одном
 * отчёте — человек просто не находит раздел на главной.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { seoPageShell } from '../src/seo-routes';

function read(file: string): string {
  return readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
}

/** Вкладки шапки: [адрес, подпись] по порядку. «Бот» в сравнение не входит:
 *  на главной он скрыт до загрузки (`id="nav-bot" hidden`, его открывает
 *  app.js), а в витрине печатается только при botUsername — разница осознанная. */
function navLinks(html: string): Array<[string, string]> {
  const nav = /<nav class="topnav wrap">([\s\S]*?)<\/nav>/.exec(html);
  if (!nav) throw new Error('в странице нет <nav class="topnav wrap">');
  const links: Array<[string, string]> = [];
  for (const m of nav[1]!.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)) {
    if (m[1] === '/bot') continue;
    links.push([m[1]!, m[2]!.trim()]);
  }
  return links;
}

function shell(over: { botUsername?: string } = {}): string {
  return seoPageShell({
    title: 'Проверка шапки',
    description: 'Описание для проверки шапки.',
    canonical: 'https://pop-utka.app/routes',
    origin: 'https://pop-utka.app',
    body: '<p>тело страницы</p>',
    boardTotal: 12,
    ...over,
  });
}

describe('шапка: главная, витрина и 404 показывают одни и те же вкладки', () => {
  it('набор и порядок ссылок совпадают дословно', () => {
    const vitrine = navLinks(shell());
    expect(vitrine.length).toBeGreaterThan(5);
    expect(navLinks(read('index.html'))).toEqual(vitrine);
    expect(navLinks(read('404.html'))).toEqual(vitrine);
  });

  it('«Что передают» видна на главной — именно её там не хватало', () => {
    expect(navLinks(read('index.html'))).toContainEqual(['/peredat', 'Что передают']);
    expect(navLinks(read('index.html')).map(([href]) => href)).toEqual([
      '/', '/how', '/routes', '/gorod', '/itogi', '/peredat', '/blog',
      'https://t.me/parcel_info', '/new',
    ]);
  });

  it('botUsername добавляет в витрину только вкладку «Бот»', () => {
    expect(navLinks(shell({ botUsername: 'parcel_transfer_bot' }))).toEqual(navLinks(shell()));
    expect(shell({ botUsername: 'parcel_transfer_bot' })).toContain('<a href="/bot">Бот</a>');
  });
});
