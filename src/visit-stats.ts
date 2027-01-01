import {posts} from './blog-catalog';
/**
 * Статистика аудитории для медиакита (pop-utka.app/mediakit).
 *
 * Независимый счётчик «как у аналитики»: воркер видит каждый просмотр
 * страницы (edge-кэш у нас программный — запрос всё равно доходит до
 * воркера), различает людей и роботов по User-Agent, обезличивает
 * посетителя суточным хешем IP+браузер (сам IP не хранится), а «живость»
 * браузера подтверждает JavaScript-маячок app.js (`/api/visit-confirm`).
 *
 * Все чистые функции (классификация UA, рефереров, страницы) вынесены
 * отдельно и тестируются юнитами без сети и базы.
 */
import type { Env } from './types';
import { plural } from './format';
import { METRIKA_ID } from './metrika';

/* ------------------------------------------------------------------ */
/* Классификация                                                       */
/* ------------------------------------------------------------------ */

/** Роботы, превью-генераторы мессенджеров, ИИ-краулеры, скрипты, мониторинги. */
const BOT_UA = new RegExp(
  'bot|crawler|spider|slurp|bingpreview|facebookexternalhit|telegrambot|whatsapp'
  + '|twitterbot|embedly|preview|monitor|uptime|headless|phantom|puppeteer|playwright'
  + '|python-requests|python-urllib|curl|wget|go-http-client|okhttp|axios|node-fetch'
  + '|scrapy|lighthouse|pagespeed|gtmetrix|gptbot|oai-searchbot|claudebot|claude-web'
  + '|anthropic-ai|google-extended|perplexitybot|amazonbot|bytespider|applebot|ccbot'
  + '|omgili|youbot|semrush|ahrefsbot|mj12bot|dotbot|petalbot|yandexbot',
  'i'
);

/** Организации VPN и дата-центров в Cloudflare asOrganization. */
/** Организации VPN и дата-центров в Cloudflare asOrganization. Список — не панацея
 *  (боты ходят и с резидентных прокси), поэтому таблицы аудитории считаются
 *  ещё и по JS-маячку: см. LIVE_JOIN ниже. */
const DC_ORG = /(google cloud|google llc|amazon|digitalocean|\bovh\b|hetzner|m247|datacamp|linode|vultr|leaseweb|selectel|contabo|scaleway|oracle cloud|microsoft azure|zscaler|nordvpn|surfshark|cyberghost|windscribe|proton|mullvad|aeza|serverius|stark industries|ip volume|poney|melbikomas|g-?core|flokinet|avantice|pinewater|hostkey|myloc|first root)/i;

export interface UaInfo { bot: boolean; device: string; os: string }

/** Кто это: робот или человек, с какого устройства и какой ОС. */
export function classifyUserAgent(ua: string): UaInfo {
  const bot = !ua.trim() || BOT_UA.test(ua);
  // Android-планшеты поймались первой веткой (Tablet); десктопные UA
  // слова Android не содержат, так что Android без «Tablet» — телефон
  let device = 'Компьютер';
  if (/iPad|Tablet|PlayBook|Silk(?!.*Mobile)/i.test(ua)) device = 'Планшет';
  else if (/Mobi|iPhone|Windows Phone|Android/i.test(ua)) device = 'Телефон';
  let os = 'Другое';
  if (/iPhone|iPad|iPod|iOS|CriOS/i.test(ua)) os = 'iOS';
  else if (/Android/i.test(ua)) os = 'Android';
  else if (/Windows/i.test(ua)) os = 'Windows';
  else if (/Mac OS X|Macintosh/i.test(ua)) os = 'macOS';
  else if (/Linux/i.test(ua)) os = 'Linux';
  return { bot, device, os };
}

/** Похоже ли на VPN/дата-центр (по организации AS из Cloudflare). */
export function isDatacenterOrg(asOrg: string | null | undefined): boolean {
  return Boolean(asOrg) && DC_ORG.test(asOrg!);
}

/* ------------------------------------------------------------------ */
/* Браузерные автоматы (псевдоживой трафик)                            */
/* ------------------------------------------------------------------ */

/** Порог баллов: начиная с него посетитель дня не считается живым. */
export const AUTO_SCORE = 3;

/** Предел длины полезной нагрузки маячка: сигналы крошечные, больше — мусор. */
const SIGNALS_MAX = 2000;

/** Страны Америки, где часовой пояс UTC+0 у местного жителя почти невозможен. */
const UTC_IMPOSSIBLE = new Set(['US', 'CA', 'MX', 'BR', 'AR', 'CL', 'CO', 'PE', 'VE']);

/**
 * Правдоподобные смещения часового пояса (в минутах от UTC) по странам:
 * летом и зимой, с территориями-исключениями. Дожим фильтра автоматов
 * (рычаг №4, 14.12.2026): ферма на резидентном прокси берёт IP одной страны,
 * а часовой пояс браузера остаётся от машины-донора — у живого человека так
 * не бывает. Страны с большим разбросом поясов (Россия, Казахстан, Австралия)
 * в список не входят: там промах слишком вероятен и у людей.
 */
const COUNTRY_TZ: Record<string, number[]> = {
  // Восток — минус (как у Date.getTimezoneOffset): Минск UTC+3 → -180.
  BY: [-180], UA: [-120, -180], MD: [-120, -180], RO: [-120, -180], BG: [-120, -180],
  GR: [-120, -180], FI: [-120, -180], LT: [-120, -180], LV: [-120, -180], EE: [-120, -180],
  IL: [-120, -180], CY: [-120, -180], EG: [-120, -180], TR: [-180], SA: [-180],
  PL: [-60, -120], DE: [-60, -120], CZ: [-60, -120], SK: [-60, -120], AT: [-60, -120],
  CH: [-60, -120], HU: [-60, -120], SI: [-60, -120], NL: [-60, -120], BE: [-60, -120],
  DK: [-60, -120], SE: [-60, -120], NO: [-60, -120], FR: [-60, -120, 180, 240],
  IT: [-60, -120], RS: [-60, -120], HR: [-60, -120], BA: [-60, -120], MK: [-60, -120],
  AL: [-60, -120], ME: [-60, -120], MA: [-60, 0], ES: [0, -60, -120], PT: [60, 0, -60],
  GB: [0, -60], IE: [0, -60], IS: [0],
  GE: [-240], AM: [-240], AZ: [-240], AE: [-240],
  CN: [-480], JP: [-540], KR: [-540], IN: [-330], TH: [-420], VN: [-420],
  AR: [180], UY: [180], CL: [240, 180], PY: [240, 180], BO: [240], VE: [240],
  PE: [300], CO: [300], EC: [300, 360], MX: [300, 360, 420, 480],
};

export interface ClientSignals { score: number; flags: string[] }

/**
 * Оценка браузера по сигналам маячка (navigator/screen/Intl) и User-Agent.
 *
 * Повод: неделя 10–16.11.2026 — «живые» просмотры США выросли 22→374.
 * Headless-фермы на резидентных прокси научились исполнять JS-маячок и
 * попадали в живую аудиторию. Автоматы выдаёт то, что у настоящего браузера
 * есть всегда: navigator.webdriver, нулевой экран и плотность пикселей,
 * пустые языки, «телефон» без касаний, платформа не из User-Agent,
 * часовой пояс UTC у посетителя из Америки.
 *
 * Оценка нарочно мягкая: каждый сигнал по отдельности (кроме webdriver)
 * ниже порога — настоящий посетитель с причудливым браузером (защита
 * приватности, старое устройство) не отсекается; для отсечения нужно
 * несколько совпадений сразу. Нет полезной нагрузки (старый app.js из
 * кэша) — оценка 0: лучше недорезать, чем потерять живых людей.
 */
export function scoreClientSignals(
  raw: string | null | undefined,
  ua: string,
  country?: string | null
): ClientSignals {
  const flags: string[] = [];
  let score = 0;
  let p: Record<string, unknown> | null = null;
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (text && text.length <= SIGNALS_MAX) {
    try {
      const v: unknown = JSON.parse(text);
      if (v && typeof v === 'object' && !Array.isArray(v)) p = v as Record<string, unknown>;
    } catch { /* мусор — как будто нагрузки нет */ }
  }
  if (!p) return { score: 0, flags };

  const num = (k: string): number => {
    const v = p?.[k];
    return typeof v === 'number' && Number.isFinite(v) ? v : Number.NaN;
  };
  const str = (k: string): string => { const v = p?.[k]; return typeof v === 'string' ? v : ''; };
  const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(p, k);

  // navigator.webdriver — штатный флаг Selenium/Puppeteer/Playwright.
  if (p['wd'] === 1 || p['wd'] === true) { score += 4; flags.push('webdriver'); }
  // Экран: у настоящего браузера размеры всегда есть и они осмысленные;
  // headless часто рапортует 0×0 (сам размер 800×600 уликой не считается).
  if (has('w') || has('h')) {
    const w = num('w'); const h = num('h');
    if ((Number.isFinite(w) && w < 100) || (Number.isFinite(h) && h < 100)) { score += 2; flags.push('screen'); }
  }
  // devicePixelRatio = 0 в настоящих браузерах не бывает.
  const dpr = num('dpr');
  if (Number.isFinite(dpr) && dpr <= 0) { score += 2; flags.push('dpr'); }
  // Число ядер: 0 или неправдоподобно много — следы эмуляции.
  const cores = num('cores');
  if (Number.isFinite(cores) && (cores <= 0 || cores > 128)) { score += 2; flags.push('cores'); }
  // Язык: у живого браузера он есть всегда (хотя бы системный).
  if (has('lang') && !str('lang')) { score += 2; flags.push('lang'); }
  const langs = num('langs');
  if (Number.isFinite(langs) && langs <= 0) { score += 1; flags.push('langs'); }
  // User-Agent говорит «телефон», а касаний нет: телефон без тачскрина не бывает.
  const touch = num('touch');
  const cls = classifyUserAgent(ua);
  if (cls.device === 'Телефон' && Number.isFinite(touch) && touch <= 0) { score += 2; flags.push('touch'); }
  // navigator.platform против User-Agent: «Windows» поверх Linux x86_64 —
  // подделка. iOS не трогаем: там в UA «like Mac OS X», а платформа — iPhone.
  const plat = str('plat').toLowerCase();
  const uaLow = ua.toLowerCase();
  if (plat) {
    const win = uaLow.includes('windows');
    const mac = uaLow.includes('macintosh')
      || (uaLow.includes('mac os x') && !uaLow.includes('like mac os x'));
    if ((win && !plat.startsWith('win')) || (mac && !plat.startsWith('mac'))) {
      score += 2; flags.push('plat');
    }
  }
  // Часовой пояс UTC+0 у посетителя с IP в Америках: headless без настройки
  // TZ. Европейцев не трогаем — Великобритания и Португалия живут в UTC+0.
  const tzo = num('tzo');
  if (Number.isFinite(tzo) && tzo === 0 && country && UTC_IMPOSSIBLE.has(country.toUpperCase())) {
    score += 2; flags.push('tz');
  }
  // Часовой пояс браузера против страны IP: у фермы на резидентном прокси IP
  // белорусский, а пояс — от машины-донора. +2 балла: один промах (человек
  // с VPN или в дороге) живого посетителя не отсекает.
  const plausible = country ? COUNTRY_TZ[country.toUpperCase()] : undefined;
  if (Number.isFinite(tzo) && plausible && !plausible.includes(Math.round(tzo))) {
    score += 2; flags.push('tz-country');
  }
  return { score, flags };
}

/* ------------------------------------------------------------------ */
/* Дожим фильтра автоматов: ночная перепроверка (рычаг №4, 14.12.2026)  */
/* ------------------------------------------------------------------ */

/** Сколько страниц за сутки должен открыть визит, чтобы попасть под проверку. */
export const GHOST_MIN_VIEWS = 8;

/** Флаг ночной перепроверки в stat_js_flags. */
export const GHOST_FLAG = 'ghost';

/**
 * Отметить «призрачные» визит-сутки: маячок исполнен, страниц открыто много,
 * а до карточки дело не дошло ни разу и Яндекс.Метрика не загрузилась. Так
 * ведут себя обходчики, которые эволюционировали после 0.4.64 (сигналы
 * браузера они подделывают), и так почти не ведут себя люди: живой посетитель
 * либо открывает карточку, либо смотрит одну-три страницы.
 *
 * Пометка пишется в stat_js_flags — ту же таблицу, что и проверка сигналами,
 * поэтому срез подхватывает существующий LIVE_JOIN, а число уходит в строку
 * «Отсечено как браузерные автоматы» (цифры не прячем).
 */
export async function flagGhostVisits(env: Env, days = 3): Promise<{ flagged: number; views: number }> {
  await ensureStatTables(env);
  const window = Math.max(1, Math.floor(days));
  const from = lastDays(window)[0]!;
  const rows = await env.DB.prepare(
    `SELECT v.day AS day, v.vid AS vid, COUNT(*) AS views
       FROM stat_views v
       JOIN stat_js j ON j.day = v.day AND j.vid = v.vid
      WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN}
        AND NOT EXISTS (SELECT 1 FROM stat_item_views iv
                         WHERE iv.day = v.day AND iv.vid = v.vid AND iv.bot = 0 AND iv.own = 0)
        AND NOT EXISTS (SELECT 1 FROM stat_js_ym y
                         WHERE y.day = v.day AND y.vid = v.vid AND y.ok = 1)
        AND NOT EXISTS (SELECT 1 FROM stat_js_flags f
                         WHERE f.day = v.day AND f.vid = v.vid AND f.score >= ${AUTO_SCORE})
      GROUP BY v.day, v.vid
     HAVING COUNT(*) >= ${GHOST_MIN_VIEWS}`
  ).bind(from).all();
  const found = ((rows.results ?? []) as unknown as Array<{ day: string; vid: string; views: number }>);
  if (found.length === 0) return { flagged: 0, views: 0 };
  const now = new Date().toISOString();
  await env.DB.batch(found.map((r) => env.DB.prepare(
    `INSERT INTO stat_js_flags (day, vid, score, flags, updated_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(day, vid) DO UPDATE SET
       score = MAX(stat_js_flags.score, excluded.score),
       flags = CASE WHEN instr(stat_js_flags.flags, '${GHOST_FLAG}') > 0
                    THEN stat_js_flags.flags
                    ELSE TRIM(stat_js_flags.flags || ' ${GHOST_FLAG}') END,
       updated_at = excluded.updated_at`
  ).bind(r.day, r.vid, AUTO_SCORE, GHOST_FLAG, now)));
  return { flagged: found.length, views: found.reduce((n, r) => n + Number(r.views ?? 0), 0) };
}

