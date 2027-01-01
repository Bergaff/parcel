import { posts } from './blog-catalog';
/**
 * SEO-страницы: маршруты /r/:slug, города /gorod/:slug, каталог /routes
 * и карта сайта.
 *
 * Люди ищут не «доска попутных передач», а «передать посылку варшава львов» —
 * под такие запросы делаем отдельную страницу на каждый маршрут: заголовок,
 * честный текст (~500 слов из вариативных блоков, чтобы страницы не были
 * копиями друг друга) и живые заявки из базы.
 *
 * Маршрутов два вида:
 *  - «витрина» (SEO_ROUTES ниже) — направления, которые мы держим всегда,
 *    даже если заявок сейчас нет; их адреса уже в индексе, слаги руками подобраны;
 *  - динамические — любая пара городов, где есть хотя бы одна активная заявка.
 *    Слаги строятся транслитом (src/seo.ts), поэтому витринные пары
 *    исключаются: двух страниц у одного направления не будет.
 *
 * Страницы рендерит воркер (см. /r/:slug и /gorod/:slug в index.ts),
 * в sitemap они попадают автоматически.
 */
import type { Env, Listing } from './types';
import { mskDayIso } from './util';
import { escapeHtml } from './util';
import { watchPair } from './parser';
import { METRIKA_ID, METRIKA_SNIPPET } from './metrika';
import { AD_COOKIE_SENTENCE, adSlotsHtml } from './ads';
import {
  getChatLinks, getCounts, listCityStats, listListings, listRoutePairs, listSitemapItems,
  type CityStat, type RoutePair,
} from './store';
import { fmtDayShort, plural } from './format';
import { SITE_VERSION } from './version';
import {
  breadcrumbsLd, citySlug, faqPageLd, headMeta, itemListLd, jsonLdAll, routeSlug, SITE_NAME,
  type Crumb,
} from './seo';
import { renderRowHtml } from './ssr';
import { tripInfo } from './geo';
import { fromCity, genitiveCity, accusativeCity, inCountry } from './ru';
import { FOOT_CARRY } from './carry-pages';

export interface SeoRoute {
  from: string;
  to: string;
  slug: string;
}

export const SEO_ROUTES: SeoRoute[] = [
  // Польша ↔ Украина
  { from: 'Варшава', to: 'Львов', slug: 'varshava-lvov' },
  { from: 'Варшава', to: 'Киев', slug: 'varshava-kiev' },
  { from: 'Краков', to: 'Львов', slug: 'krakov-lvov' },
  { from: 'Краков', to: 'Киев', slug: 'krakov-kiev' },
  { from: 'Люблин', to: 'Львов', slug: 'lyublin-lvov' },
  { from: 'Люблин', to: 'Киев', slug: 'lyublin-kiev' },
  { from: 'Катовице', to: 'Львов', slug: 'katovitse-lvov' },
  { from: 'Варшава', to: 'Одесса', slug: 'varshava-odessa' },
  { from: 'Варшава', to: 'Харьков', slug: 'varshava-harkov' },
  { from: 'Краков', to: 'Ивано-Франковск', slug: 'krakov-ivano-frankovsk' },
  { from: 'Варшава', to: 'Черновцы', slug: 'varshava-chernovtsy' },
  { from: 'Гданьск', to: 'Киев', slug: 'gdansk-kiev' },
  // Польша ↔ Беларусь
  { from: 'Варшава', to: 'Минск', slug: 'varshava-minsk' },
  { from: 'Краков', to: 'Минск', slug: 'krakov-minsk' },
  { from: 'Варшава', to: 'Брест', slug: 'varshava-brest' },
  { from: 'Варшава', to: 'Гродно', slug: 'varshava-grodno' },
  { from: 'Белосток', to: 'Минск', slug: 'belostok-minsk' },
  { from: 'Белосток', to: 'Гродно', slug: 'belostok-grodno' },
  { from: 'Белосток', to: 'Брест', slug: 'belostok-brest' },
  { from: 'Гданьск', to: 'Минск', slug: 'gdansk-minsk' },
  { from: 'Вильнюс', to: 'Минск', slug: 'vilnyus-minsk' },
  { from: 'Краков', to: 'Брест', slug: 'krakov-brest' },
  // Беларусь ↔ Украина
  { from: 'Минск', to: 'Киев', slug: 'minsk-kiev' },
  { from: 'Минск', to: 'Львов', slug: 'minsk-lvov' },
  { from: 'Брест', to: 'Львов', slug: 'brest-lvov' },
  { from: 'Гомель', to: 'Киев', slug: 'gomel-kiev' },
  // Польша ↔ Европа
  { from: 'Варшава', to: 'Берлин', slug: 'varshava-berlin' },
  { from: 'Варшава', to: 'Прага', slug: 'varshava-praga' },
  { from: 'Краков', to: 'Прага', slug: 'krakov-praga' },
  { from: 'Краков', to: 'Вена', slug: 'krakov-vena' },
  { from: 'Варшава', to: 'Вильнюс', slug: 'varshava-vilnyus' },
  { from: 'Варшава', to: 'Амстердам', slug: 'varshava-amsterdam' },
  { from: 'Варшава', to: 'Париж', slug: 'varshava-parizh' },
  { from: 'Гданьск', to: 'Берлин', slug: 'gdansk-berlin' },
  { from: 'Варшава', to: 'Кёльн', slug: 'varshava-koln' },
  { from: 'Варшава', to: 'Милан', slug: 'varshava-milan' },
  // Европа ↔ Украина
  { from: 'Берлин', to: 'Киев', slug: 'berlin-kiev' },
  { from: 'Берлин', to: 'Львов', slug: 'berlin-lvov' },
  { from: 'Прага', to: 'Киев', slug: 'praga-kiev' },
  { from: 'Прага', to: 'Львов', slug: 'praga-lvov' },
  { from: 'Вильнюс', to: 'Киев', slug: 'vilnyus-kiev' },
  // Беларусь ↔ Россия
  { from: 'Минск', to: 'Москва', slug: 'minsk-moskva' },
  { from: 'Москва', to: 'Минск', slug: 'moskva-minsk' },
  { from: 'Минск', to: 'Санкт-Петербург', slug: 'minsk-peterburg' },
  { from: 'Москва', to: 'Прага', slug: 'moskva-praga' },
  { from: 'Прага', to: 'Москва', slug: 'praga-moskva' },
  // Дальние трассы: «попутка передачка груза Москва — Забайкальск» (дальнобой)
  { from: 'Москва', to: 'Забайкальск', slug: 'moskva-zabaykalsk' },
  // Внутри стран
  { from: 'Киев', to: 'Львов', slug: 'kiev-lvov' },
  { from: 'Киев', to: 'Одесса', slug: 'kiev-odessa' },
  { from: 'Варшава', to: 'Краков', slug: 'varshava-krakov' },
  { from: 'Минск', to: 'Гродно', slug: 'minsk-grodno' },
  { from: 'Гродно', to: 'Минск', slug: 'grodno-minsk' },
  { from: 'Гродно', to: 'Вильнюс', slug: 'grodno-vilnyus' },
];

/**
 * Местные названия городов: украинские, белорусские, польские, литовские.
 *
 * Зачем: Search Console показывает запросы на местных языках — «попутники
 * львів мостиска» (позиция 51), «попутчики киев» (53), «попутники львів
 * володимир» (57), «попутники пісочна львів» (69). Сайт русский, и Google не
 * связывает его с этими запросами. Теперь местное название (а) написано на
 * странице города и (б) ведёт на неё честным 301 с местного слага
 * (/gorod/kyiv → /gorod/kiev) — дублей страниц не появляется.
 */
export const CITY_ALT_NAMES: Record<string, Array<[string, string]>> = {
  'Киев': [['укр.', 'Київ'], ['англ.', 'Kyiv']],
  'Львов': [['укр.', 'Львів'], ['польск.', 'Lwów'], ['англ.', 'Lviv']],
  'Харьков': [['укр.', 'Харків'], ['англ.', 'Kharkiv']],
  'Одесса': [['укр.', 'Одеса'], ['англ.', 'Odesa']],
  'Ивано-Франковск': [['укр.', 'Івано-Франківськ'], ['англ.', 'Ivano-Frankivsk']],
  'Черновцы': [['укр.', 'Чернівці']],
  'Тернополь': [['укр.', 'Тернопіль']],
  'Ровно': [['укр.', 'Рівне']],
  'Винница': [['укр.', 'Вінниця']],
  'Луцк': [['укр.', 'Луцьк']],
  'Николаев': [['укр.', 'Миколаїв']],
  'Хмельницкий': [['укр.', 'Хмельницький']],
  'Чернигов': [['укр.', 'Чернігів']],
  'Запорожье': [['укр.', 'Запоріжжя']],
  'Днепр': [['укр.', 'Дніпро']],
  'Мостиска': [['укр.', 'Мостиська']],
  'Минск': [['бел.', 'Мінск'], ['англ.', 'Minsk']],
  'Гродно': [['бел.', 'Гродна']],
  'Брест': [['бел.', 'Брэст']],
  'Витебск': [['бел.', 'Віцебск']],
  'Могилёв': [['бел.', 'Магілёў']],
  'Барановичи': [['бел.', 'Баранавічы']],
  'Бобруйск': [['бел.', 'Бабруйск']],
  'Варшава': [['польск.', 'Warszawa'], ['англ.', 'Warsaw']],
  'Краков': [['польск.', 'Kraków'], ['англ.', 'Krakow']],
  'Гданьск': [['польск.', 'Gdańsk'], ['англ.', 'Gdansk']],
  'Вроцлав': [['польск.', 'Wrocław'], ['англ.', 'Wroclaw']],
  'Белосток': [['польск.', 'Białystok'], ['англ.', 'Bialystok']],
  'Катовице': [['польск.', 'Katowice']],
  'Познань': [['польск.', 'Poznań']],
  'Лодзь': [['польск.', 'Łódź']],
  'Вильнюс': [['лит./англ.', 'Vilnius']],
  'Прага': [['чеш.', 'Praha'], ['англ.', 'Prague']],
  'Вена': [['нем.', 'Wien'], ['англ.', 'Vienna']],
  'Кёльн': [['нем.', 'Köln']],
  'Милан': [['итал.', 'Milano'], ['англ.', 'Milan']],
  'Париж': [['фр.', 'Paris']],
};

/** «Київ (укр.), Lwów (польск.)» — строка для страницы города. */
export function cityAltNamesText(city: string): string | null {
  const alts = CITY_ALT_NAMES[city];
  if (!alts || alts.length === 0) return null;
  return alts.map(([lang, name]) => `${escapeHtml(name)} (${lang})`).join(', ');
}

/**
 * Слаг местного названия → канонический слаг города: /gorod/kyiv → /gorod/kiev.
 * Null — редирект не нужен (слаг и так канонический, неизвестен или занят
 * другим городом: редиректить на чужую страницу нельзя).
 */
export function cityAliasSlug(slug: string): string | null {
  const map = cityAliasMap();
  return map.get(slug.toLowerCase()) ?? null;
}

let aliasMapCache: Map<string, string> | null = null;

function cityAliasMap(): Map<string, string> {
  if (aliasMapCache) return aliasMapCache;
  const canonical = new Set(Object.keys(CITY_COUNTRY).map((c) => citySlug(c)));
  const map = new Map<string, string>();
  for (const [city, alts] of Object.entries(CITY_ALT_NAMES)) {
    const canon = citySlug(city);
    // страница города есть только у известных нам городов — иначе 301 приведёт
    // на 404, а это хуже честного 404 сразу
    if (!canon || !canonical.has(canon)) continue;
    for (const [, alt] of alts) {
      const s = citySlug(alt);
      if (!s || s === canon || canonical.has(s)) continue;
      map.set(s, canon);
    }
  }
  aliasMapCache = map;
  return map;
}

/** Все написания города: каноническое плюс местные. */
function citySpellings(city: string): string[] {
  const alts = CITY_ALT_NAMES[city];
  return alts ? [city, ...alts.map(([, a]) => a)] : [city];
}

/**
 * Слаги пары из местных написаний («kyiv-lviv», «warszawa-minsk») — кроме
 * канонического. Нужны, чтобы такой адрес редиректил на настоящую страницу
 * маршрута, а не отдавал 404.
 */
export function routeAltSlugs(from: string, to: string): string[] {
  const canon = routeSlug(from, to);
  const out: string[] = [];
  for (const a of citySpellings(from)) {
    for (const b of citySpellings(to)) {
      const s = routeSlug(a, b);
      if (s && s !== canon) out.push(s);
    }
  }
  return out;
}

