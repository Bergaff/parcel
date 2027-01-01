import {missingStats,postStats,pruneMissing,recordMissing} from './seo-traffic';
import {indexKey,type Coverage} from './inspection';
import { CALLBACK, GSC_COOKIE, startGoogle, finishGoogle, googleStatus, selectGoogle, disconnectGoogle } from './google-console';
import { Hono } from 'hono';
import type { Env, ListingInput, ListingType } from './types';
import { normalizeCity, parseRecurring } from './parser';
import { renderListingsCsv } from './listing-csv';
import { restoreSeoTables, saveRouteDays, STALE_BOARD_DAYS, addReport, archiveExpired, autoPublishStats, clearRejected, countPending, createListing, createListingSafe, deleteListing, deleteListings, deleteMatchRun, deleteSetting, findDuplicate, listForDuplicateSweep, ensureChatLinksTable, findRelated, gatherWatchStats, getChatLinks, getSetting, isAdminOrigin, isHiddenRequestInput, lastAiRunAt, lastSerpCheckAt, listAiRuns, listDailyStats, listCarryStats, carryCategoryBoard, itemViewWindows, listMostViewed, listTopUsernames, listRejected, listSerpHistory, listSerpQueries, isPersonOrigin, listPending, loadStatsSnapshots, pruneDuplicatePending, pruneMatchRuns, pruneRejected, pruneStalePending, archiveFarDepartures, publicListing, relatedListings, getCounts, getListingById, bumpListingView, getMatchRun, listAdminBoard, listAllForExport, countFarDepartures, countStaleBoard, listForMatching, listMatchRuns, listListings, listSourceChats, resetForumStats, saveMatchRun, scrubContactUsernames, setListingPin, setSetting, updateListing, updateListingStatus, upsertChatLink } from './store';
import { holdReasons } from './auto-publish';
import type { SerpCheck } from './store';
import { checkYandex, collectGrowth, growthHistory, growthReport } from './growth';
import { sendSeoReport } from './telegram';
import { runAiVisibilityCheck, runSerpCheck, siteDomain } from './seo-watch';
import { buildCarryHubPage, buildCarryPage, buildLlmsTxt, carryOgSpec, carryWordsFor } from './seo-carry';
import { carryPaths, resolveCarryPage } from './carry-pages';
import { checkMediaCredentials, gatherMediaStats, getCookie, isMediaAuthed, mediaCookieValue, renderLoginPage } from './mediakit';
import {
  clearExcludedCountriesCache, confirmJsVisit, decodeExternalCounts, diagnoseCountryCohorts,
  encodeExternalCounts, EXCLUDED_COUNTRIES_KEY, externalFor, flagGhostVisits, gatherActionStats,
  gatherVisitStats, isClientActionKind, isTrackablePage, parseExcludedCountries,
  METRIKA_CHECK_KEY, metrikaFlag, OWN_COOKIE, parseExternalCounts, pruneVisitStats, renderAudiencePage,
  setOwnVisitor, renderDailyCsv, trackPageView, trackItemView, trackItemAction, WATCH_SRC,
} from './visit-stats';
import { getIp, rateLimit, sanitizeCity, sanitizeText, escapeHtml, hasContactHint, isRussianCity, mskTodayIso, normalizeContacts, countryInsteadOfCity, countryNotCityMessage } from './util';
import { groupDuplicates } from './dedupe';
import { contactKeyOf, filterHiddenPairs, formatMatchDigest, listingSnapshot, loadHiddenContacts, pairListings, setHiddenContacts } from './match';
import { cleanRides } from './ride';
import { growthRoutes, buildDayPage } from './seo-routes';
import { forumReachStats, handleTelegramUpdate, notifyAdmins, notifyAdminsConflict, notifyAdminsDigest, notifyAdminsHiddenRequest, notifyAdminsReport, notifyListingPublished, sendRouteDigests } from './telegram';
import { renderOgImage, renderRouteOg } from './og';
import { cacheableStatus, edgeCache, edgeCacheControl, edgeCacheKey, edgeCacheTtl } from './edge-cache';
import { METRIKA_SNIPPET } from './metrika';
import { adsTxt } from './ads';
import { SITE_VERSION } from './version';
import {
  buildCitiesIndexPage, buildCityPage, buildItemsSitemap, buildPagesSitemap,
  buildCountryPage, buildRoutePage, buildRoutesIndexPage, buildRoutesSitemap, buildSitemapXml,
  cityAliasSlug, cityOgSpec, cityPathFor, resolveCity, resolveRoute, resolveRouteAlias,
  routeOgSpec, routePathFor,
} from './seo-routes';
import { buildHomePage, buildItemPage, buildNotFoundPage, buildStaticPage, buildStatsPage, buildMonthStatsPage, siteOrigin, STATIC_PAGES } from './pages';
import { blogPage } from './blog';
import { blogPaths, posts } from './blog-catalog';
import { queuePaths, flushIndexNow, getIndexNowKey, KEY_LOCATION_PATH } from './indexnow';
import { currentPeriod } from './format';
import { aggregateDaily, listMonthStats, refreshStats, regenerateMonthSummary, statsPostText } from './stats';

const app = new Hono<{ Bindings: Env }>();

/* ---------------------- CORS для Pages -> Worker -------------- */
/* Нужно, когда страница на Pages (pages.dev или свой домен),
   а API и бот на отдельном воркере (workers.dev или поддомен). */

app.use('/api/*', async (c, next) => {
  const origin = c.req.header('Origin') ?? '';
  if (origin) {
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');
    c.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    c.header('Access-Control-Max-Age', '86400');
  }
  if (c.req.method === 'OPTIONS') {
    // Важно: c.body(), а не new Response() — иначе заголовки, установленные
    // через c.header(), не попадут в ответ, и браузер заблокирует запрос (CORS).
    return c.body(null, 204);
  }
  await next();
  /* IndexNow: после любого мутирующего запроса сливаем очередь адресов —
     новое, правленое или одобренное объявление уходит в Яндекс и Bing сразу,
     а не «когда дойдёт краулер». Ответ пользователя этого не ждёт (waitUntil),
     а если сеть не ответила — адреса останутся в очереди до следующего раза. */
  if (c.req.method !== 'GET' && c.req.method !== 'OPTIONS') {
    const task = flushIndexNow(c.env, siteOrigin(c.env, c.req.url)).catch(() => undefined);
    try {
      c.executionCtx.waitUntil(task);
    } catch {
      /* нет ExecutionContext (например, в тестах) — очередь дольёт cron */
    }
  }
});

/* ------------- Статистика аудитории (медиакит) ---------------- */
/* Каждый просмотр контентной страницы пишем в stat_views: воркер видит
   запросы и при попадании edge-кэша (кэш программный, внутри воркера).
   Роботы тоже пишутся (bot=1) — считаются «отфильтрованными». Пишем
   после ответа (waitUntil), чтобы не задерживать страницу. */
app.use('*', async (c, next) => {
  await next();
  try {
    if (c.req.method==='GET' && c.res.status===404)
      c.executionCtx.waitUntil(recordMissing(c.env,c.req.raw).catch(()=>undefined));
    if (c.req.method !== 'GET' || c.res.status >= 400 || c.res.status < 200) return;
    const url = new URL(c.req.url);
    const path = url.pathname;
    if (!isTrackablePage(path)) return;
    // Приход по еженедельному дайджесту подписки (?src=watch): Telegram не
    // отдаёт прочтение сообщения, поэтому «сколько смотрят» измеряется
    // переходами по ссылкам дайджеста.
    const fromWatch = url.searchParams.get('src') === WATCH_SRC;
    const cf = (c.req.raw as { cf?: { country?: string; asOrganization?: string } }).cf;
    const ip = getIp(c);
    const ua = c.req.header('user-agent') ?? '';
    // браузер владельца помечен кукой из /mediakit — такие просмотры
    // не попадают ни в цифры медиакита, ни в отчёт по заявкам
    const own = getCookie(c.req.raw, OWN_COOKIE) === '1';
    c.executionCtx.waitUntil(trackPageView(c.env, {
      path, ip, ua,
      country: cf?.country ?? null,
      asOrg: cf?.asOrganization ?? null,
      referer: c.req.header('referer') ?? null,
      own,
    }));
    // Заход на карточку — в счётчик конкретной заявки («Самые просматриваемые»).
    // Здесь ловятся прямые и поисковые визиты на /item/:id (SSR); клики внутри
    // сайта досчитывает API-роут. Дедупликация «человек-заявка-сутки» — в таблице.
    if (path.startsWith('/item/')) {
      const listingId = decodeURIComponent(path.slice('/item/'.length));
      c.executionCtx.waitUntil(trackItemView(c.env, { listingId, ip, ua, own }).catch(() => undefined));
      if (fromWatch) {
        c.executionCtx.waitUntil(trackItemAction(c.env, {
          listingId, kind: 'watch_click', ip, ua, own,
        }).catch(() => undefined));
      }
    } else if (fromWatch) {
      // ссылка дайджеста «все по направлению» ведёт на доску с фильтром
      c.executionCtx.waitUntil(trackItemAction(c.env, {
        listingId: '', kind: 'watch_board', ip, ua, own,
      }).catch(() => undefined));
    }
  } catch { /* статистика не должна ломать сайт */ }
});

/* Маячок «браузер живой»: app.js и SEO-страницы дёргают его при загрузке
   страницы — посетитель дня помечается как подтверждённый JavaScript-ом.
   Параметр ?s= несёт сигналы браузера (JSON: webdriver, экран, языки,
   часовой пояс, платформа): headless-фермы на резидентных прокси маячок
   исполняют, но проваливают проверку сигналами и в живую аудиторию не
   попадают (повод — псевдоживой «буст Америки» в неделе 10–16.11).
   GET сохранён: старый app.js из кэша шлёт маячок без параметров. */
app.get('/api/visit-confirm', (c) => {
  c.header('Cache-Control', 'no-store');
  const cf = (c.req.raw as { cf?: { country?: string } }).cf;
  c.executionCtx.waitUntil(
    confirmJsVisit(c.env, {
      ip: getIp(c),
      ua: c.req.header('user-agent') ?? '',
      signals: (c.req.query('s') ?? '').slice(0, 2000),
      country: cf?.country ?? null,
      // прибор сверки: загрузился ли счётчик Метрики (?ym=1|0, см. app.js)
      metrika: metrikaFlag(c.req.query('ym')),
    }).catch(() => undefined)
  );
  return c.body(null, 204);
});

/* Маячок действия на карточке (0.4.88): «скопировать ссылку» и «поделиться».
   Вопрос владельца 19.12.2026 — «сколько скопировало ссылку, поделилось»: до
   этого просмотры считались, а что человек с заявкой сделал — нет. GET, как у
   /api/visit-confirm: POST дёргал бы очередь IndexNow на каждый клик. Виды
   прихода по дайджесту (watch_*) с браузера не принимаются — их пишет сервер
   по метке ?src=watch, иначе «смотрят дайджест» накручивалось бы запросом. */
app.get('/api/item-action', (c) => {
  c.header('Cache-Control', 'no-store');
  const kind = (c.req.query('k') ?? '').slice(0, 24);
  if (!isClientActionKind(kind)) return c.body(null, 204);
  c.executionCtx.waitUntil(
    trackItemAction(c.env, {
      listingId: c.req.query('id'),
      kind,
      ip: getIp(c),
      ua: c.req.header('user-agent') ?? '',
      own: getCookie(c.req.raw, OWN_COOKIE) === '1',
    }).catch(() => undefined)
  );
  return c.body(null, 204);
});

/* ---------------- Edge-кэш публичных страниц ---------------- */
/* caches.default — кэш колокации Cloudflare: главная, каталоги, карточки,
   sitemap и OG-картинки отдаются без похода в D1, 404-е тоже запоминаем
   (отрицательное кэширование — боты любят дёргать несуществующие адреса).
   Правила и TTL — src/edge-cache.ts. Живое и личное (API, админка, фильтры
   доски, OG-диагностика) в кэш не попадает никогда. Заголовок x-poputka-edge
   показывает, откуда ответ: miss — воркер рендерил, hit — отдали из кэша. */
