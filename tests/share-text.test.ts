/**
 * «Поделиться»: готовый текст объявления для пересылки (рычаг роста №1, 0.4.86).
 *
 * Повод: 9 054 новых заявок за 30 суток приходят через бота и чаты, а на сайт
 * люди заходят редко — петля «автор переслал объявление в свой чат → оттуда
 * пришли новые люди» не работала, потому что делиться было нечем: на карточке
 * была только «скопировать ссылку», а в боте после публикации — только ссылка.
 *
 * Контракт:
 *  - шаблон один на сайт и бота (shareTextForListing в src/util.ts):
 *    «Ищу передачу A → B, выезд 20 мая 2030. Описание Подробности и контакт: ссылка»;
 *  - public/app.js повторяет шаблон дословно (паритет проверяется здесь);
 *  - описание режется до 100 символов и схлопывает переносы строк;
 *  - на карточке есть и «поделиться», и «скопировать ссылку», и подписка на
 *    направление (рычаг №2) — диплинк t.me/<бот>?start=watch.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';

import type { Listing } from '../src/types';
import { shareTextForListing } from '../src/util';
import { renderDetailHtml } from '../src/ssr';

const APP_JS = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const LINK = 'https://pop-utka.app/item/x1';

describe('shareTextForListing — шаблон объявления', () => {
  it('заявка «ищу передачу» с датой: кто, куда, когда, описание, ссылка', () => {
    const text = shareTextForListing({
      type: 'request', fromCity: 'Минск', toCity: 'Варшава',
      departureDate: '2030-05-20', recurring: null, description: 'Нужно передать документы',
    }, LINK);
    expect(text).toBe(`Ищу передачу Минск → Варшава, выезд 20 мая 2030. Нужно передать документы Подробности и контакт: ${LINK}`);
  });

  it('«водитель едет» — тот же шаблон, другой зачин', () => {
    const text = shareTextForListing({
      type: 'offer', fromCity: 'Варшава', toCity: 'Минск',
      departureDate: '2030-01-05', recurring: null, description: 'Еду утром, возьму сумку',
    }, LINK);
    expect(text.startsWith('Водитель едет Варшава → Минск, выезд 5 янв 2030.')).toBe(true);
    expect(text.endsWith(LINK), 'ссылка всегда в конце — её видно при пересылке').toBe(true);
  });

  it('без даты, но с регулярностью: «регулярно (каждую неделю)»', () => {
    const text = shareTextForListing({
      type: 'offer', fromCity: 'Брест', toCity: 'Люблин',
      departureDate: null, recurring: 'каждую неделю', description: 'Вожу регулярно',
    }, LINK);
    expect(text).toContain('Брест → Люблин, регулярно (каждую неделю).');
    expect(text).not.toContain('выезд');
  });

  it('ни даты, ни регулярности — направление и ссылка, без пустого «выезд»', () => {
    const text = shareTextForListing({
      type: 'request', fromCity: 'Гродно', toCity: 'Вильнюс',
      departureDate: null, recurring: null, description: 'Передам ключи',
    }, LINK);
    expect(text).toBe(`Ищу передачу Гродно → Вильнюс. Передам ключи Подробности и контакт: ${LINK}`);
    expect(text).not.toContain(', выезд');
    expect(text).not.toContain('null');
  });

  it('кривая дата не ломает текст', () => {
    const text = shareTextForListing({
      type: 'request', fromCity: 'Минск', toCity: 'Рига',
      departureDate: 'не дата', recurring: null, description: 'Посылка',
    }, LINK);
    expect(text).toContain('Ищу передачу Минск → Рига.');
    expect(text).not.toContain('NaN');
  });

  it('описание режется до 100 символов и схлопывает переносы', () => {
    const long = `первая строка\n\nвторая строка   ${'много текста '.repeat(30)}`;
    const text = shareTextForListing({
      type: 'request', fromCity: 'Минск', toCity: 'Прага',
      departureDate: null, recurring: null, description: long,
    }, LINK);
    expect(text).not.toContain('\n');
    expect(text).toContain('первая строка вторая строка много текста');
    // шаблон: направление (до 40) + «выезд» нет + описание ≤100 + хвост со ссылкой
    expect(text.length).toBeLessThan(220);
    expect(text.endsWith(LINK)).toBe(true);
  });

  it('пустое описание не оставляет дырку в тексте', () => {
    const text = shareTextForListing({
      type: 'offer', fromCity: 'Минск', toCity: 'Москва',
      departureDate: null, recurring: null, description: '   ',
    }, LINK);
    expect(text).toBe(`Водитель едет Минск → Москва. Подробности и контакт: ${LINK}`);
    expect(text).not.toContain('  ');
  });
});

describe('public/app.js — кнопка «поделиться» на карточке', () => {
  it('шаблон дословно повторяет серверный (паритет сайта и бота)', () => {
    const fn = APP_JS.slice(APP_JS.indexOf('function shareTextFor(l) {'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain("l.type === 'offer' ? 'Водитель едет' : 'Ищу передачу'");
    expect(body).toContain('${l.fromCity} → ${l.toCity}${when}');
    expect(body).toContain(', выезд ${fmtFullDate(l.departureDate)}');
    expect(body).toContain('`, регулярно (${l.recurring})`');
    expect(body).toContain('.slice(0, 100)');
    expect(body).toContain('Подробности и контакт: ${shareUrlFor(l)}');
  });

  it('на карточке есть и «поделиться», и «скопировать ссылку»', () => {
    expect(APP_JS).toContain("text: 'поделиться'");
    expect(APP_JS).toContain("text: 'скопировать ссылку'");
    expect(APP_JS).toContain('onclick: () => shareListing(l)');
  });

  it('шеринг: системный диалог, потом буфер, потом prompt', () => {
    const fn = APP_JS.slice(APP_JS.indexOf('async function shareListing(l, text) {'));
    const body = fn.slice(0, fn.indexOf('\n}\n'));
    expect(body).toContain('if (navigator.share)');
    expect(body).toContain('await navigator.share({ text })');
    expect(body, 'отмена системного диалога не теряет текст').toContain('catch');
    expect(body).toContain('copyToClipboard(text)');
    expect(body).toContain('window.prompt');
  });

  it('подписка на направление ведёт в бота с диплинком ?start=watch', () => {
    expect(APP_JS).toContain('подписаться на направление');
    expect(APP_JS).toContain('https://t.me/${config.botUsername}?start=watch`');
    expect(APP_JS).toContain('if (config.botUsername) {');
  });
});

describe('серверная карточка (/item/:id открыт напрямую)', () => {
  const l = {
    id: 'x1', type: 'request', fromCity: 'Минск', toCity: 'Варшава',
    departureDate: '2030-05-20', recurring: null, description: 'Нужно передать документы',
    status: 'published', source: 'telegram', createdAt: '2026-12-10T07:00:00.000Z',
    publishedAt: '2026-12-10T08:00:00.000Z',
  } as unknown as Listing;

  it('кнопка «поделиться» несёт готовый текст в атрибуте', () => {
    const html = renderDetailHtml(l, { origin: 'https://pop-utka.app' });
    expect(html).toContain('data-share="x1"');
    expect(html).toContain('поделиться');
    // класс share-btn: на компьютере кнопку прячет styles.css, на телефоне она есть
    expect(html).toContain('class="btn btn-line btn-lg share-btn" type="button" data-share="x1"');
    expect(html).toContain('Ищу передачу Минск → Варшава, выезд 20 мая 2030.');
    expect(html).toContain('https://pop-utka.app/item/x1');
    // «скопировать ссылку» остаётся — кто хочет только ссылку, тот её и берёт
    expect(html).toContain('data-copy="x1"');
    expect(html).not.toContain('share-btn" type="button" data-copy');
  });

  it('подписка на направление печатается, только если бот настроен', () => {
    const withBot = renderDetailHtml(l, { origin: 'https://pop-utka.app', botUsername: 'parcel_transfer_bot' });
    expect(withBot).toContain('подписаться на направление');
    expect(withBot).toContain('href="https://t.me/parcel_transfer_bot?start=watch"');
    const noBot = renderDetailHtml(l, { origin: 'https://pop-utka.app' });
    expect(noBot).not.toContain('подписаться на направление');
    expect(noBot, 'кнопка «поделиться» от бота не зависит').toContain('data-share="x1"');
  });

  it('специальные символы описания не ломают ни HTML, ни текст для бота', () => {
    const evil = { ...l, id: 'x2', description: 'Документы <3 & "печеньки"' } as unknown as Listing;
    const html = renderDetailHtml(evil, { origin: 'https://pop-utka.app' });
    expect(html).toContain('Документы &lt;3 &amp;');
    expect(html).not.toContain('data-share-text="Документы <3');
    expect(shareTextForListing(evil, 'https://pop-utka.app/item/x2')).toContain('Документы <3 & "печеньки"');
  });

  it('обработчик data-share в app.js есть и берёт текст из атрибута', () => {
    expect(APP_JS).toContain("'[data-report], [data-copy], [data-share], a[href]'");
    expect(APP_JS).toContain('hit.dataset.shareText');
    expect(APP_JS).toContain('async function shareListing(l, text)');
  });
});