/** Страна города (для текста страниц). */
const CITY_COUNTRY: Record<string, { name: string; inst: string }> = {
  'Варшава': { name: 'Польша', inst: 'Польшей' },
  'Краков': { name: 'Польша', inst: 'Польшей' },
  'Люблин': { name: 'Польша', inst: 'Польшей' },
  'Катовице': { name: 'Польша', inst: 'Польшей' },
  'Гданьск': { name: 'Польша', inst: 'Польшей' },
  'Белосток': { name: 'Польша', inst: 'Польшей' },
  'Тересполь': { name: 'Польша', inst: 'Польшей' },
  'Бяла': { name: 'Польша', inst: 'Польшей' },
  'Познань': { name: 'Польша', inst: 'Польшей' },
  // Города коридора, которых не хватало: без них страница города не подписывала
  // страну, а местное написание не получало честного 301
  'Вроцлав': { name: 'Польша', inst: 'Польшей' },
  'Лодзь': { name: 'Польша', inst: 'Польшей' },
  'Жешув': { name: 'Польша', inst: 'Польшей' },
  'Львов': { name: 'Украина', inst: 'Украиной' },
  'Киев': { name: 'Украина', inst: 'Украиной' },
  'Одесса': { name: 'Украина', inst: 'Украиной' },
  'Харьков': { name: 'Украина', inst: 'Украиной' },
  'Ивано-Франковск': { name: 'Украина', inst: 'Украиной' },
  'Черновцы': { name: 'Украина', inst: 'Украиной' },
  'Тернополь': { name: 'Украина', inst: 'Украиной' },
  'Ровно': { name: 'Украина', inst: 'Украиной' },
  'Винница': { name: 'Украина', inst: 'Украиной' },
  'Луцк': { name: 'Украина', inst: 'Украиной' },
  'Николаев': { name: 'Украина', inst: 'Украиной' },
  'Хмельницкий': { name: 'Украина', inst: 'Украиной' },
  'Чернигов': { name: 'Украина', inst: 'Украиной' },
  'Запорожье': { name: 'Украина', inst: 'Украиной' },
  'Днепр': { name: 'Украина', inst: 'Украиной' },
  'Мостиска': { name: 'Украина', inst: 'Украиной' },
  'Минск': { name: 'Беларусь', inst: 'Беларусью' },
  'Брест': { name: 'Беларусь', inst: 'Беларусью' },
  'Гродно': { name: 'Беларусь', inst: 'Беларусью' },
  'Гомель': { name: 'Беларусь', inst: 'Беларусью' },
  'Брузги': { name: 'Беларусь', inst: 'Беларусью' },
  'Витебск': { name: 'Беларусь', inst: 'Беларусью' },
  'Могилёв': { name: 'Беларусь', inst: 'Беларусью' },
  'Барановичи': { name: 'Беларусь', inst: 'Беларусью' },
  'Бобруйск': { name: 'Беларусь', inst: 'Беларусью' },
  'Вильнюс': { name: 'Литва', inst: 'Литвой' },
  'Каунас': { name: 'Литва', inst: 'Литвой' },
  'Клайпеда': { name: 'Литва', inst: 'Литвой' },
  'Берлин': { name: 'Германия', inst: 'Германией' },
  'Кёльн': { name: 'Германия', inst: 'Германией' },
  'Прага': { name: 'Чехия', inst: 'Чехией' },
  'Вена': { name: 'Австрия', inst: 'Австрией' },
  'Амстердам': { name: 'Нидерланды', inst: 'Нидерландами' },
  'Париж': { name: 'Франция', inst: 'Францией' },
  'Милан': { name: 'Италия', inst: 'Италией' },
  'Москва': { name: 'Россия', inst: 'Россией' },
  'Санкт-Петербург': { name: 'Россия', inst: 'Россией' },
  'Забайкальск': { name: 'Россия', inst: 'Россией' },
};

const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];

/** Простой хеш строки — для детерминированного выбора вариантов текста. */
function hash(s: string): number {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h;
}

function pick<T>(arr: T[], seed: string): T {
  return arr[hash(seed) % arr.length]!;
}

function fmtDay(iso: string | null): string {
  if (!iso) return '';
  const m = iso.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return iso;
  return `${parseInt(m[3]!, 10)} ${MONTHS_SHORT[parseInt(m[2]!, 10) - 1]}`;
}

function findRoute(slug: string): SeoRoute | null {
  return SEO_ROUTES.find((r) => r.slug === slug) ?? null;
}

/* ------------------------------------------------------------------ */
/* Текст страницы: блоки с вариантами, чтобы страницы не дублировались */
/* ------------------------------------------------------------------ */

function introText(r: SeoRoute, seed: string): string {
  const from = escapeHtml(r.from);
  const to = escapeHtml(r.to);
  const cf = CITY_COUNTRY[r.from]?.name ?? '';
  const ct = CITY_COUNTRY[r.to]?.name ?? '';
  const between = cf && ct && cf !== ct ? ` между ${CITY_COUNTRY[r.from]!.inst} и ${CITY_COUNTRY[r.to]!.inst}` : '';
  return pick([
    `Маршрут ${from} → ${to} — один из самых частых на доске: люди регулярно едут${between ? between : ''} и берут посылки попутно, чтобы окупить бензин. На этой странице собраны действующие заявки водителей и просьбы передать посылку по этому направлению — обновляются сами, как только на доске появляется новое объявление.`,
    `Если нужно передать посылку из ${from} в ${to} — не обязательно искать курьерскую службу и платить за конверт как за груз. По этому направлению несколько раз в неделю едут обычные люди${between ? ` — маршрут соединяет ${cf} и ${ct}` : ''}, и большинство из них рады взять с собой конверт, коробку или сумку. Ниже — живые заявки с доски «попутка.».`,
    `Направление ${from} → ${to} живое круглый год: студенты, командировочные, водители-рекордсмены и просто попутчики. Каждый из них может стать вашим «курьером» — за символическую плату или просто в благодарность. Здесь видно, кто едет в ближайшие дни, что готов взять и как с ним связаться.`,
  ], seed + 'intro');
}

function howtoText(r: SeoRoute, seed: string): Array<[string, string]> {
  const from = escapeHtml(r.from);
  const to = escapeHtml(r.to);
  return pick([
    [
      ['Найдите заявку', `Откройте список ниже или доску с фильтром «${from} → ${to}». В каждой заявке видно дату выезда, сколько килограмм готов взять водитель и контакт.`],
      ['Напишите человеку', 'Связь — напрямую в Telegram или по телефону. Договоритесь о месте передачи, времени и вознаграждении: обычно это половина цены курьерской службы или просто «спасибо» и компенсация бензина.'],
      ['Передайте посылку', 'Взвешивайте, проверяйте содержимое вместе и не передавайте деньги вперёд: добросовестному водителю это не нужно.'],
    ],
    [
      ['Разместите просьбу', `Если подходящего рейса сейчас нет, опишите, что и когда нужно передать по маршруту ${from} → ${to} — объявление бесплатное и появится на доске после проверки модератором.`],
      ['Дождитесь отклика', 'Водители, которые планируют поездку, просматривают доску и список просьб: часто связываются в тот же день.'],
      ['Договоритесь', 'Место, время, цена — всё решается в личной переписке. Доска только знакомит людей, посредников здесь нет.'],
    ],
  ], seed + 'howto');
}

function whatText(r: SeoRoute, seed: string): string {
  const from = escapeHtml(r.from);
  const to = escapeHtml(r.to);
  return pick([
    `По маршруту ${from} → ${to} чаще всего передают документы и бумаги для виз, лекарства из аптек, посылки родителям — кофе, чай, сладости, консервы, — а также одежду и небольшие коробки с вещами. Водители обычно указывают, сколько места есть: от «влезет конверт» до «могу взять чемодан». Тяжёлые и габаритные грузы честнее отправлять перевозчиком: попутка — для того, что можно передать из рук в руки.`,
    `Типичный груз на этом направлении — конверты с документами, аптечные позиции, продукты и небольшие подарки родственникам. Реже возят технику и одежду. Взвешивать «на глаз» не стоит: посмотрите в заявке лимит по весу и убедитесь, что посылка в него влезает — водителю ещё её нести. Всё запрещённое к перевозке через границу — от лекарств без рецепта до паспортов третьих лиц — на доске размещать нельзя, такие объявления снимаются.`,
    `Что обычно везут из ${from} в ${to}: документы, банковские карты (сами сообщаете номер — не передавайте!), продукты с долгим сроком хранения, вещи, книги, запчасти. Перед передачей упакуйте посылку так, чтобы её можно было открыть и показать содержимое на границе — водителя могут попросить. Ничего ценнее морального комфорта не кладите: попутная передача — это доверие, а не страхование груза.`,
  ], seed + 'what');
}

function priceText(r: SeoRoute, seed: string): string {
  const from = escapeHtml(r.from);
  const to = escapeHtml(r.to);
  return pick([
    `Цена договорная и зависит от веса и срочности: конверт с документами часто передают просто так или за 20–50 zł/€, коробка 5–10 кг — обычно заметно дешевле курьерской службы. Точную цифру называйте сразу в переписке, чтобы не тратить время ни себе, ни водителю. Если просят полную предоплату «за бронь места» — это мошенничество, на доске так не работают.`,
    `Сколько стоит передать посылку по маршруту ${from} → ${to}? Как договоритесь: чаще всего это символическая сумма — 20–100 zł за конверт или небольшую коробку, иногда передают бесплатно. Ориентир простой: попутная передача всегда дешевле курьера, потому что машина уже едет по этому пути. Деньги передают при получении посылки, а не до.`,
  ], seed + 'price');
}

function safetyText(seed: string): string {
  return pick([
    `Доска не проверяет паспорта и не даёт «звёздочек доверия» — зато каждое объявление проходит модерацию, а три жалобы снимают его автоматически. Главные правила здравого смысла: не отдавайте деньги, пока не увидели посылку в машине; переписывайтесь в Telegram, чтобы осталась история; содержимое показывайте при передаче, а не «поверьте на слово». Если что-то пошло не так — жалуйтесь прямо из карточки объявления.`,
    `Безопасность на попутной передаче держится на трёх вещах: открытая переписка (история сообщений в Telegram — уже документ), передача из рук в руки при встрече и оплата по факту. Водитель, который просит перевести деньги «за бронь», или отправитель, который не хочет показывать содержимое, — повод отказаться. Объявления на доске модерируются вручную, но здравый смысл никого не отменял.`,
    `Как не нарваться на мошенника: у настоящего водителя есть дата выезда, понимающий маршрут и живой диалог. Мошенника выдают срочность, «последнее место» и просьба о предоплате. Никогда не отправляйте деньги вперёд и не передавайте чужие паспорта и карты — за это ответственность несут оба. Жалоба из карточки объявления доходит модератору напрямую.`,
  ], seed + 'safety');
}

function faqText(r: SeoRoute, seed: string): Array<[string, string]> {
  const from = escapeHtml(r.from);
  const to = escapeHtml(r.to);
  return pick([
    [
      ['А если по маршруту сейчас пусто?', `Заявки появляются по мере того, как люди планируют поездки. Разместите просьбу «нужно передать ${from} → ${to}» — водители увидят её на доске и в боте, и часто откликаются в тот же день. Объявление бесплатное.`],
      ['Это точно бесплатно?', 'Да. Доска не берёт ни комиссии, ни платы за размещение, ни подписки. Деньги вы договариваетесь передать непосредственно водителю — и только с ним.'],
    ],
    [
      ['Кто эти водители?', 'Обычные люди, которые едут по своим делам: работа, учёба, визиты к родным. Объявления с сайта и из телеграм-чатов проходят ручную модерацию, а контакт вы видите в самой заявке.'],
      ['Что нельзя передавать?', 'Оружие, наркотики, лекарства без рецепта, чужие документы и карты, животных без документов. За перевозку запрещённого отвечает и отправитель, и передающий — такие объявления снимаются без предупреждения.'],
    ],
  ], seed + 'faq');
}

/* ------------------------------------------------------------------ */
/* Точечные заметки: контент под интент «показы есть, кликов нет»       */
/* ------------------------------------------------------------------ */