app.use('*', async (c, next) => {
  if (c.req.method !== 'GET') return next();
  const url = new URL(c.req.url);
  const ttl = edgeCacheTtl(url.pathname, url.search !== '');
  if (ttl == null) return next();

  const cache = edgeCache();
  const key = edgeCacheKey(url);
  const hit = await cache.match(key);
  if (hit) {
    const headers = new Headers(hit.headers);
    headers.set('x-poputka-edge', 'hit');
    return new Response(hit.body, { status: hit.status, headers });
  }

  await next();
  const res = c.res;
  // no-store/private (архивные карточки, фильтры) — уважаем обработчик
  if (!cacheableStatus(res.status, res.headers.get('Cache-Control'))) return;

  const headers = new Headers(res.headers);
  headers.set('Cache-Control', edgeCacheControl(url.pathname, res.status, ttl));
  headers.set('x-poputka-edge', 'miss');
  const body = await res.arrayBuffer();
  // Hono при подмене c.res переносит заголовки старого ответа в новый (включая
  // его Cache-Control) — поэтому итоговое значение ставим ещё раз через
  // c.header уже после подмены, иначе победит вариант обработчика
  c.res = new Response(body, { status: res.status, headers });
  try {
    c.header('Cache-Control', headers.get('Cache-Control')!);
  } catch {
    /* заголовки неизменяемые — оставляем как есть */
  }
  c.executionCtx.waitUntil(
    cache.put(key, new Response(body, { status: res.status, headers }))
      .catch((e) => console.error('edge cache put failed', e))
  );
});

// Меняем ссылки до записи страницы в edge-кэш. При сбое оставляем исходный HTML.
app.use('*', async (c,next)=>{
  await next();
  if (typeof HTMLRewriter === 'undefined' || c.req.method !== 'GET' || c.res.status !== 200 ||
      !c.res.headers.get('content-type')?.includes('text/html') || c.req.path.startsWith('/mediakit')) return;
  try {
    const {ranked} = await growthRoutes(c.env);
    if (!ranked.length) return;
    c.res = new HTMLRewriter().on('nav.foot-routes[aria-label="Популярные маршруты"]',{
      element(nav) {
        nav.setInnerContent('<b>Популярные маршруты:</b> ',{html:true});
        for (const r of ranked.slice(0,12)) {
          nav.append('<a href="/r/'+encodeURIComponent(r.slug)+'">',{html:true});
          nav.append(r.from+' → '+r.to);
          nav.append('</a> ',{html:true});
        }
        nav.append('<a href="/routes">все маршруты →</a>',{html:true});
      },
    }).transform(c.res);
  } catch { /* статические ссылки доступны без базы */ }
});

/* ---------------------------- Meta ---------------------------- */

app.get('/api/health', (c) => c.json({ ok: true, time: new Date().toISOString() }));

app.get('/api/config', (c) => {
  return c.json({
    siteName: 'Попутная',
    version: SITE_VERSION,
    botUsername: c.env.BOT_USERNAME ?? null,
    botLink: c.env.BOT_USERNAME ? `https://t.me/${c.env.BOT_USERNAME}` : null,
  });
});

/* ------------------------- Telegram webhook ------------------- */

app.post('/api/telegram/:secret', async (c) => {
  const secret = c.req.param('secret');
  if (!c.env.BOT_SECRET || secret !== c.env.BOT_SECRET) {
    return c.json({ ok: false }, 403);
  }
  const update = await c.req.json().catch(() => null);
  if (!update) return c.json({ ok: false }, 400);
  const result = await handleTelegramUpdate(c.env, update);
  if (result.retry) {
    // D1 временно недоступна: отвечаем 503, чтобы Telegram повторил
    // доставку апдейта — иначе сообщение, пришедшее во время аварии,
    // потерялось бы молча.
    return c.json({ ok: false, retry: true }, 503);
  }
  // Telegram требует ответить 200 как можно быстрее.
  return c.json({ ok: result.ok });
});

/* ------------------------- Listings API ----------------------- */

/** Расписание регулярного рейса из формы («каждый четверг») — короткая
 *  каноническая подпись или null, если поле пустое/мусорное. */
function sanitizeRecurring(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const label = raw.trim().replace(/\s+/g, ' ').toLowerCase().slice(0, 40);
  if (label.length < 3) return null;
  return parseRecurring(label) ?? label;
}

/** Валидация входящего объявления с сайта/внешнего источника.
 *  Экспортирована ради тестов: правила должны проверяться без HTTP-обвязки. */
export function validateListing(body: unknown): { input?: ListingInput; error?: string } {
  const b = (body ?? {}) as Record<string, unknown>;

  const type = b.type;
  if (type !== 'offer' && type !== 'request') return { error: 'type должен быть offer или request' };

  // Города приводим к каноническому написанию (warsawa/Warsaw/Варшаве → Варшава),
  // чтобы одинаковые маршруты с сайта и из чатов совпадали в поиске.
  const fromCity = b.fromCity ? normalizeCity(sanitizeCity(b.fromCity) ?? '') : null;
  const toCity = b.toCity ? normalizeCity(sanitizeCity(b.toCity) ?? '') : null;
  if (!fromCity || !toCity || fromCity.length < 2 || toCity.length < 2) return { error: 'fromCity и toCity обязательны' };

  // Города — только по-русски: аудитория русскоязычная, а при разнобое написаний
  // поиск по доске перестаёт сходиться. Известные латинские написания (Warsaw)
  // normalizeCity уже перевёл в «Варшаву»; незнакомые просим написать кириллицей.
  if (!isRussianCity(fromCity) || !isRussianCity(toCity)) {
    return { error: 'Названия городов пишите по-русски, кириллицей: «Варшава», а не Warsaw' };
  }

  // Страна вместо города: в выгрузке таких 69 («Россия → Чехия»). Ни расстояние,
  // ни пункты пропуска, ни поиск попутчиков по стране не работают — просим город.
  const notCity = countryInsteadOfCity(fromCity) ? fromCity! : countryInsteadOfCity(toCity) ? toCity! : null;
  if (notCity) return { error: countryNotCityMessage(notCity) };

  const description = sanitizeText(b.description, 2000, 'description');
  if (!description || description.length < 5) return { error: 'description обязательна (от 5 символов)' };

  let departureDate: string | null = null;
  if (b.departureDate != null && b.departureDate !== '') {
    if (typeof b.departureDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(b.departureDate)) {
      return { error: 'departureDate в формате YYYY-MM-DD' };
    }
    departureDate = b.departureDate;
  }

  let weightKg: number | null = null;
  if (b.weightKg != null && b.weightKg !== '') {
    weightKg = Number(b.weightKg);
    if (!Number.isFinite(weightKg) || weightKg <= 0 || weightKg > 1000) {
      return { error: 'weightKg должен быть числом от 0 до 1000' };
    }
  }

  const price = (typeof b.price === 'string' && b.price.trim().length > 0)
    ? b.price.trim().slice(0, 40)
    : null;

  // «каждый четверг» — необязательное расписание регулярного рейса
  const recurring = sanitizeRecurring(b.recurring);

  // Контакты раскладываем по полям: номер, вписанный в «Telegram», уедет в phone,
  // юзернейм из phone — в telegram, один и тот же контакт дважды не сохранится
  const { telegram, phone } = normalizeContacts(b.telegram, b.phone);

  return {
    input: {
      type: type as ListingType,
      fromCity,
      toCity,
      departureDate,
      recurring,
      weightKg,
      price,
      description,
      phone,
      telegram,
      status: 'pending', // сайт всегда через модерацию (или AUTO_APPROVE)
      source: 'site',
    },
  };
}

app.get('/api/listings', async (c) => {
  const url = new URL(c.req.url);
  const typeRaw = url.searchParams.get('type');
  const type = typeRaw === 'offer' || typeRaw === 'request' ? typeRaw : undefined;
  // Поиск по доске понимает и латиницу: «warsaw» → «Варшава»
  const fromRaw = url.searchParams.get('from');
  const from = fromRaw ? (normalizeCity(fromRaw).trim() || undefined) : undefined;
  const toRaw = url.searchParams.get('to');
  const to = toRaw ? (normalizeCity(toRaw).trim() || undefined) : undefined;
  const date = url.searchParams.get('date') ?? undefined;
  const q = url.searchParams.get('q') ?? undefined;
  const archive = url.searchParams.get('archive') === '1';
  const page = Math.max(1, parseInt(url.searchParams.get('page') ?? '1', 10) || 1);
  const { items, hasMore } = await listListings(c.env, { type, from, to, date, q, page, archive });
  const counts = await getCounts(c.env, { from, to, date, q, archive });
  // происхождение с точностью до сообщения — данные админов: из публичного
  // JSON номер сообщения, username чата и тема срезаются (publicListing)
  return c.json({ items: items.map(publicListing), hasMore, page, total: counts.offer + counts.request, counts });
});

app.get('/api/listings/:id', async (c) => {
  const id = c.req.param('id');
  const listing = await getListingById(c.env, id);
  // Архивные ('expired') заявки остаются доступны по ссылке:
  // месяц после даты выезда по ним ещё можно написать автору.
  if (!listing || (listing.status !== 'published' && listing.status !== 'expired')) {
    return c.json({ error: 'not_found' }, 404);
  }
  // Клик внутри сайта — в счётчик этой заявки (честный отчёт считает уникальных
  // людей; прямые/поисковые заходы на /item/:id ловит мидлварь). Дедупликация
  // «человек-заявка-сутки» — в stat_item_views, поэтому SSR и клик в один день
  // дадут один просмотр. Сырой listings.views теперь крутится по тому же
  // признаку: строка добавилась (counted) — значит это первый просмотр этого
  // человека за сутки, и +1 оправдан; обновление страницы и повторные клики
  // счётчик не накручивают и лишнюю запись в D1 не тратят (0.4.92).
  c.executionCtx.waitUntil(trackItemView(c.env, {
    listingId: id,
    ip: getIp(c),
    ua: c.req.header('user-agent') ?? '',
    own: getCookie(c.req.raw, OWN_COOKIE) === '1',
  }).then((r) => (r?.counted ? bumpListingView(c.env, id) : undefined)).catch(() => undefined));
  // Вместе с заявкой отдаём то, из чего сервер собрал карточку: пути для хлебных
  // крошек и похожие заявки. Клиент рисует их сам, когда объявление открыли
  // кликом с доски, — карточка не «беднеет» после перехода.
  const [related, routePath] = await Promise.all([
    relatedListings(c.env, listing),
    routePathFor(c.env, listing.fromCity, listing.toCity),
  ]);
  return c.json({ item: publicListing(listing), related: related.map(publicListing), routePath, cityPath: cityPathFor(listing.fromCity) });
});

