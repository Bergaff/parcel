/**
 * Футер: «итоги месяца», telegram-канал и «попутки в телеграм» — каждая
 * ссылка своей строкой (v0.4.80).
 *
 * Повод — жалоба владельца: «три ссылки внизу страницы не видно, каждую с
 * отдельной строки». Они стояли в одном <nav class="foot-routes"> вместе с
 * дюжиной городов, а правил для .foot-routes в styles.css нет вовсе — ссылки
 * лились сплошной строкой и тонули в середине ряда, в том числе потому, что
 * «итоги месяца» дублировались ещё и в .foot-links над ними.
 *
 * Теперь это отдельный блок .foot-more (колонка: строка на ссылку), и он
 * обязан быть одинаковым на главной (public/index.html) и на витринных
 * страницах (оболочка seoPageShell в src/seo-routes.ts) — там telegram-ссылок
 * раньше не было совсем, то есть человек, пришедший из поиска на /r/… или
 * /gorod/…, про канал и про бота не узнавал.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { seoPageShell } from '../src/seo-routes';

function read(file: string): string {
  return readFileSync(new URL(`../public/${file}`, import.meta.url), 'utf8');
}

const WANT: Array<[string, string]> = [
  ['/itogi', 'итоги месяца →'],
  ['https://t.me/parcel_info', 'telegram-канал →'],
  ['/telegram', 'попутки в телеграм →'],
];

/** Ссылки блока .foot-more: [адрес, подпись] по порядку. */
function moreLinks(html: string): Array<[string, string]> {
  const nav = /<nav class="foot-more"[\s\S]*?<\/nav>/.exec(html);
  if (!nav) throw new Error('в странице нет <nav class="foot-more">');
  return [...nav[0]!.matchAll(/<a href="([^"]+)"[^>]*>([^<]+)<\/a>/g)]
    .map((m) => [m[1]!, m[2]!.trim()] as [string, string]);
}

function shell(): string {
  return seoPageShell({
    title: 'Проверка футера',
    description: 'Описание для проверки футера.',
    canonical: 'https://pop-utka.app/routes',
    origin: 'https://pop-utka.app',
    body: '<p>тело страницы</p>',
    boardTotal: 12,
  });
}

describe('футер: итоги и телеграм — отдельным блоком, строка на ссылку', () => {
  it('на главной три ссылки идут своей колонкой и подписаны дословно', () => {
    expect(moreLinks(read('index.html'))).toEqual(WANT);
  });

  it('витрина печатает тот же блок: человек из поиска узнаёт про канал и бота', () => {
    expect(moreLinks(shell())).toEqual(WANT);
  });

  it('блок — колонка: ссылки не сливаются в одну строку', () => {
    const css = read('styles.css');
    const rule = /\.foot-more \{[^}]*\}/.exec(css);
    expect(rule, 'правило .foot-more в styles.css').not.toBeNull();
    expect(rule![0]).toContain('flex-direction: column');
    expect(rule![0]).toContain('align-items: flex-start');
  });

  /** Сам подвал: считать ссылки надо в нём, а не по всей странице. */
  function foot(html: string): string {
    const m = /<footer class="colophon-foot wrap">[\s\S]*?<\/footer>/.exec(html);
    if (!m) throw new Error('в странице нет <footer class="colophon-foot wrap">');
    return m[0]!;
  }

  it('из ряда городов ссылки убраны — дублей в подвале нет', () => {
    for (const html of [read('index.html'), shell()]) {
      const footer = foot(html);
      const cities = /<nav class="foot-routes" aria-label="Города и итоги">[\s\S]*?<\/nav>/.exec(footer);
      expect(cities, 'ряд городов на месте').not.toBeNull();
      for (const [href] of WANT) {
        expect(cities![0], `в ряду городов больше нет ${href}`).not.toContain(`href="${href}"`);
        // /itogi остаётся ещё в верхнем .foot-links (условия/приватность/итоги)
        const hits = footer.split(`href="${href}"`).length - 1;
        expect(hits, `вхождений ${href} в подвале`).toBe(href === '/itogi' ? 2 : 1);
      }
    }
  });

  it('внешняя ссылка канала открывается в новой вкладке и не отдаёт referrer', () => {
    const html = read('index.html');
    expect(html).toContain('href="https://t.me/parcel_info" target="_blank" rel="noopener"');
    expect(shell()).toContain('href="https://t.me/parcel_info" target="_blank" rel="noopener"');
  });
});