/**
 * Заметки для отдельных маршрутов (ключ — slug). Повод — GSC за 3 месяца
 * (11.09–15.11): /r/brest-terespol держал 31 показ на позиции 6,4 с CTR 0% —
 * ищут сам переход и «кто едет сегодня», а сниппет обещал только посылки;
 * varshava↔brest — самые ходовые маршруты доски (до 575 заявок в выгрузке),
 * но в Google позиции 15–22. Заметка добавляет раздел под реальный интент,
 * свой сниппет описания и вопрос в FAQ (он же уходит в FAQPage-разметку).
 * Только проверяемые факты: рейсы в день поездки видны в заявках (включая
 * посты из пограничных телеграм-чатов), география — по карте. Никаких
 * выдуманных цен, расписаний и очередей.
 */
interface RouteNote { heading: string; text: string; snippet?: string; faq?: [string, string] }

const ROUTE_NOTES: Record<string, RouteNote> = {
  'brest-terespol': {
    heading: 'Брест — Тересполь: рейсы через границу каждый день',
    text: 'Тересполь — польский город прямо напротив Бреста, по другую сторону границы: направление живёт почти каждый день. Водители публикуют заявки утром и вечером, в день поездки, многие ездят туда-обратно регулярно и берут как посылки, так и попутчиков. Часть объявлений приходит из телеграм-чатов границы: их размещают те, кто уже стоит на переходе или только что проехал его. Дальше Тересполя машины обычно идут на Бялу-Подляску и Варшаву — около двухсот километров.',
    snippet: 'Кто едет Брест — Тересполь сегодня: живые заявки водителей на границе — даты выезда и связь напрямую. Передать посылку или уехать попутно, без посредников.',
    faq: ['Кто едет Брест — Тересполь сегодня?', 'Смотрите заявки на этой странице: водители этого направления публикуют объявления в день поездки, часто прямо с границы — утренние и вечерние рейсы бывают почти ежедневно. Нет подходящего? Разместите просьбу: местные водители разбирают их быстро.'],
  },
  'terespol-brest': {
    heading: 'Тересполь — Брест: обратно через границу',
    text: 'Обратная сторона главного пограничного рейса: из Тересполя в Брест едут после смены, за покупками и к родным — и берут посылки и попутчиков. Заявки появляются в день поездки, утром и вечером; часть объявлений приходит из телеграм-чатов границы: их размещают те, кто только что прошёл переход или стоит в очереди. Из Бреста дальше везут по всей Беларуси — в Минск, Гродно, Кобрин и другие города.',
    snippet: 'Кто едет Тересполь — Брест сегодня: живые заявки водителей на границе — даты выезда и связь напрямую. Передать посылку или уехать попутно, без посредников.',
    faq: ['Как найти машину Тересполь — Брест сегодня?', 'Заявки на этой странице обновляются в течение дня: водители пишут «еду сейчас» или указывают время выезда. Напишите напрямую в Telegram — договоритесь и о поездке, и о передаче посылки.'],
  },
  'varshava-brest': {
    heading: 'Варшава — Брест: главный коридор между Беларусью и Польшей',
    text: 'Одно из самых ходовых зарубежных направлений доски: белорусы, живущие и работающие в Польше, передают домой документы, лекарства, вещи и гостинцы. Дорога пересекает границу Беларусь — Польша: закладывайте запас времени на формальности, а содержимое упаковывайте так, чтобы его можно было показать на таможне. Многие водители едут с промежуточными точками — Тересполь, Бяла-Подляска — и берут посылки попутно на каждом отрезке.',
    snippet: 'Варшава — Брест: передать посылку через границу с попутным водителем — живые заявки, даты выезда и связь напрямую, без посредников и комиссий.',
    faq: ['Как передать посылку Варшава — Брест через границу?', 'Водитель везёт посылку как личный багаж: на границе содержимое могут попросить показать, поэтому упаковка должна открываться. Запрещённое — оружие, наркотики, лекарства без рецепта, чужие документы и карты — передавать нельзя: такие заявки снимаются с доски.'],
  },
  'brest-varshava': {
    heading: 'Брест — Варшава: главный коридор между Беларусью и Польшей',
    text: 'Из Бреста в Варшаву везут документы, лекарства, передачи от родных и вещи для тех, кто живёт и работает в Польше: это самое ходовое зарубежное направление доски. Рейсы идут через границу Беларусь — Польша — закладывайте запас времени на формальности, содержимое упаковывайте так, чтобы его можно было показать на таможне. Многие водители берут посылки с промежуточных точек — Тересполь, Бяла-Подляска — и довозят до Варшавы и дальше.',
    snippet: 'Брест — Варшава: передать посылку через границу с попутным водителем — живые заявки, даты выезда и связь напрямую, без посредников и комиссий.',
    faq: ['Сколько стоит передать посылку Брест — Варшава?', 'Цена договорная: в заявках её указывают редко — спрашивайте у водителя в переписке. Ориентир простой: попутная передача дешевле курьерской службы, потому что машина уже едет этим путём. Деньги — при получении посылки, а предоплата «за бронь места» на доске считается признаком мошенничества.'],
  },
};

/**
 * Заметки для страниц городов. Львов: 64 показа на позиции 67 и 0 кликов
 * (GSC), запросы украинские — «попутники львів володимир/рогатин/пісочна/
 * мостиска» (позиции 50–85): страница была только по-русски и без городов
 * области. Украинский блок с направлениями области и переходами к Польше
 * закрывает эти запросы; факты географические, придуманных заявок нет.
 */
interface CityNote { heading: string; text: string; faq?: [string, string] }

const CITY_NOTES: Record<string, CityNote> = {
  'Львов': {
    heading: 'Львів — передати посилку попутнім транспортом',
    text: 'Попутки зі Львова та до Львова: передати посилку, документи чи ліки з попутним водієм — без кур’єрських служб і комісій, домовленість напряму. Найчастіше їдуть у бік польського кордону — через пункти пропуску Рава-Руська — Хребенне, Краковець — Корчева, Шегині — Медика та Устилуг — Зосин біля Володимира, — а також по області й усій Україні: Володимир, Дрогобич, Стрий, Самбір, Червоноград, Сокаль, Броди, Золочів, Жовква, Трускавець, Мостиска, Городок та менші населені пункти на кшталт Пісочної чи Рогатина. Заявки з’являються хвилями — розмістіть свою, і її побачать на дошці та в боті того ж дня.',
    faq: ['Чи є попутки зі Львова — Володимир, Дрогобич, Стрий?', 'Заявки цими напрямками з’являються хвилями: сьогодні пусто, а перед вихідними — кілька рейсів. Розмістіть свою просьбу: її побачать на дошці та в телеграм-боті, часто відгукуються того ж дня.'],
  },
};

/* ------------------------------------------------------------------ */
/* Разметка                                                            */
/* ------------------------------------------------------------------ */

/** Строка объявления на SEO-странице — та же разметка, что на доске (src/ssr.ts). */
function listingCard(l: Listing, chatLinks: Record<string, string>): string {
  return renderRowHtml(l, { chatLinks, openLink: true });
}

/* ------------------------------------------------------------------ */
/* Оболочка SEO-страницы                                               */
/* ------------------------------------------------------------------ */

/** Данные для шапки SEO-страниц: сколько объявлений на доске и есть ли бот.
 *  На главной это заполняет скрипт (там есть app.js), а каталоги рендерятся
 *  воркером и живут в кэше CDN — считаем на сервере. */
export async function mastheadData(env: Env): Promise<{ boardTotal: number; botUsername: string | null }> {
  let boardTotal = 0;
  try {
    const counts = await getCounts(env, {});
    boardTotal = counts.offer + counts.request;
  } catch {
    // база недоступна — шапка без цифры лучше, чем страница без шапки
  }
  return { boardTotal, botUsername: env.BOT_USERNAME || null };
}

/** Общая оболочка SEO-страниц (маршруты, города, каталоги, итоги). */
export function seoPageShell(opts: {
  title: string;
  description: string;
  canonical: string;
  origin: string;
  body: string;
  jsonLd?: Array<unknown | null | undefined>;
  image?: string;
  imageAlt?: string;
  robots?: string;
  /** «на доске N объявлений» и вкладка «Бот» в шапке — как на главной */
  boardTotal?: number;
  botUsername?: string | null;
  /** HTML боковых рекламных слотов (adSlotsHtml в src/ads.ts). Пусто — блоков
   *  нет, и обещание «без рекламных cookies» в плашке остаётся в силе. */
  adsHtml?: string;
}): string {
  // слоты включены — значит, в плашке про cookies нужна честная фраза про сеть
  const ads = opts.adsHtml ?? '';
  return `<!DOCTYPE html>
<html lang="ru">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="theme-color" content="#f2eee5" />
  <!-- Яндекс.Метрика — в самом начале head (требование Яндекса: успеть
       отправить просмотр, даже если страницу сразу закрыли). src/metrika.ts -->
  ${METRIKA_SNIPPET}
  <title>${escapeHtml(opts.title)}</title>
  <meta name="description" content="${escapeHtml(opts.description)}" />
  ${headMeta({
    title: opts.title,
    description: opts.description,
    canonical: opts.canonical,
    origin: opts.origin,
    robots: opts.robots,
    image: opts.image,
    imageAlt: opts.imageAlt,
  })}
  ${jsonLdAll(opts.jsonLd ?? [])}
  <!-- реальный фавикон: поисковики не читают data-URI, в выдаче был глобус.
       ?v= меняется с каждым релизом: поисковик видит «новую» иконку и
       не держит в кэше старую (или закэшированный 404 времён data-URI) -->
  <link rel="icon" href="/favicon.ico?v=${SITE_VERSION}" sizes="16x16 32x32 48x48" />
  <link rel="icon" href="/favicon.svg?v=${SITE_VERSION}" type="image/svg+xml" />
  <link rel="apple-touch-icon" href="/apple-touch-icon.png?v=${SITE_VERSION}" />
  <link rel="stylesheet" href="/styles.css" />
</head>
<body>
  <header class="masthead">
    <div class="wrap masthead-grid">
      <a class="wordmark" href="/">попутка<span class="wordmark-dot">.</span></a>
      ${opts.boardTotal != null
        ? `<p class="masthead-meta"><span>на доске <b>${opts.boardTotal} ${plural(opts.boardTotal, 'объявление', 'объявления', 'объявлений')}</b></span></p>`
        : ''}
    </div>
    <nav class="topnav wrap">
      <a href="/">Доска</a>
      <a href="/how">Как это работает</a>
      <a href="/routes">Маршруты</a>
      <a href="/gorod">Города</a>
      <a href="/itogi">Итоги</a>
      <a href="/peredat">Что передают</a>
      <a href="/blog">Полезное</a>
      <a href="https://t.me/parcel_info" target="_blank" rel="noopener">Канал</a>
      ${opts.botUsername ? '<a href="/bot">Бот</a>' : ''}
      <a href="/new" class="btn btn-ink nav-cta">+ разместить</a>
    </nav>
  </header>
  <main class="wrap narrow section-page seo-page">
${opts.body}
  </main>
  <footer class="colophon-foot wrap">
    <div class="foot-row">
      <span class="wordmark small">${SITE_NAME}</span>
      <p class="foot-note">Личная доска без посредников: люди договариваются между собой напрямую.</p>
      <nav class="foot-links">
        <a href="/terms">условия</a>
        <a href="/privacy">приватность</a>
        <a href="/itogi">итоги месяца</a>
      </nav>
    </div>
    <nav class="foot-routes" aria-label="Популярные маршруты">
      <b>Популярные маршруты:</b>
      ${footRoutes(9).map((r) => `<a href="/r/${r.slug}">${escapeHtml(r.from)} → ${escapeHtml(r.to)}</a>`).join('\n      ')}
      <a href="/routes">все маршруты →</a>
    </nav>
    <nav class="foot-routes" aria-label="Города и итоги">
      <b>Города:</b>
      ${FOOT_CITIES.map((c) => `<a href="/gorod/${citySlug(c)}">${escapeHtml(c)}</a>`).join('\n      ')}
      <a href="/gorod">все города →</a>
    </nav>
    <nav class="foot-more" aria-label="Итоги и телеграм">
      <b>Куда смотреть дальше:</b>
      <a href="/itogi">итоги месяца →</a>
      <a href="https://t.me/parcel_info" target="_blank" rel="noopener">telegram-канал →</a>
      <a href="/telegram">попутки в телеграм →</a>
    </nav>
    <nav class="foot-routes" aria-label="Что передают">
      <b>Что передают:</b>
      ${FOOT_CARRY.map((s) => `<a href="/peredat/${s.slug}">${escapeHtml(s.label)}</a>`).join('\n      ')}
      <a href="/peredat">все темы →</a>
    </nav>
    <p class="foot-meta">нашли фейк — жалоба из карточки объявления</p>
  </footer>
  <div id="cookie-note" class="cookie-note" hidden>
    <span>Для статистики посещений сайт использует Яндекс.Метрику (cookies, запись сессий)${ads ? AD_COOKIE_SENTENCE : ''}; localStorage нужен только для работы доски.</span>
    <button type="button" id="cookie-ok">понятно</button>
  </div>
  <script>
    document.addEventListener('click', function (event) {
      try {
        var link = event.target.closest('a[data-contact], a.subscribe-link');
        if (!link || document.cookie.indexOf('poputka_own=1') !== -1 || typeof window.ym !== 'function') return;
        if (link.classList.contains('subscribe-link')) {
          window.ym(${METRIKA_ID}, 'reachGoal', 'watch_start');
          return;
        }
        window.ym(${METRIKA_ID}, 'reachGoal', 'contact_open');
        window.ym(${METRIKA_ID}, 'reachGoal', link.dataset.contact === 'driver' ? 'driver_contact' : 'sender_contact');
      } catch (_) {}
    }, true);
    // маячок статистики: «браузер живой» — тот же сигнал, что app.js отправляет
    // с доски. У SEO-страниц своего app.js нет, поэтому шлём прямо отсюда.
    // ?s= — сигналы браузера (webdriver, экран, языки, часовой пояс, платформа):
    // сервер отличает живых людей от headless-автоматики, которая JS исполняет.
    try {
      var __sig = JSON.stringify({
        wd: navigator.webdriver ? 1 : 0,
        tz: (window.Intl && Intl.DateTimeFormat().resolvedOptions().timeZone) || '',
        tzo: new Date().getTimezoneOffset(),
        w: screen.width || 0,
        h: screen.height || 0,
        dpr: window.devicePixelRatio || 0,
        lang: (navigator.languages && navigator.languages[0]) || navigator.language || '',
        langs: navigator.languages ? navigator.languages.length : 0,
        cores: navigator.hardwareConcurrency || 0,
        touch: navigator.maxTouchPoints || 0,
        plat: navigator.platform || ''
      });
      fetch('/api/visit-confirm?s=' + encodeURIComponent(__sig), { keepalive: true }).catch(function () {});
    } catch (e) {
      try { fetch('/api/visit-confirm', { keepalive: true }).catch(function () {}); } catch (e2) { /* не важно */ }
    }
    // сверка с Яндекс.Метрикой (то же, что reportMetrikaLoad в public/app.js):
    // наш маячок блокировщики не режут, а счётчик Метрики грузится с чужого
    // домена mc.yandex.ru — по доле загрузок видно, какую часть аудитории
    // независимый счётчик не видит и кто эти посетители (страны, устройства,
    // дата-центры — в /mediakit). Не измерить лучше, чем соврать: при пустой
    // или переполненной ленте ресурсов (лимит 250 записей) ничего не шлём.
    var __ymSent = false;
    function __ymProbe(final) {
      if (__ymSent) return;
      var res;
      try { res = performance.getEntriesByType('resource'); } catch (e3) { return; }
      if (!res) return;
      var loaded = false;
      for (var i = 0; i < res.length; i++) {
        var e = res[i];
        // проверка подстрокой, не регуляркой: этот скрипт живёт внутри
        // шаблонной строки страницы, и \/ в ней превращается в // — комментарий
        if (e.name.indexOf('//mc.yandex.') !== -1
          && (e.responseEnd > 0 || e.transferSize > 0 || e.duration > 0)) { loaded = true; break; }
      }
      if (!loaded && (!final || res.length === 0 || res.length >= 250)) return;
      __ymSent = true;
      try { fetch('/api/visit-confirm?ym=' + (loaded ? 1 : 0), { keepalive: true }).catch(function () {}); } catch (e4) { /* не важно */ }
    }
    setTimeout(function () { __ymProbe(false); }, 3000);
    setTimeout(function () { __ymProbe(true); }, 12000);
    try {
      if (!localStorage.getItem('poputka_cookie_ok')) {
        var cookieNote = document.getElementById('cookie-note');
        cookieNote.hidden = false;
        document.getElementById('cookie-ok').onclick = function () {
          localStorage.setItem('poputka_cookie_ok', '1');
          cookieNote.hidden = true;
        };
      }
    } catch (e) { /* приватный режим — просто не показываем плашку */ }
  </script>
${ads}
</body>
</html>`;
}