app.post('/api/listings', async (c) => {
  const ip = getIp(c);
  const rl = await rateLimit(c.env, `post:${ip}`, 10, 3600);
  if (!rl.allowed) return c.json({ error: 'too_many_requests' }, 429);

  const body = await c.req.json().catch(() => null);
  const { input, error } = validateListing(body);
  if (error || !input) return c.json({ error }, 400);

  // Кто подаёт: админ (форма с ключом админки в этом же браузере) или
  // посторонний человек. От этого зависит автопубликация (заявка админа
  // публикуется сама, если разбор не сомневается — src/auto-publish.ts) и
  // метка «кто подал». Точный дубль не создаём ни для кого, а «похожая»
  // заявка создаётся отдельной: возможно, это владелец рейса подал сам, а
  // копию раньше принёс админ из чата — конфликт показываем модератору.
  const auth = c.req.header('Authorization') ?? '';
  const isAdminSubmit = !!c.env.ADMIN_API_TOKEN && auth === `Bearer ${c.env.ADMIN_API_TOKEN}`;
  input.byAdmin = isAdminSubmit;
  input.fromPerson = !isAdminSubmit;
  // Водитель («могу передать») без контакта — отбойник: заявка бесполезна,
  // писать водителю некуда. Контакт в описании (телефон или @юзернейм) считаем
  // за контакт — модератор перенесёт его в поле. Отклоняем сразу, до создания.
  if (input.type === 'offer' && !input.telegram && !input.phone && !hasContactHint(input.description)) {
    return c.json(
      { error: 'В заявке водителя нужен контакт: telegram или телефон — в поле контакта или прямо в описании. Иначе пассажирам не с кем связаться.' },
      400
    );
  }

  // «Ищу попутчика» с сайта без контакта: публикуем сразу, но прячем с доски —
  // человек уже никогда не вернётся за статусом, а владелец напишет ему сам.
  // На доске такие не показываются, только в подборе (см. isHiddenRequestInput).
  const autoHidden = isHiddenRequestInput(input);
  if (autoHidden) {
    input.status = 'published';
    input.hidden = true;
  } else {
    input.status = c.env.AUTO_APPROVE === '1' ? 'published' : 'pending';
  }
  const res = await createListingSafe(c.env, input);
  const listing = res.listing;

  if (!res.created) {
    return c.json({
      item: listing,
      duplicate: true,
      message: listing.status === 'published'
        ? 'Такое объявление уже есть на доске — второе создавать не стали, ваше снова вверху списка.'
        : 'Такое объявление уже отправлено на модерацию — вторую заявку создавать не стали.',
    });
  }

  // Если объявление ушло на модерацию, тут же шлём его администратору в Telegram
  // с кнопками «Одобрить / Отклонить» (см. notifyAdmins в src/telegram.ts).
  if (listing.status === 'pending') {
    const similar = res.duplicateOf
      ? { id: res.duplicateOf.id, why: res.why, selfSubmitted: !isAdminSubmit }
      : null;
    c.executionCtx.waitUntil(
      notifyAdmins(c.env, listing, similar).catch((e) => console.error('notifyAdmins failed', e))
    );
  } else if (res.duplicateOf && !isAdminSubmit) {
    // автопубликация: карточки модерации нет, но о конфликте всё равно скажем
    c.executionCtx.waitUntil(
      notifyAdminsConflict(c.env, listing, res.duplicateOf, res.why)
        .catch((e) => console.error('notifyAdminsConflict failed', e))
    );
  }

  // Заявка опубликована (AUTO_APPROVE=1 или автопубликация заявки от админского
  // аккаунта) — делаем то же, что делает ручное «Одобрить»: ссылка в «комнату»
  // направления форум-канала и уведомление наблюдателям. Скрытые заявки
  // (без контакта) в публичный канал не уходят.
  if (listing.status === 'published' && !listing.hidden) {
    c.executionCtx.waitUntil(
      notifyListingPublished(c.env, listing).catch((e) => console.error('notifyListingPublished failed', e))
    );
  }

  if (autoHidden) {
    // владельцу — сразу в Telegram: он пишет людям сам
    c.executionCtx.waitUntil(
      notifyAdminsHiddenRequest(c.env, listing).catch((e) => console.error('notifyAdminsHiddenRequest failed', e))
    );
    return c.json(
      {
        item: listing,
        hidden: true,
        message: 'Заявка принята: подбираем попутчика по вашему маршруту. Как найдём — объявление появится на доске.',
      },
      201
    );
  }

  // ждёт модерации и есть имя бота — предлагаем (не навязываем) узнавать
  // об одобрении: ссылка открывает личку бота с watch-диплинком
  const notifyUrl = listing.status === 'pending' && c.env.BOT_USERNAME
    ? `https://t.me/${c.env.BOT_USERNAME}?start=watch_${listing.id}`
    : undefined;
  return c.json(
    {
      item: listing,
      ...(notifyUrl ? { notify: { url: notifyUrl } } : {}),
      // Статус — по факту (listing.status), а не по намерению (input.status):
      // заявка от админского аккаунта публикуется сама внутри createListing
      // (см. src/auto-publish.ts), и ответ «отправлено на модерацию» про уже
      // опубликованную заявку был бы враньём.
      message: (listing.status === 'published'
        ? 'Объявление опубликовано.'
        : 'Объявление отправлено на модерацию и появится после проверки.')
        + (res.duplicateOf && !isAdminSubmit
          ? (listing.status === 'published'
            ? ' Похожая заявка уже была — эта опубликована рядом, старая осталась на месте.'
            : ' Похожая заявка уже была — модератор посмотрит и решит, какую оставить.')
          : ''),
    },
    listing.status === 'published' ? 201 : 202
  );
});

app.post('/api/listings/:id/report', async (c) => {
  const id = c.req.param('id');
  const ip = getIp(c);
  const rl = await rateLimit(c.env, `report:${ip}`, 5, 3600);
  if (!rl.allowed) return c.json({ error: 'too_many_requests' }, 429);
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
  const reason = typeof body.reason === 'string' ? body.reason.slice(0, 500) : null;
  const res = await addReport(c.env, id, reason, ip);
  if (!res.ok) return c.json({ error: 'not_found' }, 404);

  // Каждая жалоба — сразу в Telegram администраторам, с кнопкой «Скрыть».
  const listing = await getListingById(c.env, id);
  if (listing) {
    c.executionCtx.waitUntil(
      notifyAdminsReport(c.env, listing, reason, res.count)
        .catch((e) => console.error('notifyAdminsReport failed', e))
    );
  }

  return c.json({ ok: true, message: res.autoRejected ? 'Объявление скрыто модерацией.' : 'Жалоба принята, спасибо.' });
});

/* ---------------------- Страницы сайта (SSR) ---------------------- */
/* Доска — SPA, но отдаёт её воркер уже с контентом в HTML: строки на главной,
   карточка объявления, текстовые разделы. Без этого поисковик видит пустой
   <div id="list"> и страницы за «#», которых для него не существует. */

app.get('/', async (c) => {
  const origin = siteOrigin(c.env, c.req.url);
  const page = await buildHomePage(c.env, origin, new URL(c.req.url));
  c.header('Cache-Control', page.cacheControl ?? 'no-store');
  return c.html(page.html);
});

/* «Как это работает», бот, условия, приватность, форма, админка */
for (const path of Object.keys(STATIC_PAGES)) {
  app.get(path, async (c) => {
    const origin = siteOrigin(c.env, c.req.url);
    const page = await buildStaticPage(c.env, origin, path);
    if (!page) return c.notFound();
    c.header('Cache-Control', page.cacheControl ?? 'no-store');
    return c.html(page.html);
  });
}

/* Карточка объявления: контент целиком в HTML (раньше — пустышка с мгновенным
   location.replace на #/item/…), свои title/description/canonical, OG-картинка
   и JSON-LD. Снятые и непубликованные заявки — честный 404 вместо 302 на главную
   (soft-404 и утечка ссылочного веса). Просмотр засчитывает API-запрос клиента. */
app.get('/item/:id', async (c) => {
  const origin = siteOrigin(c.env, c.req.url);
  const page = await buildItemPage(c.env, origin, c.req.param('id'), {
    routePath: (from, to) => routePathFor(c.env, from, to),
    cityPath: (city) => cityPathFor(city),
  });
  if (!page) {
    const nf = await buildNotFoundPage(c.env, origin, 'Объявление снято с доски или удалено: заявки живут месяц после даты выезда, а потом удаляются.');
    c.status(404);
    c.header('Cache-Control', nf.cacheControl ?? 'no-store');
    return c.html(nf.html);
  }
  c.header('Cache-Control', page.cacheControl ?? 'no-store');
  return c.html(page.html);
});

/* Неизвестный адрес: своя страница 404 со ссылками на доску и маршруты,
   для API — JSON. Дефолтная заглушка Cloudflare человеку ничего не предлагает. */
app.notFound(async (c) => {
  if (c.req.path.startsWith('/api/')) return c.json({ error: 'not_found' }, 404);
  const origin = siteOrigin(c.env, c.req.url);
  const page = await buildNotFoundPage(c.env, origin);
  c.status(404);
  c.header('Cache-Control', page.cacheControl ?? 'no-store');
  return c.html(page.html);
});

/* ---------------- SEO-страницы: маршруты и города ---------------- */
/* Страницы под запросы «передать посылку Варшава → Львов»: текст + живые
   заявки по маршруту. Кроме витрины (src/seo-routes.ts) сюда попадают любые
   пары городов, где есть хотя бы одна активная заявка, и страницы городов. */
app.get('/r/:slug', async (c) => {
  const origin = siteOrigin(c.env, c.req.url);
  const slug = c.req.param('slug');
  const html = await buildRoutePage(c.env, slug, origin);
  if (!html) {
    // транслитный слаг витринной пары («varshava-keln») — постоянный редирект,
    // иначе у одного направления два адреса и вес делится пополам
    const canonical = await resolveRouteAlias(c.env, slug);
    if (canonical) return c.redirect(`/r/${canonical}`, 301);
    return c.notFound();
  }
  c.header('Cache-Control', 'public, max-age=0, s-maxage=600');
  return c.html(html);
});

app.get('/segodnya', async c => c.html(await buildDayPage(c.env, siteOrigin(c.env, c.req.url), false)));
app.get('/zavtra', async c => c.html(await buildDayPage(c.env, siteOrigin(c.env, c.req.url), true)));

app.get('/country/:slug', async (c) => {
  const html = await buildCountryPage(c.env, c.req.param('slug'), siteOrigin(c.env, c.req.url));
  if (!html) return c.notFound();
  c.header('Cache-Control', 'public, max-age=0, s-maxage=600');
  return c.html(html);
});

app.get('/routes', async (c) => {
  const html = await buildRoutesIndexPage(c.env, siteOrigin(c.env, c.req.url));
  c.header('Cache-Control', 'public, max-age=0, s-maxage=3600');
  return c.html(html);
});

app.get('/gorod', async (c) => {
  const html = await buildCitiesIndexPage(c.env, siteOrigin(c.env, c.req.url));
  c.header('Cache-Control', 'public, max-age=0, s-maxage=3600');
  return c.html(html);
});

/* Публичная страница итогов: цифры по месяцам и средние цены по валютам. */
app.get('/itogi', async (c) => {
  const page = await buildStatsPage(c.env, siteOrigin(c.env, c.req.url));
  c.header('Cache-Control', page.cacheControl ?? 'no-store');
  return c.html(page.html);
});

/* Итоги одного месяца /itogi/2026-09: цифры + аналитическая заметка.
   Каждый месяц — отдельная страница: набираем контент по запросам
   про статистику направлений, страница не устаревает никогда. */
app.get('/itogi/:month', async (c) => {
  const origin = siteOrigin(c.env, c.req.url);
  const page = await buildMonthStatsPage(c.env, origin, c.req.param('month'));
  if (!page) {
    const nf = await buildNotFoundPage(c.env, origin, 'Итогов за этот месяц нет: на доске тогда не было опубликованных объявлений.');
    c.status(404);
    c.header('Cache-Control', nf.cacheControl ?? 'no-store');
    return c.html(nf.html);
  }
  c.header('Cache-Control', page.cacheControl ?? 'no-store');
  return c.html(page.html);
});

app.get('/gorod/:slug', async (c) => {
  const origin = siteOrigin(c.env, c.req.url);
  const slug = c.req.param('slug');
  const html = await buildCityPage(c.env, slug, origin);
  if (!html) {
    // местное написание города: /gorod/kyiv → /gorod/kiev. Честный 301,
    // а не вторая страница — иначе дубли и растерянные позиции
    const canonical = cityAliasSlug(slug);
    if (canonical) return c.redirect(`/gorod/${canonical}`, 301);
    return c.notFound();
  }
  c.header('Cache-Control', 'public, max-age=0, s-maxage=600');
  return c.html(html);
});

/* ---------------- GEO-страницы «что передают» ---------------- */
/* Под ИИ-поисковики (ChatGPT, Яндекс Нейро, Perplexity, Google AI Overviews):
   они отвечают на вопросы «как передать документы из Минска в Варшаву» и
   цитируют страницы с живыми цифрами и FAQ. Цифры — из D1, тексты не обещают
   того, чего в базе нет. */
app.get('/blog/:slug?', async c=>{
  const html=await blogPage(c.env,siteOrigin(c.env,c.req.url),c.req.param('slug'));
  return html?c.html(html):c.notFound();
});
app.get('/og-blog/:slug',async c=>{
  const post=posts.find(p=>p.slug===c.req.param('slug').replace(/\.png$/,''));
  if (!post) return c.notFound();
  try {
    const png=await renderRouteOg({from:post.short,badge:post.category,meta:post.title,note:'Полезное'},c.env);
    return new Response(png.buffer as ArrayBuffer,{headers:{'Content-Type':'image/png','Cache-Control':'public, max-age=86400'}});
  } catch {return c.redirect('/og-cover.png');}
});

app.get('/peredat', async (c) => {
  const html = await buildCarryHubPage(c.env, siteOrigin(c.env, c.req.url));
  c.header('Cache-Control', 'public, max-age=0, s-maxage=1800');
  return c.html(html);
});

app.get('/peredat/:slug', async (c) => {
  const origin = siteOrigin(c.env, c.req.url);
  const html = await buildCarryPage(c.env, c.req.param('slug'), origin);
  if (!html) return c.notFound();
  c.header('Cache-Control', 'public, max-age=0, s-maxage=1800');
  return c.html(html);
});

/* Сводка сайта для LLM (стандарт llmstxt.org): что за сайт, живые цифры,
   какие страницы цитировать. Боты ИИ-поисковиков пущены в robots.txt. */
