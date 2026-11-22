/**
 * Раскладка OG-карточек: чистые функции без растеризации.
 *
 * Рендер (resvg-wasm) живёт в src/og.ts, а вся геометрия текста — здесь,
 * потому что wasm в vitest не грузится, а карточки хочется проверять
 * тестами: какое троеточие встанет на длинном маршруте, не вылезет ли строка
 * за край, не появится ли в SVG глиф, которого нет в шрифте.
 */
import type { Listing } from './types';
import { escapeHtml } from './util';

const MONTHS_GEN = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня',
  'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
];

function fmtDateRu(iso: string): string | null {
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const day = parseInt(m[3]!, 10);
  const month = MONTHS_GEN[parseInt(m[2]!, 10) - 1];
  return month ? `${day} ${month}` : iso;
}

export const WIDTH = 1200;
export const HEIGHT = 630;
/** Поля слева/справа и полезная ширина текста. */
const MARGIN = 80;
export const AREA = WIDTH - MARGIN * 2;

/** Примерная ширина символа DejaVu Serif относительно кегля (жирный шире).
 *  Оценка сознательно с запасом: чуть раньше ужать текст, чем вылезти за край.
 *  Калибровано по рендеру: фактическая ширина жирной строки ≈ 0.66 кегля. */
const REG_W = 0.62;
const BOLD_W = 0.72;

/** Троеточие — три ASCII-точки. Глифа «…» (U+2026) в шрифтовом сабсете
 *  OG-картинки нет: он рендерился пустым местом, и обрезанный город выглядел
 *  как «Комсомольск-на-» без намёка на продолжение (проверено рендером). */
export const ELLIPSIS = '...';

/** Урезает строку с троеточием, чтобы влезла в maxWidth при данном кегле.
 *  Режем по границе слова или дефиса, если она недалеко от края: обрезать
 *  «Нижний Новгород» как «Нижний Н...» хуже, чем «Нижний...». */
export function fitLine(text: string, maxWidth: number, size: number, bold = false): string {
  const cw = size * (bold ? BOLD_W : REG_W);
  const max = Math.floor(maxWidth / cw);
  if (max < 4) return text.slice(0, 3);
  if (text.length <= max) return text;
  const cut = Math.max(1, max - ELLIPSIS.length);
  // граница в последних 40 % отреза — достаточно близко, чтобы не терять смысл
  const from = Math.floor(cut * 0.6);
  for (let i = cut; i >= from; i--) {
    const ch = text[i];
    if (ch === ' ') return text.slice(0, i).trimEnd() + ELLIPSIS;
    if (ch === '-') return text.slice(0, i + 1) + ELLIPSIS; // дефис оставляем: слово составное
  }
  return text.slice(0, cut).trimEnd() + ELLIPSIS;
}

/**
 * Подбирает кегль для строки «A → B» и, если не влезает, урезает оба города
 * симметрично. Общая для карточки объявления и для карточек маршрутов.
 */
export function fitRoutePair(from: string, to: string, maxSize = 118): { from: string; to: string; size: number } {
  const len = from.length + to.length + 3;
  let size = Math.min(maxSize, len <= 16 ? 118 : len <= 22 ? 98 : len <= 30 ? 80 : len <= 42 ? 62 : 50);
  const fits = (sz: number) => len * sz * BOLD_W <= AREA;
  while (!fits(size) && size > 40) size -= 4;
  let f = from;
  let t = to;
  if (!fits(size)) {
    const total = Math.floor(AREA / (size * BOLD_W)) - 3;
    const budget = Math.max(4, Math.floor((total - 2) / 2));
    f = fitLine(f, budget * size * BOLD_W, size, true);
    t = fitLine(t, budget * size * BOLD_W, size, true);
  }
  return { from: f, to: t, size };
}