export function crumbs(origin: string, trail: Crumb[]): string {
  return `<nav class="crumbs" aria-label="Хлебные крошки">${trail
    .map((c) => (c.path ? `<a href="${escapeHtml(c.path)}">${escapeHtml(c.name)}</a>` : `<span>${escapeHtml(c.name)}</span>`))
    .join(' <span class="crumb-sep">›</span> ')}</nav>`;
}

/* ------------------------------------------------------------------ */
/* Индекс маршрутов и городов: витрина + живые данные из базы          */
/* ------------------------------------------------------------------ */

interface RouteEntry extends SeoRoute {
  /** живая статистика пары (для динамических маршрутов и подписей) */
  pair?: RoutePair;
  curated: boolean;
  priority?: number;
}

interface RouteIndex {
  bySlug: Map<string, RouteEntry>;
  /** «Варшава|Минск» → slug (строго один слаг на пару) */
  byPair: Map<string, string>;
  /** транслитный слаг → витринный (301, чтобы не плодить дубли) */
  aliasBySlug: Map<string, string>;
  cityBySlug: Map<string, { city: string; stat?: CityStat; also?: string[] }>;
  pairs: RoutePair[];
  cities: CityStat[];
  at: number;
}

const INDEX_TTL = 10 * 60 * 1000; // 10 минут: страницы живые, но не дёргаем D1 на каждый запрос
let indexCache: RouteIndex | null = null;

const pairKey = (from: string, to: string) => `${from.toLowerCase()}|${to.toLowerCase()}`;

/** Сбросить кэш индекса (тесты и принудительное обновление). */
export function clearRouteIndexCache(): void {
  indexCache = null;
}

/** Статистика города по двум написаниям одного слага: суммы и свежая дата. */
function mergeCityStat(a: CityStat, b: CityStat): CityStat {
  return { city: a.city, count: a.count + b.count, active: a.active + b.active,
    lastmod: a.lastmod > b.lastmod ? a.lastmod : b.lastmod };
}

/**
 * Заявки города по всем написаниям его имени, порядок как на доске
 * (закреплённые сверху, затем свежие). Нужно там, где одно имя страницы
 * покрывает несколько написаний города в заявках.
 */
async function cityListings(env: Env, spellings: string[], field: 'from' | 'to', perPage: number): Promise<Listing[]> {
  const pages = await Promise.all(spellings.map((city) => listListings(env, { [field]: city, perPage })));
  const now = new Date().toISOString();
  const seen = new Set<string>();
  const pinned = (l: Listing) => (l.pinnedUntil && l.pinnedUntil > now ? 0 : 1);
  const stamp = (l: Listing) => l.publishedAt || l.createdAt || '';
  return pages.flatMap((p) => p.items)
    .filter((l) => !seen.has(l.id) && seen.add(l.id))
    .sort((a, b) => pinned(a) - pinned(b) || stamp(b).localeCompare(stamp(a)))
    .slice(0, perPage);
}

// Один снимок на узел Cloudflare для всех холодных стартов. Только открытые
// агрегаты, без контактных данных. Возраст считаем с момента чтения D1.
async function routeStats(env:Env,force:boolean) {
  type Stats={pairs:RoutePair[];cities:CityStat[];at:number};
  const cache=typeof caches==='undefined'?null:(caches as unknown as {default:Cache}).default;
  const key=cache && env.SITE_URL?.startsWith('https://')
    ? new Request(new URL('/__cache/route-stats-v1',env.SITE_URL)) : null;
  if (key && !force) {
    try {
      const cached=await cache!.match(key);
      const data=await cached?.json<Stats>();
      if (data && Array.isArray(data.pairs) && Array.isArray(data.cities) &&
          Date.now()-data.at<INDEX_TTL) return data;
    } catch { /* читаем из базы */ }
  }
  const [pairs,cities]=await Promise.all([listRoutePairs(env,1000),listCityStats(env,1000)]);
  const data={pairs,cities,at:Date.now()};
  if(key && pairs.length) {
    try {
      await cache!.put(key,Response.json(data,{headers:{'Cache-Control':'public, max-age=600'}}));
    } catch { /* кэш необязателен */ }
  }
  return data;
}

async function routeIndex(env: Env, force = false): Promise<RouteIndex> {
  if (!force && indexCache && Date.now() - indexCache.at < INDEX_TTL) return indexCache;

  const bySlug = new Map<string, RouteEntry>();
  const byPair = new Map<string, string>();
  const aliasBySlug = new Map<string, string>();
  const aliasCandidates: Array<[string, string]> = [];

  // 1) витрина: адреса уже в индексе, их слаги не меняем
  for (const r of SEO_ROUTES) {
    bySlug.set(r.slug, { ...r, curated: true });
    byPair.set(pairKey(r.from, r.to), r.slug);
    // «Варшава → Кёльн» транслитом дало бы varshava-keln: такой адрес
    // редиректим на витринный, а не отдаём 404 и не делаем вторую страницу
    const auto = routeSlug(r.from, r.to);
    if (auto && auto !== r.slug) aliasBySlug.set(auto, r.slug);
    for (const alt of routeAltSlugs(r.from, r.to)) aliasCandidates.push([alt, r.slug]);
  }

  // 2) живые пары из базы — только те, которых нет в витрине
  let pairs: RoutePair[] = [];
  let cities: CityStat[] = [];
  let at=Date.now();
  try {
    // покрытие /r/* и /gorod/* (рычаг роста №3): берём максимум, что даёт база
    // — 1000 пар и 1000 городов; страницы живые, кэш индекса держит 10 минут
    ({pairs,cities,at}=await routeStats(env,force));
  } catch (e) {
    console.error('route index: база недоступна', e);
  }
  for (const p of pairs) {
    const key = pairKey(p.fromCity, p.toCity);
    const existing = byPair.get(key);
    if (existing) {
      const entry = bySlug.get(existing);
      if (entry) entry.pair = p; // витринный маршрут — та же пара, страница одна
      continue;
    }
    const slug = routeSlug(p.fromCity, p.toCity);
    if (!slug || bySlug.has(slug)) continue;
    bySlug.set(slug, { from: p.fromCity, to: p.toCity, slug, curated: false, pair: p });
    byPair.set(key, slug);
  }

  // 3) города: известные нам (витрина подвала) + те, что встречаются в заявках.
  //    Разные написания одного города дают один слаг: «Гуанчжоу» и «Гуаньчжоу»
  //    — это guanchzhou в обоих случаях (мягкий знак транслит пропускает).
  //    Раньше побеждало то написание, которое шло в списке последним, то есть
  //    самое редкое: страница города показывала 2 заявки вместо 30 и выглядела
  //    тонкой, а направления и «другие города» дублировали её же под вторым
  //    именем. Теперь имя одно на слаг — известное из витрины, иначе самое
  //    частое (cities отсортированы по числу заявок), а остальные написания
  //    хранятся в also: страница собирает заявки и направления по всем ним.
  const cityBySlug = new Map<string, { city: string; stat?: CityStat; also?: string[] }>();
  for (const city of Object.keys(CITY_COUNTRY)) {
    const slug = citySlug(city);
    if (slug && !cityBySlug.has(slug)) cityBySlug.set(slug, { city });
  }
  for (const stat of cities) {
    const slug = citySlug(stat.city);
    if (!slug) continue;
    const known = cityBySlug.get(slug);
    if (!known) {
      cityBySlug.set(slug, { city: stat.city, stat });
      continue;
    }
    if (known.city !== stat.city) (known.also ??= []).push(stat.city);
    // статистика слага — по всем написаниям: иначе счётчик на странице и
    // решение «пускать ли город в sitemap» считались бы по редкому варианту
    known.stat = known.stat ? mergeCityStat(known.stat, stat) : stat;
  }

  // 4) местные написания маршрутов: «kyiv-lviv» → «kiev-lvov». Проверяем
  //    после шага 2, чтобы не увести адрес, который уже занят живой страницей
  for (const [alt, canonicalSlug] of aliasCandidates) {
    if (!bySlug.has(alt) && !aliasBySlug.has(alt)) aliasBySlug.set(alt, canonicalSlug);
  }

  // Ограничиваем влияние поисковых данных: актуальные предложения важнее показов.
  const boost = new Set(env.KV?.get ? await env.KV.get<string[]>('growth:boost','json').catch(() => null) : []);
  for (const entry of bySlug.values()) {
    const p = entry.pair;
    if (!p?.active) continue;
    const fresh = p.recent;
    entry.priority = p.active + Math.min(10, fresh?.week ?? 0) +
      Math.min(10, (fresh?.today ?? 0) + (fresh?.tomorrow ?? 0)) + (boost.has(entry.slug) ? 5 : 0);
  }
  indexCache = { bySlug, byPair, aliasBySlug, cityBySlug, pairs, cities, at };
  return indexCache;
}