app.get('/llms.txt', async (c) => {
  const txt = await buildLlmsTxt(c.env, siteOrigin(c.env, c.req.url));
  return new Response(txt, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=0, s-maxage=3600' },
  });
});

/* ads.txt — издательский ID рекламной сети (src/ads.ts): сеть сверяет его при
 * одобрении площадки и при выплатах. Содержимое задаётся переменной ADS_TXT,
 * поэтому смена сети не требует деплоя. Пусто — честный 404: пустой ads.txt
 * сеть читает как ошибку настройки, а отсутствующий — как «площадка без него».
 * Путь обязательно в run_worker_first (wrangler.toml): иначе на него ответит
 * assets-слой своей страницей 404, и маршрут «пропадёт» (тот же урок, что с /api/*). */
app.get('/ads.txt', (c) => {
  const body = adsTxt(c.env);
  if (!body) return c.notFound();
  return new Response(`${body}\n`, {
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=3600' },
  });
});

/* Карта сайта: /sitemap.xml — индекс из трёх файлов (страницы, маршруты,
   объявления). Разбивка нужна, потому что объявления меняются каждый час,
   а витрина маршрутов — раз в день. */
/* Ключ IndexNow: поисковики приходят сюда проверить владение доменом
   (адрес сообщается в параметре keyLocation при отправке). */
app.get(KEY_LOCATION_PATH, async (c) => {
  c.header('Cache-Control', 'public, max-age=3600');
  return c.body(await getIndexNowKey(c.env), 200, { 'Content-Type': 'text/plain; charset=utf-8' });
});

app.get('/sitemap.xml', async (c) => {
  const xml = await buildSitemapXml(c.env, siteOrigin(c.env, c.req.url));
  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=0, s-maxage=3600' },
  });
});

app.get('/sitemap-pages.xml', async (c) => {
  // страницы месяцев итогов появляются по одному на каждый месяц
  const months = await listMonthStats(c.env).catch(() => []);
  const xml = buildPagesSitemap(siteOrigin(c.env, c.req.url), mskTodayIso(), months, [...carryPaths(),...blogPaths]);
  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=0, s-maxage=3600' },
  });
});

app.get('/sitemap-routes.xml', async (c) => {
  const xml = await buildRoutesSitemap(c.env, siteOrigin(c.env, c.req.url));
  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=0, s-maxage=1800' },
  });
});

app.get('/sitemap-items.xml', async (c) => {
  const xml = await buildItemsSitemap(c.env, siteOrigin(c.env, c.req.url));
  return new Response(xml, {
    headers: { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=0, s-maxage=1800' },
  });
});

/* OG-картинка маршрута или города: /og-route/varshava-minsk.png */
app.get('/og-route/:slug', async (c) => {
  const slug = (c.req.param('slug') ?? '').replace(/\.png$/, '');
  const route = await resolveRoute(c.env, slug);
  const city = route ? null : await resolveCity(c.env, slug);
  if (!route && !city) return c.redirect('/og-cover.png');
  try {
    const png = route
      ? await renderRouteOg(routeOgSpec(route), c.env)
      : await renderRouteOg(cityOgSpec(city!.city, city!.stat), c.env);
    return new Response(png.buffer as ArrayBuffer, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
    });
  } catch (e) {
    console.error('og route render failed', e);
    return c.redirect('/og-cover.png');
  }
});

/* OG-картинка категории «что передают»: /og-carry/dokumenty.png */
app.get('/og-carry/:slug', async (c) => {
  const slug = (c.req.param('slug') ?? '').replace(/\.png$/, '');
  const page = resolveCarryPage(slug);
  if (!page) return c.redirect('/og-cover.png');
  try {
    const stat = await carryCategoryBoard(c.env, carryWordsFor(page.key)).catch(() => null);
    const png = await renderRouteOg(carryOgSpec(page, stat), c.env);
    return new Response(png.buffer as ArrayBuffer, {
      headers: { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=86400' },
    });
  } catch (e) {
    console.error('og carry render failed', e);
    return c.redirect('/og-cover.png');
  }
});

/* Динамическая OG-картинка объявления: 1200×630, рисуется на воркере
   (resvg-wasm + шрифты через биндинг ASSETS). При любой ошибке — статичная обложка. */
app.get('/og/:id', async (c) => {
  const id = c.req.param('id').replace(/\.png$/, '');
  const listing = await getListingById(c.env, id);
  if (!listing || (listing.status !== 'published' && listing.status !== 'expired')) return c.redirect('/og-cover.png');
  try {
    const png = await renderOgImage(listing, c.env);
    return new Response(png.buffer as ArrayBuffer, {
      headers: {
        'Content-Type': 'image/png',
        'Cache-Control': 'public, max-age=86400',
      },
    });
  } catch (e) {
    console.error('og render failed', e);
    return c.redirect('/og-cover.png');
  }
});

/* Диагностика OG-рендера: возвращает JSON вместо картинки — видно настоящую ошибку. */
app.get('/og-debug/:id', async (c) => {
  const id = c.req.param('id');
  const listing = await getListingById(c.env, id);
  if (!listing || (listing.status !== 'published' && listing.status !== 'expired')) return c.json({ ok: false, error: 'not_found' }, 404);
  try {
    const png = await renderOgImage(listing, c.env);
    return c.json({ ok: true, bytes: png.byteLength });
  } catch (e) {
    return c.json({ ok: false, error: String(e) });
  }
});

/* --------------------- Админка (API-ключ) ---------------------- */

// Google возвращает браузер без Bearer. Только этот GET проверяется через
// одноразовый state, HttpOnly cookie и PKCE. Остальные операции требуют ключ.
app.get('/api/admin/google/callback', async c => {
  c.header('Cache-Control','no-store');
  c.header('Referrer-Policy','no-referrer');
  const url = new URL(c.req.url);
  if (url.origin !== new URL(CALLBACK).origin) return c.text('Неверный адрес возврата',400);
  const verifier = getCookie(c.req.raw,GSC_COOKIE);
  const result = await finishGoogle(c.env,url.searchParams,verifier).catch(()=>'failed');
  if (result !== 'expired') c.header('Set-Cookie',GSC_COOKIE+'=; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=0');
  if (result === 'connected') await c.env.KV.delete('growth:lock').catch(()=>undefined);
  return c.redirect('/admin?gsc='+result,303);
});

app.use('/api/admin/*', async (c, next) => {
  const auth = c.req.header('Authorization') ?? '';
  if (!c.env.ADMIN_API_TOKEN || auth !== `Bearer ${c.env.ADMIN_API_TOKEN}`) {
    return c.json({ error: 'unauthorized' }, 401);
  }
  await next();
});

app.use('/api/admin/google/*', async (c,next) => {
  c.header('Cache-Control','no-store');
  const origin = new URL(CALLBACK).origin;
  if (new URL(c.req.url).origin !== origin || (c.req.header('Origin') && c.req.header('Origin') !== origin)) {
    return c.json({error:'Откройте админку на https://pop-utka.app/admin'},403);
  }
  await next();
});

app.post('/api/admin/google/connect', async c => {
  if (!c.env.GSC_CLIENT_ID || !c.env.GSC_CLIENT_SECRET) return c.json({error:'Добавьте GSC_CLIENT_ID и GSC_CLIENT_SECRET в Cloudflare.'},400);
  const {verifier,url} = await startGoogle(c.env);
  c.header('Set-Cookie',GSC_COOKIE+'='+verifier+'; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600');
  return c.json({url});
});
app.post('/api/admin/google/select', async c => {
  const body = await c.req.json().catch(()=>null);
  if (!await selectGoogle(c.env,body?.property)) return c.json({error:'Ресурс недоступен. Подключите аккаунт заново.'},400);
  await c.env.KV.delete('growth:lock').catch(()=>undefined);
  return c.json({ok:true});
});
app.post('/api/admin/google/disconnect',async c => c.json({revoked:await disconnectGoogle(c.env)}));



app.get('/api/admin/pending', async (c) => {
  // тот же фикс клампа: listListings урезал perPage до 50 молча
  const items = await listPending(c.env, 200);
  const total = await countPending(c.env);
  return c.json({ items, total });
});

/* Выгрузка всех заявок в таблицу: дата выезда, контакты, источник, просмотры
   и прочее — смотреть глазами в Excel или Google Таблицах, а не листать
   админку. UTF-8 с BOM и разделитель «;» (см. src/listing-csv.ts): без этого
   Excel на Windows ломает кириллицу и сливает всё в одну колонку. */
app.get('/api/admin/listings.csv', async (c) => {
  // необязательный фильтр по статусу: неизвестное значение — как «все»
  const raw = c.req.query('status');
  const status = raw === 'published' || raw === 'pending' || raw === 'rejected' || raw === 'expired'
    ? raw
    : undefined;
  const items = await listAllForExport(c.env, 5000, status);
  const today = new Date().toISOString().slice(0, 10);
  return c.body(renderListingsCsv(items, today), 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="poputka-zayavki-${today}.csv"`,
    'Cache-Control': 'no-store',
    'X-Robots-Tag': 'noindex, nofollow',
  });
});

/* ---------- Медиакит: статистика для рекламных бирж ---------- */

app.get('/mediakit', async (c) => {
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Cache-Control', 'no-store');
  const authed = await isMediaAuthed(getCookie(c.req.raw, 'media'), c.env);
  if (!authed) return c.html(renderLoginPage());
  const daysRaw = Number(c.req.query('days') ?? 7);
  const days = [1, 7, 30].includes(daysRaw) ? daysRaw : 7;
  try {
    /* Все четыре части страницы идут ОДНОВРЕМЕННО, а не друг за другом
       (15.12.2026: владелец жаловался, что /mediakit при переключении периода
       грузится пять секунд и больше). Каждый агрегат — это свой набор
       обращений к D1, и последовательное ожидание складывало их времена:
       сводка доски + аудитория + настройка Метрики + когорты стран. Внутри
       агрегатов запросы и раньше шли параллельно, теперь параллельны и сами
       агрегаты: страница ждёт самый долгий из них, а не сумму.
       Сводка доски может не собраться (например, колонки ещё не созданы) —
       страница аудитории в этом не нуждается. Диагностика когорт (рычаг №4)
       при сбое просто не печатается. Отсутствие цифры Метрики — не сбой:
       владелец вносит её в админке сам. */
    const [board, audience, externalRaw, cohorts] = await Promise.all([
      gatherMediaStats(c.env).then((s) => ({
        onBoard: s.onBoard.offer + s.onBoard.request,
        last30Arrived: s.last30.arrived,
        last30Cities: s.last30.cities,
        views30: s.views30,
      })).catch(() => null),
      gatherVisitStats(c.env, days),
      // вторая цифра аудитории — из Яндекс.Метрики, вносит владелец в админке
      getSetting(c.env, METRIKA_CHECK_KEY).catch(() => null),
      diagnoseCountryCohorts(c.env, days).catch(() => []),
    ]);
    const external = decodeExternalCounts(externalRaw);
    return c.html(renderAudiencePage({
      audience, board, cohorts, ownExcluded: getCookie(c.req.raw, OWN_COOKIE) === '1',
      external: externalFor(external, days),
    }));
  } catch (e) {
    console.error('mediakit failed', e);
    return c.html(renderLoginPage('Статистика временно недоступна — попробуйте позже.'), 503);
  }
});

app.get('/mediakit/export.csv', async (c) => {
  c.header('X-Robots-Tag', 'noindex, nofollow');
  const authed = await isMediaAuthed(getCookie(c.req.raw, 'media'), c.env);
  if (!authed) return c.redirect('/mediakit');
  const daysRaw = Number(c.req.query('days') ?? 7);
  const days = [1, 7, 30].includes(daysRaw) ? daysRaw : 7;
  const audience = await gatherVisitStats(c.env, days);
  return c.body(renderDailyCsv(audience.daily), 200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="poputka-stats-${days}d.csv"`,
    'Cache-Control': 'no-store',
  });
});

/* «Не считать меня»: помечаем визиты этого браузера как свои — цифры
   медиакита перестают включать собственные заходы владельца на доску.
   Пометка живёт в базе (vid дня), а куки продлевает её на следующие дни. */