/* ------------------------------------------------------------------ */
/* Диагностика когорт по странам (рычаг №4)                             */
/* ------------------------------------------------------------------ */

/** Меньше этого числа посетителей когорту не диагностируем: шума больше. */
export const COHORT_MIN_VISITORS = 5;
/** Доля посетителей когорты, уже срезанных как автоматы/призраки: половина
 *  и больше — когорта состоит из того же трафика. */
export const COHORT_FARM_AUTO = 0.5;
/** Страниц на посетителя не меньше этого при почти нулевых карточках. */
export const COHORT_FARM_PAGES = 3;
/** Доля просмотров карточек ниже этой — признак обходчика, а не человека. */
export const COHORT_FARM_ITEMS = 0.05;

export interface CountryCohort {
  country: string;
  views: number;
  visitors: number;
  viewsPerVisitor: string;
  dcViews: number;
  /** посетители, у кого Яндекс.Метрика загрузилась */
  ymOk: number;
  /** посетители, у кого Метрика не загрузилась (показание есть, ok = 0) */
  ymBlocked: number;
  /** посетители, уже срезанные проверкой сигналами или ночной перепроверкой */
  autoVisitors: number;
  /** из них — срезанные ночной перепроверкой (ghost) */
  ghostVisitors: number;
  /** просмотров карточек живыми посетителями этой страны */
  itemViews: number;
  /** какая доля просмотров карточек приходится на одну заявку (концентрация) */
  topListingShare: number;
  /** когорта в списке владельца (настройка EXCLUDED_COUNTRIES_KEY) — срезана */
  excluded: boolean;
  /** похожа на ферму по совокупности признаков */
  suspect: boolean;
  /** человекочитаемый вердикт для таблицы */
  verdict: string;
}

/**
 * Диагностика когорт по странам: чем именно когорта отличается от целевой
 * аудитории. Повод — китайская когорта в отчёте 09.12.2026 (238 просмотров,
 * 27 %, первое место): signals-проверку она проходит, поэтому решение о срезе
 * принимал владелец. Таблица показывает те же признаки по всем странам, чтобы
 * следующее решение было не на глаз: доля загрузок Метрики, доля просмотров
 * карточек, концентрация на одной заявке, страницы на посетителя.
 */
export async function diagnoseCountryCohorts(env: Env, days = 7, limit = 20): Promise<CountryCohort[]> {
  await ensureStatTables(env);
  const window = Math.max(1, Math.floor(days));
  const from = lastDays(window)[0]!;
  // список владельца: помечаем, какие когорты уже срезаны (по умолчанию пуст)
  const excludedList = await excludedCountries(env);
  const [mainRes, itemRes, topRes] = await Promise.all([
    env.DB.prepare(
      `SELECT COALESCE(v.country, '—') AS country, COUNT(*) AS views,
              COUNT(DISTINCT v.day || '|' || v.vid) AS visitors,
              SUM(CASE WHEN v.dc = 1 THEN 1 ELSE 0 END) AS dcViews,
              COUNT(DISTINCT CASE WHEN y.ok = 1 THEN v.day || '|' || v.vid END) AS ymOk,
              COUNT(DISTINCT CASE WHEN y.ok = 0 THEN v.day || '|' || v.vid END) AS ymBlocked,
              COUNT(DISTINCT CASE WHEN f.score >= ${AUTO_SCORE} THEN v.day || '|' || v.vid END) AS autoVisitors,
              COUNT(DISTINCT CASE WHEN instr(f.flags, '${GHOST_FLAG}') > 0 THEN v.day || '|' || v.vid END) AS ghostVisitors
       FROM stat_views v
       JOIN stat_js j ON j.day = v.day AND j.vid = v.vid
       LEFT JOIN stat_js_ym y ON y.day = v.day AND y.vid = v.vid
       LEFT JOIN stat_js_flags f ON f.day = v.day AND f.vid = v.vid
       WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN}
       GROUP BY country ORDER BY views DESC LIMIT ?`
    ).bind(from, Math.min(100, Math.max(1, limit))).all(),
    // страна визит-суток берётся одна (MIN), чтобы джойн не размножал строки
    env.DB.prepare(
      `WITH vc AS (
         SELECT day, vid, MIN(COALESCE(country, '—')) AS country
           FROM stat_views WHERE day >= ? AND bot = 0 GROUP BY day, vid)
       SELECT vc.country AS country, COUNT(*) AS itemViews
         FROM stat_item_views iv
         JOIN vc ON vc.day = iv.day AND vc.vid = iv.vid
         JOIN stat_js j ON j.day = iv.day AND j.vid = iv.vid
        WHERE iv.bot = 0 AND iv.own = 0
        GROUP BY vc.country`
    ).bind(from).all(),
    env.DB.prepare(
      `WITH vc AS (
         SELECT day, vid, MIN(COALESCE(country, '—')) AS country
           FROM stat_views WHERE day >= ? AND bot = 0 GROUP BY day, vid)
       SELECT vc.country AS country, iv.listing_id AS listing, COUNT(*) AS n
         FROM stat_item_views iv
         JOIN vc ON vc.day = iv.day AND vc.vid = iv.vid
        WHERE iv.bot = 0 AND iv.own = 0
        GROUP BY vc.country, iv.listing_id ORDER BY n DESC LIMIT 500`
    ).bind(from).all(),
  ]);

  const items = new Map<string, number>();
  for (const r of (itemRes.results ?? []) as unknown as Array<{ country: string; itemViews: number }>) {
    items.set(String(r.country), Number(r.itemViews ?? 0));
  }
  const topListing = new Map<string, number>();
  for (const r of (topRes.results ?? []) as unknown as Array<{ country: string; n: number }>) {
    const key = String(r.country);
    topListing.set(key, Math.max(topListing.get(key) ?? 0, Number(r.n ?? 0)));
  }

  const out: CountryCohort[] = [];
  for (const r of (mainRes.results ?? []) as unknown as Array<Record<string, unknown>>) {
    const country = String(r.country ?? '—');
    const views = Number(r.views ?? 0);
    const visitors = Number(r.visitors ?? 0);
    const ymOk = Number(r.ymOk ?? 0);
    const ymBlocked = Number(r.ymBlocked ?? 0);
    const autoVisitors = Number(r.autoVisitors ?? 0);
    const ghostVisitors = Number(r.ghostVisitors ?? 0);
    const itemViews = items.get(country) ?? 0;
    const excluded = country !== '—' && excludedList.includes(country.toUpperCase());
    const itemShare = views > 0 ? itemViews / views : 0;
    const autoShare = visitors > 0 ? autoVisitors / visitors : 0;
    const pagesPerVisitor = visitors > 0 ? views / visitors : 0;
    // Вердикт — по ПОВЕДЕНИЮ когорты, а не по стране и не по доступности
    // Метрики: mc.yandex.ru режут блокировщики, а из части стран он недоступен,
    // поэтому ноль загрузок доказательством не считается (в 0.4.86 на этом
    // основании был срезан Китай — вместе с живыми людьми).
    const suspect = visitors >= COHORT_MIN_VISITORS && !excluded
      && (autoShare >= COHORT_FARM_AUTO
        || (pagesPerVisitor >= COHORT_FARM_PAGES && itemShare <= COHORT_FARM_ITEMS));
    let verdict: string;
    if (excluded) verdict = 'срезана вашим списком';
    else if (suspect) verdict = 'похоже на ферму — кандидат на срез';
    else if (visitors < COHORT_MIN_VISITORS) verdict = 'мало посетителей для вывода';
    else verdict = 'признаков автоматов нет';
    out.push({
      country,
      views,
      visitors,
      viewsPerVisitor: visitors > 0 ? (views / visitors).toFixed(1).replace('.', ',') : '—',
      dcViews: Number(r.dcViews ?? 0),
      ymOk,
      ymBlocked,
      autoVisitors,
      ghostVisitors,
      itemViews,
      topListingShare: itemViews > 0 ? (topListing.get(country) ?? 0) / itemViews : 0,
      excluded,
      suspect,
      verdict,
    });
  }
  return out;
}

export interface RefInfo { group: string; host: string | null }

/**
 * Источник захода: Telegram / Поиск / Соцсети / Другие сайты / Напрямую.
 * Переходы внутри сайта не считаются источником (как в классической аналитике).
 */
export function classifyRef(referer: string | null, siteHost: string): RefInfo {
  if (!referer) return { group: 'Напрямую', host: null };
  let host: string;
  try {
    host = new URL(referer).hostname.replace(/^www\./, '');
  } catch {
    return { group: 'Напрямую', host: null };
  }
  const bare = (d: string) => host === d || host.endsWith(`.${d}`);
  if (siteHost && bare(siteHost)) {
    return { group: 'Внутренние', host: null };
  }
  if (host === 't.me' || host === 'telegram.me' || host === 'telegram.dog' || host === 'link.tg' || bare('t.me')) {
    return { group: 'Telegram', host: 't.me' };
  }
  if (host.startsWith('google.') || bare('yandex.ru') || host.startsWith('yandex.')
    || bare('bing.com') || bare('duckduckgo.com') || bare('search.yahoo.com') || bare('go.mail.ru')) {
    return { group: 'Поиск', host };
  }
  if (['vk.com', 'ok.ru', 'facebook.com', 'instagram.com', 'x.com', 'twitter.com',
    'reddit.com', 'tiktok.com'].includes(host) || bare('youtube.com')) {
    return { group: 'Соцсети', host };
  }
  return { group: 'Другие сайты', host };
}

/** Какая это страница — для таблицы «Страницы». */
export function pageKind(path: string): string {
  if (path === '/') return 'Главная';
  if (path === '/routes' || path.startsWith('/r/')) return 'Маршруты';
  if (path === '/gorod' || path.startsWith('/gorod/')) return 'Города';
  if (path.startsWith('/item/')) return 'Карточки объявлений';
  if (path === '/itogi' || path.startsWith('/itogi/')) return 'Итоги';
  if (path === '/blog' || path.startsWith('/blog/')) return 'Полезное';
  if (path === '/peredat' || path.startsWith('/peredat/')) return 'Что передают';
  if (path === '/new') return 'Форма подачи';
  return 'Прочее';
}

/** Считаем ли просмотр: только контентные страницы сайта. */
export function isTrackablePage(path: string): boolean {
  return path === '/' || path === '/routes' || path.startsWith('/r/')
    || path === '/gorod' || path.startsWith('/gorod/')
    || path.startsWith('/item/') || path === '/itogi' || path.startsWith('/itogi/')
    || path === '/blog' || path.startsWith('/blog/')
    || path === '/peredat' || path.startsWith('/peredat/')
    || path === '/new' || path === '/how' || path === '/bot' || path === '/terms' || path === '/privacy';
}

/* ------------------------------------------------------------------ */
/* Обезличенный посетитель                                             */
/* ------------------------------------------------------------------ */

/** Суточный идентификатор: хеш соли, дня, IP и браузера. IP не хранится. */
export async function visitorId(ip: string, ua: string, day: string, salt: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(`visit:${salt}:${day}:${ip}:${ua}`)
  );
  return [...new Uint8Array(digest)].slice(0, 16)
    .map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Соль для хеша: живёт в KV, создаётся один раз. */
export async function ensureSalt(env: Env): Promise<string> {
  try {
    const existing = await env.KV.get('visit-stat-salt');
    if (existing) return existing;
    const salt = crypto.randomUUID();
    await env.KV.put('visit-stat-salt', salt);
    return salt;
  } catch {
    return 'no-kv-salt'; // KV недоступен — статистика всё равно работает
  }
}

/* ------------------------------------------------------------------ */
/* Запись                                                              */
/* ------------------------------------------------------------------ */

/* Таблицы статистики созданы WITHOUT ROWID (0.4.92): в обычной rowid-таблице
   первичный ключ хранится ОТДЕЛЬНЫМ индексом, и D1 считает его как ещё одну
   записанную строку на каждую вставку и каждое обновление. WITHOUT ROWID
   делает первичный ключ самой таблицей (кластеризованная структура) — второй
   строки нет. Строки здесь короткие (сутки + vid), то есть как раз тот случай,
   когда SQLite советует WITHOUT ROWID: быстрее и по чтению, и по месту.
   Пересборка существующих таблиц — миграция 0016_without_rowid.sql.

   Сутки роботов храним целым числом (20261215) и делаем его PRIMARY KEY:
   такая таблица в SQLite — это rowid-таблица без отдельного индекса, поэтому
   прибавление к счётчику стоит ОДНУ записанную строку, а не две (D1 считает
   строку в таблице и строку в каждом затронутом индексе — отдельно). */
export function botDayInt(day: string): number {
  return Number(day.replace(/-/g, ''));
}

/** 20261215 → '2026-12-15' (обратно к формату stat_views.day). */
export function botDayStr(n: number): string {
  const t = String(Math.trunc(n));
  return t.length === 8 ? `${t.slice(0, 4)}-${t.slice(4, 6)}-${t.slice(6, 8)}` : '';
}

let statTablesReady: Promise<void> | null = null;

/** Сбросить готовность схемы: нужно тестам, которые создают таблицы в другой
 *  базе тем же воркером (в проде схема создаётся один раз на изолятор). */
export function resetStatTablesReady(): void {
  statTablesReady = null;
}