export async function growthRoutes(env: Env) {
  const idx = await routeIndex(env);
  const routes = [...idx.bySlug.values()];
  const ranked = routes.filter(r => r.pair?.active)
    .sort((a,b) => (b.priority ?? 0) - (a.priority ?? 0) || a.slug.localeCompare(b.slug));
  const names = new Map<string,string>();
  const duplicates: string[] = [];
  for (const city of idx.cities) {
    const key = cityAliasSlug(citySlug(city.city)) ?? citySlug(city.city);
    const prev = names.get(key);
    if (prev && prev !== city.city) duplicates.push(prev + ' / ' + city.city);
    names.set(key,city.city);
  }
  for (const p of idx.pairs) {
    if (!idx.byPair.has(pairKey(p.fromCity,p.toCity))) duplicates.push(p.fromCity+' → '+p.toCity);
  }
  // каталоги стран (/country/*) — тоже страницы индекса, их проверяем вместе
  // с маршрутами
  const countries = countryPages(idx).map((page) => page.slug);
  return { ranked, duplicates, empty: routes.filter(r => !r.pair?.active).map(r => r.slug), countries };
}

/** Маршрут по слагу: витрина или живая пара из базы. */
export async function resolveRoute(env: Env, slug: string): Promise<RouteEntry | null> {
  const idx = await routeIndex(env);
  return idx.bySlug.get(slug) ?? null;
}

/**
 * Транслитный слаг, который на самом деле ведёт на витринную страницу:
 * /r/varshava-keln → /r/varshava-koln. Нужно для честного 301.
 */
export async function resolveRouteAlias(env: Env, slug: string): Promise<string | null> {
  const idx = await routeIndex(env);
  return idx.aliasBySlug.get(slug) ?? null;
}

/** Город по слагу. */
export async function resolveCity(env: Env, slug: string): Promise<{ city: string; stat?: CityStat; also?: string[] } | null> {
  const idx = await routeIndex(env);
  return idx.cityBySlug.get(slug) ?? null;
}

/** Есть ли страница у этой пары городов — для ссылок и хлебных крошек. */
export async function routePathFor(env: Env, from: string, to: string): Promise<string | null> {
  const idx = await routeIndex(env);
  const slug = idx.byPair.get(pairKey(from, to));
  return slug ? `/r/${slug}` : null;
}

export function cityPathFor(city: string): string {
  const slug = citySlug(city);
  return slug ? `/gorod/${slug}` : '/gorod';
}

/** Синхронный вариант для витрины (используется там, где базы под рукой нет). */
export function curatedRoutePath(from: string, to: string): string | null {
  const r = SEO_ROUTES.find((x) => x.from === from && x.to === to);
  return r ? `/r/${r.slug}` : null;
}

/* ------------------------------------------------------------------ */
/* Текст страниц городов                                               */
/* ------------------------------------------------------------------ */

function cityIntro(city: string, country: string | null, active: number, seed: string): string {
  const c = escapeHtml(city);
  const cGen = escapeHtml(genitiveCity(city));
  const cAcc = escapeHtml(accusativeCity(city));
  const cFrom = escapeHtml(fromCity(city));
  const where = country ? ` ${inCountry(country)}` : '';
  const live = active > 0
    ? `Сейчас на доске ${active} ${plural(active, 'заявка', 'заявки', 'заявок')} с этим городом`
    : 'Сейчас заявок с этим городом нет — они появляются волнами, к выходным и перед праздниками';
  return pick([
    `${c}${where} — частая точка на доске попутных передач: отсюда везут посылки и документы и сюда же ищут, кто передаст. ${live}. Ниже — направления с числом заявок и сами объявления: кто едет, когда, сколько готов взять и как с ним связаться.`,
    `Передачи ${cFrom} и обратно: люди едут по своим делам и берут посылки попутно — документы, лекарства, вещи, продукты. ${live}. Доска только знакомит: о цене, месте и времени вы договариваетесь напрямую, без посредников и комиссий.`,
    `Здесь собрано всё, что происходит на доске вокруг города ${cGen}${where}: куда едут водители, откуда ждут передачи и какие направления самые живые. ${live}. Объявления обновляются сами — как только модератор пропускает новое.`,
  ], seed + 'city-intro');
}

function cityHowto(city: string, seed: string): Array<[string, string]> {
  const c = escapeHtml(city);
  const cGen = escapeHtml(genitiveCity(city));
  const cAcc = escapeHtml(accusativeCity(city));
  const cFrom = escapeHtml(fromCity(city));
  return pick([
    [
      ['Посмотрите направления', `Ниже — куда едут ${cFrom} и откуда везут сюда. Нажмите на направление, чтобы увидеть все заявки по нему: даты выезда, вес, цену и контакт.`],
      ['Или откройте доску с фильтром', `На доске можно вписать «${cAcc}» в поле «откуда» или «куда» и смотреть только свои направления — включая архив прошедших рейсов.`],
      ['Напишите человеку напрямую', 'Связь в Telegram или по телефону. Договоритесь о месте, времени и вознаграждении; деньги вперёд не отправляйте — добросовестному водителю это не нужно.'],
    ],
    [
      ['Разместите свою заявку', `Если подходящего рейса нет, опишите, что и когда нужно передать (${cFrom} или сюда) — это бесплатно, объявление появится после проверки модератором.`],
      ['Дождитесь отклика', 'Водители смотрят доску и список просьб каждый день: часто отвечают в тот же день.'],
      ['Договоритесь о деталях', 'Место встречи, вес, упаковка, цена — всё в личной переписке. Содержимое показывайте при встрече, а не «на слово».'],
    ],
  ], seed + 'city-howto');
}

function cityFaq(city: string, seed: string): Array<[string, string]> {
  const c = escapeHtml(city);
  const cGen = escapeHtml(genitiveCity(city));
  const cAcc = escapeHtml(accusativeCity(city));
  const cFrom = escapeHtml(fromCity(city));
  return pick([
    [
      ['Это бесплатно?', `Да. Разместить заявку или найти водителя ${cFrom} можно без оплаты: доска не берёт комиссию и не продаёт контакты. Деньги — только тому, кто везёт, и по договорённости.`],
      ['А если заявок сейчас нет?', `Направления живут волнами: больше всего заявок перед выходными и праздниками. Разместите просьбу — её увидят на доске и в боте, часто откликаются в тот же день.`],
    ],
    [
      ['Кто эти водители?', 'Обычные люди, которые едут по своим делам: работа, учёба, визиты к родным. Каждое объявление проходит ручную модерацию, контакт виден в заявке.'],
      ['Что нельзя передавать?', 'Оружие, наркотики, лекарства без рецепта, чужие документы и карты, животных без документов. Такие объявления снимаются без предупреждения — за перевозку запрещённого отвечают оба.'],
    ],
  ], seed + 'city-faq');
}

/* ------------------------------------------------------------------ */
/**
 * Блок «Сколько ехать»: километраж, время в пути и пункты пропуска.
 *
 * Нужен, потому что Google показывает страницы маршрутов по запросам
 * «варшава гродно расстояние», «милан москва расстояние», «как добраться до
 * забайкальска из москвы» и «кузницу» (пункт пропуска Кузница/Брузги), а
 * ответа на странице не было — показы есть, кликов нет. Числа приблизительные
 * и так подписаны; если город неизвестен (`src/geo.ts`), блока нет вовсе:
 * выдуманное расстояние хуже его отсутствия.
 */
export function tripBlock(from: string, to: string): string {
  const t = tripInfo(from, to);
  if (!t) return '';
  const f = escapeHtml(from);
  const to2 = escapeHtml(to);
  const borderLine = t.crossings.length > 0
    ? ` Направление пересекает границу ${escapeHtml(t.border ?? '')}; пункты пропуска на нём: ${
        t.crossings.map(([a, b]) => `${escapeHtml(a)} — ${escapeHtml(b)}`).join(', ')
      }. Какие из них открыты и сколько там очередь, меняется — уточняйте перед выездом.`
    : t.border
      ? ` Направление пересекает границу ${escapeHtml(t.border)} — заложите запас времени на формальности.`
      : '';
  return `
    <h2 class="rule-head">Сколько ехать ${f} → ${to2}</h2>
    <p>По трассе примерно ${t.km} км — около ${t.hoursText} ч за рулём без долгих остановок.${borderLine}</p>`;
}

/** Вопрос-ответ про дорогу: в блок «Частые вопросы» и в FAQPage-разметку. */
export function tripFaq(from: string, to: string): [string, string] | null {
  const t = tripInfo(from, to);
  if (!t) return null;
  const f = escapeHtml(from);
  const to2 = escapeHtml(to);
  const border = t.crossings.length > 0
    ? ` По пути граница ${escapeHtml(t.border ?? '')} — пункты пропуска: ${
        t.crossings.map(([a, b]) => `${escapeHtml(a)} — ${escapeHtml(b)}`).join(', ')
      }; какие из них работают, уточняйте перед выездом.`
    : t.border
      ? ` По пути граница ${escapeHtml(t.border)} — заложите запас времени.`
      : '';
  return [
    `Сколько ехать ${f} → ${to2}?`,
    `Примерно ${t.km} км по трассе, около ${t.hoursText} ч за рулём без долгих остановок.${border}`,
  ];
}

/* Страница маршрута /r/:slug                                          */
/* ------------------------------------------------------------------ */

/* Заголовок и описание под бюджет Google: в выдаче влезает ~570px (≈55–60
   символов) и ~155 символов описания. Старый шаблон маршрута — «Передать
   посылку Вроцлав → Минск с попуткой — заявки водителей | попутка.» — был
   71–73 символа и обрезался на полуслове («…с попуткой — заявки води…»):
   страница держала позицию 2,56 при 94 показах, а кликов было 4 (CTR 4,4%
   вместо 15–25% для такой позиции). Теперь заголовок выбирается из вариантов
   по длине и несёт число живых заявок — оно обновляется само и кликается
   лучше общих слов. */

/** Сколько символов заголовка Google показывает целиком. */
const TITLE_MAX = 60;
/** Сколько символов описания Google показывает целиком. */
const DESC_MAX = 160;

/** Заголовок страницы маршрута: самый длинный вариант, влезающий в бюджет. */
export function routeTitle(from: string, to: string, active: number): string {
  const pair = `${from} → ${to}`;
  const suffix = active > 0
    ? ` — ${active} ${plural(active, 'заявка', 'заявки', 'заявок')}`
    : ' с попуткой';
  const variants = [
    `Передать посылку ${pair}${suffix}`,
    `Посылка ${pair}${suffix}`,
    `Передать посылку ${pair}`,
    `Посылка ${pair}`,
    pair,
  ];
  const core = variants.find((v) => `${v} | ${SITE_NAME}`.length <= TITLE_MAX)
    ?? variants[variants.length - 1]!;
  return `${core} | ${SITE_NAME}`;
}

/** Что реально есть в заявках маршрута: без этого описание обещало бы то,
 *  чего в базе нет. Замер по настоящей выгрузке: на доске 951 заявка, цена
 *  заполнена у 27 (3%), вес — у 46 (5%), дата выезда — у 397 (42%). */
export interface RouteFacts {
  withDate: number;
  withPrice: number;
  withContact: number;
}

/** «даты выезда, цены и контакт водителя» — перечисление с русским «и». */
function joinDetails(parts: string[]): string {
  if (parts.length === 0) return 'кто едет по маршруту';
  if (parts.length === 1) return parts[0]!;
  return `${parts.slice(0, -1).join(', ')} и ${parts[parts.length - 1]}`;
}

/** Чем именно наполнены заявки: упоминаем только заполненные поля. */
function routeDetails(facts?: RouteFacts): string {
  // фактов нет — значит и обещать нечего: говорим про то, что есть всегда
  if (!facts) return 'кто едет и как с ним связаться';
  const parts: string[] = [];
  if (facts.withDate > 0) parts.push('даты выезда');
  if (facts.withPrice > 0) parts.push('цены');
  if (facts.withContact > 0) parts.push('контакт водителя');
  return joinDetails(parts);
}