app.post('/mediakit/own-visits', async (c) => {
  c.header('X-Robots-Tag', 'noindex, nofollow');
  c.header('Cache-Control', 'no-store');
  const authed = await isMediaAuthed(getCookie(c.req.raw, 'media'), c.env);
  if (!authed) return c.redirect('/mediakit');
  // переключаем: если куки стоит — снимаем пометку, иначе ставим
  const nowOwn = getCookie(c.req.raw, OWN_COOKIE) !== '1';
  await setOwnVisitor(c.env, { ip: getIp(c), ua: c.req.header('user-agent') ?? '' }, nowOwn)
    .catch(() => undefined);
  const daysRaw = Number(c.req.query('days') ?? 7);
  const days = [1, 7, 30].includes(daysRaw) ? daysRaw : 7;
  c.header('Set-Cookie', nowOwn
    ? `${OWN_COOKIE}=1; Path=/; Max-Age=31536000; HttpOnly; SameSite=Lax; Secure`
    : `${OWN_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax; Secure`);
  return c.redirect(`/mediakit?days=${days}`, 303);
});

app.post('/mediakit/login', async (c) => {
  c.header('X-Robots-Tag', 'noindex, nofollow');
  // брутфорс-щит: 10 попыток за 15 минут с одного адреса
  const ip = c.req.header('CF-Connecting-IP') ?? 'local';
  const rl = await rateLimit(c.env, `media-login:${ip}`, 10, 900);
  if (!rl.allowed) {
    return c.html(renderLoginPage('Слишком много попыток входа — подождите 15 минут.'), 429);
  }
  const form = await c.req.parseBody().catch(() => ({}) as Record<string, unknown>);
  const login = String(form.login ?? '');
  const password = String(form.password ?? '');
  // пара задаётся в админке (настройки) или секретами MEDIA_LOGIN/MEDIA_PASSWORD
  const value = await checkMediaCredentials(login, password, c.env);
  if (!value) return c.html(renderLoginPage('Неверный логин или пароль.'), 401);
  const secure = c.req.url.startsWith('https') ? '; Secure' : '';
  c.header('Set-Cookie', `media=${value}; Path=/mediakit; HttpOnly; SameSite=Lax; Max-Age=${7 * 86400}${secure}`);
  return c.redirect('/mediakit');
});

app.post('/mediakit/logout', (c) => {
  c.header('Set-Cookie', 'media=; Path=/mediakit; HttpOnly; SameSite=Lax; Max-Age=0');
  return c.redirect('/mediakit');
});

/* ---------- Медиакит: логин/пароль задаётся в админке ---------- */

app.get('/api/admin/mediakit-creds', async (c) => {
  const [login, hash] = await Promise.all([
    getSetting(c.env, 'mediakit_login').catch(() => null),
    getSetting(c.env, 'mediakit_hash').catch(() => null),
  ]);
  const source = hash ? 'db' : (c.env.MEDIA_LOGIN && c.env.MEDIA_PASSWORD) ? 'env' : 'none';
  return c.json({ login: hash ? login : null, source });
});

app.post('/api/admin/mediakit-creds', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { login?: unknown; password?: unknown; reset?: unknown };
  if (b.reset === true) {
    await deleteSetting(c.env, 'mediakit_login');
    await deleteSetting(c.env, 'mediakit_hash');
    const source = (c.env.MEDIA_LOGIN && c.env.MEDIA_PASSWORD) ? 'env' : 'none';
    return c.json({ ok: true, source });
  }
  const login = String(b.login ?? '').trim();
  const password = String(b.password ?? '');
  if (login.length < 3) return c.json({ error: 'Логин — минимум 3 символа.' }, 400);
  if (password.length < 4) return c.json({ error: 'Пароль — минимум 4 символа.' }, 400);
  await setSetting(c.env, 'mediakit_login', login);
  await setSetting(c.env, 'mediakit_hash', await mediaCookieValue(login, password));
  return c.json({ ok: true, source: 'db', login });
});

/* ---------- Медиакит: цифры Яндекс.Метрики для сверки ---------- */
/* Независимый счётчик: владелец вносит цифры из её отчёта «Обзор» за те же
   периоды (24 часа / 7 / 30 дней), и /mediakit печатает обе цифры рядом.
   Храним JSON-строкой в settings — деплой и миграции не нужны. */

app.get('/api/admin/metrika-check', async (c) => {
  const all = decodeExternalCounts(await getSetting(c.env, METRIKA_CHECK_KEY).catch(() => null));
  return c.json({ at: all.at, periods: all.periods });
});

app.post('/api/admin/metrika-check', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if ((body as { reset?: unknown }).reset === true) {
    await deleteSetting(c.env, METRIKA_CHECK_KEY);
    return c.json({ ok: true, at: null, periods: {} });
  }
  const parsed = parseExternalCounts(body);
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  // все поля пустые — это не «ноль посетителей», а «цифры не внесены»
  if (parsed.empty) {
    await deleteSetting(c.env, METRIKA_CHECK_KEY);
    return c.json({ ok: true, at: null, periods: {} });
  }
  const at = new Date().toISOString();
  await setSetting(c.env, METRIKA_CHECK_KEY, encodeExternalCounts(parsed.periods, at));
  return c.json({ ok: true, at, periods: parsed.periods });
});

/* ---------- Медиакит: исключение стран из живых цифр ---------- */
/* Настройка владельца, а не хардкод: по умолчанию списка нет и по стране не
   срезан никто (в 0.4.86 был зашит CN — вместе с живыми китайскими
   посетителями, а заявки с китайскими городами на доске есть). Если когорта
   доказанно не живая, владелец вписывает код страны здесь — срез действует
   сразу, без деплоя, и раскрыт сноской в /mediakit. */

/* ---------------- Действия людей и подписки на направления ---------------- */
/* Внутренние цифры вовлечения: сколько раз копировали ссылку и жали
   «поделиться», сколько подписок на направления (/watch), сколько дайджестов
   доставлено и сколько людей по ним пришло. До 0.4.89 это печаталось в
   /mediakit — владелец перенёс в админку (вкладка «аудитория»): медиакит
   остаётся витриной для рекламодателя, а эти цифры рабочие. Доступ — тот же
   админский ключ (app.use('/api/admin/*')). */
app.get('/api/admin/engagement', async (c) => {
  const daysRaw = Number(c.req.query('days') ?? 7);
  const days = [1, 7, 30].includes(daysRaw) ? daysRaw : 7;
  const [actions, watch] = await Promise.all([
    gatherActionStats(c.env, days),
    gatherWatchStats(c.env, days),
  ]);
  return c.json({ days, generatedAt: new Date().toISOString(), actions, watch });
});

app.get('/api/admin/excluded-countries', async (c) => {
  const list = parseExcludedCountries(await getSetting(c.env, EXCLUDED_COUNTRIES_KEY).catch(() => null));
  return c.json({ countries: list });
});

app.post('/api/admin/excluded-countries', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { countries?: unknown };
  const raw = typeof body.countries === 'string'
    ? body.countries
    : Array.isArray(body.countries) ? body.countries.join(' ') : '';
  const list = parseExcludedCountries(raw);
  if (list.length > 10) {
    return c.json({ error: 'Не больше 10 стран: список — исключение, а не вторая география.' }, 400);
  }
  if (list.length === 0) {
    // пусто — «никто не срезан»: настройку удаляем, а не храним пустую строку
    await deleteSetting(c.env, EXCLUDED_COUNTRIES_KEY);
  } else {
    await setSetting(c.env, EXCLUDED_COUNTRIES_KEY, list.join(','));
  }
  // кэш списка читается в воркере — сбрасываем, чтобы срез включился сразу
  clearExcludedCountriesCache();
  return c.json({ ok: true, countries: list });
});

/* ---------- SEO-видимость: корпуса ИИ + позиции ---------- */

/** Ручная проверка не чаще раза в полчаса: данные внешние и медленные. */
async function seoCheckGate(env: Env, key: string): Promise<boolean> {
  try {
    if (await env.KV.get(key) != null) return false;
    await env.KV.put(key, '1', { expirationTtl: 1800 });
    return true;
  } catch { /* KV недоступен — пускаем без ограничений */ return true; }
}

app.get('/api/admin/google/status', async c => {
  const google = await googleStatus(c.env).catch(() => null);
  return google ? c.json(google) : c.json({error:'Не удалось прочитать настройки Google в D1.'},503);
});

app.get('/api/admin/seo', async (c) => {
  c.header('Cache-Control','no-store');
  const warnings: string[] = [];
  let repair: Promise<void> | undefined;
  async function section<T>(label: string, load: () => Promise<T>, fallback: T): Promise<T> {
    try {
      return await load();
    } catch (error) {
      if (/no such table: (?:main\.)?(ai_runs|serp_queries|serp_checks)\b/i.test(String(error))) {
        try {
          repair ??= restoreSeoTables(c.env);
          await repair;
          return await load();
        } catch { /* остальные разделы по-прежнему доступны */ }
      }
      console.error('SEO: недоступен раздел',label);
      warnings.push(label);
      return fallback;
    }
  }
  const [traffic,missing,checks,aiRuns, queries, history, google, growth] = await Promise.all([
    section('Просмотры статей',()=>postStats(c.env),null),
    section('Ошибки 404',()=>missingStats(c.env),null),
    section('Проверки индекса',()=>c.env.KV.get<Coverage>(indexKey,'json'),null),
    section('Common Crawl и Wayback', () => listAiRuns(c.env), []),
    section('Поисковые запросы', () => listSerpQueries(c.env), []),
    section('История позиций', () => listSerpHistory(c.env), []),
    section('Настройки Google', () => googleStatus(c.env), null),
    section('Сводки SEO', async () => {
      const log = await growthHistory(c.env);
      return log.map((s,i) => ({
        yandex:i===0 ? {period:s.period,result:s.yandex,checkedAt:typeof s.yandex==='object'?s.yandex.checkedAt:undefined}:undefined,
        analytics:i===0 && typeof s.google==='object' ? {end:s.period.endDate,articles:s.google.articles,daily:s.google.daily,terms:s.google.terms,suggestions:s.google.suggestions,suggestionsNote:s.google.suggestionsNote}:undefined,
        day:s.day, report:growthReport(s,log[i+1],log),top:s.top, empty:s.empty,duplicates:s.duplicates,
      }));
    }, []),
  ]);
  // последняя и предпоследняя проверка на запрос — позиция сейчас и динамика
  const byQuery = new Map<string, SerpCheck[]>();
  for (const h of history) {
    const list = byQuery.get(h.queryId) ?? [];
    if (list.length < 2) list.push(h);
    byQuery.set(h.queryId, list);
  }
  const serpQueries = queries.map((q) => {
    const list = byQuery.get(q.id) ?? [];
    return { ...q, last: list[0] ?? null, prev: list[1] ?? null };
  });
  return c.json({
    google, growth, warnings, traffic, missing, checks,
    yandexConfigured:!!c.env.YANDEX_WEBMASTER_TOKEN?.trim(),
    yandexCheck:await section('Яндекс Вебмастер',async()=>JSON.parse(await getSetting(c.env,'ya:check') || 'null'),null),
    domain: siteDomain(c.env.SITE_URL),
    ai: { runs: aiRuns, warning: await getSetting(c.env,'ai:warnings').catch(()=>null) },
    serp: {
      keyMissing: !c.env.SERPAPI_KEY,
      queries: serpQueries,
      lastCheckAt: history[0]?.checkedAt ?? null,
    },
  });
});

app.post('/api/admin/seo/yandex', async c=>{
  c.header('Cache-Control','no-store');
  if (!c.env.YANDEX_WEBMASTER_TOKEN?.trim()) return c.json({error:'В рабочей версии нет YANDEX_WEBMASTER_TOKEN.'},400);
  const check=await checkYandex(c.env);
  return c.json(check);
});

app.post('/api/admin/seo/growth', async c => {
  if (!await seoCheckGate(c.env,'growth:lock')) return c.json({error:'Повторите через полчаса.'},429);
  try {
    const [snapshot] = await collectGrowth(c.env);
    return c.json({ok:true,summary:{growth:true,checked:snapshot!.active,googleError:typeof snapshot!.google === 'string' ? 'Google: '+snapshot!.google : null}});
  } catch {
    return c.json({error:'Не удалось сохранить сводку. Проверьте KV и D1.'},503);
  }
});

app.post('/api/admin/seo/ai-check', async (c) => {
  if (!(await seoCheckGate(c.env, 'seo-ai-lock-v2'))) {
    return c.json({ error: 'Проверка уже запускалась недавно — подождите полчаса.' }, 429);
  }
  try {
    const summary = await runAiVisibilityCheck(c.env, { collections: 3 });
    return c.json({ ok: true, summary });
  } catch (e) {
    // проверка не удалась — снимаем замок, чтобы можно было повторить сразу
    await c.env.KV.delete('seo-ai-lock-v2').catch(() => undefined);
    return c.json({ error: e instanceof Error ? e.message : 'не получилось' }, 502);
  }
});

