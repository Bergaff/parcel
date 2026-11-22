/**
 * Раскладка OG-карточек (v0.4.74): троеточие на длинных маршрутах.
 *
 * Повод: на длинном маршруте города обрезались, но глифа «…» (U+2026) в
 * шрифтовом сабсете картинки нет — обрезка выглядела как «Комсомольск-на-»
 * без намёка на продолжение. Теперь троеточие — три ASCII-точки, а обрезка
 * идёт по границе слова или дефиса. Рендер (wasm) здесь не трогаем: проверяем
 * чистую раскладку из src/og-card.ts, она для того и вынесена.
 */
import { describe, expect, it } from 'vitest';

import type { Listing } from '../src/types';
import { ELLIPSIS, buildCardSvg, buildSvg, fitLine, fitRoutePair } from '../src/og-card';

const card = (over: Partial<Listing> = {}): Listing => ({
  id: 'og-sample',
  type: 'offer',
  fromCity: 'Варшава',
  toCity: 'Брест',
  departureDate: '2026-11-25',
  recurring: null,
  weightKg: 5,
  price: '30 р/кг',
  description: 'возьму посылку до 10 кг',
  phone: null,
  telegram: '@driver77',
  status: 'published',
  source: 'telegram',
  createdAt: '2026-11-22T09:00:00.000Z',
  publishedAt: '2026-11-22T09:00:00.000Z',
  views: 0,
  ...over,
} as unknown as Listing);

describe('fitLine: троеточие видно и режется по границе', () => {
  it('короткая строка не трогается', () => {
    expect(fitLine('Брест', 1040, 40, true)).toBe('Брест');
  });

  it('обрезка по пробелу: «Нижний Новгород» → «Нижний...», а не «Нижний Н...»', () => {
    // кегль 10, жирный: символ ≈ 7.2 → max = floor(62 / 7.2) = 8… берёмregular: 6.2 → max 10
    expect(fitLine('Нижний Новгород', 62, 10)).toBe('Нижний...');
  });

  it('обрезка по дефису: составное слово остаётся составным', () => {
    expect(fitLine('Комсомольск-на-Амуре', 93, 10)).toBe('Комсомольск-...');
  });

  it('границы рядом нет — режем как есть, но троеточие ставим', () => {
    expect(fitLine('абвгдежзиклм', 62, 10)).toBe('абвгдеж...');
  });

  it('обрезанная строка влезает в бюджет вместе с точками', () => {
    const out = fitLine('абвгдежзиклм', 62, 10);
    expect(out.length).toBeLessThanOrEqual(10);
    expect(out.endsWith(ELLIPSIS)).toBe(true);
  });

  it('глифа U+2026 в результатах нет: его нечем нарисовать', () => {
    for (const out of [
      fitLine('Нижний Новгород', 62, 10),
      fitLine('Комсомольск-на-Амуре', 86, 10),
      fitLine('абвгдежзиклм', 62, 10),
    ]) {
      expect(out).not.toContain('…');
    }
  });
});

describe('fitRoutePair: короткий маршрут цел, длинный — с точками', () => {
  it('короткий маршрут не режется и остаётся крупным', () => {
    expect(fitRoutePair('Варшава', 'Брест')).toEqual({ from: 'Варшава', to: 'Брест', size: 94 });
  });

  it('средний маршрут влезает мельче, но целиком', () => {
    const r = fitRoutePair('Санкт-Петербург', 'Нижний Новгород');
    expect(r.from).toBe('Санкт-Петербург');
    expect(r.to).toBe('Нижний Новгород');
    expect(r.from).not.toContain('...');
  });

  it('сверхдлинный маршрут: оба города с троеточием по дефису', () => {
    const r = fitRoutePair('Комсомольск-на-Амуре', 'Верхнеудинск-Западный');
    expect(r.from).toBe('Комсомольск-...');
    expect(r.to).toBe('Верхнеудинск-...');
    expect(r.from).not.toContain('…');
  });
});

describe('buildSvg: карточка объявления', () => {
  it('короткий маршрут и описание — без точек', () => {
    const svg = buildSvg(card());
    expect(svg).toContain('Варшава');
    expect(svg).toContain('Брест');
    expect(svg).not.toContain('...');
  });

  it('длинный маршрут — троеточие в обоих городах', () => {
    const svg = buildSvg(card({ fromCity: 'Комсомольск-на-Амуре', toCity: 'Верхнеудинск-Западный' }));
    expect(svg).toContain('Комсомольск-...');
    expect(svg).toContain('Верхнеудинск-...');
    expect(svg).not.toContain('…');
  });

  it('длинное описание уносится на вторую строку с точками', () => {
    const long = 'еду двадцать пятого ноября машиной, возьму посылку до десяти килограммов, документы и небольшие передачи, пишите в телеграм заранее';
    const svg = buildSvg(card({ description: long }));
    expect(svg).toContain('...');
  });

  it('разметка в описании экранируется, а не рисуется тегами', () => {
    const svg = buildSvg(card({ description: '<b>важно</b> пишите' }));
    expect(svg).toContain('&lt;b&gt;важно&lt;/b&gt;');
    expect(svg).not.toContain('<b>важно</b>');
  });
});

describe('buildCardSvg: карточка маршрута и города', () => {
  it('длинная пара городов — с троеточием', () => {
    const svg = buildCardSvg({ from: 'Комсомольск-на-Амуре', to: 'Верхнеудинск-Западный' });
    expect(svg).toContain('...');
    expect(svg).not.toContain('…');
  });

  it('длинное название города без пары — тоже режется с точками', () => {
    const svg = buildCardSvg({ from: 'Верхнеудинскзападныйкомсомольскнаамурее' });
    expect(svg).toContain('...');
    expect(svg).not.toContain('…');
  });

  it('короткое название города — целиком', () => {
    const svg = buildCardSvg({ from: 'Брест' });
    expect(svg).toContain('>Брест<');
    expect(svg).not.toContain('...');
  });
});