/** Описание страницы маршрута: маршрут в первых словах, дальше конкретика. */
export function routeDescription(from: string, to: string, active: number, facts?: RouteFacts): string {
  const pair = `${from} → ${to}`;
  const base = active > 0
    ? `${active} ${plural(active, 'живая заявка', 'живые заявки', 'живых заявок')} ${pair}: ${routeDetails(facts)}.`
    : `Сейчас по маршруту ${pair} заявок нет — разместите просьбу: водители увидят её на доске и в боте, срок ответа зависит от водителей.`;
  const tail = ' Передать посылку попутно, напрямую — без посредников и комиссий.';
  let out = `${base}${tail}`;
  if (out.length > DESC_MAX) out = base; // хвост не влез — остаёмся на фактах
  if (out.length > DESC_MAX) out = `${out.slice(0, DESC_MAX - 1).trimEnd()}…`;
  return out;
}

/** Страница маршрута /r/:slug. null — маршрута нет (отдаём 404). */
export async function buildRoutePage(env: Env, slug: string, origin: string): Promise<string | null> {
  const r = await resolveRoute(env, slug);
  if (!r) return null;
  const seed = r.slug;

  const [{ items: main }, { items: back }, chatLinks] = await Promise.all([
    listListings(env, { from: r.from, to: r.to, perPage: 15 }),
    listListings(env, { from: r.to, to: r.from, perPage: 5 }),
    getChatLinks(env).catch(() => ({} as Record<string, string>)),
  ]);

  const idx = await routeIndex(env);
  const reverseRoute = idx.byPair.get(pairKey(r.to, r.from)) ?? null;
  const active = r.pair?.active ?? main.length;

  // «Смотрите также»: соседние направления из базы (а не только витрина)
  const neighbours = [...idx.bySlug.values()]
    .filter((x) => x.pair?.active && x.slug !== r.slug && (x.from === r.from || x.to === r.to || x.from === r.to || x.to === r.from))
    .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
    .slice(0, 10);

  // «Открыть на доске» — фильтрованный URL главной, он noindex (дубль
  // страницы маршрута). rel="nofollow" закрывает краулеру путь в noindex-
  // пустошь: Google держал 590 таких URL в отчёте «индексирование запрещено»
  // (GSC от 16.11), а крауловый бюджет нужен маршрутам и городам.
  const boardUrl = `/?from=${encodeURIComponent(r.from)}&to=${encodeURIComponent(r.to)}`;
  const recent = r.pair?.recent;
  const statsLine = [
    r.pair ? `${r.pair.active} ${plural(r.pair.active, 'заявка', 'заявки', 'заявок')} на доске` : null,
    reverseRoute && idx.bySlug.get(reverseRoute)?.pair?.active
      ? `в обратном направлении заявок: ${idx.bySlug.get(reverseRoute)?.pair?.active}` : null,
    r.pair?.lastmod ? `обновлено ${fmtDayShort(r.pair.lastmod)}` : null,
  ].filter(Boolean).join(' · ');

  // точечная заметка под интент запросов (GSC: показы есть, кликов нет)
  const note = ROUTE_NOTES[r.slug] ?? null;
  const noteBlock = note
    ? `\n    <h2 class="rule-head">${escapeHtml(note.heading)}</h2>\n    <p>${note.text}</p>\n`
    : '';

  const title = routeTitle(r.from, r.to, active);
  const description = active > 0 && note?.snippet && note.snippet.length <= DESC_MAX
    ? note.snippet
    : routeDescription(r.from, r.to, active, {
        withDate: main.filter((l) => l.departureDate).length,
        withPrice: main.filter((l) => l.price).length,
        withContact: main.filter((l) => l.telegram || l.phone).length,
      });

  const listingsHtml = main.length > 0
    ? main.map((l) => listingCard(l, chatLinks)).join('\n')
    : `<p class="empty-note">По этому маршруту сейчас нет активных заявок. Разместите просьбу — водители увидят её на доске и в боте.</p>`;

  const backHtml = back.length > 0
    ? `\n<h2 class="rule-head">Обратные рейсы ${escapeHtml(r.to)} → ${escapeHtml(r.from)}</h2>\n<div class="rows">${back.map((l) => listingCard(l, chatLinks)).join('\n')}</div>`
    : '';

  const relatedHtml = neighbours.length > 0
    ? `<h2 class="rule-head">Смотрите также</h2><p class="related">${neighbours.map((x) =>
        `<a href="/r/${x.slug}">${escapeHtml(x.from)} → ${escapeHtml(x.to)}</a>`).join('')}${
          reverseRoute && !neighbours.some((x) => x.slug === reverseRoute)
            ? `<a href="/r/${reverseRoute}">${escapeHtml(r.to)} → ${escapeHtml(r.from)}</a>`
            : ''
        }</p>`
    : '';

  const steps = howtoText(r, seed).map(([h, t]) => `<li><b>${escapeHtml(h)}</b>: ${t}</li>`).join('\n');
  // вопрос про дорогу добавляем всегда, когда знаем километраж: он же уходит
  // в FAQPage-разметку — запросы «сколько ехать/расстояние» наши;
  // вопрос точечной заметки — последним (тоже в FAQPage)
  const tripQa = tripFaq(r.from, r.to);
  const faq = [...faqText(r, seed), ...(tripQa ? [tripQa] : []), ...(note?.faq ? [note.faq] : [])];
  const faqHtml = faq.map(([q, a]) =>
    `<details class="qa"><summary>${escapeHtml(q)}</summary><p>${a}</p></details>`).join('\n');

  const trail: Crumb[] = [
    { name: 'Доска', path: '/' },
    { name: 'Маршруты', path: '/routes' },
    { name: r.from, path: cityPathFor(r.from) },
    { name: `${r.from} → ${r.to}` },
  ];

  const subscription = watchPair(`${r.from} → ${r.to}`);
  const canSubscribe = subscription?.[0] === r.from && subscription[1] === r.to;
  const countryFrom = CITY_COUNTRY[r.from]?.name ?? null;
  const countryTo = CITY_COUNTRY[r.to]?.name ?? null;

  const body = `    ${crumbs(origin, trail)}
    <p class="doc-date">${r.curated ? 'популярный маршрут' : 'живой маршрут'}</p>
    <h1 class="page-title">Передать посылку ${escapeHtml(r.from)} <span class="r-arrow">→</span> ${escapeHtml(r.to)}</h1>
    <p class="route-cities">${countryFrom ?? ''}${countryTo && countryFrom !== countryTo ? ' ↔ ' + countryTo : ''}${statsLine ? ' · ' + statsLine : ''}</p>

    <p class="lead">${main.length ? introText(r, seed) : 'Сейчас прямых заявок нет. Можно оставить просьбу или проверить обратное и соседние направления.'}</p>
    ${recent ? `<section class="route-facts">
      <h2 class="rule-head">Прямые рейсы и заявки</h2>
      <p>Предложений водителей с выездом сегодня — <strong>${recent.today}</strong>, завтра — <strong>${recent.tomorrow}</strong>. Даты по Минску.</p>
      <p>Публикаций за последние 7 дней — ${recent.week} объявлений, за 30 дней — ${recent.month}. Учитываем только объявления с указанными городами отправления и назначения.${recent.partial ? ' История за 30 дней пока неполная.' : ''}</p>
    </section>` : ''}
    ${main.length ? `<p>Среди показанных объявлений по направлению ${escapeHtml(r.from)} → ${escapeHtml(r.to)} предложений водителей — ${main.filter(l => l.type === 'offer').length}, просьб передать — ${main.filter(l => l.type === 'request').length}.</p>` : ''}
    <p><a href="${boardUrl}&amp;type=offer&amp;ride=1" rel="nofollow">Искать водителя и получать новые предложения сразу</a></p>
    ${canSubscribe && env.BOT_USERNAME ? `<p><a class="subscribe-link" href="https://t.me/${escapeHtml(env.BOT_USERNAME)}?start=watch" target="_blank" rel="noopener">Получать новые заявки в Telegram по понедельникам</a>. Отправьте боту команду <code>/watch ${escapeHtml(r.from)} ${escapeHtml(r.to)}</code>.</p>` : ''}

    <div class="cta-row">
      <a class="btn btn-ink btn-lg" href="/new">Разместить объявление</a>
      <a class="btn btn-line btn-lg" href="${boardUrl}" rel="nofollow">Открыть на доске</a>
      <a class="btn btn-line btn-lg" href="${cityPathFor(r.from)}">${escapeHtml(r.from)}: все направления</a>
    </div>

    <h2 class="rule-head">Заявки по маршруту сейчас</h2>
    <div class="rows">${listingsHtml}</div>${backHtml}

    <h2 class="rule-head">Как передать посылку ${escapeHtml(r.from)} → ${escapeHtml(r.to)}</h2>
    <ol class="steps">${steps}</ol>

${tripBlock(r.from, r.to)}
${noteBlock}
    <h2 class="rule-head">Что обычно передают</h2>
    <p>${whatText(r, seed)}</p>

    <h2 class="rule-head">Сколько это стоит</h2>
    <p>${priceText(r, seed)}${active > 0 ? ` На этой странице ${active} ${plural(active, 'живая заявка', 'живые заявки', 'живых заявок')} — цены в них настоящие, их пишут сами водители.` : ''}</p>

    <h2 class="rule-head">Безопасность</h2>
    <p>${safetyText(seed)}</p>

    <h2 class="rule-head">Частые вопросы</h2>
    ${faqHtml}

    ${relatedHtml}

    ${posts.filter(p=>p.route===r.slug ||
      (p.slug==='posylka' && main.some(l=>l.type==='request')) ||
      (p.slug==='voditelyu' && main.some(l=>l.type==='offer'))).map(p=>`<p><a href="${p.path}">${escapeHtml(p.title)}</a></p>`).join('')}
    <p class="colophon">Не нашли рейс на нужную дату? Разместите просьбу — это бесплатно и занимает минуту: <a href="/new">форма на сайте</a> или бот в Telegram.</p>`;

  return seoPageShell({
    adsHtml: adSlotsHtml(env),
    ...(await mastheadData(env)),
    title,
    description,
    canonical: `${origin}/r/${r.slug}`,
    origin,
    body,
    image: `${origin}/og-route/${r.slug}.png`,
    imageAlt: `${r.from} → ${r.to}: передать посылку попутно`,
    jsonLd: [
      breadcrumbsLd(origin, trail),
      itemListLd(origin, `Заявки ${r.from} → ${r.to}`, main.map((l) => ({
        path: `/item/${encodeURIComponent(l.id)}`,
        name: `${l.fromCity} → ${l.toCity}${l.departureDate ? `, выезд ${fmtDayShort(l.departureDate)}` : ''}`,
      }))),
      faqPageLd(faq),
    ],
  });
}

/* ------------------------------------------------------------------ */
/* Страница города /gorod/:slug                                        */
/* ------------------------------------------------------------------ */