/** Таблицы статистики создаёт сам воркер (как и остальные ensure-*). */
export function ensureStatTables(env: Env): Promise<void> {
  if (!statTablesReady) {
    statTablesReady = (async () => {
      await env.DB.batch([
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS stat_views (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL, day TEXT NOT NULL, vid TEXT NOT NULL, kind TEXT NOT NULL,
          bot INTEGER NOT NULL DEFAULT 0, country TEXT, device TEXT, os TEXT,
          dc INTEGER NOT NULL DEFAULT 0, ref_group TEXT, ref_host TEXT)`),
        env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_stat_views_day ON stat_views(day)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS stat_js (day TEXT NOT NULL, vid TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID'),
        // Браузеры, подтвердившие маячок, но провалившие проверку сигналами
        // (scoreClientSignals): headless-автоматика на резидентных прокси.
        // Такие посетители дня не попадают в живые цифры медиакита. Храним
        // 400 дней — как stat_item_views: «просмотры карточек людьми»
        // считаются за всё время и ретро-отсечение должно работать.
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS stat_js_flags (
          day TEXT NOT NULL, vid TEXT NOT NULL,
          score INTEGER NOT NULL DEFAULT 0, flags TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID`),
        // сверка с Яндекс.Метрикой: загрузился ли её счётчик у этого
        // посетителя дня (наш маячок блокировщики не режут, Метрику — режут)
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS stat_js_ym (
          day TEXT NOT NULL, vid TEXT NOT NULL, ok INTEGER NOT NULL,
          updated_at TEXT NOT NULL, PRIMARY KEY (day, vid)) WITHOUT ROWID`),
        // Просмотры конкретных заявок (отчёт «Самые просматриваемые»). Одна
        // строка на человека в сутки на заявку (PRIMARY KEY day+listing+vid):
        // обновление страницы не накручивает счётчик. bot/own — чтобы считать
        // только живых людей (роботы и владелец сайта в отчёт не попадают).
        // Эта таблица НАМЕРЕННО осталась rowid-таблицей (без WITHOUT ROWID,
        // 0.4.92): кластеризованный первичный ключ (day, listing_id, vid)
        // уводит планировщик с idx_stat_item_views_day_vid на свой префикс
        // (day=?), и запросы когорт по странам в /mediakit замедляются в десять
        // раз — замер на 300 тыс. строк: 17 → 173 мс и 16 → 135 мс. Экономия
        // была бы одна записанная строка на просмотр карточки (~126 в сутки),
        // цена — медленная страница. За планом следит тест «запросы когорт идут
        // по индексу» в tests/stats-speed.test.ts.
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS stat_item_views (
          day TEXT NOT NULL, listing_id TEXT NOT NULL, vid TEXT NOT NULL,
          bot INTEGER NOT NULL DEFAULT 0, own INTEGER NOT NULL DEFAULT 0, ts TEXT NOT NULL,
          PRIMARY KEY (day, listing_id, vid))`),
        env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_stat_item_views_listing ON stat_item_views(listing_id)'),
        // Соединение «просмотр карточки ↔ посетитель дня» (диагностика когорт
        // в /mediakit, отчёт «Самые просматриваемые») без этого индекса на
        // каждый день посетителя перечитывало все просмотры суток: первичный
        // ключ (day, listing_id, vid) не содержит vid на втором месте.
        // Замер 15.12.2026 на объёмах, близких к проду: два запроса когорт
        // стоили 659 и 344 мс, с индексом — 26 и 27 мс.
        env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_stat_item_views_day_vid ON stat_item_views(day, vid)'),
        // Действия людей на карточке и приход по дайджесту подписки (0.4.88):
        // «скопировать ссылку», «поделиться», переход по ссылке еженедельного
        // дайджеста. Одна строка на человека на заявку на вид действия в сутки
        // (PRIMARY KEY day+kind+listing+vid) — повторные нажатия не накручивают
        // число людей, а bot/own отсекают роботов и владельца, как в просмотрах.
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS stat_actions (
          day TEXT NOT NULL, kind TEXT NOT NULL, listing_id TEXT NOT NULL DEFAULT '',
          vid TEXT NOT NULL, bot INTEGER NOT NULL DEFAULT 0, own INTEGER NOT NULL DEFAULT 0,
          ts TEXT NOT NULL, PRIMARY KEY (day, kind, listing_id, vid)) WITHOUT ROWID`),
        env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_stat_actions_kind ON stat_actions(kind, day)'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS stat_bot_chats (chat_id TEXT PRIMARY KEY, last_seen TEXT NOT NULL) WITHOUT ROWID'),
        // «свои» визиты: владелец сайта помечает себя в /mediakit, и его
        // просмотры не попадают в цифры медиакита
        env.DB.prepare('CREATE TABLE IF NOT EXISTS stat_own (vid TEXT PRIMARY KEY, added_at TEXT NOT NULL) WITHOUT ROWID'),
        env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID'),
        // Просмотры роботов — счётчиком суток, а не строкой на каждый просмотр
        // (0.4.91). Роботы дают ~88% сырых просмотров, и каждая строка стоила
        // двух записанных строк D1 (таблица + индекс по day), а через 90 дней
        // ещё двух на удаление: при 3600 просмотров роботов в сутки это
        // ~14 тысяч записанных строк в день на цифру, которая нужна как ОДНО
        // число за сутки («отфильтровано роботов»). Счётчик даёт то же число
        // одной строкой на сутки и без удаления вовсе.
        env.DB.prepare(`CREATE TABLE IF NOT EXISTS stat_bot_views (
          day INTEGER PRIMARY KEY, views INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`),
      ]);
      // Боты работали с чатами и до появления статистики — не начинаем счётчик
      // с нуля, засеиваем из истории объявлений. Но НЕ на каждом старте
      // изолятора: SELECT DISTINCT по listings читает всю таблицу заявок
      // (сотни тысяч строк) и именно он давал десятки миллионов прочитанных
      // строк в метриках D1. Засеваем только пустую таблицу — дальше её
      // наполняет logBotChat.
      const seeded = await env.DB.prepare('SELECT COUNT(*) AS n FROM stat_bot_chats').first() as
        | { n?: number | bigint } | null;
      if (Number(seeded?.n ?? 0) === 0) {
        await env.DB.prepare(
          `INSERT OR IGNORE INTO stat_bot_chats (chat_id, last_seen)
           SELECT DISTINCT source_chat_id, datetime('now') FROM listings
           WHERE source_chat_id IS NOT NULL`
        ).run();
      }
    })();
    statTablesReady.catch(() => { statTablesReady = null; });
  }
  return statTablesReady;
}

/**
 * Куки «это мой браузер»: ставится в /mediakit кнопкой «Не считать мои визиты».
 * По ней последующие просмотры этого браузера помечаются как свои — иначе
 * vid пересчитывается каждый день (он зависит от даты) и пометка слетала бы.
 */
export const OWN_COOKIE = 'poputka_own';

export interface PageViewInput {
  path: string;
  ip: string;
  ua: string;
  country: string | null;
  asOrg: string | null;
  referer: string | null;
  /** true — браузер владельца (куки OWN_COOKIE): просмотр помечается как свой. */
  own?: boolean;
}

/** Записать просмотр страницы. Роботов тоже считаем — но счётчиком суток, а не
 *  строкой на каждый просмотр: число «отфильтровано роботов» от этого не
 *  меняется, а записанных строк в D1 в разы меньше (см. stat_bot_views). */
export async function trackPageView(env: Env, v: PageViewInput): Promise<void> {
  await ensureStatTables(env);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const ua = classifyUserAgent(v.ua);
  if (ua.bot) {
    await env.DB.prepare(
      `INSERT INTO stat_bot_views (day, views, updated_at) VALUES (?, 1, ?)
       ON CONFLICT(day) DO UPDATE SET views = views + 1, updated_at = excluded.updated_at`
    ).bind(botDayInt(day), now.toISOString()).run();
    return;
  }
  const siteHost = (() => {
    try { return env.SITE_URL ? new URL(env.SITE_URL).hostname.replace(/^www\./, '') : ''; } catch { return ''; }
  })();
  const ref = classifyRef(v.referer, siteHost);
  const vid = await visitorId(v.ip, v.ua, day, await ensureSalt(env));
  // браузер владельца помечен кукой — vid дня уходит в «свои», и все агрегаты
  // медиакита считаются без этих просмотров
  if (v.own) {
    await env.DB.prepare('INSERT OR IGNORE INTO stat_own (vid, added_at) VALUES (?, ?)')
      .bind(vid, now.toISOString()).run();
  }
  await env.DB.prepare(
    `INSERT INTO stat_views (ts, day, vid, kind, bot, country, device, os, dc, ref_group, ref_host)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(
    now.toISOString(), day, vid, posts.some(p=>p.path===v.path)?v.path:pageKind(v.path), 0,
    v.country, ua.device, ua.os,
    isDatacenterOrg(v.asOrg) ? 1 : 0,
    ref.group ?? null, ref.host ?? null
  ).run();
}

/**
 * Просмотр конкретной заявки — для отчёта «Самые просматриваемые».
 * Пишет уникального посетителя на заявку в сутки (PRIMARY KEY day+listing+vid,
 * INSERT OR IGNORE): повторное открытие/обновление страницы не накручивает счёт.
 * Помечает роботов (bot) и владельца сайта (own) — отчёт считает только живых
 * людей (bot=0 AND own=0). Вызывается и на прямом/поисковом заходе (SSR
 * /item/:id) и на клике внутри сайта (API), поэтому учитываются все реальные
 * просмотры, а не только переходы по доске.
 *
 * Возвращает counted — добавилась ли строка, то есть первый ли это просмотр
 * этим человеком этой заявки за сутки. Повторное открытие и обновление
 * страницы дают counted: false: по этому признаку API-роут крутит сырой
 * listings.views, и накрутка больше не зависит от числа нажатий (0.4.92).
 */
export async function trackItemView(
  env: Env,
  v: { listingId: string; ip: string; ua: string; own?: boolean }
): Promise<{ counted: boolean }> {
  const listingId = (v.listingId ?? '').trim();
  if (!listingId) return { counted: false };
  await ensureStatTables(env);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const ua = classifyUserAgent(v.ua);
  const vid = ua.bot ? 'bot' : await visitorId(v.ip, v.ua, day, await ensureSalt(env));
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO stat_item_views (day, listing_id, vid, bot, own, ts)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(
    day, listingId, vid,
    ua.bot ? 1 : 0,
    (!ua.bot && v.own) ? 1 : 0,
    now.toISOString()
  ).run();
  return { counted: Number(res.meta.changes ?? 0) > 0 };
}

/* ------------------------------------------------------------------ */
/* Действия людей: «скопировать ссылку», «поделиться», приход по        */
/* дайджесту подписки (0.4.88)                                         */
/* ------------------------------------------------------------------ */

/**
 * Повод — вопрос владельца 19.12.2026: «было бы круто видеть статистику,
 * сколько /watch прописали и смотрят (админы не в счёт), сколько скопировало
 * ссылку, поделилось». До этого действия на карточке не считались вовсе: было
 * видно просмотры, но не то, что человек с заявкой сделал.
 *
 * Виды дробятся по исходу, потому что «нажал поделиться» и «отправил в чат» —
 * разные события: системный диалог телефона можно отменить, а буфер обмена
 * браузер даёт не всегда. Цифра без исходов врала бы.
 *
 * - copy         — «скопировать ссылку»: ссылка ушла в буфер обмена;
 * - copy_prompt  — то же, но буфер не дали: человек копировал из окна;
 * - share        — «поделиться»: сработал системный шеринг (navigator.share);
 * - share_copy   — «поделиться»: шеринга нет или отменён, текст ушёл в буфер;
 * - share_prompt — «поделиться»: ни шеринга, ни буфера — окно с текстом;
 * - watch_click  — пришли по ссылке еженедельного дайджеста на карточку;
 * - watch_board  — пришли по ссылке дайджеста на доску направления;
 * - watch_start  — нажали «подписаться на направление» на сайте (уход в бота).
 *
 * Последние два пишет сервер по метке ?src=watch в ссылках дайджеста
 * (sendRouteDigests): Telegram не сообщает, прочитано ли сообщение, поэтому
 * «смотрят» измеряется переходами. С браузера эти виды не принимаются — иначе
 * «приход по дайджесту» накручивался бы одним запросом.
 */
export const ACTION_KINDS = [
  'copy', 'copy_prompt', 'share', 'share_copy', 'share_prompt',
  'watch_click', 'watch_board', 'watch_start',
] as const;
export type ActionKind = (typeof ACTION_KINDS)[number];

/** Виды, о которых сообщает браузер (маячок /api/item-action). */
export const CLIENT_ACTION_KINDS = [
  'copy', 'copy_prompt', 'share', 'share_copy', 'share_prompt', 'watch_start',
] as const;

export function isClientActionKind(kind: string): kind is (typeof CLIENT_ACTION_KINDS)[number] {
  return (CLIENT_ACTION_KINDS as readonly string[]).includes(kind);
}

/** Метка ссылок дайджеста (?src=watch): по ней сервер считает переходы
 *  подписчиков — watch_click / watch_board. */
export const WATCH_SRC = 'watch';

/** «Живое» условие для таблицы действий — то же, что LIVE_JOIN для просмотров
 *  (маячок исполнен, проверка сигналами пройдена); алиас таблицы — a. */
const ACTION_LIVE_JOIN = `JOIN stat_js j ON j.day = a.day AND j.vid = a.vid
   AND NOT EXISTS (SELECT 1 FROM stat_js_flags f WHERE f.day = a.day AND f.vid = a.vid AND f.score >= ${AUTO_SCORE})`;

/** Записать действие. Роботов пишем с bot=1, визиты владельца — own=1: в
 *  цифры людей они не попадают, но след остаётся (как в stat_item_views). */
export async function trackItemAction(
  env: Env,
  v: { listingId?: string | null; kind: string; ip: string; ua: string; own?: boolean }
): Promise<void> {
  const kind = String(v.kind ?? '').trim();
  if (!(ACTION_KINDS as readonly string[]).includes(kind)) return;
  const listingId = String(v.listingId ?? '').trim().slice(0, 64);
  await ensureStatTables(env);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const ua = classifyUserAgent(v.ua);
  const vid = ua.bot ? 'bot' : await visitorId(v.ip, v.ua, day, await ensureSalt(env));
  await env.DB.prepare(
    `INSERT OR IGNORE INTO stat_actions (day, listing_id, vid, kind, bot, own, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).bind(day, listingId, vid, kind, ua.bot ? 1 : 0, (!ua.bot && v.own) ? 1 : 0, now.toISOString()).run();
}

/** Действие за период: сколько раз и сколько людей (люди — без дублей). */
export interface ActionCount { events: number; people: number }

export interface ActionStats {
  days: number;
  /** «Скопировать ссылку»: copy + copy_prompt. */
  copy: ActionCount;
  /** Из них ссылка ушла в буфер обмена (copy). */
  copyOk: ActionCount;
  /** «Поделиться»: share + share_copy + share_prompt. */
  share: ActionCount;
  /** Из них системным шерингом (share). */
  shareSystem: ActionCount;
  /** Из них текст объявления ушёл в буфер (share_copy). */
  shareCopy: ActionCount;
  /** Пришли по ссылкам дайджеста подписки: watch_click + watch_board. */
  watchArrivals: ActionCount;
  /** Из них на карточку конкретной заявки (watch_click). */
  watchClicks: ActionCount;
  /** Нажали «подписаться на направление» на сайте (ушли в бота). */
  watchStart: ActionCount;
}

/** Собрать действия людей за период. «Люди» — те же, что на всей странице
 *  (маячок + проверка сигналами, без роботов и визитов владельца), и срез по
 *  списку стран владельца применяется тем же фрагментом, что к просмотрам:
 *  методики не разъезжаются. */
export async function gatherActionStats(env: Env, days: number): Promise<ActionStats> {
  await ensureStatTables(env);
  const period = Math.max(1, Math.floor(days));
  const from = lastDays(period)[0]!;
  const live = `${ACTION_LIVE_JOIN} ${excludedCountrySql(await excludedCountries(env))}`;
  const where = `FROM stat_actions a ${live} WHERE a.day >= ? AND a.bot = 0 AND a.own = 0`;
  const count = async (kinds: readonly string[]): Promise<ActionCount> => {
    const row = (await env.DB.prepare(
      `SELECT COUNT(*) AS events, COUNT(DISTINCT a.vid) AS people ${where}
        AND a.kind IN (${kinds.map(() => '?').join(', ')})`
    ).bind(from, ...kinds).first()) as { events?: number; people?: number } | null;
    return { events: Number(row?.events ?? 0), people: Number(row?.people ?? 0) };
  };
  const [copy, copyOk, share, shareSystem, shareCopy, watchArrivals, watchClicks, watchStart] = await Promise.all([
    count(['copy', 'copy_prompt']),
    count(['copy']),
    count(['share', 'share_copy', 'share_prompt']),
    count(['share']),
    count(['share_copy']),
    count(['watch_click', 'watch_board']),
    count(['watch_click']),
    count(['watch_start']),
  ]);
  return { days: period, copy, copyOk, share, shareSystem, shareCopy, watchArrivals, watchClicks, watchStart };
}

/** Подписки на направления (/watch) и доставка дайджестов. Считает
 *  src/store.ts — там живут route_watchers и route_digest_sends; тип объявлен
 *  здесь, рядом с действиями людей: оба набора чисел отдаёт админке один роут
 *  /api/admin/engagement (вкладка «аудитория», с 0.4.89). */
export interface WatchStats {
  /** Чатов-подписчиков без админских (ADMIN_IDS) — «админы не в счёт». */
  watchers: number;
  /** Админских подписок: в цифре выше их нет, но и потерять их нельзя. */
  adminWatchers: number;
  /** Направлений под наблюдением у подписчиков-людей. */
  routes: number;
  /** Новых подписок за 7 суток (у людей). */
  newRoutes7: number;
  /** Топ направлений по числу подписчиков. */
  top: Array<{ from: string; to: string; watchers: number }>;
  /** Дайджестов доставлено за период. */
  digestsSent: number;
  /** Подписчиков, которым дайджест дошёл (без дублей). */
  digestChats: number;
  /** Направлений и заявок в доставленных дайджестах. */
  digestRoutes: number;
  digestItems: number;
  /** Чатов потеряно за период: заблокировали бота (403), подписки сняты. */
  dropped: number;
}

/**
 * Пометить (или снять пометку) визиты этого браузера как «свои».
 * Возвращает vid дня — его же исключают агрегаты. Роботов не помечаем.
 */
export async function setOwnVisitor(
  env: Env,
  v: { ip: string; ua: string },
  own: boolean
): Promise<string | null> {
  const ua = classifyUserAgent(v.ua);
  if (ua.bot) return null;
  await ensureStatTables(env);
  const day = new Date().toISOString().slice(0, 10);
  const vid = await visitorId(v.ip, v.ua, day, await ensureSalt(env));
  if (own) {
    await env.DB.prepare('INSERT OR IGNORE INTO stat_own (vid, added_at) VALUES (?, ?)')
      .bind(vid, new Date().toISOString()).run();
  } else {
    await env.DB.prepare('DELETE FROM stat_own WHERE vid = ?').bind(vid).run();
  }
  return vid;
}

/** Маячок из app.js: браузер живой. Отмечает посетителя дня как подтверждённого.
 *  `signals` — JSON с признаками браузера из маячка (параметр ?s=): посетители,
 *  набравшие AUTO_SCORE и больше, уходят в stat_js_flags и в живые агрегаты
 *  медиакита не попадают (headless-фермы тоже исполняют JS). */
/** Флаг прибора сверки с Метрикой: `?ym=1` — её счётчик загрузился,
 *  `?ym=0` — нет, всё остальное (нет параметра, мусор) — не измерено. */
export function metrikaFlag(raw: string | null | undefined): boolean | null {
  if (raw === '1') return true;
  if (raw === '0') return false;
  return null;
}

export async function confirmJsVisit(
  env: Env,
  v: {
    ip: string; ua: string; signals?: string | null; country?: string | null;
    /** Загрузился ли счётчик Яндекс.Метрики (прибор сверки, v0.4.72). */
    metrika?: boolean | null;
  }
): Promise<void> {
  const ua = classifyUserAgent(v.ua);
  if (ua.bot) return;
  await ensureStatTables(env);
  const day = new Date().toISOString().slice(0, 10);
  const vid = await visitorId(v.ip, v.ua, day, await ensureSalt(env));
  await env.DB.prepare('INSERT OR IGNORE INTO stat_js (day, vid) VALUES (?, ?)').bind(day, vid).run();
  if (v.metrika !== null && v.metrika !== undefined) {
    // «загрузилась» перевешивает «не загрузилась»: счётчик мог быть вырезан
    // на одной странице (кэш расширения) и догрузиться на другой
    // WHERE в DO UPDATE — не косметика: без него каждый повторный маячок того
    // же посетителя дня переписывал строку (прибор шлёт показание дважды на
    // каждый просмотр страницы), а D1 считает каждую перезаписанную строку.
    // Показание растёт только 0 → 1, всё остальное — перезапись того же.
    await env.DB.prepare(
      `INSERT INTO stat_js_ym (day, vid, ok, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(day, vid) DO UPDATE SET
         ok = excluded.ok, updated_at = excluded.updated_at
       WHERE ok < excluded.ok`
    ).bind(day, vid, v.metrika ? 1 : 0, new Date().toISOString()).run();
  }
  const sig = scoreClientSignals(v.signals ?? '', v.ua, v.country ?? null);
  if (sig.score >= AUTO_SCORE) {
    // Повторные маячки того же посетителя дня: оценка берётся максимальная
    // (поведение за день могло «ухудшиться»), флаг не снимаем. Но строку
    // пишем только когда оценка действительно выросла: раньше каждый маячок
    // перезаписывал её тем же значением, а D1 считает перезапись как запись.
    await env.DB.prepare(
      `INSERT INTO stat_js_flags (day, vid, score, flags, updated_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(day, vid) DO UPDATE SET
         flags = excluded.flags, score = excluded.score, updated_at = excluded.updated_at
       WHERE score < excluded.score`
    ).bind(day, vid, sig.score, sig.flags.join(','), new Date().toISOString()).run();
  }
}

/** Помнить чаты, в которых бот работает (для блока Telegram-бота). */
export async function logBotChat(env: Env, chatId: string): Promise<void> {
  await ensureStatTables(env);
  await env.DB.prepare(
    `INSERT INTO stat_bot_chats (chat_id, last_seen) VALUES (?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET last_seen = excluded.last_seen`
  ).bind(chatId, new Date().toISOString()).run();
}

/** Чистка старых сырых данных (cron, раз в сутки): храним 90 дней.
 *  Просмотры заявок — 400 дней: отчёт «Самые просматриваемые» почти «за всё
 *  время», но таблица не растёт бесконечно (строка на человека в сутки мала). */
export async function pruneVisitStats(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM stat_views WHERE day < date('now', '-90 days')"),
    // Метки маячка — 400 дней, как просмотры заявок и метки автоматов:
    // отчёт «Самые просматриваемые» джойнит stat_js за всё время хранения,
    // и обрезание в 90 дней молча выбросило бы старые просмотры из отчёта.
    env.DB.prepare("DELETE FROM stat_js WHERE day < date('now', '-400 days')"),
    env.DB.prepare("DELETE FROM stat_js_ym WHERE day < date('now', '-90 days')"),
    env.DB.prepare("DELETE FROM stat_item_views WHERE day < date('now', '-400 days')"),
    // метки автоматов живут столько же, сколько просмотры заявок: отчёт
    // «Самые просматриваемые» смотрит всё хранение, а медиакит с 0.4.85 —
    // окно 30 суток, ему хватило бы и 90 дней
    env.DB.prepare("DELETE FROM stat_js_flags WHERE day < date('now', '-400 days')"),
    // действия людей — столько же, сколько просмотры заявок: медиакит смотрит
    // окна 1/7/30 дней, но ретро-срез методики должен работать и на истории
    env.DB.prepare("DELETE FROM stat_actions WHERE day < date('now', '-400 days')"),
    // счётчик роботов — одна строка на сутки, поэтому хранится дольше сырых
    // просмотров (800 дней): удалить строку стоит столько же, сколько записать
    env.DB.prepare(
      "DELETE FROM stat_bot_views WHERE day < CAST(strftime('%Y%m%d', 'now', '-800 days') AS INTEGER)"
    ),
  ]);
}

/* ------------------------------------------------------------------ */
/* Агрегаты                                                            */
/* ------------------------------------------------------------------ */

/** День динамики: посетители и просмотры — живая аудитория (JS-маячок),
 *  auto — сколько просмотров в этот день срезано как браузерные автоматы,
 *  bots — сколько роботов отфильтровано в этот день. */
export interface AudienceDaily { day: string; uniques: number; views: number; bots: number; auto: number }

/** Просмотры живой аудитории: посетитель в этот день подтверждён JS-маячком
 *  и его браузер прошёл проверку сигналами (stat_js_flags — headless-фермы,
 *  исполняющие маячок, из живых цифр исключены).
 *  Экспорт — для отчёта просмотров заявок (src/store.ts): «человек» там тот
 *  же, что в медиаките, — браузер исполнил маячок. Без этого джойна отчёт
 *  считает ползунков с браузерными User-Agent, которые JavaScript не
 *  исполняли: владелец видел «12 просмотров» у заявки с одним настоящим. */
/**
 * Исключение стран из живых цифр — настройка владельца, а не код.
 *
 * 14.12.2026 когорта «Китай» (238 просмотров за неделю, 27 %, первое место в
 * географии, Яндекс.Метрика не загрузилась ни у одного) была срезана
 * хардкодом `EXCLUDED_COUNTRIES = ['CN']`. Владелец решение отменил: на доске
 * есть заявки с китайскими городами, люди оттуда заходят по-настоящему, и
 * резать их по стране IP — значит врать в цифрах. К тому же «Метрика не
 * загрузилась» само по себе не доказательство: mc.yandex.ru режут
 * блокировщики, а из части стран он попросту недоступен.
 *
 * Поэтому теперь: (1) по умолчанию по стране не срезается НИКТО — настройки
 * нет; (2) автоматы отсекаются по поведению, независимо от страны (проверка
 * сигналами браузера + ночная перепроверка «призраков»); (3) подозрительные
 * когорты видны в таблице диагностики; (4) если когорта всё же доказанно не
 * живая, владелец исключает её страну в админке — сразу, без деплоя, и срез
 * раскрыт сноской в медиаките.
 */
export const EXCLUDED_COUNTRIES_KEY = 'stats:excluded_countries';

/** «cn, ru» / «CN RU» → ['CN', 'RU']: регистр не важен, мусор отбрасывается. */
export function parseExcludedCountries(raw: string | null | undefined): string[] {
  const out: string[] = [];
  for (const part of String(raw ?? '').split(/[\s,;]+/)) {
    const code = part.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(code) && !out.includes(code)) out.push(code);
  }
  return out;
}

/** SQL-фрагмент среза по списку стран. Пустой список — пустая строка:
 *  никто не срезан, и запрос остаётся ровно таким, как был до 0.4.86.
 *  Джойн по stat_js (алиас j) есть у каждого использования LIVE_JOIN, в том
 *  числе там, где v — stat_item_views без колонки страны. */
export function excludedCountrySql(list: readonly string[]): string {
  const codes = list.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/.test(c));
  if (codes.length === 0) return '';
  return `AND NOT EXISTS (SELECT 1 FROM stat_views s
   WHERE s.day = j.day AND s.vid = j.vid AND s.country IN (${codes.map((c) => `'${c}'`).join(', ')}))`;
}

const EXCLUDED_TTL = 60 * 1000;
let excludedCache: { list: string[]; at: number } | null = null;

/** Сбросить кэш списка стран (тесты и сохранение настройки в админке). */
export function clearExcludedCountriesCache(): void {
  excludedCache = null;
}

/** Список владельца из settings. Ошибки чтения — пустой список: лучше не
 *  срезать никого, чем потерять живую аудиторию из-за сбоя базы. */
export async function excludedCountries(env: Env): Promise<string[]> {
  if (excludedCache && Date.now() - excludedCache.at < EXCLUDED_TTL) return excludedCache.list;
  let list: string[] = [];
  try {
    const row = (await env.DB.prepare('SELECT value FROM settings WHERE key = ?')
      .bind(EXCLUDED_COUNTRIES_KEY).first()) as { value?: unknown } | null;
    list = parseExcludedCountries(row?.value == null ? null : String(row.value));
  } catch (e) {
    console.error('excluded countries read failed', e);
    list = [];
  }
  excludedCache = { list, at: Date.now() };
  return list;
}

/** Живая аудитория: визит-сутки подтверждены JS-маячком и прошли проверку
 *  сигналами (в stat_js_flags пишет и проверка браузера, и ночная
 *  перепроверка). Среза по стране здесь нет — он добавляется из настройки
 *  владельца (excludedCountrySql) там, где её прочитали. */
export const LIVE_JOIN = `JOIN stat_js j ON j.day = v.day AND j.vid = v.vid
   AND NOT EXISTS (SELECT 1 FROM stat_js_flags f WHERE f.day = v.day AND f.vid = v.vid AND f.score >= ${AUTO_SCORE})`;

/** Сверка с Метрикой: LEFT JOIN — посетитель без показания прибора остаётся
 *  в выборке как «не измерено» (COALESCE(y.ok, -1)), иначе доля загрузок
 *  считалась бы только по тем, кто досидел на странице до проверки. */
const YM_JOIN = 'LEFT JOIN stat_js_ym y ON y.day = v.day AND y.vid = v.vid';

/* Без «своих» визитов: владелец сайта заходит на доску сам, и эти просмотры
   не должны попадать ни в медиакит, ни в оценку поискового трафика
   (повод — «РБ это я мог быть» в разборе Search Console). */
const NOT_OWN = 'AND v.vid NOT IN (SELECT vid FROM stat_own)';

/** Прибор сверки с Яндекс.Метрикой: у кого из живых посетителей загрузился
 *  её счётчик, а у кого его вырезали (блокировщик рекламы или автомат). */
export interface MetrikaCheck {
  /** Живых посетителей за период (сумма суточных) — знаменатель. */
  total: number;
  /** Счётчик Метрики загрузился. */
  loaded: number;
  /** Счётчик не загрузился. */
  blocked: number;
  /** Прибор не измерил: страница закрыта до проверки, app.js из кэша,
   *  лента ресурсов браузера пуста или переполнена. */
  unknown: number;
  loadedViews: number;
  blockedViews: number;
  /** Просмотры из дата-центров и VPN в каждой группе. */
  loadedDcViews: number;
  blockedDcViews: number;
  loadedCountries: Array<{ country: string; visitors: number }>;
  blockedCountries: Array<{ country: string; visitors: number }>;
  loadedDevices: Array<{ name: string; visitors: number }>;
  blockedDevices: Array<{ name: string; visitors: number }>;
  loadedSources: Array<{ name: string; visitors: number }>;
  blockedSources: Array<{ name: string; visitors: number }>;
}

export interface AudienceStats {
  days: number;
  generatedAt: string;
  coveredDays: number;
  avgUniques: number;
  /** Просмотры страниц — только живая аудитория. */
  views: number;
  /** Все просмотры за период, включая роботов и непрошедших JS-маячок. */
  rawViews: number;
  uniquesSum: number;
  pagesPerVisitor: string;
  botsFiltered: number;
  /** Просмотры псевдоживых посетителей: JS-маячок исполнили, но проверку
   *  сигналами браузера провалили (headless-автоматика) — срезаны. */
  autoViews: number;
  /** Сколько таких «посетителей» (сумма суточных уникальных). */
  autoVisitors: number;
  /** Срезано по списку стран владельца (настройка EXCLUDED_COUNTRIES_KEY).
   *  По умолчанию список пуст и оба числа нулевые: по стране не срезан никто. */
  countryCutViews: number;
  countryCutVisitors: number;
  /** Сам список — для сноски и методики. Поле появилось в 0.4.87, у старых
   *  снимков его нет, поэтому необязательное. */
  excludedCountries?: string[];
  /** Из строки «отсечено автоматами»: сколько срезано ночной перепроверкой
   *  (много страниц, ни одной карточки, Метрика не загрузилась). */
  ghostViews: number;
  ghostVisitors: number;
  daily: AudienceDaily[];
  countries: Array<{ country: string; views: number; share: number }>;
  dcViews: number;
  /** Сколько просмотров исключено как «свои» (владелец сайта). */
  ownViews: number;
  devices: Array<{ name: string; views: number; share: number }>;
  os: Array<{ name: string; views: number; share: number }>;
  sources: Array<{ name: string; views: number; share: number }>;
  referrers: Array<{ host: string; views: number; share: number }>;
  pages: Array<{ name: string; views: number; share: number }>;
  bot: { total: number; active: number; groups: number; privates: number };
  /** Сверка с Яндекс.Метрикой. Поле появилось в 0.4.72 — у старых снимков
   *  его нет, поэтому оно необязательное. */
  metrika?: MetrikaCheck;
}

/** Последние N дней (UTC), включая сегодня — для нулей в графике. */
export function lastDays(n: number): string[] {
  const out: string[] = [];
  const now = Date.now();
  for (let i = n - 1; i >= 0; i -= 1) {
    out.push(new Date(now - i * 86400e3).toISOString().slice(0, 10));
  }
  return out;
}

/** Собрать все агрегаты за период. */
export async function gatherVisitStats(env: Env, days: number): Promise<AudienceStats> {
  await ensureStatTables(env);
  const dayList = lastDays(days);
  const from = dayList[0]!;
  // Исключение по странам — настройка владельца (по умолчанию списка нет и
  // никто не срезан). Читаем до построения запросов: фрагмент входит в LIVE.
  const excluded = await excludedCountries(env);
  const cut = excludedCountrySql(excluded);
  const LIVE = cut ? `${LIVE_JOIN} ${cut}` : LIVE_JOIN;
  // для счётчика среза — джойн БЕЗ country-фрагмента, иначе был бы ноль
  const countryWhere = excluded.length > 0
    ? `AND v.country IN (${excluded.map((c) => `'${c}'`).join(', ')})`
    : 'AND 0';

  // порядок важен: ownRes — счётчик «своих» просмотров, botRes — чат-боты,
  // autoRes — сколько срезано браузерных автоматов (по дням)
  const [liveByDay, rawByDay, geo, dcRes, devRes, osRes, srcRes, refRes, pageRes, ownRes, botRes, autoRes,
    ymRes, ymGeoRes, ymDevRes, ymSrcRes, countryRes, ghostRes, botRollup] = await Promise.all([
    env.DB.prepare(
      `SELECT v.day, COUNT(DISTINCT v.vid) AS uniques, COUNT(*) AS views
       FROM stat_views v ${LIVE} WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} GROUP BY v.day`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT day, COUNT(*) AS total, SUM(bot) AS bots FROM stat_views WHERE day >= ? GROUP BY day`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT COALESCE(v.country, '—') AS country, COUNT(*) AS n FROM stat_views v
       ${LIVE} WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN}
       GROUP BY country ORDER BY n DESC LIMIT 15`
    ).bind(from).all(),
    env.DB.prepare(`SELECT COUNT(*) AS n FROM stat_views v ${LIVE} WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} AND v.dc = 1`).bind(from).first(),
    env.DB.prepare(
      `SELECT COALESCE(v.device, '—') AS name, COUNT(*) AS n FROM stat_views v
       ${LIVE} WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} GROUP BY device ORDER BY n DESC`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT COALESCE(v.os, '—') AS name, COUNT(*) AS n FROM stat_views v
       ${LIVE} WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} GROUP BY os ORDER BY n DESC`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT v.ref_group AS name, COUNT(*) AS n FROM stat_views v
       ${LIVE} WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} AND v.ref_group IS NOT NULL AND v.ref_group != 'Внутренние'
       GROUP BY v.ref_group ORDER BY n DESC`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT v.ref_host AS host, COUNT(*) AS n FROM stat_views v
       ${LIVE} WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} AND v.ref_host IS NOT NULL
       GROUP BY v.ref_host ORDER BY n DESC LIMIT 10`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT v.kind AS name, COUNT(*) AS n FROM stat_views v
       ${LIVE} WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} GROUP BY v.kind ORDER BY n DESC`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT COUNT(*) AS n FROM stat_views v
       WHERE v.day >= ? AND v.bot = 0 AND v.vid IN (SELECT vid FROM stat_own)`
    ).bind(from).first(),
    // группы в Telegram имеют отрицательные id, личные диалоги — положительные:
    // «чатов, с которыми работал бот» ≠ «группы-источники» (их показывают в админке)
    env.DB.prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN last_seen >= ? THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN CAST(chat_id AS INTEGER) < 0 THEN 1 ELSE 0 END) AS groups
       FROM stat_bot_chats`
    ).bind(new Date(Date.now() - days * 86400e3).toISOString()).first(),
    // псевдоживой трафик: маячок исполнили, но проверку сигналами провалили.
    // В живые цифры (LIVE_JOIN) не входит — показываем отдельной строкой.
    env.DB.prepare(
      `SELECT v.day, COUNT(*) AS views, COUNT(DISTINCT v.vid) AS visitors
       FROM stat_views v
       JOIN stat_js_flags f ON f.day = v.day AND f.vid = v.vid AND f.score >= ${AUTO_SCORE}
       WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} GROUP BY v.day`
    ).bind(from).all(),
    /* -------- сверка с Яндекс.Метрикой (v0.4.72) --------
       Ok-признак живёт в stat_js_ym; LEFT JOIN оставляет в выборке тех, у
       кого показания нет (-1 = «не измерено»). LIMIT не ставим: пар
       «группа × страна/устройство/источник» десятки, а не тысячи. */
    env.DB.prepare(
      `SELECT COALESCE(y.ok, -1) AS ok, COUNT(DISTINCT v.vid) AS visitors,
              COUNT(*) AS views, SUM(CASE WHEN v.dc = 1 THEN 1 ELSE 0 END) AS dc
       FROM stat_views v ${LIVE} ${YM_JOIN}
       WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} GROUP BY ok`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT COALESCE(y.ok, -1) AS ok, COALESCE(v.country, '—') AS name,
              COUNT(DISTINCT v.vid) AS visitors
       FROM stat_views v ${LIVE} ${YM_JOIN}
       WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN}
       GROUP BY ok, name ORDER BY ok DESC, visitors DESC`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT COALESCE(y.ok, -1) AS ok, COALESCE(v.device, '—') AS name,
              COUNT(DISTINCT v.vid) AS visitors
       FROM stat_views v ${LIVE} ${YM_JOIN}
       WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN}
       GROUP BY ok, name ORDER BY ok DESC, visitors DESC`
    ).bind(from).all(),
    env.DB.prepare(
      `SELECT COALESCE(y.ok, -1) AS ok, v.ref_group AS name,
              COUNT(DISTINCT v.vid) AS visitors
       FROM stat_views v ${LIVE} ${YM_JOIN}
       WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN}
         AND v.ref_group IS NOT NULL AND v.ref_group != 'Внутренние'
       GROUP BY ok, name ORDER BY ok DESC, visitors DESC`
    ).bind(from).all(),
    // сколько срезано решением владельца по списку стран: джойн БЕЗ
    // countryCut (иначе ноль), но с маячком и проверкой сигналами — автоматы,
    // уже срезанные как автоматы, во второй сноске не дублируются
    env.DB.prepare(
      `SELECT COUNT(*) AS views, COUNT(DISTINCT v.day || '|' || v.vid) AS visitors
       FROM stat_views v ${LIVE_JOIN}
       WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN} ${countryWhere}`
    ).bind(from).first(),
    // сколько из срезанных автоматов приходится на ночную перепроверку
    // (признак «призрака»): раскрываем отдельно, чтобы сноска не врала
    env.DB.prepare(
      `SELECT COUNT(*) AS views, COUNT(DISTINCT v.day || '|' || v.vid) AS visitors
       FROM stat_views v
       JOIN stat_js_flags f ON f.day = v.day AND f.vid = v.vid
         AND f.score >= ${AUTO_SCORE} AND instr(f.flags, '${GHOST_FLAG}') > 0
       WHERE v.day >= ? AND v.bot = 0 ${NOT_OWN}`
    ).bind(from).first(),
    // просмотры роботов с 0.4.91 живут счётчиком суток; строки stat_views с
    // bot=1, записанные до этого, ещё лежат в таблице (хранение 90 дней),
    // поэтому оба источника складываются — число не прыгает на переходе
    env.DB.prepare('SELECT day, views FROM stat_bot_views WHERE day >= ?').bind(botDayInt(from)).all(),
  ]);

  // динамика по дням — живая аудитория; роботы идут отдельным столбцом
  const liveMap = new Map<string, { views: number; uniques: number }>();
  for (const r of (liveByDay.results ?? []) as unknown as Array<{ day: string; views: number; uniques: number }>) {
    liveMap.set(String(r.day), { views: Number(r.views), uniques: Number(r.uniques ?? 0) });
  }
  const rawMap = new Map<string, { total: number; bots: number }>();
  for (const r of (rawByDay.results ?? []) as unknown as Array<{ day: string; total: number; bots: number }>) {
    rawMap.set(String(r.day), { total: Number(r.total ?? 0), bots: Number(r.bots ?? 0) });
  }
  // счётчик роботов: те же сутки, те же два числа (сырые просмотры и роботы)
  for (const r of (botRollup.results ?? []) as unknown as Array<{ day: number; views: number }>) {
    const day = botDayStr(Number(r.day));
    if (!day) continue;
    const views = Number(r.views ?? 0);
    const acc = rawMap.get(day) ?? { total: 0, bots: 0 };
    acc.total += views;
    acc.bots += views;
    rawMap.set(day, acc);
  }
  // vid солится датой, поэтому суточные уникалы суммируются без пересечений
  const autoMap = new Map<string, { views: number; visitors: number }>();
  for (const r of (autoRes.results ?? []) as unknown as Array<{ day: string; views: number; visitors: number }>) {
    autoMap.set(String(r.day), { views: Number(r.views ?? 0), visitors: Number(r.visitors ?? 0) });
  }
  const daily: AudienceDaily[] = dayList.map((day) => ({
    day,
    uniques: liveMap.get(day)?.uniques ?? 0,
    views: liveMap.get(day)?.views ?? 0,
    bots: rawMap.get(day)?.bots ?? 0,
    auto: autoMap.get(day)?.views ?? 0,
  }));

  const views = daily.reduce((a, d) => a + d.views, 0);
  const uniquesSum = daily.reduce((a, d) => a + d.uniques, 0);
  // сырые просмотры (всё, что пришло на сервер, включая роботов) — фон
  // для примечания под плитками
  const rawViews = dayList.reduce((a, day) => a + (rawMap.get(day)?.total ?? 0), 0);
  // день «покрыт», только если были живые посетители: день с одними
  // ботами данными не считаем (иначе «1 из 30» при нулевых людях)
  const coveredDays = daily.filter((d) => d.uniques > 0 || d.views > 0).length;
  // доля каждой строки от общего числа просмотров (один знак после запятой)
  const withShare = <T extends object>(rows: T[], count: (r: T) => number, total: number) =>
    rows.map((r) => ({ ...r, share: total > 0 ? Math.round((count(r) / total) * 1000) / 10 : 0 }));

  /* -------- сверка с Яндекс.Метрикой: собираем группы -------- */
  const ymGroups = new Map<number, { visitors: number; views: number; dc: number }>();
  for (const r of (ymRes.results ?? []) as unknown as Array<{ ok: number; visitors: number; views: number; dc: number }>) {
    ymGroups.set(Number(r.ok), {
      visitors: Number(r.visitors ?? 0),
      views: Number(r.views ?? 0),
      dc: Number(r.dc ?? 0),
    });
  }
  /** Топ-N строк каждой группы (ok = 1 и ok = 0); «не измерено» в разрез не идёт. */
  const ymSplit = (
    rows: Array<{ ok: number; name: string; visitors: number }>,
    limit: number
  ): Record<1 | 0, Array<{ name: string; visitors: number }>> => {
    const out: Record<1 | 0, Array<{ name: string; visitors: number }>> = { 1: [], 0: [] };
    for (const r of rows) {
      const ok = Number(r.ok);
      if (ok !== 1 && ok !== 0) continue;
      if (out[ok].length < limit) out[ok].push({ name: String(r.name), visitors: Number(r.visitors ?? 0) });
    }
    return out;
  };
  const ymCountry = ymSplit((ymGeoRes.results ?? []) as unknown as Array<{ ok: number; name: string; visitors: number }>, 5);
  const ymDevice = ymSplit((ymDevRes.results ?? []) as unknown as Array<{ ok: number; name: string; visitors: number }>, 3);
  const ymSource = ymSplit((ymSrcRes.results ?? []) as unknown as Array<{ ok: number; name: string; visitors: number }>, 4);
  const ymOf = (ok: 1 | 0 | -1, k: 'visitors' | 'views' | 'dc'): number => ymGroups.get(ok)?.[k] ?? 0;
  const metrika: MetrikaCheck = {
    total: uniquesSum,
    loaded: ymOf(1, 'visitors'),
    blocked: ymOf(0, 'visitors'),
    unknown: ymOf(-1, 'visitors'),
    loadedViews: ymOf(1, 'views'),
    blockedViews: ymOf(0, 'views'),
    loadedDcViews: ymOf(1, 'dc'),
    blockedDcViews: ymOf(0, 'dc'),
    loadedCountries: ymCountry[1].map((r) => ({ country: r.name, visitors: r.visitors })),
    blockedCountries: ymCountry[0].map((r) => ({ country: r.name, visitors: r.visitors })),
    loadedDevices: ymDevice[1],
    blockedDevices: ymDevice[0],
    loadedSources: ymSource[1],
    blockedSources: ymSource[0],
  };

  return {
    days,
    generatedAt: new Date().toISOString(),
    coveredDays,
    avgUniques: coveredDays > 0 ? Math.round(uniquesSum / coveredDays) : 0,
    views,
    rawViews,
    uniquesSum,
    pagesPerVisitor: uniquesSum > 0 ? (views / uniquesSum).toFixed(1).replace('.', ',') : '0',
    botsFiltered: daily.reduce((a, d) => a + d.bots, 0),
    autoViews: daily.reduce((a, d) => a + d.auto, 0),
    autoVisitors: dayList.reduce((a, day) => a + (autoMap.get(day)?.visitors ?? 0), 0),
    ghostViews: Number((ghostRes as { views: number } | null)?.views ?? 0),
    ghostVisitors: Number((ghostRes as { visitors: number } | null)?.visitors ?? 0),
    excludedCountries: excluded,
    countryCutViews: Number((countryRes as { views: number } | null)?.views ?? 0),
    countryCutVisitors: Number((countryRes as { visitors: number } | null)?.visitors ?? 0),
    daily,
    countries: withShare(((geo.results ?? []) as unknown as Array<{ country: string; n: number }>)
      .map((r) => ({ country: String(r.country), views: Number(r.n) })), (r) => r.views, views),
    dcViews: Number((dcRes as { n: number } | null)?.n ?? 0),
    ownViews: Number((ownRes as { n: number } | null)?.n ?? 0),
    devices: withShare(((devRes.results ?? []) as unknown as Array<{ name: string; n: number }>)
      .map((r) => ({ name: String(r.name), views: Number(r.n) })), (r) => r.views, views),
    os: withShare(((osRes.results ?? []) as unknown as Array<{ name: string; n: number }>)
      .map((r) => ({ name: String(r.name), views: Number(r.n) })), (r) => r.views, views),
    sources: withShare(((srcRes.results ?? []) as unknown as Array<{ name: string; n: number }>)
      .map((r) => ({ name: String(r.name), views: Number(r.n) })), (r) => r.views, views),
    referrers: withShare(((refRes.results ?? []) as unknown as Array<{ host: string; n: number }>)
      .map((r) => ({ host: String(r.host), views: Number(r.n) })), (r) => r.views, views),
    pages: withShare(((pageRes.results ?? []) as unknown as Array<{ name: string; n: number }>)
      .map((r) => ({ name: String(r.name), views: Number(r.n) })), (r) => r.views, views),
    bot: {
      total: Number((botRes as { total: number } | null)?.total ?? 0),
      active: Number((botRes as { active: number } | null)?.active ?? 0),
      groups: Number((botRes as { groups: number } | null)?.groups ?? 0),
      privates: Number((botRes as { total: number } | null)?.total ?? 0)
        - Number((botRes as { groups: number } | null)?.groups ?? 0),
    },
    metrika,
  };
}

/* ------------------------------------------------------------------ */
/* Цифры независимого счётчика (Яндекс.Метрика)                        */
/* ------------------------------------------------------------------ */

/**
 * Вторую цифру аудитории берём у Яндекс.Метрики — независимого счётчика,
 * который нельзя накрутить нашим же кодом. Повод: неделя 16–22.11.2026,
 * медиакит 496 живых посетителей против 145 у Метрики, и без второй цифры
 * рекламодателю нельзя показать ни ту, ни другую.
 *
 * Цифры вносит владелец вручную из отчёта Метрики «Обзор» (админка →
 * «настройки»): доступ к API Метрики — это отдельный OAuth-токен, а числа
 * нужны несколько раз в месяц. Храним одной JSON-строкой в `settings`
 * (ключ METRIKA_CHECK_KEY), поэтому деплой и миграции не нужны.
 */
export const METRIKA_CHECK_KEY = 'metrika_check';

/** Периоды медиакита, для которых вносятся цифры. */
export const METRIKA_PERIODS = [1, 7, 30] as const;

/** Что показал независимый счётчик за один период. */
export interface ExternalCount { visitors: number | null; views: number | null }

/** Все периоды и когда владелец снял цифры. */
export interface ExternalCounts { at: string | null; periods: Record<number, ExternalCount> }

/** Потолок: сто миллионов посетителей за сутки бывает только в опечатке. */
const EXTERNAL_MAX = 100_000_000;

/** Подпись периода в админке и в медиаките — как на кнопках выбора. */
export function periodLabel(days: number): string {
  return days === 1 ? '24 часа' : `${days} дней`;
}

export function emptyExternalCounts(): ExternalCounts {
  const periods: Record<number, ExternalCount> = {};
  for (const p of METRIKA_PERIODS) periods[p] = { visitors: null, views: null };
  return { at: null, periods };
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? v as Record<string, unknown> : {});

/** Разбор тела POST: пустое поле — «не вносил», дробь/минус/мусор — ошибка. */
export function parseExternalCounts(body: unknown):
  { ok: true; periods: Record<number, ExternalCount>; empty: boolean } | { ok: false; error: string } {
  const raw = obj(obj(body)['periods']);
  const periods: Record<number, ExternalCount> = {};
  let filled = false;
  for (const p of METRIKA_PERIODS) {
    const row = obj(raw[String(p)]);
    const num = (k: string): number | null | 'bad' => {
      const v = row[k];
      if (v === null || v === undefined || v === '') return null;
      if (typeof v === 'number') {
        return Number.isInteger(v) && v >= 0 && v <= EXTERNAL_MAX ? v : 'bad';
      }
      if (typeof v === 'string' && /^\d{1,9}$/.test(v.trim())) {
        const n = Number(v.trim());
        return n <= EXTERNAL_MAX ? n : 'bad';
      }
      return 'bad';
    };
    const visitors = num('visitors');
    const views = num('views');
    if (visitors === 'bad' || views === 'bad') {
      return { ok: false, error: `«${periodLabel(p)}»: нужно целое число от 0 до ${EXTERNAL_MAX} или пустое поле.` };
    }
    if (visitors !== null || views !== null) filled = true;
    periods[p] = { visitors, views };
  }
  return { ok: true, periods, empty: !filled };
}

/** Как цифры лежат в settings. */
export function encodeExternalCounts(periods: Record<number, ExternalCount>, at: string): string {
  return JSON.stringify({ at, periods: Object.fromEntries(METRIKA_PERIODS.map((p) => [String(p), periods[p] ?? { visitors: null, views: null }])) });
}

/** Чтение из settings: мусор и старые записи читаются как «ничего не внесено». */
export function decodeExternalCounts(raw: string | null | undefined): ExternalCounts {
  const empty = emptyExternalCounts();
  if (!raw) return empty;
  try {
    const v = obj(JSON.parse(raw));
    const at = typeof v['at'] === 'string' ? (v['at'] as string) : null;
    const src = obj(v['periods']);
    for (const p of METRIKA_PERIODS) {
      const row = obj(src[String(p)]);
      const n = (k: string): number | null => {
        const x = row[k];
        return typeof x === 'number' && Number.isFinite(x) && x >= 0 ? Math.round(x) : null;
      };
      empty.periods[p] = { visitors: n('visitors'), views: n('views') };
    }
    empty.at = at;
    return empty;
  } catch {
    return emptyExternalCounts();
  }
}

/** Цифры периода, который сейчас открыт в медиаките (нет — null). */
export function externalFor(all: ExternalCounts, days: number): (ExternalCount & { at: string | null }) | null {
  const row = all.periods[days];
  if (!row || (row.visitors === null && row.views === null)) return null;
  return { visitors: row.visitors, views: row.views, at: all.at };
}

/* ------------------------------------------------------------------ */
/* CSV                                                                 */
/* ------------------------------------------------------------------ */

/** Ежедневная таблица в CSV (для Excel — с BOM и точкой с запятой).
 *  auto_cut — просмотры, срезанные как браузерные автоматы. */
export function renderDailyCsv(daily: AudienceDaily[]): string {
  const lines = ['day;visitors_live;views_live;auto_cut;bots_filtered'];
  for (const d of daily) {
    lines.push(`${d.day};${d.uniques};${d.views};${d.auto};${d.bots}`);
  }
  return `\uFEFF${lines.join('\n')}\n`;
}

/* ------------------------------------------------------------------ */
/* Страница                                                            */
/* ------------------------------------------------------------------ */

/** Флаг страны по ISO-коду: 'BY' → 🇧🇾. */
export function countryFlag(code: string): string {
  if (!/^[A-Za-z]{2}$/.test(code)) return '🌐';
  return String.fromCodePoint(...[...code.toUpperCase()].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

const COUNTRY_RU: Record<string, string> = {
  BY: 'Беларусь', RU: 'Россия', PL: 'Польша', UA: 'Украина', LT: 'Литва', LV: 'Латвия',
  DE: 'Германия', US: 'Соединенные Штаты', GB: 'Великобритания', NL: 'Нидерланды',
  CZ: 'Чехия', MD: 'Молдова', GE: 'Грузия', TR: 'Турция', FI: 'Финляндия', KZ: 'Казахстан',
  HU: 'Венгрия', CA: 'Канада', SG: 'Сингапур', KR: 'Республика Корея', CN: 'Китай',
  ES: 'Испания', SE: 'Швеция', IT: 'Италия', FR: 'Франция', IL: 'Израиль', EE: 'Эстония',
};

function countryName(code: string): string {
  return COUNTRY_RU[code] ?? code;
}

function fmtDayRu(iso: string): string {
  const [, m, d] = iso.split('-');
  const months = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
  return `${Number(d)} ${months[Number(m) - 1] ?? ''}`;
}

function esc(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function sectionTable(title: string, rows: Array<{ a: string; b: string; c: string }>): string {
  if (rows.length === 0) {
    return `<h2 class="rule-head">${title}</h2><p class="plain">Пока нет данных</p>`;
  }
  return `<h2 class="rule-head">${title}</h2>
  <table class="stats-table"><thead><tr><th>${rows[0]!.a === ' ' ? '' : ''}</th><th>Просмотры</th><th>Доля</th></tr></thead>
  <tbody>${rows.map((r) => `<tr><td>${r.a}</td><td>${r.b}</td><td>${r.c}%</td></tr>`).join('')}</tbody></table>`;
}

export interface AudiencePageOpts {
  audience: AudienceStats;
  board: { onBoard: number; last30Arrived: number; last30Cities: number; views30: number } | null;
  /** Этот браузер помечен как «свой» (куки OWN_COOKIE). */
  ownExcluded?: boolean;
  /** Цифры Яндекс.Метрики за этот период, внесённые владельцем (нет — null). */
  external?: (ExternalCount & { at: string | null }) | null;
  /** Диагностика когорт по странам (diagnoseCountryCohorts): чем когорта
   *  отличается от целевой аудитории. Нет данных — секция не печатается. */
  cohorts?: CountryCohort[];
}

/** Страница «Статистика аудитории» — как в примере биржи. */
export function renderAudiencePage(opts: AudiencePageOpts): string {
  const a = opts.audience;
  const maxV = Math.max(1, ...a.daily.map((d) => d.views));
  const bars = a.daily
    .map((d) => {
      const h = Math.max(2, Math.round((d.views / maxV) * 130));
      const hu = Math.max(2, Math.round((d.uniques / maxV) * 130));
      return `<div class="media-day" title="${d.day}: ${d.uniques} уник., ${d.views} просм.">`
        + `<div class="media-bar" style="height:${hu}px"></div><div class="media-bar media-bar-views" style="height:${h}px"></div></div>`;
    })
    .join('');
  const ticks = a.daily.filter((_, i) => a.days <= 7 || i % 5 === 0).map((d) => `<span>${fmtDayRu(d.day)}</span>`).join('');

  const tiles = [
    [String(a.avgUniques), 'посетителей в день (среднее)'],
    [String(a.views), 'просмотров страниц'],
    [String(a.uniquesSum), 'сумма суточных посетителей'],
    [a.pagesPerVisitor, 'страниц на посетителя'],
    [String(a.botsFiltered), 'отфильтровано роботов'],
  ].map(([n, label]) => `<div class="media-tile"><b>${n}</b><span>${label}</span></div>`).join('');

  const board = opts.board
    ? `<h2 class="rule-head">Площадка</h2>
       <div class="media-grid">
         <div class="media-tile"><b>${opts.board.onBoard}</b><span>объявлений на доске</span></div>
         <div class="media-tile"><b>${opts.board.last30Arrived}</b><span>новых заявок за 30 дней</span></div>
         <div class="media-tile"><b>${opts.board.last30Cities}</b><span>городов в обороте</span></div>
         <div class="media-tile" title="Те же люди, что в отчёте «Самые просматриваемые»: визит, подтверждённый маячком, один человек на заявку в сутки, без роботов, владельца и браузерных автоматов. Окно — последние 30 суток, как у «новых заявок»"><b>${opts.board.views30}</b><span>просмотров карточек людьми · 30 дней</span></div>
       </div>`
    : '';

  const geo = sectionTable('География', a.countries.map((c) => ({
    a: `${countryFlag(c.country)} ${esc(countryName(c.country))}`, b: String(c.views), c: String(c.share).replace('.', ','),
  })));
  const dcNote = a.dcViews > 0 ? `<p class="plain">Из них через VPN / дата-центры: ${a.dcViews} просмотров.</p>` : '';
  // примечание под плитками: живая аудитория на фоне сырых логов,
  // чтобы цифры не «мозолили глаза» без объяснения
  const rawNote = a.views > 0
    ? `<p class="plain">Все цифры на странице — только живая аудитория: посетители, чей браузер исполнил JavaScript. Сырых просмотров за период — ${a.rawViews}, из них живых — ${a.views}; остальные — роботы и скрипты (${a.botsFiltered} отфильтровано по User-Agent, часть идёт с браузерными User-Agent и отсечена маячком) и посетители с выключенным JavaScript.</p>`
    : `<p class="plain">За период не зафиксировано живых посетителей (браузер с JavaScript) — показывать нечего. Сырых просмотров — ${a.rawViews}, роботов отфильтровано — ${a.botsFiltered}.</p>`;
  // псевдоживой трафик: исполнили JS-маячок, но провалили проверку сигналами
  // браузера (headless-фермы на резидентных прокси — повод: «буст Америки»
  // в неделе 10–16.11, США 22→374 просмотра). Числа не прячем: срез показан
  // отдельной строкой, в живые цифры он не входит.
  const autoNote = a.autoViews > 0
    ? `<p class="plain">Отсечено как браузерные автоматы: ${a.autoViews} ${plural(a.autoViews, 'просмотр', 'просмотра', 'просмотров')} у ${a.autoVisitors} ${plural(a.autoVisitors, 'псевдопосетителя', 'псевдопосетителей', 'псевдопосетителей')}. Эти браузеры исполнили JavaScript-маячок, но не прошли проверку сигналами (флаг автоматизации, нулевой экран, пустые языки, несовпадение часового пояса, платформы и страны) — в живые цифры они не входят.${
        a.ghostViews > 0
          ? ` Из них ночная перепроверка отсекла ${a.ghostViews} ${plural(a.ghostViews, 'просмотр', 'просмотра', 'просмотров')} у ${a.ghostVisitors} ${plural(a.ghostVisitors, 'посетителя', 'посетителей', 'посетителей')}: ${GHOST_MIN_VIEWS}+ страниц за сутки, ни одного просмотра карточки и ни одной загрузки Яндекс.Метрики.`
          : ''
      }</p>`
    : '';
  // псевдоживые по списку стран: сигнал формально пройден, но когорта не
  // целевая и Метрику не грузит вовсе — срез решением владельца, число не
  // прячем (сноска), в живые цифры не входит
  const countryNote = a.countryCutViews > 0
    ? `<p class="plain">Отсечено по вашему списку стран (${esc((a.excludedCountries ?? []).join(', '))}): ${a.countryCutViews} ${plural(a.countryCutViews, 'просмотр', 'просмотра', 'просмотров')} у ${a.countryCutVisitors} ${plural(a.countryCutVisitors, 'посетителя', 'посетителей', 'посетителей')} за период — в живых цифрах выше их нет. Список задаётся в админке («настройки» → «Исключение стран из живых цифр») и по умолчанию пуст: по стране не срезается никто, автоматы отсекаются по поведению.</p>`
    : '';
  // «не считать меня»: владелец сайта заходит на доску сам, и без пометки его
  // просмотры выглядят как аудитория (повод — «РБ это я мог быть» в разборе
  // Search Console). Цифры выше уже без помеченных визитов.
  const ownNote = a.ownViews > 0 || opts.ownExcluded
    ? `<p class="plain">Из цифр исключены помеченные визиты владельца${a.ownViews > 0 ? `: ${a.ownViews} ${plural(a.ownViews, 'просмотр', 'просмотра', 'просмотров')} за период` : ''}. ${
        opts.ownExcluded
          ? 'Этот браузер помечен — новые просмотры тоже не считаются.'
          : 'Кнопка «Не считать мои визиты» выше помечает этот браузер.'
      }</p>`
    : '';

  // Диагностика когорт (рычаг №4): признаки, по которым принималось решение
  // о срезе китайской когорты, показаны по всем странам — следующее решение
  // принимается по таблице, а не на глаз.
  const cohortSection = (() => {
    const list = opts.cohorts ?? [];
    if (list.length === 0) return '';
    const pct = (n: number) => `${Math.round(n * 100)}%`;
    const rows = list.map((c) => `<tr${c.excluded ? ' class="row-excluded"' : c.suspect ? ' class="row-suspect"' : ''}>`
      + `<td>${countryFlag(c.country)} ${esc(countryName(c.country))}</td>`
      + `<td>${c.views}</td><td>${c.visitors}</td><td>${c.viewsPerVisitor}</td>`
      + `<td>${c.ymOk > 0 ? `${c.ymOk} (${pct(c.ymOk / Math.max(1, c.ymOk + c.ymBlocked))})` : '0'}</td>`
      + `<td>${c.itemViews}${c.itemViews > 0 ? ` · концентрация ${pct(c.topListingShare)}` : ''}</td>`
      + `<td>${c.autoVisitors}${c.ghostVisitors > 0 ? ` (ночная ${c.ghostVisitors})` : ''}</td>`
      + `<td>${esc(c.verdict)}</td></tr>`).join('');
    const suspects = list.filter((c) => c.suspect && !c.excluded);
    return `<h2 class="rule-head">Диагностика когорт по странам</h2>
  <table class="stats-table stats-table-wide">
    <thead><tr><th>Страна</th><th>Просмотры</th><th>Посетители</th><th>Стр/пос</th><th>Метрика загрузилась</th><th>Просмотры карточек</th><th>Отсечено автоматами</th><th>Вердикт</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <p class="plain">Как читать: вердикт ставится по поведению когорты — доля уже отсечённых автоматов и призраков, страницы на посетителя и просмотры карточек (порог: посетителей не меньше ${COHORT_MIN_VISITORS}, подозрительно при доле автоматов от ${pct(COHORT_FARM_AUTO)} либо при ${COHORT_FARM_PAGES}+ страницах на посетителя и доле карточек не выше ${pct(COHORT_FARM_ITEMS)}). Колонка «Метрика загрузилась» — справка, а не приговор: счётчик режут блокировщики рекламы, а из части стран mc.yandex.ru недоступен и у живых людей, поэтому ноль загрузок сам по себе когорту не обвиняет. Концентрация показывает, сколько просмотров карточек когорты приходится на одну заявку: у людей заявки разные, обходчики долбятся в одну-две.</p>
  ${suspects.length > 0
    ? `<p class="plain"><b>Кандидаты на срез</b> (решение за владельцем): ${suspects.map((c) => `${countryFlag(c.country)} ${esc(countryName(c.country))} — ${c.views} ${plural(c.views, 'просмотр', 'просмотра', 'просмотров')} у ${c.visitors}`).join('; ')}. Исключить страну из живых цифр можно в админке: «настройки» → «Исключение стран». Пока список пуст, по стране не срезан никто.</p>`
    : '<p class="plain">Кандидатов на срез нет: остальные когорты похожи на целевую аудиторию. Список исключённых стран пуст — по стране не срезан никто.</p>'}`;
  })();

  const devices = sectionTable('Устройства', a.devices.map((d) => ({ a: esc(d.name), b: String(d.views), c: String(d.share).replace('.', ',') })));
  const os = sectionTable('Операционные системы', a.os.map((d) => ({ a: esc(d.name), b: String(d.views), c: String(d.share).replace('.', ',') })));
  const sources = sectionTable('Источники трафика', a.sources.map((d) => ({ a: esc(d.name), b: String(d.views), c: String(d.share).replace('.', ',') })));
  const referrers = sectionTable('Основные источники', a.referrers.map((d) => ({ a: esc(d.host), b: String(d.views), c: String(d.share).replace('.', ',') })));
  const pages = sectionTable('Страницы', a.pages.map((d) => ({ a: esc(d.name), b: String(d.views), c: String(d.share).replace('.', ',') })));

  const dayRows = a.daily.slice().reverse().map((d) =>
    `<tr><td class="mono">${d.day}</td><td>${d.uniques}</td><td>${d.views}</td><td>${d.auto}</td><td>${d.bots}</td></tr>`).join('');

  const period = (n: number) => `<a class="media-period${a.days === n ? ' on' : ''}" href="/mediakit?days=${n}">${n === 1 ? '24 часа' : `${n} дней`}</a>`;

  /* -------- сверка с Яндекс.Метрикой (v0.4.72) -------- */
  const mk = a.metrika;
  const mkHead = '<h2 class="rule-head">Сверка с Яндекс.Метрикой</h2>';
  const mkWhy = `<p class="plain">Наш маячок живёт в том же домене, и блокировщики рекламы его не вырезают; счётчик Метрики (${METRIKA_ID}) грузится с чужого домена mc.yandex.ru — его режут и расширения у людей, и браузеры-автоматы. Поэтому с версии 0.4.72 маячок через несколько секунд после открытия страницы смотрит в ленту ресурсов браузера и докладывает, загрузилась ли Метрика: по доле загрузок видно, какую часть нашей аудитории независимый счётчик не видит и кто эти посетители.</p>`;
  const mkRows = (rows: Array<{ name: string; visitors: number }>) =>
    (rows.length > 0 ? rows.map((r) => `${esc(r.name)} ${r.visitors}`).join(' · ') : '—');
  const mkGeo = (rows: Array<{ country: string; visitors: number }>) =>
    (rows.length > 0 ? rows.map((r) => `${countryFlag(r.country)} ${esc(countryName(r.country))} ${r.visitors}`).join(' · ') : '—');
  // вторая цифра аудитории — независимая (Яндекс.Метрика), вносит владелец
  const ext = opts.external ?? null;
  const externalBlock = (() => {
    if (!ext) {
      return '<p class="plain">Независимая цифра Яндекс.Метрики не внесена: в админке, вкладка «настройки» → «Сверка с Яндекс.Метрикой», впишите, что показал её отчёт «Обзор» за этот период. Тогда обе цифры печатаются рядом — с поправкой на разную методику.</p>';
    }
    const row = (label: string, mine: string, their: string) => `<tr><td>${label}</td><td>${mine}</td><td>${their}</td></tr>`;
    const dash = (n: number | null) => (n === null ? '—' : String(n));
    const theirsPerDay = ext.visitors === null ? null : Math.round(ext.visitors / Math.max(1, a.days));
    const at = ext.at
      ? ` Цифры сняты из интерфейса Метрики и внесены ${fmtDayRu(ext.at.slice(0, 10))} ${ext.at.slice(0, 4)} года — сверяйте период.`
      : '';
    return `<table class="stats-table stats-table-wide">
      <thead><tr><th>За ${periodLabel(a.days)}</th><th>наш счётчик</th><th>Яндекс.Метрика (${METRIKA_ID})</th></tr></thead>
      <tbody>
        ${row('Посетителей в день (среднее)', String(a.avgUniques), dash(theirsPerDay))}
        ${row('Уникальных за период', `${a.uniquesSum} — сумма суточных`, ext.visitors === null ? '—' : `${ext.visitors} — без дублей за период`)}
        ${row('Просмотров', String(a.views), dash(ext.views))}
      </tbody>
    </table>
    <p class="plain">Сопоставимая строка — «посетителей в день»: Метрика считает уникальных за весь период (один человек в понедельник и в четверг — один посетитель), наш счётчик — сумму суточных уникальных, поэтому в строке «уникальных за период» наше число больше даже на тех же самых людях. Просмотры мы считаем только для контентных страниц доски: /admin и «страница не найдена» в них не входят, а в Метрике входят.${at}</p>`;
  })();

  const metrikaSection = (() => {
    if (!mk || mk.loaded + mk.blocked === 0) {
      const none = mk && mk.unknown > 0
        ? `Показаний прибора пока нет: ${mk.unknown} ${plural(mk.unknown, 'посетитель', 'посетителя', 'посетителей')} за период закрыли страницу раньше проверки или пришли со старым app.js из кэша. Доля загрузок появится, когда наберётся день-два данных.`
        : 'Показаний ещё нет: прибор заработал с этой версии, цифры появятся через день-два.';
      return `${mkHead}${externalBlock}${mkWhy}<p class="plain">${none}</p>`;
    }
    const measured = mk.loaded + mk.blocked;
    const pct = (n: number) => String(Math.round((n / measured) * 1000) / 10).replace('.', ',');
    const per = (views: number, visitors: number) => (visitors > 0 ? (views / visitors).toFixed(1).replace('.', ',') : '—');
    const dcShare = (dc: number, views: number) => (views > 0 ? `${Math.round((dc / views) * 100)}%` : '—');
    return `${mkHead}${externalBlock}${mkWhy}
    <table class="stats-table stats-table-wide">
      <thead><tr><th> </th><th>Метрика загрузилась</th><th>Не загрузилась</th></tr></thead>
      <tbody>
        <tr><td>Посетителей</td><td><b>${mk.loaded}</b> · ${pct(mk.loaded)}% измеренных</td><td><b>${mk.blocked}</b> · ${pct(mk.blocked)}%</td></tr>
        <tr><td>Просмотров</td><td>${mk.loadedViews}</td><td>${mk.blockedViews}</td></tr>
        <tr><td>Страниц на посетителя</td><td>${per(mk.loadedViews, mk.loaded)}</td><td>${per(mk.blockedViews, mk.blocked)}</td></tr>
        <tr><td>Просмотров из дата-центров и VPN</td><td>${mk.loadedDcViews} · ${dcShare(mk.loadedDcViews, mk.loadedViews)}</td><td>${mk.blockedDcViews} · ${dcShare(mk.blockedDcViews, mk.blockedViews)}</td></tr>
        <tr><td>Страны</td><td>${mkGeo(mk.loadedCountries)}</td><td>${mkGeo(mk.blockedCountries)}</td></tr>
        <tr><td>Устройства</td><td>${mkRows(mk.loadedDevices)}</td><td>${mkRows(mk.blockedDevices)}</td></tr>
        <tr><td>Источники</td><td>${mkRows(mk.loadedSources)}</td><td>${mkRows(mk.blockedSources)}</td></tr>
      </tbody>
    </table>
    <p class="plain">Как читать: если «не загрузилась» — это Беларусь, телефоны, заходы из Telegram и две-три страницы на посетителя, значит Метрику режут блокировщики рекламы и наша цифра ближе к правде. Если там чужие страны, дата-центры и одна страница на посетителя — в «живых» сидят браузеры-автоматы, и доверять надо цифре Метрики.</p>
    ${mk.unknown > 0 ? `<p class="plain">Не измерено: ${mk.unknown} ${plural(mk.unknown, 'посетитель', 'посетителя', 'посетителей')} из ${mk.total} — страница закрыта раньше проверки, app.js пришёл из кэша без прибора или ленту ресурсов браузера прочитать не удалось. В долю загрузок они не входят.</p>` : ''}`;
  })();

  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>Статистика аудитории — попутка.</title>
<link rel="icon" href="/favicon.ico" sizes="48x48">
<link rel="stylesheet" href="/styles.css">
<style>
  .media-wrap { max-width: 960px; margin: 0 auto; padding: 28px 20px 48px; }
  .media-top { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; justify-content: space-between; margin: 10px 0 4px; }
  .media-periods { display: flex; gap: 6px; }
  .media-period { border: 1px solid var(--line); border-radius: 8px; padding: 5px 12px; font-size: 14px; text-decoration: none; color: var(--ink); }
  .media-period.on { background: var(--ink); color: var(--paper); border-color: var(--ink); }
  .media-actions { display: flex; gap: 6px; }
  .media-actions a, .media-actions button { border: 1px solid var(--line); background: var(--card); border-radius: 8px; padding: 5px 12px; font-size: 14px; color: var(--ink); text-decoration: none; cursor: pointer; }
  .media-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 10px; margin: 16px 0; }
  .media-tile { border: 1px solid var(--line); background: var(--card); border-radius: 10px; padding: 12px 14px; }
  .media-tile b { display: block; font-family: var(--serif); font-size: 24px; line-height: 1.15; }
  .media-tile span { font-size: 12.5px; color: var(--ink-soft); }
  .media-chart { display: flex; align-items: flex-end; gap: 4px; height: 150px; border-bottom: 1px solid var(--line-strong); padding-top: 8px; margin: 12px 0 4px; }
  .media-day { flex: 1; display: flex; align-items: flex-end; gap: 2px; height: 100%; }
  /* print-color-adjust: без него Chrome/Сафари при печати выкидывают фоны — столбики
     графика превращаются в пустоту (жалоба с прода). exact = печатать как на экране. */
  .media-bar { flex: 1; background: var(--accent); border-radius: 3px 3px 0 0; min-height: 2px; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  .media-bar-views { background: var(--line-strong); opacity: .45; }
  .media-ticks { display: flex; gap: 4px; font-size: 11px; color: var(--ink-soft); }
  .media-ticks span { flex: 1; text-align: center; }
  .media-legend { font-size: 13px; color: var(--ink-soft); margin-bottom: 6px; }
  .media-legend i { display: inline-block; width: 10px; height: 10px; border-radius: 2px; margin: 0 4px 0 10px; vertical-align: middle; font-style: normal; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  @media print { .media-actions { display: none; } }
</style>
</head>
<body>
<main class="media-wrap">
  <p class="doc-date">попутка. · статистика аудитории · сформировано ${fmtDayRu(a.generatedAt.slice(0, 10))}, ${a.generatedAt.slice(11, 16)} UTC</p>
  <div class="media-top">
    <div class="media-periods">${period(1)}${period(7)}${period(30)}</div>
    <div class="media-actions">
      <a href="/mediakit/export.csv?days=${a.days}">Скачать CSV</a>
      <button type="button" onclick="window.print()">Печать / PDF</button>
      <form method="post" action="/mediakit/own-visits?days=${a.days}" style="display:inline"><button type="submit" title="Помеченные визиты не попадают в цифры на этой странице">${opts.ownExcluded ? 'Снова считать мои визиты' : 'Не считать мои визиты'}</button></form>
      <form method="post" action="/mediakit/logout" style="display:inline"><button type="submit">Выйти</button></form>
    </div>
  </div>
  <p class="plain">Период покрыт данными на ${a.coveredDays} из ${a.days} дн. Статистика по текущей методике собирается с первого дня после обновления.</p>

  <div class="media-grid">${tiles}</div>
  ${rawNote}
  ${autoNote}
  ${countryNote}
  ${ownNote}

  ${board}

  ${metrikaSection}

  <h2 class="rule-head">Динамика по дням</h2>
  <div class="media-legend">Уникальные посетители<i style="background:var(--accent)"></i> Просмотры страниц<i style="background:var(--line-strong);opacity:.45"></i></div>
  <div class="media-chart">${bars}</div>
  <div class="media-ticks">${ticks}</div>

  ${geo}${dcNote}
  ${cohortSection}
  ${devices}
  ${os}
  ${sources}
  ${referrers}
  ${pages}

  <h2 class="rule-head">Telegram-бот (@parcel_transfer_bot)</h2>
  <p class="plain">Чатов, с которыми бот работал: <b>${a.bot.total}</b> (групп — ${a.bot.groups}, личных диалогов — ${a.bot.privates}) · активных за период: <b>${a.bot.active}</b></p>

  <h2 class="rule-head">Динамика по дням (таблица)</h2>
  <table class="stats-table stats-table-wide">
    <thead><tr><th>Дата</th><th>Живые посетители</th><th>Просмотры страниц</th><th>Отсечено автоматов</th><th>Роботов отфильтровано</th></tr></thead>
    <tbody>${dayRows}</tbody>
  </table>

  <h2 class="rule-head">Методика подсчёта</h2>
  <ul class="plain-list">
    <li>Учитываются только люди: поисковые роботы, превью ссылок в мессенджерах, ИИ-краулеры, скрипты и мониторинги определяются по User-Agent и исключаются (но считаются в «отфильтровано роботов»).</li>
    <li>Уникальный посетитель — обезличенный суточный идентификатор (хеш соли, даты, IP-адреса и браузера; сам IP не хранится). За период выводится сумма и среднее суточных значений.</li>
    <li>Просмотр страницы засчитывается при каждом открытии страниц доски (включая ответы из CDN-кэша), если браузер посетителя подтвердил себя JavaScript-маячком.</li>
    <li>«Просмотров карточек людьми · 30 дней» — сколько раз живые люди открывали карточки заявок за последние 30 суток: один человек на одну заявку в сутки, без роботов, визитов владельца и браузерных автоматов; считаются и прямые заходы (из поиска и мессенджеров), и клики по доске. Заход считается живым только после подтверждения маячком: превью ссылок в мессенджерах и иные загрузки карточки без JavaScript — не люди (до 0.4.85 они попадали в счётчик, и он к тому же не имел окна — «накапливался с момента включения», поэтому старые отчёты с этой цифрой несравнимы с новыми).</li>
    <li>Живой посетитель — чей браузер выполнил JavaScript страницы (маячок в app.js и на SEO-страницах) и прошёл проверку сигналами браузера. Все показатели страницы — плитки, график, таблицы и CSV — считаются по живой аудитории; сырые просмотры и отфильтрованные роботы — в примечании под плитками.</li>
    <li>По стране не срезается никто: список исключённых стран — настройка владельца в админке («настройки» → «Исключение стран из живых цифр»), по умолчанию он пуст. Хардкод страны (в 0.4.86 — CN) убран в 0.4.87: на доске есть заявки с китайскими городами, люди оттуда заходят по-настоящему, а «Яндекс.Метрика не загрузилась» доказательством не является — её режут блокировщики, а из части стран mc.yandex.ru недоступен. Если владелец задаёт список, визит-сутки из этих стран не считаются живыми, а число срезанного печатается сноской под плитками.</li>
    <li>Ночная перепроверка (с 0.4.86): визит-сутки, где маячок исполнен, открыто ${GHOST_MIN_VIEWS} и больше страниц, но нет ни одного просмотра карточки и ни одной загрузки Яндекс.Метрики, помечаются флагом «${GHOST_FLAG}» и прибавляются к числу отсечённых браузерных автоматов (в сноске под плитками раскрыто отдельной фразой) — так дожимаются обходчики, которые научились подделывать сигналы браузера. Живой человек так почти не ходит: он либо открывает карточку, либо смотрит одну-три страницы.</li>
    <li>Таблица признаков когорт печатается под географией: доля загрузок Метрики, просмотры карточек, концентрация на одной заявке, страницы на посетителя и число уже отсечённых автоматов. По этим же признакам принималось решение о срезе когорты CN; таблица показывает, есть ли кандидаты на срез сейчас.</li>
    <li>Проверка сигналами: маячок передаёт признак автоматизации (navigator.webdriver), размер экрана и плотность пикселей, языки браузера, число ядер процессора, поддержку касаний, платформу и часовой пояс. Скраперы и фермы на резидентных прокси JavaScript исполняют, но выдают себя этими сигналами — их просмотры исключаются из живых цифр и показываются отдельно («Отсечено автоматов»). Оценка мягкая: для исключения нужно несколько несовпадений сразу, настоящий посетитель с необычным браузером не отсекается.</li>
    <li>География, устройства, операционные системы, источники и страницы считаются только по живой аудитории (подтверждённой маячком): боты, подделывающие браузерные User-Agent, приходят в основном из дата-центров и сильно искажают сырую картину.</li>
    <li>География — по IP-адресу (Cloudflare). Посетители через VPN учитываются по стране VPN-сервера и отмечаются отдельной строкой.</li>
    <li>Источник трафика определяется по заголовку Referer при входе на сайт; переходы внутри сайта не считаются.</li>
    <li>Сверка с Яндекс.Метрикой: маячок смотрит в ленту ресурсов браузера (через 3 и 12 секунд после открытия страницы) и сообщает, загрузился ли её счётчик с mc.yandex.ru. Доля считается только по измеренным: посетители без показания (страница закрыта раньше проверки, app.js из кэша без прибора, лента ресурсов пуста или переполнена) показаны отдельной строкой «не измерено» и в долю не входят.</li>
    <li>Даты — по UTC. Сырые данные хранятся 90 дней, затем удаляются.</li>
    <li>Действия людей на карточках (копирование ссылки, «поделиться»), подписки на направления и переходы по еженедельному дайджесту с 0.4.89 считаются отдельно и видны в админке, вкладка «аудитория»: эта страница — витрина для рекламодателя, рабочие цифры вовлечения на ней не печатаются.</li>
  </ul>

  <form method="post" action="/mediakit/logout" style="margin-top:24px">
    <button type="submit" class="btn btn-line btn-sm">выйти</button>
  </form>
</main>
</body>
</html>`;
}