export function buildSvg(l: Listing): string {
  const typeLabel = l.type === 'offer' ? 'водитель везёт' : 'нужно передать';

  // Метаданные: дата · вес · цена
  const metaRaw = [
    l.departureDate ? `выезд ${fmtDateRu(l.departureDate) ?? l.departureDate}` : null,
    l.weightKg != null ? `${String(l.weightKg).replace('.', ',')} кг` : null,
    l.price,
  ].filter(Boolean).join('   ·   ');
  const meta = fitLine(metaRaw, AREA, 38);

  // Маршрут: кегль от длины, при сверхдлинных городах — мельче и с троеточием
  const route = fitRoutePair(l.fromCity, l.toCity);
  const routeSize = route.size;
  const fromTxt = route.from;
  const toTxt = route.to;

  // Описание: до двух строк, с троеточием на второй
  let desc = (l.description ?? '').replace(/\s+/g, ' ').trim();
  const perLine = Math.floor(AREA / (30 * REG_W));
  let desc1 = '';
  let desc2: string | null = null;
  if (desc.length > perLine * 2) desc = desc.slice(0, perLine * 2 - ELLIPSIS.length).trimEnd() + ELLIPSIS;
  if (desc.length > perLine) {
    const cut = desc.lastIndexOf(' ', perLine);
    const cutAt = cut > perLine * 0.6 ? cut : perLine;
    desc1 = desc.slice(0, cutAt).trim();
    desc2 = fitLine(desc.slice(cutAt).trim(), AREA, 30);
  } else {
    desc1 = desc;
  }

  // Ширина плашки типа — грубая оценка по символам
  const badgeW = typeLabel.length * 20 + 72;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <rect width="${WIDTH}" height="${HEIGHT}" fill="#f2eee5"/>

  <!-- лейбл сверху -->
  <text x="80" y="128" font-family="DejaVu Serif" font-size="64" font-weight="bold" fill="#201d17">попутка<tspan fill="#a43a10">.</tspan></text>
  <line x1="80" y1="170" x2="${WIDTH - 80}" y2="170" stroke="#a99e85" stroke-width="2"/>

  <!-- маршрут -->
  <text x="${WIDTH / 2}" y="330" text-anchor="middle" font-family="DejaVu Serif" font-size="${routeSize}" font-weight="bold" fill="#201d17">${escapeHtml(fromTxt)} <tspan fill="#a43a10">→</tspan> ${escapeHtml(toTxt)}</text>

  <!-- метаданные -->
  ${meta ? `<text x="${WIDTH / 2}" y="404" text-anchor="middle" font-family="DejaVu Serif" font-size="38" fill="#47423a">${escapeHtml(meta)}</text>` : ''}

  <!-- плашка типа -->
  <rect x="${(WIDTH - badgeW) / 2}" y="440" width="${badgeW}" height="66" fill="none" stroke="#201d17" stroke-width="3"/>
  <text x="${WIDTH / 2}" y="485" text-anchor="middle" font-family="DejaVu Serif" font-size="32" fill="#201d17">${escapeHtml(typeLabel)}</text>

  <!-- описание (одна или две строки) -->
  ${desc1 && !desc2 ? `<text x="${WIDTH / 2}" y="562" text-anchor="middle" font-family="DejaVu Serif" font-size="30" fill="#6f675a">${escapeHtml(desc1)}</text>` : ''}
  ${desc2 ? `<text x="${WIDTH / 2}" y="538" text-anchor="middle" font-family="DejaVu Serif" font-size="30" fill="#6f675a">${escapeHtml(desc1)}</text>
  <text x="${WIDTH / 2}" y="576" text-anchor="middle" font-family="DejaVu Serif" font-size="30" fill="#6f675a">${escapeHtml(desc2)}</text>` : ''}

  <!-- домен -->
  <text x="${WIDTH - 80}" y="${HEIGHT - 40}" text-anchor="end" font-family="DejaVu Serif" font-size="26" fill="#a99e85">pop-utka.app</text>
</svg>`;
}

/* ------------------------------------------------------------------ */
/* Карточки маршрутов и городов (/og-route/:slug.png)                   */
/* ------------------------------------------------------------------ */

export interface OgCardSpec {
  /** основной заголовок: город отправления или сам город */
  from: string;
  /** город назначения — пусто для карточки города */
  to?: string;
  /** текст в плашке под заголовком */
  badge?: string;
  /** строка под плашкой (страны, число заявок) */
  meta?: string;
  /** нижняя подпись */
  note?: string;
}

export function buildCardSvg(spec: OgCardSpec): string {
  const to = (spec.to ?? '').trim();
  const head = fitRoutePair(spec.from, to, to ? 118 : 132);
  const title = to
    ? `${escapeHtml(head.from)} <tspan fill="#a43a10">→</tspan> ${escapeHtml(head.to)}`
    : escapeHtml(fitLine(spec.from, AREA, head.size, true));

  const badge = spec.badge ? fitLine(spec.badge, AREA - 60, 32) : null;
  const badgeW = badge ? badge.length * 20 + 72 : 0;
  const meta = spec.meta ? fitLine(spec.meta, AREA, 36) : null;
  const note = spec.note ? fitLine(spec.note, AREA, 30) : null;

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <rect width="${WIDTH}" height="${HEIGHT}" fill="#f2eee5"/>

  <!-- лейбл сверху -->
  <text x="80" y="128" font-family="DejaVu Serif" font-size="64" font-weight="bold" fill="#201d17">попутка<tspan fill="#a43a10">.</tspan></text>
  <line x1="80" y1="170" x2="${WIDTH - 80}" y2="170" stroke="#a99e85" stroke-width="2"/>

  <!-- маршрут или город -->
  <text x="${WIDTH / 2}" y="${to ? 320 : 330}" text-anchor="middle" font-family="DejaVu Serif" font-size="${head.size}" font-weight="bold" fill="#201d17">${title}</text>

  ${badge ? `<!-- плашка -->
  <rect x="${(WIDTH - badgeW) / 2}" y="380" width="${badgeW}" height="66" fill="none" stroke="#201d17" stroke-width="3"/>
  <text x="${WIDTH / 2}" y="425" text-anchor="middle" font-family="DejaVu Serif" font-size="32" fill="#201d17">${escapeHtml(badge)}</text>` : ''}

  ${meta ? `<text x="${WIDTH / 2}" y="500" text-anchor="middle" font-family="DejaVu Serif" font-size="36" fill="#47423a">${escapeHtml(meta)}</text>` : ''}

  ${note ? `<text x="${WIDTH / 2}" y="552" text-anchor="middle" font-family="DejaVu Serif" font-size="30" fill="#6f675a">${escapeHtml(note)}</text>` : ''}

  <!-- домен -->
  <text x="${WIDTH - 80}" y="${HEIGHT - 40}" text-anchor="end" font-family="DejaVu Serif" font-size="26" fill="#a99e85">pop-utka.app</text>
</svg>`;
}