/** Страница города: направления, заявки из города и в город. null — города нет. */
export async function buildCityPage(env: Env, slug: string, origin: string): Promise<string | null> {
  const found = await resolveCity(env, slug);
  if (!found) return null;
  const { city, stat } = found;
  const also = found.also ?? [];
  // все написания города, которые попали на эту страницу
  const spellings = [city, ...also];
  const named = new Set(spellings);
  const idx = await routeIndex(env);
  const country = CITY_COUNTRY[city]?.name ?? null;

  const [outItems, inItems, chatLinks] = await Promise.all([
    cityListings(env, spellings, 'from', 12),
    cityListings(env, spellings, 'to', 12),
    getChatLinks(env).catch(() => ({} as Record<string, string>)),
  ]);

  const directionsOut = idx.pairs.filter((p) => named.has(p.fromCity)).slice(0, 12);
  const directionsIn = idx.pairs.filter((p) => named.has(p.toCity)).slice(0, 12);
  const otherCities = idx.cities
    // второе написание того же города — не «другой город»: ссылка вела бы на
    // эту же страницу
    .filter((c) => !named.has(c.city) && (country ? CITY_COUNTRY[c.city]?.name === country : true))
    .slice(0, 12);

  const active = stat?.active ?? outItems.length + inItems.length;
  // местные названия — для запросов на украинском/белорусском/польском;
  // к ним добавляем написания из заявок, которые ведут на эту же страницу
  const altNames = [cityAltNamesText(city), also.map(escapeHtml).join(', ')].filter(Boolean).join(', ');
  const gen = genitiveCity(city);
  const acc = accusativeCity(city);
  // «Попутки Гродно» — как этот город ищут («попутка гродно», «попутки гродно»):
  // точное вхождение в первых словах заголовка
  const title = `Попутки ${city}: передать посылку ${fromCity(city)} и в ${acc} | ${SITE_NAME}`;
  const description = `Попутки ${city}${country ? ` (${country})` : ''}: кто едет и что готов передать. Направления с числом заявок, живые объявления водителей и просьбы передать посылку — разместить объявление можно бесплатно и без регистрации.`;

  const dirBlock = (title2: string, dirs: RoutePair[], fromHere: boolean) => {
    if (dirs.length === 0) return '';
    const links = dirs.map((d) => {
      const s = idx.byPair.get(pairKey(d.fromCity, d.toCity));
      const label = fromHere ? `${escapeHtml(d.toCity)}` : `${escapeHtml(d.fromCity)}`;
      return s
        ? `<a href="/r/${s}">${label} <span class="mono">${d.active}</span></a>`
        : `<a href="/?from=${encodeURIComponent(d.fromCity)}&to=${encodeURIComponent(d.toCity)}" rel="nofollow">${label} <span class="mono">${d.active}</span></a>`;
    }).join('');
    return `\n<h2 class="rule-head">${escapeHtml(title2)}</h2>\n<p class="related">${links}</p>`;
  };

  const rowsBlock = (title2: string, items: Listing[]) => {
    if (items.length === 0) return '';
    return `\n<h2 class="rule-head">${escapeHtml(title2)}</h2>\n<div class="rows">${items.map((l) => listingCard(l, chatLinks)).join('\n')}</div>`;
  };

  const steps = cityHowto(city, slug).map(([h, t]) => `<li><b>${escapeHtml(h)}</b>: ${t}</li>`).join('\n');
  // точечная заметка города (для Львова — украинский блок под запросы
  // «попутники львів …» из GSC): раздел на странице и вопрос в FAQPage
  const note = CITY_NOTES[city] ?? null;
  const noteBlock = note
    ? `\n<h2 class="rule-head">${escapeHtml(note.heading)}</h2>\n<p>${note.text}</p>\n`
    : '';
  const faq = note?.faq ? [...cityFaq(city, slug), note.faq] : cityFaq(city, slug);
  const faqHtml = faq.map(([q, a]) => `<details class="qa"><summary>${escapeHtml(q)}</summary><p>${a}</p></details>`).join('\n');

  const trail: Crumb[] = [
    { name: 'Доска', path: '/' },
    { name: 'Города', path: '/gorod' },
    { name: city },
  ];

  const body = `    ${crumbs(origin, trail)}
    <p class="doc-date">город на доске</p>
    <h1 class="page-title">Попутки ${escapeHtml(city)}: передать посылку ${escapeHtml(fromCity(city))} и в ${escapeHtml(acc)}</h1>
    <p class="route-cities">${country ? escapeHtml(country) + ' · ' : ''}${active} ${plural(active, 'заявка', 'заявки', 'заявок')} сейчас${stat?.lastmod ? ' · обновлено ' + fmtDayShort(stat.lastmod) : ''}${altNames ? ` · другие названия: ${altNames}` : ''}</p>

    <p class="lead">${cityIntro(city, country, active, slug)}</p>

    <div class="cta-row">
      <a class="btn btn-ink btn-lg" href="/new">Разместить объявление</a>
      <a class="btn btn-line btn-lg" href="/?from=${encodeURIComponent(city)}" rel="nofollow">Куда едут ${escapeHtml(fromCity(city))}</a>
      <a class="btn btn-line btn-lg" href="/?to=${encodeURIComponent(city)}" rel="nofollow">Кто едет в ${escapeHtml(acc)}</a>
    </div>
${noteBlock}${dirBlock(`Куда едут ${fromCity(city)}`, directionsOut, true)}
${dirBlock(`Откуда везут в ${acc}`, directionsIn, false)}
${rowsBlock(`Заявки ${fromCity(city)} сейчас`, outItems)}
${rowsBlock(`Заявки в ${acc} сейчас`, inItems)}

    <h2 class="rule-head">Как договориться о передаче</h2>
    <ol class="steps">${steps}</ol>

    <h2 class="rule-head">Безопасность</h2>
    <p>${safetyText(slug)}</p>

    <h2 class="rule-head">Частые вопросы</h2>
    ${faqHtml}
${otherCities.length > 0 ? `\n    <h2 class="rule-head">Другие города${country ? ' (' + escapeHtml(country) + ')' : ''}</h2>\n    <p class="related">${otherCities.map((c) => `<a href="/gorod/${citySlug(c.city)}">${escapeHtml(c.city)} <span class="mono">${c.active}</span></a>`).join('')}</p>` : ''}

    <p class="colophon">Не нашли нужное направление? Откройте <a href="/">доску</a> и впишите города в поиск — заявки фильтруются по любому маршруту.</p>`;

  return seoPageShell({
    adsHtml: adSlotsHtml(env),
    ...(await mastheadData(env)),
    title,
    description,
    canonical: `${origin}/gorod/${slug}`,
    origin,
    body,
    image: `${origin}/og-route/${slug}.png`,
    imageAlt: `${city}: передачи и посылки попутно`,
    jsonLd: [
      breadcrumbsLd(origin, trail),
      itemListLd(origin, `Направления ${fromCity(city)}`, directionsOut.map((d) => ({
        path: `/r/${idx.byPair.get(pairKey(d.fromCity, d.toCity)) ?? ''}`,
        name: `${d.fromCity} → ${d.toCity}`,
      })).filter((x) => x.path !== '/r/')),
      faqPageLd(faq),
    ],
  });
}

/* ------------------------------------------------------------------ */
/* Каталоги                                                            */
/* ------------------------------------------------------------------ */

export async function buildDayPage(env: Env, origin: string, tomorrow: boolean) {
  const date = mskDayIso(Date.now() + (tomorrow ? 86400000 : 0));
  const when = tomorrow ? 'завтра' : 'сегодня';
  const path = tomorrow ? '/zavtra' : '/segodnya';
  const title = `Кто едет ${when}, ${fmtDayShort(date)} — попутные передачи`;
  const [{items,hasMore}, chats, masthead] = await Promise.all([
    listListings(env, {type:'offer', date, perPage: 30}),
    getChatLinks(env).catch(() => ({})), mastheadData(env),
  ]);
  const board = `/?type=offer&amp;date=${date}`;
  return seoPageShell({
    ...masthead, adsHtml: adSlotsHtml(env), origin, canonical: origin + path,
    title, description: `Водители с выездом ${when}, ${fmtDayShort(date)}. Выберите маршрут и договоритесь о передаче напрямую.`,
    jsonLd: items.length ? [itemListLd(origin,title,items.map(l => ({path:'/item/'+encodeURIComponent(l.id),name:l.fromCity+' → '+l.toCity})))] : [],
    body: `<p class="doc-date">Выезды · по минскому времени</p>
      <h1 class="page-title">${title}</h1>
      <div class="cta-row"><a class="btn btn-line" href="${tomorrow ? '/segodnya' : '/zavtra'}">${tomorrow ? 'Сегодня' : 'Завтра'}</a>
      <a class="btn btn-ink" href="${board}&amp;ride=1">Искать по городам и получать уведомления</a></div>
      <div class="rows">${items.length ? items.map(l => listingCard(l,chats)).join('') : '<p class="empty-note">Пока нет водителей с такой датой выезда. Выберите города и включите уведомления в Telegram.</p>'}</div>
      ${hasMore ? `<p><a href="${board}">Все предложения на ${fmtDayShort(date)}</a></p>` : ''}`,
  });
}


const corridors = [
  ['belarus-poland', 'Беларусь', 'Польша', 'из Беларуси в Польшу'],
  ['poland-belarus', 'Польша', 'Беларусь', 'из Польши в Беларусь'],
  ['belarus-lithuania', 'Беларусь', 'Литва', 'из Беларуси в Литву'],
  ['belarus-russia', 'Беларусь', 'Россия', 'из Беларуси в Россию'],
  ['poland-ukraine', 'Польша', 'Украина', 'из Польши в Украину'],
] as const;

// Не создаём копию единственного маршрута. Страны определяем только по словарю.
function countryPages(idx: RouteIndex) {
  return corridors.map(([slug, from, to, phrase]) => {
    const routes = [...idx.bySlug.values()]
      .filter(r => r.pair?.active && CITY_COUNTRY[r.from]?.name === from && CITY_COUNTRY[r.to]?.name === to)
      .sort((a, b) => b.pair!.active - a.pair!.active);
    return { slug, from, to, phrase, routes };
  }).filter(page => page.routes.length >= 2);
}

export async function buildCountryPage(env: Env, slug: string, origin: string): Promise<string | null> {
  const page = countryPages(await routeIndex(env)).find(p => p.slug === slug);
  if (!page) return null;
  const { from, to, phrase, routes } = page;
  const total = routes.reduce((sum, r) => sum + r.pair!.active, 0);
  const title = `Передать посылку ${phrase}`;
  const trail = [{ name: 'Доска', path: '/' }, { name: 'Маршруты', path: '/routes' }, { name: `${from} → ${to}` }];
  const links = routes.map(r => ({ path: `/r/${r.slug}`, name: `${r.from} → ${r.to}`, count: r.pair!.active }));
  const summary = `Активных объявлений — ${total}, направлений — ${routes.length}. Больше всего объявлений по маршруту ${links[0]!.name}.`;
  return seoPageShell({
    ...(await mastheadData(env)), adsHtml: adSlotsHtml(env), origin,
    canonical: `${origin}/country/${slug}`, title: `${title} | ${SITE_NAME}`,
    description: `${title} с попутчиком. ${summary}`,
    jsonLd: [breadcrumbsLd(origin, trail), itemListLd(origin, title, links)],
    body: `${crumbs(origin, trail)}
      <h1 class="page-title">${title}</h1>
      <p class="lead">${escapeHtml(summary)}</p>
      <p>В число объявлений входят предложения водителей и просьбы отправителей. Выберите города, чтобы посмотреть даты и связаться с автором.</p>
      <p class="related">${links.map(l => `<a href="${l.path}">${escapeHtml(l.name)} <span class="mono">${l.count}</span></a>`).join('')}</p>
      <p>Перед поездкой проверьте правила вывоза и ввоза содержимого посылки. Согласуйте с водителем место встречи, стоимость и способ передачи получателю.</p>
      <a class="btn btn-ink btn-lg" href="/new">Разместить объявление</a>`,
  });
}

/** Каталог всех маршрутов /routes: витрина + живые пары из базы. */
export async function buildRoutesIndexPage(env: Env, origin: string): Promise<string> {
  const idx = await routeIndex(env);

  const groups = new Map<string, RouteEntry[]>();
  for (const r of idx.bySlug.values()) {
    const cf = CITY_COUNTRY[r.from]?.name;
    const ct = CITY_COUNTRY[r.to]?.name;
    const key = cf && ct && cf !== ct ? `${cf} ↔ ${ct}` : cf && !ct ? `${cf} → другие страны` : 'Внутри страны и другие';
    const arr = groups.get(key) ?? [];
    arr.push(r);
    groups.set(key, arr);
  }

  const list = [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([group, routes]) =>
      `<h2 class="rule-head">${escapeHtml(group)}</h2>
<p class="related">${routes
        .sort((a, b) => (b.pair?.active ?? 0) - (a.pair?.active ?? 0))
        .map((r) => `<a href="/r/${r.slug}">${escapeHtml(r.from)} → ${escapeHtml(r.to)}${r.pair?.active ? ` <span class="mono">${r.pair.active}</span>` : ''}</a>`)
        .join('')}</p>`)
    .join('\n');

  const cityLinks = idx.cities.slice(0, 40).map((c) =>
    `<a href="/gorod/${citySlug(c.city)}">${escapeHtml(c.city)} <span class="mono">${c.active}</span></a>`).join('');

  const totalActive = idx.pairs.reduce((n, p) => n + p.active, 0);

  return seoPageShell({
    adsHtml: adSlotsHtml(env),
    ...(await mastheadData(env)),
    title: `Маршруты передачи посылок — все направления | ${SITE_NAME}`,
    description: 'Все направления передачи посылок попутно: Польша, Беларусь, Украина, Литва, Германия, Чехия и другие. На странице маршрута — живые заявки водителей, цены, вес и контакты.',
    canonical: `${origin}/routes`,
    origin,
    jsonLd: [
      breadcrumbsLd(origin, [{ name: 'Доска', path: '/' }, { name: 'Маршруты' }]),
      itemListLd(origin, 'Маршруты', [...idx.bySlug.values()].slice(0, 100).map((r) => ({
        path: `/r/${r.slug}`, name: `${r.from} → ${r.to}`,
      }))),
    ],
    body: `    ${crumbs(origin, [{ name: 'Доска', path: '/' }, { name: 'Маршруты' }])}
    <p class="doc-date">все направления</p>
    <h1 class="page-title">Маршруты передачи посылок</h1>
    <p class="route-cities">${idx.bySlug.size} ${plural(idx.bySlug.size, 'направление', 'направления', 'направлений')} · ${totalActive} ${plural(totalActive, 'заявка', 'заявки', 'заявок')} на доске</p>
    <p class="lead">Выберите направление — на странице маршрута собраны живые заявки водителей и просьбы передать посылку, а также подробности: что обычно везут, сколько это стоит и как не нарваться на мошенника. Страницы появляются сами: как только на доске возникает новая пара городов с живой заявкой.</p>
    <p class="related">${countryPages(idx).map(p => `<a href="/country/${p.slug}">${p.from} → ${p.to}</a>`).join('')}</p>
${list}
    <h2 class="rule-head">Города</h2>
    <p class="related">${cityLinks}<a href="/gorod">все города →</a></p>
    <p class="colophon">Нет нужного маршрута? Откройте <a href="/">доску</a> и впишите города в поиск — заявки фильтруются по любому направлению.</p>`,
  });
}