app.post('/api/admin/seo/serp-check', async (c) => {
  if (!c.env.SERPAPI_KEY) {
    return c.json({ error: 'Добавьте секрет SERPAPI_KEY (бесплатный ключ serpapi.com) — и проверка заработает.' }, 400);
  }
  if (!(await seoCheckGate(c.env, 'seo-serp-lock'))) {
    return c.json({ error: 'Проверка уже запускалась недавно — подождите полчаса.' }, 429);
  }
  try {
    const summary = await runSerpCheck(c.env);
    return c.json({ ok: true, summary });
  } catch (e) {
    await c.env.KV.delete('seo-serp-lock').catch(() => undefined);
    return c.json({ error: e instanceof Error ? e.message : 'не получилось' }, 502);
  }
});

app.post('/api/admin/listings/:id/status', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { status?: string };
  if (!['published', 'rejected', 'expired'].includes(body.status ?? '')) {
    return c.json({ error: 'status должен быть published, rejected или expired' }, 400);
  }
  const id = c.req.param('id');
  // ручное решение модератора — причина для «ведра» отклонённых
  const ok = await updateListingStatus(c.env, id, body.status as 'published' | 'rejected' | 'expired', body.status === 'rejected' ? 'admin' : undefined);
  if (!ok) return c.json({ error: 'not_found' }, 404);

  // Публикуем — проверим, нет ли уже такой заявки на доске (дубль одобрили по забывчивости)
  let duplicate: { id: string; why: string } | null = null;
  if (body.status === 'published') {
    const listing = await getListingById(c.env, id);
    if (listing) {
      const dup = await findDuplicate(c.env, listing).catch(() => null);
      if (dup && dup.listing.id !== id && dup.listing.status === 'published') {
        duplicate = { id: dup.listing.id, why: dup.why };
      }
      // автору, который попросил уведомление (ссылка после подачи с сайта),
      // и автору из лички бота — «опубликована»
      c.executionCtx.waitUntil(
        notifyListingPublished(c.env, listing).catch((e) => console.error('notifyListingPublished failed', e))
      );
    }
  }
  return c.json({ ok: true, duplicate });
});

/* Закрепление заявки вверху доски: на месяц, снять можно раньше. */
app.post('/api/admin/listings/:id/pin', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as { on?: unknown };
  const pinnedUntil = await setListingPin(c.env, c.req.param('id'), b.on !== false);
  return c.json({ ok: true, pinnedUntil });
});

/* «Ведро» отклонённых: смотреть тексты и причины, копировать для настройки фильтров. */
app.get('/api/admin/rejected', async (c) => {
  const items = await listRejected(c.env);
  return c.json({ items });
});

app.delete('/api/admin/rejected', async (c) => {
  const deleted = await clearRejected(c.env);
  return c.json({ ok: true, deleted });
});

/* Список заявок для админ-панели: tab=pending (очередь модерации)
   или tab=board (всё, что на доске, включая архив). */
/** Пометка «похоже на дубль» для очереди модерации. */
type DuplicateBadge = {
  id: string;
  kind: 'duplicate' | 'similar';
  why: string;
  status: string;
  fromCity: string;
  toCity: string;
  departureDate: string | null;
};

app.get('/api/admin/listings', async (c) => {
  const isBoard = c.req.query('tab') === 'board';
  // Перед показом очереди выметаем заявки с прошедшей датой выезда:
  // модерировать «везу 5 числа» 10-го числа бессмысленно. Регулярные рейсы
  // остаются — их расписание живёт дальше конкретной даты.
  let pruned = 0;
  let dupesPruned = 0;
  if (!isBoard) {
    pruned = await pruneStalePending(c.env).catch((e) => {
      console.error('prune stale pending failed', e);
      return 0;
    });
    // Явные повторы не должны доходить до модератора: копия объявления с
    // доски и лишние копии внутри очереди отклоняются сами (чат с
    // автоперепостом каждые 10 минут иначе заводит десяток одинаковых карточек)
    dupesPruned = await pruneDuplicatePending(c.env).catch((e) => {
      console.error('prune duplicate pending failed', e);
      return 0;
    });
  }
  // Очередь — как и доска, до 200 карточек: раньше стоявший тут listListings
  // с perPage:100 молча урезался клампом до 50, и счётчик «Необработано
  // заявок» застревал на 50. Настоящее число очереди приходит отдельно
  // (pendingTotal) — оно не зависит от размера выборки.
  // фильтры вкладки «на доске»: odd=1 — аномальная дата выезда (как было),
  // stale=1 — долго лежит на доске (больше STALE_BOARD_DAYS суток)
  const boardFilter = c.req.query('odd') === '1' ? 'far' as const : c.req.query('stale') === '1' ? 'stale' as const : '' as const;
  const items = isBoard
    ? await listAdminBoard(c.env, 200, boardFilter ? undefined : c.req.query('q'), boardFilter)
    : await listPending(c.env, 200);
  // происхождение заявки — штампы «от админа» / «с сайта» / «из чата» /
  // «от другого человека» в карточке
  const withOrigin = items.map((l) => {
    const byAdmin = isAdminOrigin(c.env, l);
    return {
      ...l,
      byAdmin,
      fromPerson: isPersonOrigin(c.env, l),
      // Почему заявка всё ещё в очереди: те же правила, что решают
      // автопубликацию (src/auto-publish.ts). Сервер считает, карточка
      // показывает — правила не разъезжаются с интерфейсом.
      holdReasons: holdReasons(c.env, { ...l, byAdmin }),
    };
  });

  // В очереди модерации помечаем повторы: одно и то же объявление пересылают
  // каждый день, и админ не должен держать в голове, что уже одобрил.
  if (isBoard) {
    // farCount — аномальные дата (дальше 90 дней) НА доске, farArchived —
    // такие же уже в архиве: кнопка «убрать все такие» убирает только
    // действующие, число не должно смешивать статусы
    const far = await countFarDepartures(c.env).catch(() => ({ published: 0, archived: 0 }));
    // второй признак подозрительной заявки: лежит на доске дольше порога.
    // Порог отдаём вместе со счётчиком — надпись «больше 30 дней» и SQL не
    // разъедутся, если порог когда-нибудь поменяют
    const stale = await countStaleBoard(c.env).catch(() => ({ total: 0, oldestDays: null, days: STALE_BOARD_DAYS }));
    return c.json({
      items: withOrigin,
      farCount: far.published,
      farArchived: far.archived,
      staleCount: stale.total,
      staleOldestDays: stale.oldestDays,
      staleDays: stale.days,
    });
  }
  const pendingTotal = await countPending(c.env);
  const annotated: Array<Record<string, unknown>> = [];
  for (const l of withOrigin.slice(0, 40)) {
    let badge: DuplicateBadge | null = null;
    try {
      const dup = await findDuplicate(c.env, l);
      if (dup && dup.listing.id !== l.id) {
        badge = {
          id: dup.listing.id, kind: dup.kind, why: dup.why, status: dup.listing.status,
          fromCity: dup.listing.fromCity, toCity: dup.listing.toCity,
          departureDate: dup.listing.departureDate ?? null,
        };
      }
    } catch (e) {
      console.error('duplicate check failed', e);
    }
    annotated.push({ ...l, duplicate: badge });
  }
  return c.json({ items: [...annotated, ...withOrigin.slice(40)], pruned, dupesPruned, pendingTotal });
});

/* «Заменить старую»: заявку подал сам человек (владелец), а похожая уже висит
   (её раньше принёс админ из чата) — удаляем старую, новую публикуем. */
app.post('/api/admin/listings/:id/replace', async (c) => {
  const id = c.req.param('id');
  const b = (await c.req.json().catch(() => ({}))) as { deleteId?: string };
  const deleteId = typeof b.deleteId === 'string' ? b.deleteId : null;
  if (!deleteId) return c.json({ error: 'deleteId обязателен — какую заявку удалить' }, 400);
  if (deleteId === id) return c.json({ error: 'нельзя заменить заявку самой собой' }, 400);
  const target = await getListingById(c.env, id);
  if (!target) return c.json({ error: 'not_found' }, 404);
  const deleted = await deleteListing(c.env, deleteId);
  await updateListingStatus(c.env, id, 'published');
  const item = await getListingById(c.env, id);
  if (item) {
    c.executionCtx.waitUntil(
      notifyListingPublished(c.env, item).catch((e) => console.error('notifyListingPublished failed', e))
    );
  }
  return c.json({ ok: true, deleted, item });
});

/* Редактирование заявки — админ-панель сайта. */
app.put('/api/admin/listings/:id', async (c) => {
  const b = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  if (!b) return c.json({ error: 'bad_request' }, 400);

  const type = b.type === 'offer' || b.type === 'request' ? b.type : null;
  if (!type) return c.json({ error: 'type должен быть offer или request' }, 400);

  // Те же правила, что и при создании: города по-русски (знакомую латиницу переводим)
  const fromCity = b.fromCity ? normalizeCity(sanitizeCity(b.fromCity) ?? '') : null;
  const toCity = b.toCity ? normalizeCity(sanitizeCity(b.toCity) ?? '') : null;
  if (!fromCity || !toCity || !isRussianCity(fromCity) || !isRussianCity(toCity)) {
    return c.json({ error: 'Города пишите по-русски, кириллицей' }, 400);
  }
  // то же правило при правке: страну в город не превращаем
  const editNotCity = countryInsteadOfCity(fromCity) ? fromCity! : countryInsteadOfCity(toCity) ? toCity! : null;
  if (editNotCity) return c.json({ error: countryNotCityMessage(editNotCity) }, 400);

  let departureDate: string | null = null;
  if (typeof b.departureDate === 'string' && b.departureDate !== '') {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.departureDate)) {
      return c.json({ error: 'departureDate в формате YYYY-MM-DD' }, 400);
    }
    departureDate = b.departureDate;
  }

  let weightKg: number | null = null;
  if (b.weightKg != null && b.weightKg !== '') {
    weightKg = Number(b.weightKg);
    if (!Number.isFinite(weightKg) || weightKg <= 0 || weightKg > 1000) {
      return c.json({ error: 'weightKg должен быть числом от 0 до 1000' }, 400);
    }
  }

  const price = (typeof b.price === 'string' && b.price.trim().length > 0)
    ? b.price.trim().slice(0, 40)
    : null;

  const description = sanitizeText(b.description, 2000, 'description');
  if (!description || description.length < 5) return c.json({ error: 'description обязательна (от 5 символов)' }, 400);

  // Контакты раскладываем по полям: номер, вписанный в «Telegram», уедет в phone,
  // юзернейм из phone — в telegram, один и тот же контакт дважды не сохранится
  const { telegram, phone } = normalizeContacts(b.telegram, b.phone);

  const item = await updateListing(c.env, c.req.param('id'), {
    type, fromCity, toCity, departureDate, recurring: sanitizeRecurring(b.recurring), weightKg, price, description, telegram, phone,
  });
  if (!item) return c.json({ error: 'not_found' }, 404);
  // Без контакта сохранить можно (у пересылок от людей со скрытым профилем контакта
  // и не было) — но предупреждаем: заявку с пустым контактом публиковать смысла нет.
  return c.json({ ok: true, item, warning: telegram || phone ? null : 'no_contact' });
});

/* Полное удаление заявки (вместе с жалобами) — админ-панель сайта. */
app.post('/api/admin/listings/:id/delete', async (c) => {
  const ok = await deleteListing(c.env, c.req.param('id'));
  if (!ok) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true });
});

/* Публичные ссылки на чаты-источники: для кликабельных подписей на доске. */
app.get('/api/chat-links', async (c) => {
  try {
    return c.json({ links: await getChatLinks(c.env) });
  } catch {
    return c.json({ links: {} }); // таблицы ещё нет — работаем без ссылок
  }
});

/* Чаты-источники: названия, счётчики заявок, заданные вручную ссылки.
 *  Если таблицы chat_links ещё нет (миграцию не applied) — флаг needsSetup,
 *  и админка предложит создать её одним кликом. */
app.get('/api/admin/source-chats', async (c) => {
  try {
    return c.json({ chats: await listSourceChats(c.env) });
  } catch (e) {
    if (String(e).includes('no such table')) return c.json({ chats: [], needsSetup: true });
    throw e;
  }
});

/* Разово создать таблицу chat_links (идемпотентно; данные объявлений не трогает). */
app.post('/api/admin/ensure-chat-links', async (c) => {
  await ensureChatLinksTable(c.env);
  return c.json({ ok: true });
});