/** Каталог городов /gorod. */
export async function buildCitiesIndexPage(env: Env, origin: string): Promise<string> {
  const idx = await routeIndex(env);
  const groups = new Map<string, CityStat[]>();
  for (const c of idx.cities) {
    const key = CITY_COUNTRY[c.city]?.name ?? 'Другие города';
    const arr = groups.get(key) ?? [];
    arr.push(c);
    groups.set(key, arr);
  }
  const list = [...groups.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([country, cs]) =>
      `<h2 class="rule-head">${escapeHtml(country)}</h2>
<p class="related">${cs.sort((a, b) => b.active - a.active).map((c) =>
        `<a href="/gorod/${citySlug(c.city)}">${escapeHtml(c.city)} <span class="mono">${c.active}</span></a>`).join('')}</p>`)
    .join('\n');

  return seoPageShell({
    adsHtml: adSlotsHtml(env),
    ...(await mastheadData(env)),
    title: `Города — откуда и куда передают посылки | ${SITE_NAME}`,
    description: 'Города на доске попутных передач: направления, живые заявки водителей и просьбы передать посылку. Польша, Беларусь, Украина, Литва, Германия и другие страны.',
    canonical: `${origin}/gorod`,
    origin,
    jsonLd: [
      breadcrumbsLd(origin, [{ name: 'Доска', path: '/' }, { name: 'Города' }]),
      itemListLd(origin, 'Города', idx.cities.slice(0, 100).map((c) => ({ path: `/gorod/${citySlug(c.city)}`, name: c.city }))),
    ],
    body: `    ${crumbs(origin, [{ name: 'Доска', path: '/' }, { name: 'Города' }])}
    <p class="doc-date">города на доске</p>
    <h1 class="page-title">Города</h1>
    <p class="route-cities">${idx.cities.length} ${plural(idx.cities.length, 'город', 'города', 'городов')} · число рядом — сколько заявок сейчас</p>
    <p class="lead">Выберите город: на его странице — куда едут водители, откуда ждут передачи и какие заявки живые прямо сейчас.</p>
${list}
    <p class="colophon">Нужного города нет? Он появится, как только по нему разместят первую заявку. А пока откройте <a href="/">доску</a> — поиск понимает любые города, и латиницу тоже.</p>`,
  });
}

/* ------------------------------------------------------------------ */
/* Карта сайта                                                         */
/* ------------------------------------------------------------------ */

const XML_HEADERS = { 'Content-Type': 'application/xml; charset=utf-8' };
export { XML_HEADERS };

function urlEntry(loc: string, opts: { lastmod?: string; changefreq?: string; priority?: string } = {}): string {
  const inner = [
    `    <loc>${loc}</loc>`,
    opts.lastmod ? `    <lastmod>${opts.lastmod}</lastmod>` : null,
    opts.changefreq ? `    <changefreq>${opts.changefreq}</changefreq>` : null,
    opts.priority ? `    <priority>${opts.priority}</priority>` : null,
  ].filter(Boolean).join('\n');
  return `  <url>\n${inner}\n  </url>`;
}

function urlset(entries: string[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries.join('\n')}\n</urlset>\n`;
}

function sitemapIndex(entries: Array<{ loc: string; lastmod?: string }>): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries
    .map((e) => `  <sitemap>\n    <loc>${e.loc}</loc>${e.lastmod ? `\n    <lastmod>${e.lastmod}</lastmod>` : ''}\n  </sitemap>`)
    .join('\n')}\n</sitemapindex>\n`;
}

/** Постоянные страницы сайта + по странице на каждый закрытый месяц итогов. */
export function buildPagesSitemap(
  origin: string,
  lastmod: string,
  months: Array<{ month: string; updatedAt?: string | null }> = [],
  extraPaths: string[] = []
): string {
  const pages: Array<[string, string, string]> = [
    ['/', 'hourly', '1.0'],
    ['/segodnya', 'hourly', '0.8'],
    ['/zavtra', 'hourly', '0.8'],
    ['/routes', 'daily', '0.9'],
    ['/gorod', 'daily', '0.9'],
    ['/how', 'monthly', '0.6'],
    ['/bot', 'monthly', '0.6'],
    ['/telegram', 'monthly', '0.7'],
    ['/new', 'monthly', '0.7'],
    ['/terms', 'yearly', '0.3'],
    ['/privacy', 'yearly', '0.3'],
    ['/itogi', 'monthly', '0.7'],
  ];
  const entries = pages.map(([path, changefreq, priority]) =>
    urlEntry(`${origin}${path}`, { lastmod, changefreq, priority }));
  // /itogi/2026-09: страница живёт вечно, обновляется раз в месяц
  for (const m of months) {
    entries.push(urlEntry(`${origin}/itogi/${m.month}`, {
      lastmod: m.updatedAt ? m.updatedAt.slice(0, 10) : lastmod,
      changefreq: 'monthly',
      priority: '0.6',
    }));
  }
  // GEO-страницы «что передают» (хаб и категории): обновляются вместе с доской
  for (const p of extraPaths) {
    entries.push(urlEntry(`${origin}${p}`, { lastmod, changefreq: 'daily', priority: '0.8' }));
  }
  return urlset(entries);
}

/** Маршруты и города — с lastmod из базы. */
export async function buildRoutesSitemap(env: Env, origin: string): Promise<string> {
  const idx = await routeIndex(env);
  const entries: string[] = [];
  for (const page of countryPages(idx)) {
    entries.push(urlEntry(`${origin}/country/${page.slug}`, { changefreq: 'daily', priority: '0.8' }));
  }
  for (const r of idx.bySlug.values()) {
    if (!r.pair?.active && idx.pairs.length) continue;
    entries.push(urlEntry(`${origin}/r/${r.slug}`, {
      lastmod: r.pair?.lastmod || undefined,
      changefreq: 'daily',
      priority: r.curated ? '0.8' : '0.6',
    }));
  }
  for (const [slug, c] of idx.cityBySlug) {
    // Город совсем без заявок в индекс не пускаем: страница была бы пустой.
    // А город, где заявки есть, но все в архиве (active = 0, count >= 2),
    // в карту сайта попадает: на странице остаются направления и соседние
    // города, и такие адреса как раз и нужны, чтобы /gorod/* рос в индексе
    // (рычаг роста №3, 14.12.2026).
    if (!c.stat || (c.stat.active < 1 && c.stat.count < 2)) continue;
    entries.push(urlEntry(`${origin}/gorod/${slug}`, {
      lastmod: c.stat.lastmod || undefined,
      changefreq: 'daily',
      priority: '0.7',
    }));
  }
  return urlset(entries);
}

/** Объявления, которые видны на сайте. */
export async function buildItemsSitemap(env: Env, origin: string, limit = 5000): Promise<string> {
  try {
    const items = await listSitemapItems(env, limit);
    return urlset(items.map((i) => urlEntry(`${origin}/item/${encodeURIComponent(i.id)}`, {
      lastmod: i.lastmod || undefined,
      changefreq: 'weekly',
      priority: '0.5',
    })));
  } catch {
    return urlset([]);
  }
}

/**
 * /sitemap.xml — индекс из трёх карт (страницы, маршруты, объявления).
 * Разбиваем специально: объявления меняются каждый час, а витрина маршрутов —
 * раз в день, и поисковику незачем перечитывать всё разом.
 */
export async function buildSitemapXml(env: Env, origin: string): Promise<string> {
  const idx = await routeIndex(env);
  const latest = [
    ...idx.pairs.map((p) => p.lastmod),
    ...idx.cities.map((c) => c.lastmod),
  ].filter(Boolean).sort().pop() ?? new Date().toISOString().slice(0, 10);

  return sitemapIndex([
    { loc: `${origin}/sitemap-pages.xml`, lastmod: latest },
    { loc: `${origin}/sitemap-routes.xml`, lastmod: latest },
    { loc: `${origin}/sitemap-items.xml` },
  ]);
}

/* ------------------------------------------------------------------ */
/* Подписи для OG-картинок маршрутов и городов                         */
/* ------------------------------------------------------------------ */

export interface OgCardSpec {
  from: string;
  to?: string;
  badge?: string;
  meta?: string;
  note?: string;
}

/** Что написать на картинке маршрута: страны и живые заявки. */
export function routeOgSpec(r: RouteEntry): OgCardSpec {
  const cf = CITY_COUNTRY[r.from]?.name;
  const ct = CITY_COUNTRY[r.to]?.name;
  const countries = cf && ct && cf !== ct ? `${cf} ↔ ${ct}` : cf ?? null;
  const active = r.pair?.active ?? null;
  return {
    from: r.from,
    to: r.to,
    badge: active ? `${active} ${plural(active, 'заявка', 'заявки', 'заявок')} на доске` : 'передать посылку попутно',
    meta: countries ?? undefined,
    note: 'водитель везёт или нужно передать — договор напрямую, без посредников',
  };
}

/** Что написать на картинке города. */
export function cityOgSpec(city: string, stat?: CityStat): OgCardSpec {
  const country = CITY_COUNTRY[city]?.name ?? null;
  const active = stat?.active ?? 0;
  return {
    from: city,
    badge: active ? `${active} ${plural(active, 'заявка', 'заявки', 'заявок')} сейчас` : 'заявки появятся — город на доске',
    meta: country ?? undefined,
    note: 'куда едут и что готовы передать — обновления каждый день',
  };
}

/** Маршруты для подвала — ручной отбор под то, что чаще всего ищут
 *  («попутка гродно», «минск москва», «прага москва»), а не первые попавшиеся. */
const FOOT_ROUTE_SLUGS = [
  'varshava-lvov', 'varshava-minsk', 'minsk-moskva', 'krakov-kiev',
  'grodno-minsk', 'praga-moskva', 'varshava-grodno', 'berlin-kiev',
  'varshava-krakov', 'kiev-lvov', 'minsk-grodno', 'moskva-minsk',
];

/** Популярные маршруты для подвала (без дублирования направления). */
export function footRoutes(limit = 9): SeoRoute[] {
  const bySlug = new Map(SEO_ROUTES.map((r) => [r.slug, r]));
  const seen = new Set<string>();
  const out: SeoRoute[] = [];
  for (const slug of FOOT_ROUTE_SLUGS) {
    const r = bySlug.get(slug);
    if (!r) continue;
    const key = [r.from, r.to].sort().join('|');
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= limit) break;
  }
  return out;
}

/** Города в подвале: живая перелинковка со страницы любого маршрута/города. */
export const FOOT_CITIES = [
  'Варшава', 'Минск', 'Москва', 'Киев', 'Краков', 'Львов',
  'Гродно', 'Брест', 'Прага', 'Вильнюс', 'Берлин',
];

/** Все известные города (витрина) — для подвала и перелинковки. */
export function knownCities(): string[] {
  return Object.keys(CITY_COUNTRY);
}

export { findRoute, routeIndex, CITY_COUNTRY };