/* Задать/убрать публичную ссылку на чат (пустой url — убрать). */
app.put('/api/admin/chat-links', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { chatId?: unknown; url?: unknown } | null;
  const chatId = typeof body?.chatId === 'string' ? body.chatId.trim() : '';
  const url = typeof body?.url === 'string' ? body.url.trim() : '';
  if (!chatId) return c.json({ error: 'chat_id required' }, 400);
  if (url && !/^https:\/\/t\.me\//.test(url)) {
    return c.json({ error: 'only https://t.me/... links are allowed' }, 400);
  }
  await upsertChatLink(c.env, chatId, url);
  return c.json({ ok: true });
});

/* Связи заявки (встречные, тот же маршрут, тот же контакт) — админ-панель. */
app.get('/api/admin/listings/:id/related', async (c) => {
  const listing = await getListingById(c.env, c.req.param('id'));
  if (!listing) return c.json({ error: 'not_found' }, 404);
  const rel = await findRelated(c.env, listing, { includePending: true });
  return c.json(rel);
});

/* Ручной запуск архивации — то же самое cron делает раз в сутки:
   просроченные заявки уходят в архив, старше 30 дней — удаляются,
   регулярные рейсы получают свежую дату ближайшего заезда. */
app.post('/api/admin/archive', async (c) => {
  const res = await archiveExpired(c.env);
  return c.json({ ok: true, archived: res.archived, deleted: res.deleted, rolled: res.rolled, pruned: res.pruned });
});

/* ------------------------------------------------------------------ */
/* Повторы: дубликаты, которые уже накопились на доске                   */
/* ------------------------------------------------------------------ */

/**
 * GET /api/admin/duplicates — группы одинаковых заявок: какую оставить
 * и какие копии удалить. Защита от дублей не создаёт новые, но до неё
 * одно и то же объявление успевали одобрить по несколько раз.
 */
app.get('/api/admin/duplicates', async (c) => {
  const includeArchive = c.req.query('archive') === '1';
  const listings = await listForDuplicateSweep(c.env, { includeArchive });
  const groups = groupDuplicates(listings).slice(0, 40);
  return c.json({
    total: listings.length,
    extraCount: groups.reduce((n, g) => n + g.duplicates.length, 0),
    groups: groups.map((g) => ({ why: g.why, keep: g.keep, duplicates: g.duplicates })),
  });
});

/** POST /api/admin/duplicates/clean — удалить перечисленные копии ({ ids: [...] }). */
app.post('/api/admin/duplicates/clean', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { ids?: unknown };
  const ids = Array.isArray(body.ids)
    ? body.ids.filter((v): v is string => typeof v === 'string').slice(0, 50)
    : [];
  if (ids.length === 0) return c.json({ error: 'нужен список id' }, 400);
  const deleted = await deleteListings(c.env, ids);
  return c.json({ ok: true, deleted });
});

/* ------------------------------------------------------------------ */
/* Подбор пар «водитель везёт» ↔ «нужно передать» + история прогонов     */
/* ------------------------------------------------------------------ */

/**
 * POST /api/admin/match — та самая кнопка в админке: сравнить все заявки
 * (или заявки выбранных городов) и найти пары «водитель ↔ нужно передать».
 * Каждый прогон сохраняется в историю (match_runs / match_pairs).
 *
 * body: { fromCity?, toCity?, days?, includeArchive?, partial?, notify?, note? }
 */
app.post('/api/admin/match', async (c) => {
  const env = c.env;
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const truthy = (v: unknown): boolean => v === true || v === 1 || v === '1' || v === 'true';
  const fromCity = sanitizeCity(String(body.fromCity ?? ''));
  const toCity = sanitizeCity(String(body.toCity ?? ''));
  const days = Math.min(30, Math.max(1, Number(body.days ?? 3) || 3));
  const includeArchive = truthy(body.includeArchive);
  const partial = truthy(body.partial);
  const notify = truthy(body.notify);
  const note = sanitizeText(String(body.note ?? ''), 300) || null;

  const listings = await listForMatching(env, { includeArchive });
  const { pairs: allPairs, stats } = pairListings(listings, {
    fromCity: fromCity || null,
    toCity: toCity || null,
    days,
    includeArchive,
    partial,
    limit: 50,
  });
  // Скрытые контакты (неактуальный юзернейм) не показываем: пары с ними
  // убираем до дайджеста и сохранения — и в новых прогонах их не будет тоже.
  const hiddenKeys = new Set((await loadHiddenContacts(env)).map((x) => x.key));
  const { pairs, hiddenCount } = filterHiddenPairs(allPairs, hiddenKeys);

  if (notify) {
    const digest = formatMatchDigest({
      fromCity: fromCity || null, toCity: toCity || null, days, pairs, stats, siteUrl: env.SITE_URL,
    });
    await notifyAdminsDigest(env, digest).catch(() => undefined);
  }

  const run = await saveMatchRun(env, {
    fromCity: fromCity || null,
    toCity: toCity || null,
    daysWindow: days,
    includeArchive,
    partial,
    offersTotal: stats.offers,
    requestsTotal: stats.requests,
    notified: notify,
    note,
  }, pairs);

  return c.json({
    run,
    stats,
    hiddenPairs: hiddenCount,
    pairs: pairs.map((p) => ({
      score: p.score,
      reasons: p.reasons,
      offer: listingSnapshot(p.offer),
      request: listingSnapshot(p.request),
    })),
  });
});

/** GET /api/admin/match — история прогонов подбора. */
app.get('/api/admin/match', async (c) => {
  const limit = Math.min(100, Math.max(1, Number(c.req.query('limit')) || 30));
  // Прогоны старше 3 дней выметаем прямо перед показом: админ не должен
  // видеть устаревшую историю, а счётчик «История подборов: N» — врать
  await pruneMatchRuns(c.env).catch((e) => console.error('prune match runs failed', e));
  return c.json({ runs: await listMatchRuns(c.env, limit) });
});

/* ---------------------- Итоги месяца (статистика) ---------------------- */
/* Объявления удаляются кроном через 30 дней после выезда, поэтому считаем не
   по живым строкам, а по снимкам stats_months. Тексты постов собирает
   src/stats.ts — админ копирует готовый текст и ничего не дописывает руками. */

/**
 * Снимки месяцев + готовый текст поста на каждый месяц.
 * Тексты считаем сразу для всех: админка переключает месяцы без лишних запросов.
 */
/** Строка отчёта «Самые просматриваемые»: заявка + просмотры за окна и всего. */
interface ViewedRow {
  id: string; fromCity: string; toCity: string;
  /** живых просмотров за всё время (метки живут 400 дней) */
  views: number;
  today: number; yesterday: number; week: number;
  status: string; departureDate: string | null; createdAt: string; path: string;
}

/** Топ «за всё время» и окно «сегодня / вчера / 7 дней» — одна таблица.
 *  Горячее за неделю идёт сверху, даже если за всё время оно не в топе:
 *  иначе объявление, которое сегодня смотрят все, в отчёте не появлялось. */
export function mergeViewed(
  allTime: Array<{ id: string; fromCity: string; toCity: string; views: number; status: string; departureDate?: string | null; createdAt: string }>,
  windows: Awaited<ReturnType<typeof itemViewWindows>> | null
): ViewedRow[] {
  const byId = new Map<string, ViewedRow>();
  for (const l of allTime) {
    byId.set(l.id, {
      id: l.id, fromCity: l.fromCity, toCity: l.toCity, views: l.views,
      today: 0, yesterday: 0, week: 0,
      status: l.status, departureDate: l.departureDate ?? null, createdAt: l.createdAt,
      path: `/item/${l.id}`,
    });
  }
  for (const r of windows?.rows ?? []) {
    const cur = byId.get(r.id);
    if (cur) {
      cur.today = r.today; cur.yesterday = r.yesterday; cur.week = r.week;
      // «всего» из окна свежее: оно считается тем же джойном, что и топ
      if (r.total > 0) cur.views = r.total;
    } else {
      byId.set(r.id, {
        id: r.id, fromCity: r.fromCity, toCity: r.toCity, views: r.total,
        today: r.today, yesterday: r.yesterday, week: r.week,
        status: r.status, departureDate: r.departureDate ?? null, createdAt: r.createdAt,
        path: `/item/${r.id}`,
      });
    }
  }
  return [...byId.values()]
    .sort((a, b) => (b.week - a.week) || (b.views - a.views))
    .slice(0, 15);
}

async function statsPayload(env: Env, origin: string) {
  const months = await listMonthStats(env);
  const snapshots = await loadStatsSnapshots(env);
  const summaryByMonth = new Map(snapshots.map((s) => [s.month, s.summary]));
  const current = currentPeriod();
  const withPosts = months.map((m) => ({
    ...m,
    post: statsPostText(m, { site: origin, month: m.month === current ? 'current' : 'past' }),
    path: `/itogi/${m.month}`,
    summary: summaryByMonth.get(m.month) ?? null,
  }));
  const headline = withPosts.find((m) => m.month === current) ?? withPosts[0] ?? null;
  // поток заявок (пришло/одобрено/отклонено) и самые просматриваемые
  const days = (await listDailyStats(env, 90)).slice().reverse(); // старые → новые
  const topViewed = await listMostViewed(env, 10).catch(() => []);
  // сколько объявлений посмотрели сегодня / вчера / за 7 дней — тот же блок
  // «Самые просматриваемые»: владелец спросил «какие и сколько объявлений
  // посмотрели сегодня/вчера/неделю» (30.11.2026)
  let viewWindows: Awaited<ReturnType<typeof itemViewWindows>> | null = null;
  let viewWindowsError = '';
  try {
    viewWindows = await itemViewWindows(env, 12);
  } catch (e) {
    // Причину наружу, а не в .catch(() => null): в v0.4.80 запрос падал
    // («ambiguous column name: day»), ошибка глоталась, и владелец видел
    // прежнюю таблицу без окон — понять, что что-то сломалось, было нельзя.
    viewWindowsError = String(e instanceof Error ? e.message : e).slice(0, 200);
  }
  const topUsernames = await listTopUsernames(env, 20).catch(() => ({ rows: [], withContact: 0 }));
  // «что передают» — категории по словам в описаниях (тексты для рекламы и SEO)
  const carry = await listCarryStats(env).catch(() => null);
  return {
    months: withPosts,
    currentMonth: current,
    post: headline?.post ?? null,
    updatedAt: months[0]?.updatedAt ?? null,
    flow: {
      days,
      weeks: aggregateDaily(days, 'week'),
      months: aggregateDaily(days, 'month'),
    },
    topViewed: mergeViewed(topViewed, viewWindows),
    viewWindows: viewWindows ? {
      todayDay: viewWindows.todayDay,
      yesterdayDay: viewWindows.yesterdayDay,
      sinceDay: viewWindows.sinceDay,
      today: viewWindows.today,
      yesterday: viewWindows.yesterday,
      week: viewWindows.week,
    } : null,
    viewWindowsError: viewWindowsError || null,
    topUsernames,
    carry,
  };
}

app.get('/api/admin/stats', async (c) => {
  const payload = await statsPayload(c.env, siteOrigin(c.env, c.req.url));
  return c.json(payload);
});

/* Статистика форум-канала (вкладка «канал»): какой % заявок доходит до
 * Telegram, сколько в тематические комнаты против «прочего», топ «прочего».
 * days=0 — за всё время. */
app.get('/api/admin/forum-stats', async (c) => {
  const raw = Number(c.req.query('days') ?? '30');
  const days = Number.isFinite(raw) ? Math.min(365, Math.max(0, Math.floor(raw))) : 30;
  return c.json(await forumReachStats(c.env, days));
});

/* Статистика автоодобрения (вкладка «итоги», блок «Автоодобрение»): сколько
 * заявок от админских аккаунтов опубликовано без модератора, сколько задержано
 * и по каким признакам сомнения, сколько не создано как точный дубль и сколько
 * отклонено без контакта. Счётчики ведутся с момента включения (v0.4.70) —
 * задним числом их нет, поэтому период показываем явно. days=0 — всё время. */
app.get('/api/admin/auto-stats', async (c) => {
  const raw = Number(c.req.query('days') ?? '30');
  const days = Number.isFinite(raw) ? Math.min(400, Math.max(0, Math.floor(raw))) : 30;
  return c.json(await autoPublishStats(c.env, days));
});

/* Сброс статистики канала: комнаты перенастроили командой /здесь — счётчики
 * и топы «прочего» описывают старые комнаты и вводят в заблуждение.
 * Обнуляем и копим заново; заявки и доска не затрагиваются. */
app.post('/api/admin/forum-stats/reset', async (c) => {
  await resetForumStats(c.env);
  return c.json({ ok: true });
});

/* «Нечеловеческие» контакты: ник чата-источника (старый парсер брал его из
 * ссылок t.me/чат/123) и ники релея из списка. Обнуляется только контакт —
 * заявки остаются, ссылка на исходное сообщение живёт в тексте. */
app.post('/api/admin/listings/scrub-contacts', async (c) => {
  const body = await c.req.json().catch(() => ({})) as { usernames?: unknown };
  const list = Array.isArray(body.usernames)
    ? body.usernames.map(String)
    : String(body.usernames ?? '').split(/[,\s]+/);
  const scrubbed = await scrubContactUsernames(c.env, list);
  return c.json({ ok: true, scrubbed });
});

/* Убрать с доски все объявления с подозрительно далёкой датой выезда
 * (дальше 90 дней — парсер подставил следующий год дате без года).
 * Массовый вариант кнопки «в архив»: обратимо, «на доску» возвращает. */
app.post('/api/admin/board/archive-far', async (c) => {
  const archived = await archiveFarDepartures(c.env, 90);
  return c.json({ ok: true, archived });
});

app.post('/api/admin/stats/refresh', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { force?: boolean };
  const res = await refreshStats(c.env, { force: body.force === true });
  const payload = await statsPayload(c.env, siteOrigin(c.env, c.req.url));
  return c.json({ ...payload, saved: res.saved, kept: res.kept, summaries: res.summaries });
});

/* Перегенерировать аналитическую заметку месяца (кнопка на вкладке «итоги»):
   сначала DeepSeek, не задан или не справился — шаблон из цифр. */
app.post('/api/admin/stats/summary', async (c) => {
  const body = (await c.req.json().catch(() => null)) as { month?: string } | null;
  const month = body?.month ?? '';
  if (!/^\d{4}-\d{2}$/.test(month)) return c.json({ error: 'month в формате YYYY-MM' }, 400);
  const res = await regenerateMonthSummary(c.env, month);
  if (!res) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true, month, ai: res.ai, summary: res.summary });
});

/** Скрытые в подборе контакты: юзернейм неактуален — его пары не показываем,
 *  но заявки не удаляем. */
app.get('/api/admin/match/hidden', async (c) => {
  return c.json({ hidden: await loadHiddenContacts(c.env) });
});

/* Вернуть всех скрытых в подборе разом. */
app.delete('/api/admin/match/hidden', async (c) => {
  await setHiddenContacts(c.env, []);
  return c.json({ ok: true, hidden: [] });
});

app.post('/api/admin/match/hide', async (c) => {
  const b = (await c.req.json().catch(() => ({}))) as {
    contact?: unknown; hide?: unknown; listingId?: unknown; label?: unknown;
  };
  const hide = b.hide !== false;
  const listingId = typeof b.listingId === 'string' ? b.listingId.trim() : '';
  const contact = typeof b.contact === 'string' ? b.contact.trim() : '';
  let key: string | null;
  let label: string;
  if (listingId) {
    // заявка без контакта: скрываем её саму (ключ id:<uuid>) — контактного
    // ключа у такой заявки нет, а неактуальную пару убрать нужно
    if (!/^[\w-]{8,64}$/.test(listingId)) return c.json({ error: 'не похоже на id заявки' }, 400);
    key = `id:${listingId}`;
    label = sanitizeText(String(b.label ?? ''), 80) || `заявка ${listingId.slice(0, 8)}`;
  } else if (contact) {
    key = contactKeyOf(contact);
    if (!key) return c.json({ error: 'не похоже на контакт' }, 400);
    label = contact;
  } else {
    return c.json({ error: 'нужен contact или listingId' }, 400);
  }
  const list = await loadHiddenContacts(c.env);
  const next = hide
    ? (list.some((x) => x.key === key) ? list : [...list, { key, label }])
    : list.filter((x) => x.key !== key);
  await setHiddenContacts(c.env, next);
  return c.json({ ok: true, key, hidden: next });
});

/** GET /api/admin/match/:id — прогон с парами. Пары хранятся снимками заявок,
 *  поэтому история читается даже после того, как крон почистит архив. */
app.get('/api/admin/match/:id', async (c) => {
  const found = await getMatchRun(c.env, c.req.param('id'));
  if (!found) return c.json({ error: 'not_found' }, 404);
  // скрытые контакты действуют и на историю: старые прогоны читаются без
  // неактуальных юзернеймов
  const hiddenKeys = new Set((await loadHiddenContacts(c.env)).map((x) => x.key));
  const { pairs, hiddenCount } = filterHiddenPairs(found.pairs ?? [], hiddenKeys);
  return c.json({ ...found, pairs, hiddenPairs: hiddenCount });
});

/** DELETE /api/admin/match/:id — удалить прогон из истории. */
app.delete('/api/admin/match/:id', async (c) => {
  const ok = await deleteMatchRun(c.env, c.req.param('id'));
  if (!ok) return c.json({ error: 'not_found' }, 404);
  return c.json({ ok: true });
});

/* Cron: раз в сутки архивируем просроченные заявки и подчищаем старый архив.
   Расписание — [triggers] в wrangler.toml; ручной запуск — POST /api/admin/archive. */
/* -------------------- Временный сбой (например, авария D1) -------------------- */
/* Непойманное исключение раньше доезжало до посетителя голым «Internal Server
   Error»: при авариях D1 (платформенная ошибка «internal error; reference = …»)
   весь сайт показывал системный текст, а поисковики получали 500. Теперь
   возвращаем честные 503: человеку — понятную страницу «временно не отвечаем»,
   API — JSON. Для краулеров 503 + Retry-After — сигнал «сбой временный,
   страницу не выкидывать из индекса» (в отличие от 500). Edge-кэш 503 не
   сохранит: cacheableStatus пропускает только 200/404. */
const OUTAGE_PAGE = `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  ${METRIKA_SNIPPET}
  <title>Попутка временно не отвечает</title>
</head>
<body style="margin:0;background:#f2eee5;color:#201d17;font-family:Georgia,'Times New Roman','PT Serif',serif;">
  <main style="max-width:600px;margin:0 auto;padding:80px 20px;text-align:center;">
    <p style="font-size:34px;font-weight:700;margin:0;">Попутка<span style="color:#a43a10;">.</span></p>
    <h1 style="font-size:22px;margin:22px 0 10px;">Сайт временно не отвечает</h1>
    <p style="font-size:16px;line-height:1.55;color:#47423a;margin:0 0 16px;">
      База данных объявлений недоступна из-за технического сбоя на стороне хостинга.
      Обычно это проходит само за несколько минут — обновите страницу чуть позже.
    </p>
    <p style="font-size:14px;color:#6f675a;margin:0;">
      Объявления, присланные в Telegram в это время, не потеряются:
      бот получит их повторно и обработает, как только база снова ответит.
    </p>
  </main>
</body>
</html>`;

app.onError((err, c) => {
  console.error('unhandled error:', err?.message ?? String(err), err?.stack ?? '');
  c.header('Retry-After', '300');
  c.header('Cache-Control', 'no-store');
  if (c.req.path.startsWith('/api/') || c.req.path.startsWith('/og-debug')) {
    return c.json({ error: 'temporarily_unavailable' }, 503);
  }
  if (c.req.method !== 'GET') {
    // форма/действие не прошли: клиентский код покажет свою ошибку по не-2xx
    return c.json({ error: 'temporarily_unavailable' }, 503);
  }
  return c.html(OUTAGE_PAGE, 503);
});

const worker = {
  fetch: app.fetch,
  scheduled: async (_event: ScheduledController, env: Env, _ctx: ExecutionContext): Promise<void> => {
    await pruneMissing(env).catch(()=>undefined);
    await cleanRides(env).catch(e => console.error('cleanRides failed', e));
    await saveRouteDays(env).catch(() => console.error('SEO: не удалось сохранить итоги маршрутов'));
    try {
      const snapshots = await collectGrowth(env,true);
      const [today,previous] = snapshots;
      // Ночной cron запускается в 21:00 UTC, уже следующий день в Минске.
      if (today && new Date(today.day).getUTCDay() === 1) {
        const sent = 'growth:sent:'+today.day;
        if (!await env.KV.get(sent) && await sendSeoReport(env,growthReport(today,previous,snapshots))) {
          await env.KV.put(sent,'1',{expirationTtl:604800});
        }
      }
    } catch { console.error('SEO: не удалось обновить отчёт'); }
    // Снимок итогов сохраняем ДО чистки архива: удалённые объявления
    // не должны «съедать» цифры месяца, который уже закрыт.
    try {
      const stats = await refreshStats(env);
      console.log('refreshStats:', JSON.stringify({ saved: stats.saved, kept: stats.kept.length, summaries: stats.summaries }));
    } catch (e) {
      console.error('refreshStats failed', e);
    }
    const res = await archiveExpired(env);
    console.log('archiveExpired:', JSON.stringify(res));

    try {
      const edition=posts.map(p=>p.slug+'@'+p.date).join(',');
      if (await getSetting(env,'blog:edition')!==edition) {
        await queuePaths(env,blogPaths);
        await setSetting(env,'blog:edition',edition);
      }
    } catch {console.error('Не удалось поставить статьи в очередь IndexNow');}

    // IndexNow: доливает то, что не ушло за день (сеть, 5xx, пустые запросы)
    try {
      const sent = await flushIndexNow(env);
      console.log('indexNow:', JSON.stringify({ sent }));
    } catch (e) {
      console.error('indexNow flush failed', e);
    }

    // Еженедельный дайджест подписчикам направлений (рычаг роста №2): раз в
    // неделю, по понедельникам — cron ежедневный, поэтому день недели проверяем
    // здесь. Окно 7 суток совпадает с периодичностью: заявка не повторяется и
    // не теряется между запусками.
    if (new Date().getUTCDay() === 1) {
      try {
        const digest = await sendRouteDigests(env, 7);
        console.log('routeDigests:', JSON.stringify(digest));
      } catch (e) {
        console.error('route digests failed', e);
      }
    }

    // дожим фильтра автоматов: ночная перепроверка «призрачных» визит-суток
    // (много страниц, ни одной карточки, Метрика не загрузилась). Помеченное
    // уходит в «Отсечено как браузерные автоматы» — в живых цифрах его нет.
    try {
      const ghost = await flagGhostVisits(env);
      if (ghost.flagged > 0) console.log('ghostVisits:', JSON.stringify(ghost));
    } catch (e) {
      console.error('ghost visit recheck failed', e);
    }

    // сырая статистика аудитории живёт 90 дней — дальше удаляется
    try {
      await pruneVisitStats(env);
    } catch (e) {
      console.error('prune visit stats failed', e);
    }

    // отклонённые заявки в «ведре» тоже живут 90 дней
    try {
      await pruneRejected(env);
    } catch (e) {
      console.error('prune rejected failed', e);
    }

    // история прогонов подбора живёт 3 дня
    try {
      const pruned = await pruneMatchRuns(env);
      if (pruned > 0) console.log('pruneMatchRuns:', JSON.stringify({ pruned }));
    } catch (e) {
      console.error('prune match runs failed', e);
    }

    // SEO-видимость раз в неделю: краулы Common Crawl выходят примерно раз в
    // месяц-два, позиции достаточно мерить еженедельно (20 запросов ≈ 85/мес —
    // бесплатный лимит SerpApi 100/мес). Прогон зависим от прошлого замера,
    // а не от дня недели: безопасно при любых пропусках cron.
    try {
      const lastAi = await lastAiRunAt(env);
      if (!lastAi || Date.now() - Date.parse(lastAi) > 6.5 * 86400e3) {
        const sum = await runAiVisibilityCheck(env, { collections: 4 });
        console.log('ai visibility:', JSON.stringify({
          cc: sum.cc.map((x) => ({ label: x.label, pages: x.pages })),
          wayback: sum.wayback?.pages, warnings: sum.warnings,
        }));
      }
    } catch (e) {
      console.error('ai visibility failed', e);
    }
    try {
      if (env.SERPAPI_KEY) {
        const lastSerp = await lastSerpCheckAt(env);
        if (!lastSerp || Date.now() - Date.parse(lastSerp) > 6.5 * 86400e3) {
          const sum = await runSerpCheck(env);
          console.log('serp check:', JSON.stringify({
            checked: sum.checked, found: sum.found, errors: sum.errors.length,
          }));
        }
      }
    } catch (e) {
      console.error('serp check failed', e);
    }
  },
};

export default worker;
