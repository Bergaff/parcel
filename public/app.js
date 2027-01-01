/* попутка. клиентская часть. Без фреймворков, без сборки. */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const state = {
  type: '',
  archive: false,
  from: '',
  to: '',
  date: '',
  page: 1,
  hasMore: false,
  total: 0,
};

let config = { siteName: 'попутка.', botUsername: null, botLink: null };

/* Адрес API воркера задаётся в index.html (window.POPUTKA_API_BASE) до загрузки app.js:
   пустая строка = API на том же домене, иначе — полный адрес воркера. */
const API_BASE = (window.POPUTKA_API_BASE || '').replace(/\/+$/, '');

async function api(path, options = {}) {
  const res = await fetch(`${API_BASE}${path}`, options);
  return res;
}

/* ---------- мелкие помощники ---------- */

/* Маршрут-цепочка (v0.4.55): «Минск-Брест-Белосток-Варшава» показывается как
   «Минск … Варшава», все города — при наведении (title), а на телефоне —
   списком .r-via-chain (v0.4.105). Зеркало серверных routeArrowHtml/routeText
   из src/ssr.ts — строки доски и карточка рисуются одинаково и сервером, и
   клиентом. */
function routeStops(l) {
  const stops = Array.isArray(l.stops) ? l.stops.filter((c) => typeof c === 'string' && c.trim()) : [];
  return stops.length >= 2 ? stops : [l.fromCity, l.toCity];
}
function routeText(l) {
  return routeStops(l).join(' → ');
}
function routeArrow(l) {
  const stops = routeStops(l);
  if (stops.length <= 2) return el('span', { class: 'r-arrow', text: '→' });
  // зеркало серверного routeArrowHtml: многоточие для наведения на десктопе и
  // обычная стрелка для телефона, где наведения нет
  return el('span', {
    class: 'r-arrow r-via',
    title: stops.join(' → '),
    'aria-label': `через ${stops.slice(1, -1).join(', ')}`,
  }, [
    el('span', { class: 'r-via-dots', text: '…' }),
    el('span', { class: 'r-via-arrow', text: '→' }),
  ]);
}
/* Промежуточные города цепочки отдельной строкой (видно только на телефоне).
   Зеркало серверного routeViaNoteHtml: элемент вставляется ПОСЛЕДНИМ в строку
   маршрута, чтобы flex-basis: 100% перенёс его на свою строку. */
function routeViaNote(l) {
  const stops = routeStops(l);
  return stops.length > 2
    ? el('span', { class: 'r-via-note', text: `через ${stops.slice(1, -1).join(', ')}` })
    : null;
}

function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') node.className = v;
    else if (k === 'text') node.textContent = v;
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v);
    else if (v === true) node.setAttribute(k, '');
    else node.setAttribute(k, v);
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function toast(message) {
  const t = $('#toast');
  t.textContent = message;
  t.hidden = false;
  clearTimeout(t._timer);
  t._timer = setTimeout(() => { t.hidden = true; }, 3600);
}

const MONTHS_SHORT = ['янв', 'фев', 'мар', 'апр', 'мая', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
// «17 сентября 2026» — тот же вид, что печатает сервер (MONTHS_GEN в src/format.ts)
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const WEEKDAYS = ['Воскресенье', 'Понедельник', 'Вторник', 'Среда', 'Четверг', 'Пятница', 'Суббота'];

function fmtDate(iso) {
  if (!iso) return '';
  const d = new Date(iso + 'T00:00:00');
  return `${d.getDate()} ${MONTHS_SHORT[d.getMonth()]}`;
}

function fmtFullDate(iso) {
  if (!iso) return '';
  const d = new Date(iso + 'T00:00:00');
  return `${d.getDate()} ${MONTHS_GEN[d.getMonth()]} ${d.getFullYear()}`;
}

/** «только что» → «15 сен». Считаем по МСК, как agoText() на сервере: первые
 *  строки доски рисует SSR, потом их же перерисовывает клиент — при разных
 *  правилах текст под заголовком менялся бы на глазах (и «сегодня» у
 *  пользователя в другом часовом поясе не совпадало бы с архивом). */
function ago(iso) {
  const MSK = 3 * 3600 * 1000;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '';
  const d = new Date(t + MSK);
  const n = new Date(Date.now() + MSK);
  const day = `${d.getUTCDate()} ${MONTHS_SHORT[d.getUTCMonth()]}`;
  const s = Math.floor((n - d) / 1000);
  if (s < 0) return day;
  if (s < 60) return 'только что';
  if (s < 3600) return `${Math.floor(s / 60)} мин назад`;
  if (s < 86400 && d.getUTCDate() === n.getUTCDate()) return `сегодня в ${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`;
  if (s < 172800) return 'вчера';
  return day;
}

function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return few;
  return many;
}

/* Контакт заявки: kind — 'telegram' или 'phone'.
 * Значения проверяем по содержимому, а не по имени поля: номер, который попал
 * в поле telegram, не должен превращаться в несуществующую ссылку t.me/+48579264254,
 * а один и тот же контакт — показываться дважды. */
function contactInfo(l) {
  const values = [l.telegram, l.phone].filter((v) => typeof v === 'string' && v.trim());
  for (const v of values) {
    const t = v.trim();
    const m = /(?:t\.me\/|@)([a-zA-Z0-9_]{4,32})/i.exec(t)
      || (/^[a-zA-Z][a-zA-Z0-9_]{3,31}$/.test(t) ? [t, t] : null);
    if (m) return { kind: 'telegram', href: `https://t.me/${m[1]}`, label: `@${m[1]}` };
  }
  for (const v of values) {
    const m = /\+?\d[\d\s\-()]{7,16}\d/.exec(v);
    if (m && m[0].replace(/\D/g, '').length >= 9) {
      return { kind: 'phone', href: `tel:${m[0].replace(/[^\d+]/g, '')}`, label: m[0].trim() };
    }
  }
  return null;
}

/* Чем разобран текст (правилами или ИИ) — внутренняя деталь, на сайте её не видно.
   Показываем только откуда объявление: чат, пересылка или форма на сайте. */
function sourceLabel(l) {
  if (l.sourceChat && l.sourceChat.startsWith('Переслано от ')) return l.sourceChat;
  if (l.source === 'parser' || l.source === 'telegram') {
    return l.sourceChat ? `из чата «${l.sourceChat}»` : 'из Telegram';
  }
  return 'с сайта';
}

/* Подписи источника, которых на сайте не должно быть: имя переславшего,
   безымянная пересылка, «Личное сообщение боту» — детали приватного общения
   с ботом. Совпадает с isPrivateSourceChat() в src/ssr.ts. Админу видно всё. */
function isPrivateSourceChat(sourceChat) {
  if (!sourceChat) return false;
  return sourceChat.startsWith('Переслано от ')
    || sourceChat === 'Пересланное сообщение'
    || sourceChat === 'Личное сообщение боту';
}

/* Подпись источника для сайта: приватные — null, строка не печатается вовсе.
   Проверяем сырой sourceChat: «Пересланное сообщение» подпись завернула бы
   в «из чата «…»». */
function publicSourceLabel(l) {
  if (isPrivateSourceChat(l.sourceChat)) return null;
  return sourceLabel(l);
}

/* Ссылка-подпись источника для ПУБЛИЧНЫХ карточек: только та, что админ задал
 * сам для чата (chatLinks). Ссылки на конкретное сообщение здесь нет: она ведёт
 * к автору и истории чата — это данные для админов, см. messageLinkUrl(). */
function sourceLinkUrl(l) {
  if (!l.sourceChatId) return null;
  return chatLinks[l.sourceChatId] || null;
}

/* Ссылка на исходное сообщение — только для админки. Публичный чат:
 * t.me/<чат>/<тема>/<сообщение> (открывается у всех); приватная супергруппа:
 * t.me/c/… (открывается у участников). Пересылки от людей — без ссылки. */
function messageLinkUrl(l) {
  if (l.sourceMessageId == null) return null;
  if (l.sourceChatUsername) {
    const thread = l.sourceThreadId != null ? `${l.sourceThreadId}/` : '';
    return `https://t.me/${l.sourceChatUsername}/${thread}${l.sourceMessageId}`;
  }
  const m = /^-100(\d+)$/.exec(l.sourceChatId || '');
  if (!m) return null;
  return `https://t.me/c/${m[1]}/${l.sourceMessageId}`;
}

/* Подпись источника — кликабельная, когда есть ссылка на оригинал */
function sourceContent(l, audience = 'public') {
  const label = audience === 'admin' ? sourceLabel(l) : publicSourceLabel(l);
  if (!label) return null; // приватный источник: на сайте строки нет вовсе
  const url = sourceLinkUrl(l);
  if (!url) return label;
  return el('a', { href: url, target: '_blank', rel: 'noopener', text: label });
}

/* ---------- скопировать ссылку на объявление ---------- */

/* Ссылка ведёт на воркер: там /item/:id отдаёт страницу с OG-разметкой,
   поэтому в мессенджерах появляется превью с маршрутом и описанием. */
function shareUrlFor(l) {
  // Делимся всегда главным доменом — с какого бы адреса ни открыли доску
  return `https://pop-utka.app/item/${l.id}`;
}

async function copyToClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch { /* попробуем резервный способ */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch {
    return false;
  }
}

/* Маячок действия на карточке (0.4.88): «сколько скопировало ссылку,
   поделилось» видно в /mediakit → «Действия людей на карточках». Виды — те же,
   что в CLIENT_ACTION_KINDS (src/visit-stats.ts): паритет держит тест. GET,
   как у маячка живости; fire-and-forget — статистика не должна мешать
   человеку скопировать ссылку. */
function trackAction(kind, listingId) {
  try {
    const id = encodeURIComponent(listingId || '');
    fetch(`/api/item-action?k=${encodeURIComponent(kind)}&id=${id}`, { keepalive: true }).catch(() => {});
  } catch { /* не важно */ }
}

/* Текст-объявление для пересылки — тот же шаблон, что в боте
   (shareTextForListing в src/util.ts): паритет держит тест. */
function shareTextFor(l) {
  const who = l.type === 'offer' ? 'Водитель едет' : 'Ищу передачу';
  let when = '';
  if (l.departureDate) when = `, выезд ${fmtFullDate(l.departureDate)}`;
  else if (l.recurring) when = `, регулярно (${l.recurring})`;
  const desc = String(l.description || '').trim().replace(/\s+/g, ' ').slice(0, 100);
  return `${who} ${l.fromCity} → ${l.toCity}${when}. ${desc ? desc + ' ' : ''}Подробности и контакт: ${shareUrlFor(l)}`;
}

/* «Поделиться»: системный шеринг телефона/браузера, а нет — текст со ссылкой
   в буфер, чтобы вставить в свой чат одной операцией. */
/** Поделиться: text — готовый текст (из data-share-text серверной карточки). */
async function shareListing(l, text) {
  text = text || shareTextFor(l);
  metrikaGoal('item_share');
  if (navigator.share) {
    try {
      await navigator.share({ text });
      trackAction('share', l.id);
      return;
    } catch { /* отменили или не дали — падаем в буфер */ }
  }
  const ok = await copyToClipboard(text);
  if (ok) {
    trackAction('share_copy', l.id);
    toast('Текст объявления со ссылкой скопирован — вставьте в свой чат.');
    return;
  }
  trackAction('share_prompt', l.id);
  window.prompt('Скопируйте текст объявления:', text);
}

async function copyListingLink(l) {
  const url = shareUrlFor(l);
  metrikaGoal('link_copy');
  const ok = await copyToClipboard(url);
  if (ok) {
    trackAction('copy', l.id);
    toast('Ссылка скопирована — вставьте в любой чат.');
    return;
  }
  trackAction('copy_prompt', l.id);
  // последний шанс: показать ссылку в окне, откуда её можно скопировать руками
  window.prompt('Скопируйте ссылку:', url);
}

/* ---------- роутинг ---------- */

function showView(name) {
  for (const v of VIEWS) {
    $(`#view-${v}`).hidden = v !== name;
  }
  const navOn = name === 'how' ? '/how' : name === 'bot' ? '/bot' : name === 'list' || name === 'item' ? '/' : null;
  $$('.topnav a').forEach((a) => {
    a.classList.toggle('on', a.getAttribute('href') === navOn);
  });
  const titles = {
    list: 'попутка. попутки и попутчики',
    how: 'попутка. как это работает',
    bot: 'попутка. телеграм-бот',
    terms: 'попутка. условия использования',
    privacy: 'попутка. политика приватности',
    new: 'попутка. новое объявление',
    item: 'попутка. объявление',
    admin: 'попутка. админ',
  };
  // На первой странице заголовок уже поставил воркер (он полнее и нужен поиску) —
  // не затираем его, свои короткие ставим только при переходах внутри сайта
  if (!window.__SSR__ || !initialRoute) document.title = titles[name] ?? titles.list;
  window.scrollTo({ top: 0 });
}

/* Нормальные адреса вместо #/…: для поисковика всё после «#» — не URL, поэтому
   страницы «как это работает», «условия», «приватность» и карточки объявлений
   в индексе не существовали. Старые хеш-ссылки (их много в Telegram) на лету
   превращаются в пути — без перезагрузки и без потери контента. */

const VIEWS = ['list', 'item', 'new', 'how', 'bot', 'telegram', 'terms', 'privacy', 'admin'];
const APP_PATHS = ['/', '/new', '/how', '/bot', '/telegram', '/terms', '/privacy', '/admin'];

function isAppPath(pathname) {
  const p = pathname.replace(/\/+$/, '') || '/';
  return APP_PATHS.includes(p) || p.startsWith('/item/');
}

function parsePath(pathname = location.pathname) {
  const p = pathname.replace(/\/+$/, '') || '/';
  const m = /^\/item\/([^/]+)$/.exec(p);
  if (m) return { view: 'item', id: decodeURIComponent(m[1]) };
  const bare = p.slice(1);
  if (['new', 'how', 'bot', 'telegram', 'terms', 'privacy', 'admin'].includes(bare)) return { view: bare };
  return { view: 'list' };
}

/** '#/item/x' → '/item/x', '#/how' → '/how', '#/' → '/' */
function hashToPath(hash) {
  const raw = String(hash || '').replace(/^#\/?/, '').replace(/^\/+/, '');
  return raw ? `/${raw}` : '/';
}

function readFilters() {
  const q = new URLSearchParams(location.search);
  return {
    from: q.get('from') || '',
    to: q.get('to') || '',
    date: q.get('date') || '',
    type: q.get('type') || '',
    archive: q.get('archive') === '1',
  };
}

/** Фильтры доски — в адрес (replaceState: история не засоряется, ссылкой можно поделиться). */
function syncFiltersToUrl() {
  const q = new URLSearchParams();
  if (state.from) q.set('from', state.from);
  if (state.to) q.set('to', state.to);
  if (state.date) q.set('date', state.date);
  if (state.type) q.set('type', state.type);
  if (state.archive) q.set('archive', '1');
  const search = q.toString();
  const url = `/${search ? `?${search}` : ''}`;
  if (url !== location.pathname + location.search) history.replaceState(null, '', url);
}

function navTo(url, opts = {}) {
  if (opts.replace) history.replaceState(null, '', url);
  else history.pushState(null, '', url);
  route();
}

let initialRoute = true; // первый route() работает по HTML, который прислал воркер

async function route() {
  // старая хеш-ссылка в адресе — сразу превращаем её в путь
  if (location.hash && location.hash !== '#') {
    const path = hashToPath(location.hash);
    history.replaceState(null, '', path === '/' ? `/${location.search}` : path);
  }
  const r = parsePath();
  if (r.view === 'new') showView('new');
  else if (r.view === 'how') showView('how');
  else if (r.view === 'bot') showView('bot');
  else if (r.view === 'terms') showView('terms');
  else if (r.view === 'privacy') showView('privacy');
  else if (r.view === 'admin') {
    showView('admin');
    const result = new URLSearchParams(location.search).get('gsc');
    if (result && Object.hasOwn(gscMessages,result)) {
      history.replaceState(null,'','/admin');
      googleReturn = result;
      toast(gscMessages[result]);
      const initiated = sessionStorage.getItem('gsc:connecting');
      sessionStorage.removeItem('gsc:connecting');
      switchAdminTab('seo', result === 'connected' && initiated === 'yes' && !!adminKey());
    } else await loadAdmin();
  }
  else if (r.view === 'item') { showView('item'); await loadDetail(r.id); }
  else {
    showView('list');
    Object.assign(state, readFilters());
    $('#f-from').value = state.from;
    $('#f-to').value = state.to;
    $('#f-date').value = state.date;
    const ride = $('#ride');
    if (ride && new URLSearchParams(location.search).has('ride')) ride.open = true;
    ride?.dispatchEvent(new Event('toggle'));
    $$('.tab').forEach((t) => {
      const on = state.archive ? t.dataset.type === 'archive' : t.dataset.type === state.type;
      t.classList.toggle('on', on);
      t.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    await loadList(true);
  }
  initialRoute = false;
}

window.addEventListener('popstate', route);
window.addEventListener('hashchange', route);

/* Клик по внутренней ссылке — переход без перезагрузки, но href настоящий:
   работают средняя кнопка, «открыть в новой вкладке» и краулеры. Служебные
   страницы (/r/…, /routes, /gorod/…, /itogi) грузятся обычным переходом.
   Здесь же — кнопки, нарисованные сервером (data-report / data-copy). */
document.addEventListener('click', (e) => {
  const hit = e.target.closest ? e.target.closest('[data-report], [data-copy], [data-share], a[href]') : null;
  if (!hit) return;

  // «Подписаться на направление» ведёт в бота (t.me/…?start=watch): переход не
  // перехватываем, но намерение считаем — в /mediakit видно воронку «нажали на
  // сайте → подписались у бота» (0.4.88).
  if (hit.classList && hit.classList.contains('subscribe-link')) {
    trackAction('watch_start', hit.dataset.item || '');
    metrikaGoal('watch_start');
  }

  if (hit.dataset && hit.dataset.report) { e.preventDefault(); openReport(hit.dataset.report); return; }
  if (hit.dataset && hit.dataset.share) {
    // серверная карточка: текст объявления лежит в атрибуте (объекта заявки
    // в кэше может не быть — страницу открыли напрямую из поиска или Telegram)
    e.preventDefault();
    shareListing(listingCache.get(hit.dataset.share) || { id: hit.dataset.share }, hit.dataset.shareText || null);
    return;
  }
  if (hit.dataset && hit.dataset.copy) {
    e.preventDefault();
    copyListingLink(listingCache.get(hit.dataset.copy) || { id: hit.dataset.copy });
    return;
  }

  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  const href = hit.getAttribute('href');
  if (!href || href.startsWith('#')) return;
  let url;
  try { url = new URL(href, location.href); } catch { return; }
  if (url.origin !== location.origin || !isAppPath(url.pathname)) return;
  e.preventDefault();
  navTo(url.pathname + url.search);
});

/* ---------- доска ---------- */

function buildRow(l) {
  const contact = contactInfo(l);
  const row = el('article', { class: 'row' }, [
    // Растянутая ссылка: переход по клику делает браузер, без JS в критическом
    // пути (короче отклик — INP). Заодно работают средняя кнопка, «открыть в
    // новой вкладке» и Enter с клавиатуры. Запрос заранее не шлём: карточка и
    // так рисуется мгновенно из кэша, а GET карточки засчитывает просмотр.
    el('a', {
      class: 'row-link',
      href: `/item/${l.id}`,
      'aria-label': `${routeText(l)}: открыть объявление`,
    }),
    el('div', { class: 'row-main' }, [
      el('h3', { class: 'route-line' }, [
        l.fromCity,
        routeArrow(l),
        el('span', { class: 'r-to', text: l.toCity }),
        // дубль плашки типа для телефона: CSS показывает её в строке маршрута
        // на ≤640px, а плашку в правом столбце (.stamp-side) там прячет
        el('span', { class: `stamp stamp-${l.type} stamp-route`, text: l.type === 'offer' ? 'водитель везёт' : 'ищу передачу' }),
        routeViaNote(l),
      ]),
      el('p', { class: 'desc', text: l.description }),
      el('div', { class: 'meta-line' }, [
        el('span', { text: ago(l.publishedAt || l.createdAt) }),
        l.recurring
          ? el('span', { text: `↻ ${l.recurring}${l.departureDate ? `, ближайший ${fmtDate(l.departureDate)}` : ''}` })
          : l.departureDate ? el('span', { text: `выезд ${fmtDate(l.departureDate)}` }) : el('span', { text: 'дата не указана' }),
        l.weightKg != null ? el('span', { class: 'mono', text: `${String(l.weightKg).replace('.', ',')} кг` }) : null,
        l.price ? el('span', { class: 'mono', text: l.price }) : null,
        (() => {
          const src = sourceContent(l);
          return src ? el('span', { class: 'src' }, [src]) : null;
        })(),
      ].filter(Boolean)),
    ]),
    el('div', { class: 'row-side' }, [
      el('span', { class: `stamp stamp-${l.type} stamp-side`, text: l.type === 'offer' ? 'водитель везёт' : 'ищу передачу' }),
      l.pinnedUntil && l.pinnedUntil > new Date().toISOString()
        ? el('span', { class: 'stamp stamp-pinned', text: 'закреплено' })
        : null,
      l.recurring ? el('span', { class: 'stamp stamp-recur', text: 'регулярно' }) : null,
      // Регулярный рейс архивом не помечаем: дату катит cron (archiveExpired)
      (l.status === 'expired' || (l.departureDate && l.departureDate < mskTodayIso() && !l.recurring))
        ? el('span', { class: 'stamp stamp-expired', text: 'архив' })
        : null,
      contact
        ? el('a', { class: 'write-link', href: contact.href, 'data-contact': l.type === 'offer' ? 'driver' : 'sender', target: '_blank', rel: 'noopener', text: contact.kind === 'phone' ? 'позвонить' : 'написать' })
        : el('span', { class: 'write-link', style: 'cursor:default', text: 'без контакта' }),
      el('a', { class: 'write-link share-link', text: 'скопировать', onclick: (e) => { e.preventDefault(); e.stopPropagation(); copyListingLink(l); } }),
      el('a', {
        class: 'write-link report-link',
        href: `/item/${l.id}`,
        text: 'пожаловаться',
        onclick: (e) => { e.preventDefault(); e.stopPropagation(); openReport(l.id); },
      }),
      el('span', { class: 'row-no', text: `№ ${l.id.slice(0, 4).toUpperCase()}` }),
    ].filter(Boolean)),
  ]);

  return row;
}

async function loadList(reset = false) {
  if (reset) state.page = 1;
  syncFiltersToUrl();
  const params = new URLSearchParams();
  if (state.archive) params.set('archive', '1');
  if (state.type) params.set('type', state.type);
  if (state.from) params.set('from', state.from);
  if (state.to) params.set('to', state.to);
  if (state.date) params.set('date', state.date);
  params.set('page', String(state.page));

  // Сервер уже нарисовал строки (SSR) — не мигаем заглушкой, дождавшись данных
  if (state.page === 1 && !$('#list').dataset.ssr) {
    $('#list').replaceChildren(el('p', { class: 'empty-note', text: 'смотрю доску…' }));
  }

  try {
    const res = await api(`/api/listings?${params}`);
    if (!res.ok) throw new Error('network');
    const data = await res.json();
    state.hasMore = data.hasMore;
    state.total = data.total ?? data.items.length;

    cacheListings(data.items);
    const listEl = $('#list');
    listEl.removeAttribute('data-ssr');
    if (state.page === 1) listEl.replaceChildren();
    if (data.items.length === 0 && state.page === 1) listEl.replaceChildren();
    // Один фрагмент вместо N вставок: меньше перерасчётов макета при прокрутке
    const frag = document.createDocumentFragment();
    for (const l of data.items) frag.append(buildRow(l));
    listEl.append(frag);

    $('#total-count').textContent = `${state.total} ${plural(state.total, 'объявление', 'объявления', 'объявлений')}`;
    $('#list-empty').hidden = !(state.total === 0 && !state.archive);
    if (state.archive && state.total === 0) {
      listEl.append(el('p', {
        class: 'empty-note',
        text: 'В архиве пока пусто. Заявки попадают сюда на следующий день после даты выезда и живут неделю.',
      }));
    }
    $('#load-more').hidden = !state.hasMore;

    if (data.counts) {
      $('#c-all').textContent = `(${state.total})`;
      $('#c-offer').textContent = `(${data.counts.offer ?? 0})`;
      $('#c-request').textContent = `(${data.counts.request ?? 0})`;
    }
  } catch {
    $('#list').replaceChildren(el('p', { class: 'empty-note', text: 'Доска не отвечает. Обновите страницу, обычно это лечится.' }));
  }
}

function bindRide() {
  const panel = $('#ride');
  if (!panel) return;
  const refresh = () => {
    const from = $('#f-from').value.trim();
    const to = $('#f-to').value.trim();
    const date = $('#f-date').value;
    const link = $('#ride-link');
    const info = $('#ride-info');
    link.hidden = true;
    link.removeAttribute('href');
    if (!from || !to || from.toLowerCase() === to.toLowerCase() ||
        ![from,to].every(c => /^[\p{L}][\p{L} .'-]{1,49}$/u.test(c))) {
      info.textContent = 'Укажите два разных города в строке поиска выше.';
      return;
    }
    const last = new Date(Date.parse(mskTodayIso()) + 30*86400000).toISOString().slice(0,10);
    if (date && (date < mskTodayIso() || date > last)) {
      info.textContent = 'Выберите дату в ближайшие 30 дней или очистите дату для поиска на три дня.';
      return;
    }
    if (!config.botUsername) {
      info.textContent = 'Бот пока недоступен. Попробуйте обновить страницу.';
      return;
    }
    const kind = $('#ride-kind');
    const encoded = btoa(String.fromCharCode(...new TextEncoder().encode(from+'->'+to)))
      .replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
    const token = 'ride' + kind.selectedIndex + (date ? (Date.parse(date)/86400000).toString(36) : '0') + '_' + encoded;
    const bot = 'https://t.me/' + config.botUsername;
    const command = '/ride ' + from + ' → ' + to + ' | ' + date + ' | ' + kind.value;
    link.href = token.length <= 64 ? bot+'?start='+token : bot+'?text='+encodeURIComponent(command);
    link.hidden = false;
    info.textContent = from+' → '+to+' · '+(date ? date.split('-').reverse().join('.') : 'ближайшие 3 дня')+
      (token.length <= 64 ? '. Нажмите «Старт» в Telegram.' : '. Отправьте боту команду ' + command);
  };
  panel.addEventListener('toggle', refresh);
  $('#ride-kind').addEventListener('change', refresh);
  $('#search').addEventListener('input',refresh);
  $('#search').addEventListener('change',refresh);
  document.addEventListener('click', e => {
    if (e.target.closest?.('#f-clear, .quick-routes a')) refresh();
  });
  $('#ride-link').addEventListener('click', () => metrikaGoal('ride_start'));

  refresh();
}


function bindBoard() {
  $$('.tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      $$('.tab').forEach((t) => { t.classList.remove('on'); t.setAttribute('aria-pressed', 'false'); });
      tab.classList.add('on');
      tab.setAttribute('aria-pressed', 'true');
      if (tab.dataset.type === 'archive') {
        state.archive = true;
        state.type = '';
      } else {
        state.archive = false;
        state.type = tab.dataset.type;
      }
      loadList(true);
    });
  });

  let timer;
  const search = () => {
    clearTimeout(timer);
    state.from = $('#f-from').value.trim();
    state.to = $('#f-to').value.trim();
    state.date = $('#f-date').value;
    loadList(true);
  };
  const debounce = () => {
    clearTimeout(timer);
    timer = setTimeout(search, 450);
  };
  $('#f-from').addEventListener('input', debounce);
  $('#f-to').addEventListener('input', debounce);
  $('#f-date').addEventListener('change', search);
  $('#f-go').addEventListener('click', search);

  $('#f-clear').addEventListener('click', () => {
    clearTimeout(timer);
    state.from = ''; state.to = ''; state.date = '';
    $('#f-from').value = ''; $('#f-to').value = ''; $('#f-date').value = '';
    loadList(true);
  });

  $$('.quick-routes a').forEach((a) => {
    a.addEventListener('click', (e) => {
      e.preventDefault();
      const { from, to } = a.dataset;
      state.from = from; state.to = to;
      metrikaGoal('route_search');
      $('#f-from').value = from; $('#f-to').value = to;
      loadList(true);
    });
  });

  $('#load-more').addEventListener('click', async () => {
    state.page += 1;
    await loadList(false);
  });

  $('#search').addEventListener('submit', (e) => {
    e.preventDefault();
    search();
    if (state.from || state.to) metrikaGoal('route_search');
  });
}

/* Сегодняшняя дата YYYY-MM-DD по Москве/Минску (UTC+3) — день выезда сравниваем с ней */
function mskTodayIso() {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}

/* ---------- карточка ---------- */

/* Строки доски уже содержат все данные карточки — держим их в кэше и рисуем
   объявление мгновенно, в тот же кадр, что и клик. Сеть потом просто
   обновляет данные и засчитывает просмотр. */
const listingCache = new Map();
const detailInflight = new Map();

function cacheListings(items) {
  for (const l of items) if (l && l.id) listingCache.set(l.id, l);
}

/** Один запрос на объявление: повторный клик или возврат «назад» его не дублирует. */
function fetchListing(id) {
  const started = detailInflight.get(id);
  if (started) return started;
  const p = api(`/api/listings/${encodeURIComponent(id)}`)
    // целый ответ, а не только item: в нём related и пути для хлебных крошек —
    // из того же набора сервер собирает карточку при прямой загрузке страницы
    .then(async (res) => {
      if (!res.ok) return null;
      const data = await res.json();
      return data && data.item ? data : null;
    })
    .catch(() => null);
  detailInflight.set(id, p);
  setTimeout(() => { if (detailInflight.get(id) === p) detailInflight.delete(id); }, 30000);
  return p;
}

async function loadDetail(id) {
  const box = $('#item-detail');
  const cached = listingCache.get(id);
  // Рисуем сразу то, что уже есть: никакой паузы «достаю карточку…» после клика
  if (cached) renderDetail(cached);
  else box.replaceChildren(el('p', { class: 'empty-note', text: 'достаю карточку…' }));

  const payload = await fetchListing(id);
  const l = payload ? payload.item : null;
  if (l) {
    listingCache.set(l.id, l);
    renderDetail(l, payload);
  } else if (!cached) {
    box.replaceChildren(
      el('p', { class: 'empty-note', text: 'Такого объявления нет. Возможно, его сняли после жалоб.' }),
      el('a', { class: 'back', href: '/', text: '← к доске' }),
    );
  }
}

/** Хлебные крошки карточки — те же, что печатает сервер (src/ssr.ts) и что
 *  лежат в JSON-LD BreadcrumbList: Доска › город › маршрут › №.
 *  Пути города и маршрута знает только сервер (витринный slug или динамический,
 *  есть ли страница города), поэтому до его ответа рисуем короткую цепочку —
 *  высота строки та же, контент не прыгает. */
function buildCrumbs(l, meta) {
  const sep = () => [' ', el('span', { class: 'crumb-sep', text: '›' }), ' '];
  const parts = [el('a', { href: '/', text: 'Доска' })];
  if (meta && meta.cityPath) parts.push(...sep(), el('a', { href: meta.cityPath, text: l.fromCity }));
  if (meta && meta.routePath) parts.push(...sep(), el('a', { href: meta.routePath, text: `${l.fromCity} → ${l.toCity}` }));
  parts.push(...sep(), el('span', { text: `№ ${l.id.slice(0, 8)}` }));
  return el('nav', { class: 'crumbs', 'aria-label': 'Хлебные крошки' }, parts);
}

function renderDetail(l, meta) {
  const box = $('#item-detail');
  // Серверная карточка (src/ssr.ts) полнее клиентской: в ней хлебные крошки и
  // блок «Ещё по этому маршруту». Пока открыто то же объявление — не
  // перерисовываем: иначе через секунду после загрузки контент схлопывается
  // на глазах. Кнопки сервера работают — их ловит общий обработчик
  // (data-report / data-copy), ссылки на похожие заявки тоже.
  if (box.dataset.ssr === '1' && box.dataset.id === l.id) return;
  box.removeAttribute('data-ssr');
  box.removeAttribute('data-id');
  // Дата поездки прошла — заявка в архиве (неделю ещё доступна, потом удаляется).
  // Регулярный рейс — не архив: дата показывает ближайший заезд, cron катит её вперёд.
  const archived =
    l.status === 'expired' ||
    (l.departureDate != null && l.departureDate < mskTodayIso() && !l.recurring);

  const contact = contactInfo(l);
  const actions = [];
  if (contact) {
    actions.push(
      el('a', {
        class: 'btn btn-ink btn-lg',
        href: contact.href, 'data-contact': l.type === 'offer' ? 'driver' : 'sender',
        target: '_blank',
        rel: 'noopener',
        text: `${contact.kind === 'phone' ? 'позвонить' : 'написать'} ${contact.label}`,
      })
    );
  }
  actions.push(
    el('a', {
      class: 'link-btn',
      href: `/item/${l.id}`,
      onclick: (e) => { e.preventDefault(); openReport(l.id); },
      text: 'пожаловаться',
    })
  );
  // Подписка на направление: бот раз в неделю пришлёт новые заявки маршрута.
  // Рычаг роста №2 — возвращает людей на сайт без поиска.
  if (config.botUsername) {
    actions.push(
      el('a', {
        class: 'btn btn-line btn-lg subscribe-link',
        text: 'подписаться на направление',
        // для маячка действия watch_start (делегат кликов): та же разметка,
        // что рисует сервер (src/ssr.ts) — паритет держит тест
        'data-item': l.id,
        title: 'Бот пришлёт новые заявки этого направления раз в неделю',
        href: `https://t.me/${config.botUsername}?start=watch`,
        target: '_blank',
        rel: 'noopener',
      })
    );
  }
  actions.push(
    el('button', {
      // «поделиться» — только на телефоне (styles.css прячет .share-btn на
      // экранах шире 640px): на компьютере системного шеринга нет, а текст
      // объявления там заменяет «скопировать ссылку»
      class: 'btn btn-line btn-lg share-btn',
      text: 'поделиться',
      title: 'Отправить объявление в свой чат: системный шеринг или текст со ссылкой в буфер',
      onclick: () => shareListing(l),
    })
  );
  actions.push(
    el('button', {
      class: 'btn btn-line btn-lg',
      text: 'скопировать ссылку',
      onclick: () => copyListingLink(l),
    })
  );

  const cells = [];
  if (l.departureDate) {
    cells.push(el('div', { class: 'cell' }, [
      el('span', { class: 'label', text: l.recurring ? 'ближайший выезд' : 'выезд' }),
      el('span', { class: 'value', text: fmtFullDate(l.departureDate) }),
    ]));
  } else {
    cells.push(el('div', { class: 'cell' }, [
      el('span', { class: 'label', text: 'выезд' }),
      el('span', { class: 'value', text: l.recurring ? l.recurring : 'дата не указана' }),
    ]));
  }
  if (l.recurring) {
    cells.push(el('div', { class: 'cell' }, [
      el('span', { class: 'label', text: 'регулярно' }),
      el('span', { class: 'value', text: l.recurring }),
    ]));
  }
  if (l.weightKg != null) {
    cells.push(el('div', { class: 'cell' }, [
      el('span', { class: 'label', text: 'вес' }),
      el('span', { class: 'value', text: `${String(l.weightKg).replace('.', ',')} кг` }),
    ]));
  }
  if (l.price) {
    cells.push(el('div', { class: 'cell' }, [
      el('span', { class: 'label', text: 'цена' }),
      el('span', { class: 'value', text: l.price }),
    ]));
  }
  // приватный источник («Переслано от …», «Личное сообщение боту») на сайте
  // не показывается — ячейки «источник» просто нет, как и в серверной карточке
  const srcContent = sourceContent(l);
  if (srcContent) {
    cells.push(el('div', { class: 'cell' }, [
      el('span', { class: 'label', text: 'источник' }),
      el('span', { class: 'value' }, [srcContent]),
    ]));
  }
  cells.push(el('div', { class: 'cell' }, [
    el('span', { class: 'label', text: 'добавлено' }),
    // полная дата, как в серверной карточке: относительное «3 дн. назад»
    // устаревает в кэше и не совпадает с HTML при прямой загрузке
    el('span', { class: 'value', text: fmtFullDate((l.publishedAt || l.createdAt || '').slice(0, 10)) }),
  ]));

  // Похожие заявки того же маршрута: клик по такой строке рисует карточку
  // мгновенно — данные уже в кэше.
  const related = meta && Array.isArray(meta.related) ? meta.related : [];
  for (const r of related) listingCache.set(r.id, r);

  box.replaceChildren(
    buildCrumbs(l, meta),
    el('div', { class: 'd-head' }, [
      el('h1', { class: 'd-route' }, [
        l.fromCity,
        ' ',
        routeArrow(l),
        ' ',
        el('span', { class: 'r-to', text: l.toCity }),
        routeViaNote(l),
      ]),
      el('span', { class: `stamp stamp-${l.type}`, text: l.type === 'offer' ? 'водитель везёт' : 'ищу передачу' }),
      ...(l.recurring ? [el('span', { class: 'stamp stamp-recur', text: 'регулярно' })] : []),
      ...(archived ? [el('span', { class: 'stamp stamp-expired', text: 'архив' })] : []),
    ]),
    el('div', { class: 'd-meta' }, cells),
    ...(archived
      ? [el('p', {
          class: 'd-note',
          text: 'Дата поездки прошла — заявка в архиве. Ещё неделю она доступна по ссылке, потом удалится. Автору всё ещё можно написать с вопросом.',
        })]
      : []),
    el('p', { class: 'd-desc', text: l.description }),
    el('div', { class: 'd-actions' }, actions),
    el('p', {
      class: 'd-note',
      text: 'Объявление проверено модератором, но это не гарантия: связывайтесь с человеком, задавайте вопросы и не передавайте деньги заранее. Опечатка или фейк, нажмите «пожаловаться», разберусь.',
    }),
    ...(related.length > 0
      ? [
          el('h2', { class: 'rule-head', text: 'Ещё по этому маршруту' }),
          el('div', { class: 'rows' }, related.map((r) => buildRow(r))),
        ]
      : []),
  );
}

let reportReason = '';
function openReport(id) {
  const reason = window.prompt('Что не так с объявлением? (одной строкой)', '');
  if (reason === null) return;
  reportReason = reason;
  submitReport(id);
}

async function submitReport(id) {
  try {
    const res = await api(`/api/listings/${encodeURIComponent(id)}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: reportReason }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'fail');
    toast(data.message || 'Жалоба принята.');
  } catch (ex) {
    const msg = ex && ex.message === 'not_found'
      ? 'Такое объявление уже снято с доски — жаловаться не на что.'
      : ex && ex.message === 'too_many_requests'
        ? 'Слишком много жалоб подряд. Подождите немного и попробуйте ещё раз.'
        : 'Не получилось отправить жалобу. Попробуйте позже.';
    toast(msg);
  }
}

/* ---------- форма ---------- */

function bindForm() {
  $('#form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const err = $('#form-error');
    $('#form-done').hidden = true; // прошлый успех не должен висеть при повторной подаче
    err.hidden = true;

    const fd = new FormData(e.target);
    const payload = {
      type: fd.get('ltype'),
      fromCity: fd.get('fromCity'),
      toCity: fd.get('toCity'),
      departureDate: fd.get('departureDate') || null,
      recurring: fd.get('recurring') || null,
      weightKg: fd.get('weightKg') ? Number(fd.get('weightKg')) : null,
      price: fd.get('price') || null,
      description: fd.get('description'),
      telegram: fd.get('telegram') || null,
      phone: fd.get('phone') || null,
    };

    // Водителю контакт обязателен — иначе пассажирам некуда писать. Контакт
    // прямо в описании (телефон или @юзернейм) тоже подходит — модератор
    // перенесёт его в поле. «Нужно передать» без контакта разрешаем: заявка
    // публикуется автоматически, но на доске не показывается.
    const hasContactInText = (t) => {
      if (!t) return false;
      if (/\d/.test(t) && t.replace(/\D/g, '').length >= 9) return true;
      return /(?:t\.me\/|@)[a-zA-Z0-9_]{4,32}/i.test(t);
    };
    if (payload.type === 'offer' && !payload.telegram && !payload.phone
        && !hasContactInText(payload.description)) {
      err.textContent = 'В заявке водителя нужен контакт: telegram или телефон — в поле или прямо в описании.';
      err.hidden = false;
      return;
    }

    const btn = $('#submit-btn');
    btn.disabled = true;
    btn.textContent = 'отправляю…';

    try {
      // Если в этом браузере авторизована админка — прикладываем ключ: воркер
      // пометит заявку как поданную админом (дубли сливаются как раньше).
      const headers = { 'Content-Type': 'application/json' };
      if (adminKey()) headers.Authorization = `Bearer ${adminKey()}`;
      const res = await api('/api/listings', {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Не прошло. Проверьте поля.');
      const dupeId = data.duplicate && data.item && data.item.id ? data.item.id : null;
      toast(data.message || 'Ушло на проверку.');
      metrikaGoal('form_submit');
      e.target.reset();
      const done = $('#form-done');
      if (data.notify && data.notify.url) {
        // заявка на модерации и есть бот — предлагаем (не настаивая) узнать
        // об одобрении: ссылка открывает личку бота с watch-диплинком
        done.replaceChildren(
          el('p', {}, [
            el('b', { text: 'Заявка отправлена на проверку.' }),
            ' Появится на доске после модерации — обычно в течение пары часов.',
          ]),
          el('p', { class: 'plain' }, [
            'Хотите узнать, когда её опубликуют? Напишите нашему боту — он пришлёт сообщение:',
          ]),
          el('p', {}, [
            el('a', { class: 'btn btn-ink btn-sm', href: data.notify.url, text: 'сообщить об одобрении в Telegram' }),
            ' ',
            el('a', { class: 'link-btn', href: '/', text: 'на доску →' }),
          ]),
        );
        done.hidden = false;
      } else if (dupeId) {
        navTo(`/item/${dupeId}`); // вторая заявка не нужна — показываем ту, что уже есть
      } else if (data.hidden && data.item && data.item.id) {
        // заявка без контакта опубликована, но скрыта с доски — показываем её
        // автору на собственной странице, чтобы было видно: принято
        navTo(`/item/${data.item.id}`);
      } else {
        navTo('/');
      }
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
      btn.textContent = 'Отправить на проверку';
    }
  });
}

/* ---------- админ-панель ---------- */

const ADMIN_KEY_STORAGE = 'popoutka_admin_key';
let adminTab = 'pending'; // 'pending' | 'board' | 'chats' | 'match' | 'dupes' | 'rejected' | 'stats' | 'forum'
let statsMonth = null; // выбранный месяц на вкладке «итоги»
let statsFlowUnit = 'day'; // 'day' | 'week' | 'month' — поток заявок в итогах
/* Сортировка таблицы «Самые просматриваемые» (клик по заголовку колонки).
   Порядок — настройка взгляда, живёт до перезагрузки; сервер при клике не
   дёргаем: строки уже в ответе, тяжёлые запросы к D1 повторять незачем. */
let statsViewedSort = { key: 'week', dir: 'desc' };
let statsViewedData = null; // последний ответ /api/admin/stats — для перерисовки без сети
let forumDays = 30; // период статистики канала: 7 | 30 | 0 (всё время)
let adminEditId = null; // id заявки, открытой на редактирование
let adminItems = [];   // список открытой вкладки — правим на месте, без перезагрузки
let adminPruned = 0;   // сколько просроченных заявок удалили при загрузке очереди
let adminPendingTotal = 0; // сколько заявок реально ждёт в очереди (COUNT на сервере, не длина списка)
let adminDupesPruned = 0; // сколько явных повторов отклонено из очереди до показа
let adminBoardQuery = ''; // поиск по контакту на вкладке «на доске»
let adminBoardOdd = false; // фильтр «только с аномальной датой выезда» на доске
let adminBoardFarCount = 0; // таких сейчас НА доске (COUNT с сервера)
let adminBoardFarArchived = 0; // такие уже в архиве — фильтр их только показывает
/* Второй признак подозрительной заявки: лежит на доске дольше порога и не в
   архиве (просьба владельца 05.12.2026). Порог приходит с сервера — надпись
   «больше 30 дней» не должна разъезжаться с SQL. */
let adminBoardStale = false; // фильтр «только застаревшие на доске»
let adminBoardStaleCount = 0; // сколько таких (COUNT с сервера)
let adminBoardStaleOldest = null; // возраст самого старого, дней
let adminBoardStaleDays = 30; // порог с сервера

function adminKey() { return localStorage.getItem(ADMIN_KEY_STORAGE) || ''; }

async function adminApi(path, options = {}) {
  return api(path, {
    ...options,
    headers: { Authorization: `Bearer ${adminKey()}`, ...(options.headers || {}) },
  });
}

/* Области выгрузки: значение = параметр ?status= у /api/admin/listings.csv,
   'all' — без параметра. По умолчанию доска: в файле «всё подряд» 3,5 тысячи
   строк, из них архив — 2,5 тысячи, а смотреть обычно нужно только живые. */
const EXPORT_SCOPES = [
  ['published', 'только доска'],
  ['expired', 'только архив'],
  ['pending', 'только модерация'],
  ['rejected', 'только отклонённые'],
  ['all', 'всё подряд'],
];
const SCOPE_FILE = {
  published: 'doska', expired: 'arhiv', pending: 'moderaciya',
  rejected: 'otklonennye', all: 'vse',
};

/* Выгрузка заявок в CSV. Качаем через fetch, а не ссылкой: ключ админки
   живёт в заголовке Authorization, в адрес его подставлять нельзя. */
async function exportBoardCsv(scope) {
  const key = EXPORT_SCOPES.some(([v]) => v === scope) ? scope : 'published';
  const label = (EXPORT_SCOPES.find(([v]) => v === key) || [, 'только доска'])[1];
  const url = key === 'all' ? '/api/admin/listings.csv' : `/api/admin/listings.csv?status=${key}`;
  try {
    const r = await adminApi(url);
    if (!r.ok) throw new Error(`http ${r.status}`);
    /* В файл кладём БАЙТЫ, а не строку. r.text() по спецификации снимает BOM,
       и тогда Excel на Windows читает UTF-8 как cp1251: «РЅР° РґРѕСЃРєРµ» вместо
       «на доске». Сервер BOM отдаёт честно — теряли его здесь, на скачивании.
       Строки для тоста считаем из расшифрованной копии (декодер BOM снимает). */
    const bytes = new Uint8Array(await r.arrayBuffer());
    const text = new TextDecoder('utf-8').decode(bytes);
    const rows = text.split(/\r\n|\n/).filter((l) => l.length > 0).length - 1;
    const day = new Date().toISOString().slice(0, 10);
    const a = document.createElement('a');
    a.href = typeof URL.createObjectURL === 'function'
      ? URL.createObjectURL(new Blob([bytes], { type: 'text/csv;charset=utf-8' }))
      : `data:text/csv;charset=utf-8,${encodeURIComponent(`\uFEFF${text}`)}`;
    a.download = `poputka-${SCOPE_FILE[key] || 'doska'}-${day}.csv`;
    document.body.append(a);
    a.click();
    if (a.href.startsWith('blob:') && typeof URL.revokeObjectURL === 'function') {
      const url = a.href;
      setTimeout(() => URL.revokeObjectURL(url), 2000);
    }
    a.remove();
    toast(rows > 0
      ? `Выгружено заявок: ${rows} (${label}). CSV в UTF-8 (BOM), разделитель «;» — открывается в Excel и Google Таблицах.`
      : `Файл сохранён, но заявок нет (${label}).`);
  } catch {
    toast('Не получилось выгрузить CSV. Проверьте ключ админки и попробуйте ещё раз.');
  }
}

/* Штамп происхождения: заявку принёс админ или посторонний человек.
   Синим — админские (свой Telegram боту, форма с ключом админки),
   серым — все остальные источники. */
function originStamp(l) {
  const label = l.source === 'site' ? 'с сайта' : l.source === 'parser' ? 'из чата' : 'из бота';
  return el('span', { class: 'stamp stamp-origin', text: label });
}

/* «от другого человека»: подал посторонний — не админский Telegram ID и не
   форма из браузера с ключом админки. Пишется РЯДОМ со штампом источника. */
function personStamp(l) {
  if (l.byAdmin || !l.fromPerson) return null;
  return el('span', { class: 'stamp stamp-person', text: 'от другого человека' });
}

/* «Заменить старую»: человек (владелец) подал заявку сам, а похожая уже
   висит — старую удаляем, эту публикуем. Одна кнопка вместо двух. */
async function adminReplace(id, deleteId) {
  try {
    const res = await adminApi(`/api/admin/listings/${encodeURIComponent(id)}/replace`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deleteId }),
    });
    if (!res.ok) throw new Error();
    toast('Старая удалена, новая на доске.');
    dropAdminCard(id);
    if (deleteId) dropAdminCard(deleteId);
  } catch {
    toast('Не получилось заменить. Попробуйте ещё раз.');
  }
}

/* Предупреждение о дубле: одно и то же объявление пересылают каждый день,
   и в очереди модерации видно, что такая заявка уже есть (или уже на доске). */
function duplicateNote(l) {
  const d = l.duplicate;
  if (!d || !d.id) return null;
  const where = d.status === 'published' ? 'уже на доске'
    : d.status === 'expired' ? 'в архиве'
    : 'уже в очереди модерации';
  return el('p', { class: `dup-warn dup-${d.kind}` }, [
    el('b', { text: d.kind === 'duplicate' ? '♻️ Это повтор — ' : '⚠️ Похоже на дубль — ' }),
    `такая заявка ${where}: `,
    el('a', { href: `/item/${d.id}`, text: `№ ${d.id.slice(0, 8)}` }),
    ` · ${d.fromCity} → ${d.toCity}${d.departureDate ? ` · ${fmtDate(d.departureDate)}` : ''}`,
    el('span', { class: 'dup-why', text: d.why }),
  ]);
}

/* Почему заявка в очереди, а не на доске: причины считает сервер теми же
   правилами, что и автопубликацию (src/auto-publish.ts), карточка только
   показывает. Нет массива в ответе (старый воркер) — молчим, а не врем. */
function holdNote(l) {
  const reasons = Array.isArray(l.holdReasons) ? l.holdReasons : [];
  if (!reasons.length) return null;
  return el('p', { class: 'hold-note' }, [
    el('b', { text: '🤔 Автоматически не опубликовано: ' }),
    `${reasons.join('; ')}.`,
  ]);
}

/** Сколько суток объявление на доске: от публикации, а без неё — от создания
 *  (тот же COALESCE(published_at, created_at), что в SQL сервера). */
function daysOnBoard(l) {
  const iso = l.publishedAt || l.createdAt;
  if (!iso) return null;
  const t = new Date(iso).getTime();
  return Number.isFinite(t) ? Math.max(0, Math.floor((Date.now() - t) / 86400000)) : null;
}

/* «Долго на доске» — второй признак подозрительной заявки после аномальной
   даты выезда. Плашка показывается только в режиме фильтра: на полной доске
   она легла бы на каждую вторую карточку и перестала бы что-то значить.
   Почему заявка до сих пор не в архиве — говорим прямо: регулярный рейс,
   нет даты выезда, дата прошла (должен был убрать cron) или дата впереди. */
function staleBoardNote(l) {
  if (!adminBoardStale) return null;
  const days = daysOnBoard(l);
  if (days == null || days < adminBoardStaleDays) return null;
  const departed = l.departureDate ? new Date(`${l.departureDate}T00:00:00`).getTime() : NaN;
  const why = l.recurring
    ? 'Регулярный рейс: расписание живёт дольше одной даты, поэтому заявка и не ушла в архив.'
    : !l.departureDate
      ? 'Дата выезда не указана — такие не уходят в архив сами: проверьте, актуальна ли заявка.'
      : Number.isFinite(departed) && departed < Date.now()
        ? 'Дата выезда уже прошла — заявка должна была уйти в архив ночным cron: проверьте, почему она ещё на доске.'
        : `Выезд ${fmtFullDate(l.departureDate)} — дата впереди, заявка ещё может быть живой.`;
  return el('p', { class: 'dup-warn dup-suspect' }, [
    el('b', { text: `⏳ На доске ${days} ${plural(days, 'день', 'дня', 'дней')}. ` }),
    why,
  ]);
}

/* Подозрительно далёкая дата выезда: «выезд 29 сентября 2027», добавлено
   30 сентября 2026 — в объявлении была дата без года, день уже прошёл, и
   парсер подставил следующий (src/parser.ts: «если дата без года уже
   прошла — предполагаем следующий год»). Дальше 90 дней — почти наверняка
   ошибка; регулярные рейсы с расписанием не считаются. */
function oddDepartureDays(l) {
  if (!l.departureDate || l.recurring) return null;
  const d = new Date(`${l.departureDate}T00:00:00`);
  if (Number.isNaN(d.getTime())) return null;
  const days = Math.round((d.getTime() - Date.now()) / 86400000);
  return days > 90 ? days : null;
}

function oddDepartureNote(l) {
  const days = oddDepartureDays(l);
  if (days == null) return null;
  const months = Math.max(2, Math.round(days / 30));
  return el('p', { class: 'dup-warn dup-suspect' }, [
    el('b', { text: `⚠️ Выезд через ${months} мес. — подозрительно далеко. ` }),
    'Похоже на неверный год: в объявлении дата была без года и уже прошла — парсер подставил следующий. Проверьте и поправьте кнопку «редактировать» ниже на карточке.',
  ]);
}

function adminCard(l, mode = 'pending') {
  const contact = contactInfo(l);
  const meta = [
    el('span', { text: ago(l.publishedAt || l.createdAt) }),
    l.departureDate ? el('span', { text: `выезд ${fmtDate(l.departureDate)}` }) : null,
    l.weightKg != null ? el('span', { class: 'mono', text: `${String(l.weightKg).replace('.', ',')} кг` }) : null,
    l.price ? el('span', { class: 'mono', text: l.price }) : null,
    el('span', { class: 'src' }, [
      sourceContent(l, 'admin'),
      // происхождение с точностью до сообщения: админу видно, откуда заявка,
      // даже когда чат приватный и публичной ссылки на него нет
      ...(() => {
        const url = messageLinkUrl(l);
        return url
          ? [el('a', { href: url, target: '_blank', rel: 'noopener', text: ` · сообщение ${l.sourceMessageId}` })]
          : [];
      })(),
    ]),
  ];
  const editBtn = el('button', {
    class: 'btn btn-line btn-sm',
    text: adminEditId === l.id ? 'закрыть' : 'редактировать',
    onclick: () => { adminEditId = adminEditId === l.id ? null : l.id; loadAdmin(); },
  });

  // Связи: встречные рейсы, тот же маршрут, другие заявки контакта
  const relatedBox = el('div', { class: 'admin-edit' });
  relatedBox.hidden = true;
  const relBtn = el('button', {
    class: 'btn btn-line btn-sm',
    text: 'связи',
    onclick: async () => {
      if (!relatedBox.hidden) { relatedBox.hidden = true; return; }
      relatedBox.hidden = false;
      relatedBox.replaceChildren(el('p', { class: 'admin-contact', text: 'ищу связи…' }));
      try {
        const res = await adminApi(`/api/admin/listings/${encodeURIComponent(l.id)}/related`);
        if (!res.ok) throw new Error();
        const rel = await res.json();
        const line = (x) => {
          const c = contactInfo(x); // контакт без дублей: номер из поля telegram тоже покажется номером
          return el('p', {
            class: 'admin-contact',
            text: `${x.fromCity} → ${x.toCity}${x.departureDate ? ` · выезд ${fmtDate(x.departureDate)}` : ''}${x.recurring ? ` · ↻ ${x.recurring}` : ''}${c ? ` · ${c.label}` : ''} · ${x.status === 'pending' ? 'на модерации' : x.status === 'expired' ? 'архив' : 'на доске'} · № ${x.id.slice(0, 8)}`,
          });
        };
        const parts = [];
        if (rel.reverse?.length) parts.push(el('p', { class: 'label', text: `↔ встречные (${rel.reverse.length})` }), ...rel.reverse.map(line));
        if (rel.same?.length) parts.push(el('p', { class: 'label', text: `тот же маршрут (${rel.same.length})` }), ...rel.same.map(line));
        if (rel.sameContact?.length) parts.push(el('p', { class: 'label', text: `тот же контакт (${rel.sameContact.length})` }), ...rel.sameContact.map(line));
        relatedBox.replaceChildren(...(parts.length ? parts : [el('p', { class: 'admin-contact', text: 'Связей нет: ни встречных, ни похожих.' })]));
      } catch {
        relatedBox.replaceChildren(el('p', { class: 'admin-contact', text: 'Не получилось загрузить связи.' }));
      }
    },
  });
  const actions = mode === 'pending'
    ? [
        l.duplicate && l.duplicate.id
          ? el('button', { class: 'btn btn-ink btn-sm', text: 'заменить старую', onclick: () => adminReplace(l.id, l.duplicate.id) })
          : null,
        el('button', { class: 'btn btn-ink btn-sm', text: 'одобрить', onclick: () => adminSetStatus(l.id, 'published') }),
        el('button', { class: 'btn btn-line btn-sm', text: 'отклонить', onclick: () => adminSetStatus(l.id, 'rejected') }),
        editBtn,
        relBtn,
      ]
    : [
        editBtn,
        relBtn,
        l.status === 'published'
          ? el('button', {
              class: 'btn btn-line btn-sm', text: l.pinnedUntil ? 'открепить' : 'закрепить',
              title: l.pinnedUntil ? 'снять закрепление' : 'закрепить вверху доски на месяц',
              onclick: () => adminTogglePin(l.id, !l.pinnedUntil),
            })
          : null,
        l.status === 'expired'
          ? el('button', { class: 'btn btn-ink btn-sm', text: 'на доску', onclick: () => adminSetStatus(l.id, 'published') })
          : el('button', { class: 'btn btn-line btn-sm', text: 'в архив', onclick: () => adminSetStatus(l.id, 'expired') }),
        el('button', { class: 'btn btn-line btn-sm danger', text: 'удалить', onclick: () => adminDelete(l.id) }),
      ].filter(Boolean);
  return el('article', { class: 'admin-card', 'data-id': l.id }, [
    duplicateNote(l),
    oddDepartureNote(l),
    staleBoardNote(l),
    holdNote(l),
    el('h3', { class: 'route-line' }, [
      l.fromCity,
      routeArrow(l),
      el('span', { class: 'r-to', text: l.toCity }),
      el('span', { class: `stamp stamp-${l.type}`, text: l.type === 'offer' ? 'водитель везёт' : 'ищу передачу' }),
      l.byAdmin ? el('span', { class: 'stamp stamp-admin', text: 'от админа' }) : null,
      originStamp(l),
      personStamp(l),
      l.hidden ? el('span', { class: 'stamp stamp-hidden', text: 'скрыта · только подбор' }) : null,
      l.pinnedUntil ? el('span', { class: 'stamp stamp-pinned', text: 'закреплено' }) : null,
      l.status === 'expired' ? el('span', { class: 'stamp stamp-expired', text: 'архив' }) : null,
      // цепочка городов — последней: на телефоне она переносится на свою строку
      routeViaNote(l),
    ].filter(Boolean)),
    el('div', { class: 'meta-line' }, [
      ...meta,
      mode === 'board' ? el('span', { text: `${l.views || 0} ${plural(l.views || 0, 'просмотр', 'просмотра', 'просмотров')}` }) : null,
      el('span', { class: 'mono', text: `№ ${l.id.slice(0, 8)}` }),
    ].filter(Boolean)),
    el('p', { class: 'desc', text: l.description }),
    contact
      ? el('p', { class: 'admin-contact' }, [
          'контакт: ',
          el('a', { href: contact.href, target: '_blank', rel: 'noopener', text: contact.label }),
        ])
      : el('p', { class: 'admin-contact admin-contact-none', text: 'контакт не указан' }),
    ...(adminEditId === l.id ? [adminEditForm(l)] : []),
    relatedBox,
    el('div', { class: 'admin-card-actions' }, actions),
  ]);
}

/* Форма редактирования заявки: те же поля, что и на сайте. */
function adminEditForm(l) {
  const field = (labelText, control) =>
    el('label', { class: 'field' }, [el('span', { class: 'label', text: labelText }), control]);
  const input = (name, value, attrs = {}) =>
    el('input', { class: 'q', name, value: value ?? '', ...attrs });

  const form = el('form', { class: 'admin-edit' }, [
    el('div', { class: 'row2' }, [
      field('Тип', el('select', { class: 'q', name: 'type' }, [
        el('option', { value: 'offer', ...(l.type === 'offer' ? { selected: true } : {}), text: 'водитель везёт' }),
        el('option', { value: 'request', ...(l.type === 'request' ? { selected: true } : {}), text: 'нужно передать' }),
      ])),
      field('Дата выезда', input('departureDate', l.departureDate ?? '', { type: 'date' })),
      field('Регулярно (расписание)', input('recurring', l.recurring ?? '', { placeholder: 'каждый четверг / по будням' })),
    ]),
    el('div', { class: 'row2' }, [
      field('Откуда', input('fromCity', l.fromCity)),
      field('Куда', input('toCity', l.toCity)),
    ]),
    el('div', { class: 'row2' }, [
      field('Вес, кг', input('weightKg', l.weightKg ?? '', { type: 'number', min: '0.1', max: '1000', step: '0.1' })),
      field('Цена', input('price', l.price ?? '')),
    ]),
    el('div', { class: 'row2' }, [
      field('Telegram', input('telegram', l.telegram ?? '', { placeholder: '@username' })),
      field('Телефон', input('phone', l.phone ?? '', { placeholder: '+48 …' })),
    ]),
    el('p', {
      class: 'form-note',
      text: 'Автор пересылки скрыл профиль и контакта нет? Впишите номер или @username вручную — можно из исходного сообщения (ссылка «источник» выше). Одно и то же в оба поля писать не нужно.',
    }),
    field('Описание', el('textarea', { class: 'q', name: 'description', rows: '3' }, [l.description])),
    el('div', { class: 'admin-card-actions' }, [
      el('button', { class: 'btn btn-ink btn-sm', type: 'submit', text: 'сохранить' }),
      el('button', { class: 'btn btn-line btn-sm', type: 'button', text: 'отмена', onclick: () => { adminEditId = null; loadAdmin(); } }),
    ]),
  ]);

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(e.target);
    const payload = {
      type: fd.get('type'),
      fromCity: fd.get('fromCity'),
      toCity: fd.get('toCity'),
      departureDate: fd.get('departureDate') || null,
      recurring: fd.get('recurring') || null,
      weightKg: fd.get('weightKg') ? Number(fd.get('weightKg')) : null,
      price: fd.get('price') || null,
      description: fd.get('description'),
      telegram: fd.get('telegram') || null,
      phone: fd.get('phone') || null,
    };
    try {
      const res = await adminApi(`/api/admin/listings/${encodeURIComponent(l.id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : 'Ошибка');
      adminEditId = null;
      toast(data.warning === 'no_contact' ? 'Сохранено. Но контакта у заявки нет — писать человеку некуда.' : 'Сохранено.');
      // карточку перерисовываем на месте из ответа сервера — без перезагрузки очереди
      if (data.item) rerenderAdminCard(data.item);
      else await loadAdmin();
    } catch (ex) {
      toast(`Не сохранилось: ${ex.message}`);
    }
  });
  return form;
}

async function loadAdmin() {
  if (!adminKey()) {
    $('#admin-login').hidden = false;
    $('#admin-panel').hidden = true;
    return;
  }
  $('#admin-login').hidden = true;
  $('#admin-panel').hidden = false;
  $('#admin-list').replaceChildren(el('p', { class: 'empty-note', text: 'загружаю…' }));
  if (adminTab === 'chats') {
    await renderAdminChats();
    return;
  }
  if (adminTab === 'match') {
    await renderAdminMatch();
    return;
  }
  if (adminTab === 'dupes') {
    await renderAdminDupes();
    return;
  }
  if (adminTab === 'rejected') {
    await renderAdminRejected();
    return;
  }
  if (adminTab === 'stats') {
    await renderAdminStats();
    return;
  }
  if (adminTab === 'audience') {
    await renderAdminAudience();
    return;
  }
  if (adminTab === 'forum') {
    await renderAdminForum();
    return;
  }
  if (adminTab === 'seo') {
    await renderAdminSeo();
    return;
  }
  if (adminTab === 'settings') {
    await renderAdminSettings();
    return;
  }
  try {
    const listUrl = adminTab === 'board'
      ? `/api/admin/listings?tab=board${adminBoardOdd ? '&odd=1' : adminBoardStale ? '&stale=1' : adminBoardQuery ? `&q=${encodeURIComponent(adminBoardQuery)}` : ''}`
      : `/api/admin/listings?tab=${adminTab}`;
    const res = await adminApi(listUrl);
    if (res.status === 401) {
      localStorage.removeItem(ADMIN_KEY_STORAGE);
      $('#admin-login').hidden = false;
      $('#admin-panel').hidden = true;
      const err = $('#admin-err');
      err.textContent = 'Ключ неверный или ADMIN_API_TOKEN не задан в воркере.';
      err.hidden = false;
      return;
    }
    if (!res.ok) throw new Error('network');
    const data = await res.json();
    adminItems = data.items ?? [];
    adminPruned = data.pruned ?? 0;
    adminDupesPruned = data.dupesPruned ?? 0;
    adminPendingTotal = data.pendingTotal ?? adminItems.length;
    if (adminTab === 'board') {
      adminBoardFarCount = data.farCount ?? 0;
      adminBoardFarArchived = data.farArchived ?? 0;
      adminBoardStaleCount = data.staleCount ?? 0;
      adminBoardStaleOldest = Number.isFinite(data.staleOldestDays) ? data.staleOldestDays : null;
      adminBoardStaleDays = Number(data.staleDays) > 0 ? Number(data.staleDays) : 30;
    }
    renderAdminItems();
  } catch {
    $('#admin-list').replaceChildren(el('p', { class: 'empty-note', text: 'Не получилось загрузить. Проверьте связь и нажмите «обновить».' }));
  }
}

/* ---------- очередь без перезагрузки ---------- */
/* «Одобрить»/«отклонить» меняют список на месте: карточка исчезает, соседние
   остаются как были (открытые «связи», форма редактирования, прокрутка).
   Раньше после каждого решения очередь перезагружалась целиком — «загружаю…»
   и список с самого верха. */

function updateAdminCount() {
  if (adminTab !== 'pending') {
    const n = adminItems.length;
    if (adminTab === 'board' && adminBoardOdd) {
      $('#admin-count').textContent = n === 0
        ? 'Объявлений с аномальной датой выезда больше нет.'
        : `С аномальной датой выезда: ${n} — только такие объявления`;
      return;
    }
    if (adminTab === 'board' && adminBoardStale) {
      // таких может быть больше, чем влезает в список (200 карточек): число
      // берём с сервера (COUNT), а про урезанный список говорим прямо
      const total = Math.max(adminBoardStaleCount, n);
      $('#admin-count').textContent = n === 0
        ? `Объявлений, которые лежат на доске больше ${adminBoardStaleDays} дней, нет.`
        : total > n
          ? `Дольше ${adminBoardStaleDays} дней на доске: ${total} — показаны ${n} ${plural(n, 'самая старая', 'самые старые', 'самых старых')}`
          : `Дольше ${adminBoardStaleDays} дней на доске: ${n} — только такие объявления`;
      return;
    }
    if (adminTab === 'board' && adminBoardQuery) {
      $('#admin-count').textContent = n === 0
        ? `По контакту «${adminBoardQuery}» ничего не нашлось.`
        : `По контакту «${adminBoardQuery}»: ${n} — действующие и архив`;
      return;
    }
    $('#admin-count').textContent = n === 0
      ? 'На доске пока пусто.'
      : `На доске: ${n} — действующие и архив`;
    return;
  }
  // что вычищено из очереди до показа: просроченные и явные повторы
  const bits = [];
  if (adminPruned > 0) bits.push(`просроченных удалено: ${adminPruned}`);
  if (adminDupesPruned > 0) bits.push(`повторов отклонено: ${adminDupesPruned}`);
  const cleanNote = bits.length ? ` · ${bits.join(' · ')}` : '';
  // число очереди — настоящее (COUNT на сервере), а не «сколько карточек
  // доехало»: раньше при 80 ждущих писалось 50 — по лимиту выборки
  if (adminPendingTotal === 0) {
    $('#admin-count').textContent = `✅ Необработанных заявок нет.${cleanNote}`;
    return;
  }
  const shownNote = adminItems.length < adminPendingTotal
    ? ` · показаны последние ${adminItems.length}`
    : '';
  $('#admin-count').textContent = `⏳ Необработано заявок: ${adminPendingTotal}${shownNote}${cleanNote}`;
}

/** Поиск по контакту на вкладке «на доске»: @username или телефон —
 *  сервер ищет и «как записано», и по голым цифрам номера. */
function adminBoardSearch() {
  const input = el('input', {
    class: 'q', type: 'search', autocomplete: 'off',
    placeholder: 'найти по контакту: @username или телефон',
    value: adminBoardQuery,
  });
  return el('form', {
    class: 'admin-search',
    onsubmit: (e) => { e.preventDefault(); adminBoardQuery = input.value.trim(); loadAdmin(); },
  }, [
    input,
    el('button', { class: 'btn btn-ink btn-sm', type: 'submit', text: 'найти' }),
    adminBoardQuery
      ? el('button', { class: 'link-btn', type: 'button', text: 'сброс', onclick: () => { adminBoardQuery = ''; loadAdmin(); } })
      : null,
  ]);
}

/** Нарисовать список заявок из adminItems — без сети. */
function renderAdminItems() {
  const listEl = $('#admin-list');
  listEl.replaceChildren();
  if (adminTab === 'board') {
    if (adminBoardOdd) {
      // фильтр активен: показаны только аномальные даты (на доске и в архиве),
      // поиск по контакту в этом режиме не применяется
      const onBoard = adminItems.filter((l) => l.status === 'published').length;
      const inArch = adminItems.length - onBoard;
      listEl.append(el('div', { class: 'admin-search' }, [
        el('span', {
          class: 'admin-contact',
          text: `Показаны только объявления с подозрительно далёкой датой выезда: ${adminItems.length} (на доске ${onBoard}, в архиве ${inArch})`,
        }),
        el('button', {
          class: 'btn btn-ink btn-sm', type: 'button', text: 'показать всю доску',
          onclick: () => { adminBoardOdd = false; loadAdmin(); },
        }),
      ]));
    } else if (adminBoardStale) {
      // второй фильтр: действующие объявления, которые лежат на доске долго.
      // Возраст считаем сами по published_at — сервер отдаёт строки целиком
      const oldest = adminItems.reduce((m, l) => Math.max(m, daysOnBoard(l) ?? 0), 0);
      const staleTotal = Math.max(adminBoardStaleCount, adminItems.length);
      listEl.append(el('div', { class: 'admin-search' }, [
        el('span', {
          class: 'admin-contact',
          text: `Показаны только объявления, которые лежат на доске больше ${adminBoardStaleDays} ${plural(adminBoardStaleDays, 'дня', 'дней', 'дней')} (не в архиве): ${adminItems.length}` +
            (staleTotal > adminItems.length ? ` из ${staleTotal}, самые старые сверху` : '') +
            (oldest > 0 ? `, самое старое — ${oldest} ${plural(oldest, 'день', 'дня', 'дней')} на доске` : '') + '.',
        }),
        el('button', {
          class: 'btn btn-ink btn-sm', type: 'button', text: 'показать всю доску',
          onclick: () => { adminBoardStale = false; loadAdmin(); },
        }),
      ]));
    } else {
      listEl.append(adminBoardSearch());
      // Экспорт заявок в таблицу. Что именно выгружать — выбирается рядом:
      // по умолчанию только доска, потому что в файле «всё подряд» архив
      // забивает её (2,5 тысячи строк против 950 живых)
      const scopeSel = el('select', {
        class: 'q', 'aria-label': 'Что выгружать в CSV',
      }, EXPORT_SCOPES.map(([value, text]) => el('option', {
        value, text, ...(value === 'published' ? { selected: true } : {}),
      })));
      listEl.append(el('div', { class: 'admin-search' }, [
        el('button', {
          class: 'btn btn-line btn-sm', type: 'button', text: 'экспорт в CSV',
          title: 'Скачать заявки таблицей: UTF-8 (BOM), разделитель «;», сортировка по дате выезда',
          onclick: () => { exportBoardCsv(scopeSel.value); },
        }),
        scopeSel,
      ]));
      // Строка под счётчиком «На доске: N — действующие и архив». Числа —
      // с сервера (COUNT), раздельно: «на доске» — уберёт кнопка, «уже в
      // архиве» — фильтр только покажет. Раньше один счётчик смешивал
      // статусы: после архивации строка говорила «25 объявлений», а кнопка
      // отвечала «Убрано в архив: 0» — убирать было уже нечего
      const oddOnBoard = adminBoardFarCount
        || adminItems.filter((l) => l.status === 'published' && oddDepartureDays(l) != null).length;
      if (oddOnBoard > 0 || adminBoardFarArchived > 0) {
        const bits = [];
        if (oddOnBoard > 0) bits.push(`${oddOnBoard} ${plural(oddOnBoard, 'объявление', 'объявления', 'объявлений')} на доске`);
        if (adminBoardFarArchived > 0) bits.push(`${adminBoardFarArchived} уже в архиве`);
        listEl.append(el('div', { class: 'admin-search' }, [
          el('span', {
            class: 'admin-contact',
            text: `⚠️ Подозрительно далёкая дата выезда: ${bits.join(' · ')}`,
          }),
          el('button', {
            class: 'btn btn-ink btn-sm', type: 'button', text: 'показать все такие',
            title: 'Показать только объявления с датой выезда дальше 90 дней',
            onclick: () => { adminBoardOdd = true; adminBoardQuery = ''; loadAdmin(); },
          }),
          oddOnBoard > 0
            ? el('button', {
                class: 'btn btn-line btn-sm', type: 'button', text: 'убрать все такие с доски',
                onclick: async () => {
                  if (!confirm('Убрать с доски все объявления с датой выезда дальше 90 дней? Уйдут в архив — вернуть можно кнопкой «на доску» на карточке.')) return;
                  try {
                    const r = await adminApi('/api/admin/board/archive-far', { method: 'POST' });
                    if (!r.ok) throw new Error();
                    const data = await r.json();
                    toast(`Убрано в архив: ${data.archived ?? 0}. Вернуть можно кнопкой «на доску».`);
                    await loadAdmin();
                  } catch {
                    toast('Не получилось убрать. Попробуйте ещё раз.');
                  }
                },
              })
            : null,
        ].filter(Boolean)));
      }
      // Застаревшие: одной кнопкой их не убираем — это не ошибка парсера, а
      // старые заявки, решение по каждой принимает человек
      if (adminBoardStaleCount > 0) {
        listEl.append(el('div', { class: 'admin-search' }, [
          el('span', {
            class: 'admin-contact',
            text: `⏳ Больше ${adminBoardStaleDays} ${plural(adminBoardStaleDays, 'дня', 'дней', 'дней')} на доске: ${adminBoardStaleCount} ${plural(adminBoardStaleCount, 'объявление', 'объявления', 'объявлений')}` +
              (adminBoardStaleOldest != null
                ? `, самое старое — ${adminBoardStaleOldest} ${plural(adminBoardStaleOldest, 'день', 'дня', 'дней')}`
                : ''),
          }),
          el('button', {
            class: 'btn btn-ink btn-sm', type: 'button', text: 'показать старые',
            title: `Показать только действующие объявления, которые лежат на доске больше ${adminBoardStaleDays} дней; архивные сюда не попадают`,
            onclick: () => { adminBoardStale = true; adminBoardOdd = false; adminBoardQuery = ''; loadAdmin(); },
          }),
        ]));
      }
    }
  }
  if (adminItems.length === 0) {
    // «На доске ничего нет» врало бы в режиме фильтра: доска полна, пуст
    // именно отбор — говорим про отбор
    const emptyText = adminTab === 'pending'
      ? 'Очередь пуста. Новые заявки появятся здесь.'
      : adminBoardOdd
        ? 'Объявлений с аномальной датой выезда больше нет.'
        : adminBoardStale
          ? `Объявлений, которые лежат на доске больше ${adminBoardStaleDays} дней, нет.`
          : 'На доске ничего нет.';
    listEl.append(el('p', { class: 'empty-note', text: emptyText }));
  } else {
    for (const l of adminItems) listEl.append(adminCard(l, adminTab));
  }
  updateAdminCount();
}

function adminCardNode(id) {
  return document.querySelector(`#admin-list .admin-card[data-id="${CSS.escape(id)}"]`);
}

/** Убрать заявку из списка на месте — карточка исчезает, остальное не трогаем. */
function dropAdminCard(id) {
  // ушла заявка из очереди — уменьшаем и счётчик (без перезагрузки списка)
  const removed = adminItems.find((x) => x.id === id);
  if (removed && removed.status === 'pending') {
    adminPendingTotal = Math.max(0, adminPendingTotal - 1);
  }
  adminItems = adminItems.filter((x) => x.id !== id);
  const node = adminCardNode(id);
  if (node) node.remove();
  if (adminItems.length === 0) renderAdminItems(); // покажет «очередь пуста»
  else updateAdminCount();
}

/** Перерисовать одну карточку (сменился статус или содержимое после правки). */
function rerenderAdminCard(item) {
  const idx = adminItems.findIndex((x) => x.id === item.id);
  if (idx === -1) { renderAdminItems(); return; }
  adminItems[idx] = item;
  const node = adminCardNode(item.id);
  if (node) node.replaceWith(adminCard(item, adminTab));
  else renderAdminItems();
  updateAdminCount();
}

async function renderAdminChats() {
  const listEl = $('#admin-list');
  try {
    const res = await adminApi('/api/admin/source-chats');
    if (!res.ok) throw new Error();
    const { chats, needsSetup } = await res.json();
    if (needsSetup) {
      // таблицы ссылок ещё нет в базе — предложим создать одним кликом
      $('#admin-count').textContent = 'Один шаг до готовности: нужна таблица ссылок.';
      listEl.replaceChildren(
        el('p', {
          class: 'empty-note',
          text: 'В базе ещё нет таблицы chat_links. Она только хранит ссылки на чаты — существующие объявления и настройки не трогаются. Создать можно прямо здесь.',
        }),
        el('div', { class: 'admin-card-actions' }, [
          el('button', {
            class: 'btn btn-ink', type: 'button', text: 'создать таблицу',
            onclick: async () => {
              try {
                const r = await adminApi('/api/admin/ensure-chat-links', { method: 'POST' });
                if (!r.ok) throw new Error();
                toast('Таблица создана.');
                await renderAdminChats();
              } catch {
                toast('Не получилось создать. Попробуйте ещё раз.');
              }
            },
          }),
        ])
      );
      return;
    }
    $('#admin-count').textContent = chats.length
      ? `Чатов-источников: ${chats.length}. Ссылка t.me/… делает подпись «из чата …» на доске кликабельной для всех.`
      : 'Чатов пока нет: добавьте бота в чат или перешлите ему сообщение — источники появятся здесь.';
    listEl.replaceChildren();
    for (const ch of chats) {
      const input = el('input', {
        class: 'q', type: 'url', placeholder: 'https://t.me/…',
        value: ch.url || '', autocomplete: 'off',
      });
      const save = el('button', {
        class: 'btn btn-ink btn-sm', type: 'button', text: 'сохранить',
        onclick: async () => {
          const url = input.value.trim();
          if (url && !/^https:\/\/t\.me\//.test(url)) {
            toast('Нужна ссылка вида https://t.me/…');
            return;
          }
          try {
            const r = await adminApi('/api/admin/chat-links', {
              method: 'PUT',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chatId: ch.chatId, url }),
            });
            if (!r.ok) throw new Error();
            toast(url ? 'Ссылка сохранена.' : 'Ссылка убрана.');
            chatLinks = {}; // перезагрузим на следующем открытии сайта
            await renderAdminChats();
          } catch {
            toast('Не получилось сохранить. Попробуйте ещё раз.');
          }
        },
      });
      listEl.append(el('article', { class: 'admin-card' }, [
        el('p', { class: 'admin-contact', text: `${ch.title || 'без названия'} · заявок: ${ch.count} · id ${ch.chatId}` }),
        el('div', { class: 'admin-card-actions' }, [input, save]),
      ]));
    }
  } catch {
    listEl.replaceChildren(el('p', { class: 'empty-note', text: 'Не получилось загрузить чаты. Нажмите «обновить».' }));
  }
}

/* ---------- вкладка «подбор»: пары «водитель везёт» ↔ «нужно передать» ---------- */

let matchRuns = [];        // история прогонов
let matchView = null;      // показанный сейчас результат: { title, pairs, stats?, run? }
let matchOpenRunId = null; // какой прогон истории раскрыт
let matchFormEl = null;    // форма одна на вкладку, чтобы не терять введённые города

function fmtDateTime(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso || '';
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getDate())}.${p(d.getMonth() + 1)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function matchWhere(run) {
  const where = [run?.fromCity, run?.toCity].filter(Boolean).join(' → ').trim();
  return where || 'все города';
}

/* Одна сторона пары: снимок заявки (те же поля приходят и из истории прогонов). */
function matchSide(s, icon) {
  if (!s) return el('p', { class: 'match-desc', text: 'заявка удалена — снимок не сохранился' });
  const bits = [
    el('span', { class: 'match-route', text: `${s.fromCity} → ${s.toCity}` }),
    el('span', { text: s.departureDate ? `выезд ${fmtDate(s.departureDate)}` : 'дата не указана' }),
    s.recurring ? el('span', { text: `↻ ${s.recurring}` }) : null,
    s.weightKg != null ? el('span', { class: 'mono', text: `${String(s.weightKg).replace('.', ',')} кг` }) : null,
    s.price ? el('span', { class: 'mono', text: s.price }) : null,
    s.status === 'expired' ? el('span', { class: 'stamp stamp-expired', text: 'архив' }) : null,
    el('span', { class: 'mono', text: `№ ${String(s.id).slice(0, 8)}` }),
    // происхождение видно админу и здесь: та же ссылка на исходное сообщение,
    // что в карточке очереди (у снимков до v0.4.49 полей нет — ссылки не будет)
    ...(() => {
      const url = messageLinkUrl(s);
      return url
        ? [el('a', { class: 'match-msg-link', href: url, target: '_blank', rel: 'noopener', text: `сообщение ${s.sourceMessageId}` })]
        : [];
    })(),
  ].filter(Boolean);
  const contacts = Array.isArray(s.contacts) ? s.contacts : [];
  return el('div', { class: 'match-side' }, [
    el('p', { class: 'match-side-head' }, [el('span', { class: 'match-icon', text: icon }), ...bits]),
    s.description ? el('p', { class: 'match-desc', text: s.description }) : null,
    contacts.length
      ? el('p', { class: 'match-contact' }, [
          'контакт: ',
          ...contacts.flatMap((c) => [
            el('b', { text: c }),
            el('button', {
              class: 'link-btn match-hide-btn', type: 'button', text: 'скрыть',
              title: 'не показывать пары с этим контактом (заявка останется)',
              onclick: () => matchHideContact(c, true),
            }),
            ' ',
          ]),
        ])
      : el('p', { class: 'match-contact match-nocontact' }, [
          'контакта нет — допишите его в карточке заявки («править») ',
          el('button', {
            class: 'link-btn match-hide-btn', type: 'button', text: 'скрыть заявку',
            title: 'не показывать пары с этой заявкой (заявка останется на доске)',
            onclick: () => matchHideListing(s, true),
          }),
        ]),
  ].filter(Boolean));
}

/* Текст, который админ копирует и отправляет людям — знакомим их напрямую. */
function matchMessage(p) {
  const site = `${location.origin}${location.pathname}`.replace(/\/$/, '');
  const side = (s) => `${s.fromCity} → ${s.toCity}` +
    (s.departureDate ? `, выезд ${s.departureDate}` : '') +
    (s.weightKg != null ? `, ${String(s.weightKg).replace('.', ',')} кг` : '') +
    `, контакт: ${s.contacts?.[0] ?? 'не указан'}`;
  return [
    'Здравствуйте! На доске «Попутка» нашлась пара по вашему маршруту:',
    `🚗 водитель везёт: ${side(p.offer)}`,
    `📦 нужно передать: ${side(p.request)}`,
    '',
    `${site}/item/${p.offer.id}`,
    `${site}/item/${p.request.id}`,
    '',
    'Напишите друг другу и договоритесь о деталях — доска только знакомит.',
  ].join('\n');
}

/** Скопировать текст в буфер. Подписи тоста можно свои — смысл копирования разный. */
async function copyText(text, opts = {}) {
  const okText = opts.ok || 'Сообщение скопировано — можно вставлять в Telegram.';
  const failText = opts.fail || 'Скопировать не получилось. Откройте карточки и напишите вручную.';
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
    } else {
      const ta = el('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.top = '-1000px';
      document.body.append(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
    toast(okText);
  } catch {
    toast(failText);
  }
}

/* ---------- скрытые контакты в подборе ----------
   Юзернейм неактуален (человек уже не возит) — пары с ним убираем из
   подбора, не удаляя сами заявки. Скрытие живёт в воркере (KV), поэтому
   действует и на будущие прогоны, и на историю. */
let matchHidden = []; // [{key, label}]

async function loadMatchHidden() {
  try {
    const res = await adminApi('/api/admin/match/hidden');
    if (!res.ok) throw new Error();
    const { hidden } = await res.json();
    matchHidden = Array.isArray(hidden) ? hidden : [];
  } catch {
    matchHidden = [];
  }
}

function matchContactKey(c) {
  const s = String(c ?? '').trim();
  if (!s) return null;
  const digits = s.replace(/\D/g, '');
  if (digits.length >= 9) return `ph:${digits.slice(-9)}`;
  const uname = s.replace(/^@/, '').replace(/^t\.me\//i, '').toLowerCase();
  return uname ? `tg:${uname}` : null;
}

function sideHasHiddenContact(side) {
  const list = Array.isArray(side?.contacts) ? side.contacts : [];
  return list.some((c) => {
    const k = matchContactKey(c);
    return k && matchHidden.some((h) => h.key === k);
  });
}

/* Сторона пары скрыта: контактом (как раньше) или сама заявка по id —
   для заявок без контакта, которые юзернеймом не скрыть. */
function sideIsHidden(side) {
  if (side?.id && matchHidden.some((h) => h.key === `id:${side.id}`)) return true;
  return sideHasHiddenContact(side);
}

async function matchHideContact(contact, hide) {
  try {
    const res = await adminApi('/api/admin/match/hide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contact, hide }),
    });
    if (!res.ok) throw new Error();
    const data = await res.json();
    matchHidden = Array.isArray(data.hidden) ? data.hidden : matchHidden;
    if (matchView) {
      const before = matchView.pairs.length;
      matchView.pairs = matchView.pairs.filter((p) => !sideIsHidden(p.offer) && !sideIsHidden(p.request));
      if (before !== matchView.pairs.length) {
        matchView.title = matchView.title.replace(/пар: \d+/, `пар: ${matchView.pairs.length}`);
      }
    }
    renderMatchTab();
    toast(hide
      ? 'Скрыл: пар с этим контактом больше нет — и в новых прогонах тоже.'
      : 'Вернул контакт — пары появятся в новых прогонах.');
  } catch {
    toast('Не получилось. Попробуйте ещё раз.');
  }
}

/* Скрыть заявку по id: для пар, где сторону не скрыть контактом (его нет).
   Ключ id:<uuid> живёт в том же KV-списке, что и контактные ключи, поэтому
   действует и на будущие прогоны, и на историю. */
async function matchHideListing(side, hide) {
  const label = `№ ${String(side.id).slice(0, 8)}${side.fromCity ? ` · ${side.fromCity} → ${side.toCity}` : ''}`;
  try {
    const res = await adminApi('/api/admin/match/hide', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ listingId: side.id, label, hide }),
    });
    if (!res.ok) throw new Error();
    const data = await res.json();
    matchHidden = Array.isArray(data.hidden) ? data.hidden : matchHidden;
    if (matchView) {
      const before = matchView.pairs.length;
      matchView.pairs = matchView.pairs.filter((p) => !sideIsHidden(p.offer) && !sideIsHidden(p.request));
      if (before !== matchView.pairs.length) {
        matchView.title = matchView.title.replace(/пар: \d+/, `пар: ${matchView.pairs.length}`);
      }
    }
    renderMatchTab();
    toast(hide
      ? 'Скрыл заявку: её пар больше нет — и в новых прогонах тоже.'
      : 'Вернул заявку — пары появятся в новых прогонах.');
  } catch {
    toast('Не получилось. Попробуйте ещё раз.');
  }
}

function matchHiddenBox() {
  if (!matchHidden.length) return null;
  return el('section', { class: 'match-hidden admin-card' }, [
    el('h3', { class: 'match-history-head', text: `Скрытые в подборе: ${matchHidden.length}` }),
    el('p', {
      class: 'admin-contact',
      text: 'Пары с этими контактами и заявками не показываются (сами заявки остаются на доске и в истории):',
    }),
    el('p', { class: 'match-hidden-list' }, matchHidden.flatMap((h) => [
      el('span', { class: 'match-hidden-item' }, [
        el('b', { text: h.label }),
        el('button', {
          class: 'link-btn', type: 'button', text: 'вернуть',
          // id-ключи (заявки без контакта) возвращаются своим ходом:
          // matchHideContact принял бы подпись за контакт и сломал ключ
          onclick: () => (h.key.startsWith('id:')
            ? matchHideListing({ id: h.key.slice(3) }, false)
            : matchHideContact(h.label, false)),
        }),
      ]),
      ' ',
    ])),
    el('p', {}, [
      el('button', {
        class: 'btn btn-line btn-sm', type: 'button', text: 'вернуть всех',
        onclick: async () => {
          if (!confirm('Вернуть в подбор все скрытые контакты?')) return;
          try {
            const res = await adminApi('/api/admin/match/hidden', { method: 'DELETE' });
            if (!res.ok) throw new Error();
            matchHidden = [];
            renderMatchTab();
            toast('Все контакты возвращены — пары появятся в новых прогонах.');
          } catch {
            toast('Не получилось. Попробуйте ещё раз.');
          }
        },
      }),
    ]),
  ]);
}

/* ---------- подбор: дерево вокруг заявки «нужно передать» ----------
   Плоский список пар приходилось читать глазами: одна и та же просьба
   встречалась в пяти карточках подряд, и было не видно, сколько вообще
   людей можно позвать на одну передачу. Теперь просьба — узел слева, от
   неё линии к найденным водителям справа. Единица подбора (пара) при этом
   никуда не делась: каждая ветка — по-прежнему одна пара, и скрытие
   контакта убирает именно её. */

/** Ключ группы: одна просьба — одна группа. В снимках старых прогонов id
 *  может не быть, тогда ключ собираем из содержимого снимка. */
function matchGroupKey(p) {
  const r = p && p.request;
  if (r && r.id) return `id:${r.id}`;
  return [r && r.fromCity, r && r.toCity, r && r.departureDate,
    (r && Array.isArray(r.contacts) ? r.contacts[0] : ''),
    String((r && r.description) || '').slice(0, 40)].join('|');
}

/** Разложить пары по просьбам. Внутри группы и сами группы — по оценке:
 *  самый перспективный вариант виден первым. */
function matchGroups(pairs) {
  const byScore = (a, b) => Number((b && b.score) || 0) - Number((a && a.score) || 0);
  const map = new Map();
  for (const p of pairs || []) {
    const key = matchGroupKey(p);
    if (!map.has(key)) map.set(key, { key, request: (p && p.request) || null, items: [] });
    map.get(key).items.push(p);
  }
  const groups = Array.from(map.values());
  for (const g of groups) g.items.sort(byScore);
  return groups.sort((a, b) => byScore(a.items[0], b.items[0]));
}

/** Первое сообщение автору просьбы. Фраза — дословно та, что просил владелец;
 *  города подставляются из маршрута просьбы. */
function matchAskTemplate(request) {
  const from = String((request && request.fromCity) || '').trim() || 'город 1';
  const to = String((request && request.toCity) || '').trim() || 'город 2';
  return `здравствуйте увидел вашу просьбу о передаче посылки ${from} - ${to}. Актуально?`;
}

/** Ветка: водитель, которого можно позвать на эту передачу. */
function matchLeafCard(p, i, pos) {
  const reasons = Array.isArray(p.reasons) ? p.reasons : String(p.reason ?? '').split('; ').filter(Boolean);
  // строка сетки задана явно: линии в CSS считают её известной
  return el('article', { class: `admin-card match-pair match-leaf ${pos}`, style: `grid-row: ${i}` }, [
    el('p', { class: 'match-pair-head' }, [
      el('span', { class: 'match-score', text: `водитель ${i} · оценка ${p.score}` }),
      ...reasons.map((r) => el('span', { class: 'match-reason', text: r })),
    ]),
    matchSide(p.offer, '🚗'),
    el('div', { class: 'admin-card-actions' }, [
      el('a', { class: 'btn btn-line btn-sm', href: `/item/${p.offer.id}`, text: 'водитель' }),
      el('button', {
        class: 'btn btn-line btn-sm', type: 'button', text: 'скопировать сообщение',
        onclick: () => copyText(matchMessage(p)),
      }),
    ]),
  ]);
}

/** Узел: просьба слева и все найденные для неё водители справа. */
function matchGroupCard(g, gi) {
  const items = g.items;
  const n = items.length;
  const req = g.request;
  const pos = (i) => (n === 1 ? 'is-only' : i === 0 ? 'is-first' : i === n - 1 ? 'is-last' : 'is-mid');
  const hub = el('div', { class: 'match-hub-cell', style: `grid-row: 1 / span ${n}` }, [
    el('div', { class: 'match-hub' }, [
      el('p', { class: 'match-hub-head' }, [
        el('span', { class: 'match-hub-badge', text: `просьба ${gi}` }),
        el('span', { class: 'match-hub-count', text: `водителей найдено: ${n}` }),
        n > 1 ? el('span', { class: 'match-hub-best', text: `лучшая оценка ${items[0].score}` }) : null,
      ].filter(Boolean)),
      matchSide(req, '📦'),
      el('div', { class: 'admin-card-actions' }, [
        el('button', {
          class: 'btn btn-ink btn-sm', type: 'button', text: 'скопировать текст',
          // шаблон виден до нажатия: админ знает, что именно уйдёт в буфер
          title: matchAskTemplate(req),
          onclick: () => copyText(matchAskTemplate(req), {
            ok: 'Шаблон скопирован — можно вставлять в личку автору просьбы.',
            fail: 'Скопировать не получилось. Выделите текст шаблона вручную.',
          }),
        }),
        req && req.id ? el('a', { class: 'btn btn-line btn-sm', href: `/item/${req.id}`, text: 'заявка' }) : null,
      ].filter(Boolean)),
    ]),
  ]);
  return el('section', { class: 'admin-card match-group' }, [
    el('div', { class: 'match-tree' }, [hub, ...items.map((p, i) => matchLeafCard(p, i + 1, pos(i)))]),
  ]);
}

function matchForm() {
  const field = (labelText, control) =>
    el('label', { class: 'field' }, [el('span', { class: 'label', text: labelText }), control]);
  const check = (name, labelText, checked) => el('label', { class: 'match-check' }, [
    el('input', { type: 'checkbox', name, ...(checked ? { checked: true } : {}) }),
    el('span', { text: labelText }),
  ]);

  const form = el('form', { class: 'admin-card match-form' }, [
    el('p', {
      class: 'admin-contact',
      text: 'Одна кнопка — сравнить всех водителей со всеми заявками «нужно передать» и показать, кому написать. Города можно оставить пустыми (тогда берём все) или задать, например «водители Варшава — заявки на передачу в Минск».',
    }),
    el('div', { class: 'row2' }, [
      field('Город отправления', el('input', { class: 'q', name: 'fromCity', placeholder: 'например, Варшава', autocomplete: 'off' })),
      field('Город назначения', el('input', { class: 'q', name: 'toCity', placeholder: 'например, Минск', autocomplete: 'off' })),
    ]),
    el('div', { class: 'row2' }, [
      field('Окно по датам, дней', el('input', { class: 'q', name: 'days', type: 'number', min: '1', max: '30', value: '3' })),
      field('Заметка к прогону', el('input', { class: 'q', name: 'note', placeholder: 'необязательно', autocomplete: 'off' })),
    ]),
    el('div', { class: 'match-checks' }, [
      check('includeArchive', 'брать и архив', false),
      check('partial', 'пары с одним общим городом', false),
      check('notify', 'прислать сводку в Telegram', true),
    ]),
    el('div', { class: 'admin-card-actions' }, [
      el('button', { class: 'btn btn-ink btn-sm', type: 'submit', text: 'подобрать пары' }),
    ]),
    el('p', {
      class: 'form-note',
      text: 'Прогон сохранится в истории ниже и останется читаемым, даже когда сами заявки уйдут в архив и удалятся.',
    }),
  ]);
  form.addEventListener('submit', (e) => { e.preventDefault(); runMatch(form); });
  return form;
}

function matchStatsText(stats) {
  if (!stats) return '';
  const r = stats.rejected ?? {};
  return `В подборе: водителей ${stats.offers}, заявок ${stats.requests}. ` +
    `Отклонено: маршрут ${r.route ?? 0}, даты ${r.date_gap ?? 0}, вес ${r.weight ?? 0}, ` +
    `один контакт ${r.same_contact ?? 0}, архив ${r.archived ?? 0}.`;
}

function matchResultsBox() {
  if (!matchView) return el('div');
  const nodes = [
    el('div', { class: 'match-result-head' }, [
      el('p', { class: 'admin-contact', text: matchView.title }),
      matchView.stats ? el('p', { class: 'match-stats', text: matchStatsText(matchView.stats) }) : null,
      el('button', {
        class: 'link-btn', type: 'button', text: 'скрыть результат',
        onclick: () => { matchView = null; matchOpenRunId = null; renderMatchTab(); },
      }),
    ].filter(Boolean)),
  ];
  const pairs = matchView.pairs ?? [];
  if (!pairs.length) {
    nodes.push(el('p', {
      class: 'empty-note',
      text: 'Пар не нашлось. Попробуйте расширить окно по датам, включить архив или убрать города из фильтра.',
    }));
    return el('section', { class: 'match-result' }, nodes);
  }
  const groups = matchGroups(pairs);
  nodes.push(el('p', {
    class: 'match-tree-hint',
    text: `Просьб: ${groups.length} · пар: ${pairs.length}. Слева заявка «нужно передать», от неё линии к водителям, которые её закрывают.`,
  }));
  groups.forEach((g, i) => nodes.push(matchGroupCard(g, i + 1)));
  return el('section', { class: 'match-result' }, nodes);
}

function matchHistoryBox() {
  const head = el('h3', { class: 'match-history-head', text: `История подборов: ${matchRuns.length}` });
  // срок хранения виден сразу: прогоны старше 3 дней удаляются автоматически
  // (cron ежедневно + выметание перед показом истории), старых в списке не будет
  const retention = el('p', { class: 'empty-note', text: 'История хранится 3 дня — старые прогоны удаляются автоматически.' });
  if (!matchRuns.length) {
    return el('section', { class: 'match-history' }, [
      head,
      retention,
      el('p', { class: 'empty-note', text: 'Прогонов пока нет. Нажмите «подобрать пары» — прогон сохранится здесь.' }),
    ]);
  }
  return el('section', { class: 'match-history' }, [
    head,
    retention,
    ...matchRuns.map((r) => el('article', {
      class: `admin-card match-run${matchOpenRunId === r.id ? ' match-run-open' : ''}`,
    }, [
      el('p', { class: 'match-run-line' }, [
        el('b', { text: fmtDateTime(r.createdAt) }),
        ` · ${matchWhere(r)} · окно ${r.daysWindow} дн. · водителей ${r.offersTotal}, заявок ${r.requestsTotal} · пар ${r.pairsFound}`,
        r.notified ? el('span', { class: 'match-flag', text: 'сводка отправлена' }) : null,
        r.includeArchive ? el('span', { class: 'match-flag', text: 'с архивом' }) : null,
        r.partial ? el('span', { class: 'match-flag', text: 'один город тоже' }) : null,
        r.note ? el('span', { class: 'match-note', text: `заметка: ${r.note}` }) : null,
      ].filter(Boolean)),
      el('div', { class: 'admin-card-actions' }, [
        el('button', {
          class: 'btn btn-line btn-sm', type: 'button', text: 'открыть',
          onclick: () => openMatchRun(r.id),
        }),
        el('button', {
          class: 'link-btn', type: 'button', text: 'удалить',
          onclick: () => removeMatchRun(r.id),
        }),
      ]),
    ])),
  ]);
}

/* Перерисовать вкладку, не трогая форму (чтобы введённые города не пропадали). */
function renderMatchTab() {
  if (!matchFormEl) matchFormEl = matchForm();
  $('#admin-list').replaceChildren(
    ...[matchFormEl, matchHiddenBox(), matchResultsBox(), matchHistoryBox()].filter(Boolean)
  );
}

async function refreshMatchRuns() {
  try {
    const res = await adminApi('/api/admin/match?limit=20');
    if (!res.ok) throw new Error();
    const { runs } = await res.json();
    matchRuns = Array.isArray(runs) ? runs : [];
  } catch {
    matchRuns = [];
  }
}

async function runMatch(form) {
  const btn = form.querySelector('button[type="submit"]');
  const fd = new FormData(form);
  const body = {
    fromCity: String(fd.get('fromCity') ?? '').trim(),
    toCity: String(fd.get('toCity') ?? '').trim(),
    days: Number(fd.get('days') ?? 3) || 3,
    note: String(fd.get('note') ?? '').trim(),
    includeArchive: fd.get('includeArchive') === 'on',
    partial: fd.get('partial') === 'on',
    notify: fd.get('notify') === 'on',
  };
  if (btn) { btn.disabled = true; btn.textContent = 'подбираю…'; }
  try {
    const res = await adminApi('/api/admin/match', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (res.status === 401) throw new Error('ключ администратора не подошёл');
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(typeof data.error === 'string' ? data.error : 'ошибка сервера');
    const pairs = Array.isArray(data.pairs) ? data.pairs : [];
    matchView = {
      title: `Прогон только что · ${matchWhere(data.run)} · пар: ${pairs.length}` +
        (body.notify ? ' · сводка ушла в Telegram' : ''),
      pairs,
      stats: data.stats,
      run: data.run,
    };
    matchOpenRunId = data.run?.id ?? null;
    await refreshMatchRuns();
    renderMatchTab();
    toast(pairs.length
      ? `Готово: найдено пар ${pairs.length}.`
      : 'Готово: пар не нашлось — попробуйте другие города или окно по датам.');
  } catch (ex) {
    toast(`Подбор не получился: ${ex.message}`);
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'подобрать пары'; }
  }
}

async function openMatchRun(id) {
  try {
    const res = await adminApi(`/api/admin/match/${encodeURIComponent(id)}`);
    if (!res.ok) throw new Error();
    const { run, pairs } = await res.json();
    matchOpenRunId = id;
    matchView = {
      title: `Прогон от ${fmtDateTime(run.createdAt)} · ${matchWhere(run)} · окно ${run.daysWindow} дн. · пар: ${(pairs ?? []).length}`,
      pairs: pairs ?? [],
      run,
    };
    renderMatchTab();
    window.scrollTo({ top: $('#admin-list').offsetTop - 12, behavior: 'smooth' });
  } catch {
    toast('Не получилось открыть прогон.');
  }
}

async function removeMatchRun(id) {
  if (!window.confirm('Удалить этот прогон из истории?')) return;
  try {
    const res = await adminApi(`/api/admin/match/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) throw new Error();
    if (matchOpenRunId === id) { matchOpenRunId = null; matchView = null; }
    toast('Прогон удалён.');
    await refreshMatchRuns();
    renderMatchTab();
  } catch {
    toast('Не получилось удалить прогон.');
  }
}

async function renderAdminMatch() {
  $('#admin-count').textContent = 'Подбор пар: одна кнопка сравнивает водителей с заявками на передачу и сохраняет прогон в историю.';
  $('#admin-list').replaceChildren(el('p', { class: 'empty-note', text: 'загружаю…' }));
  await Promise.all([refreshMatchRuns(), loadMatchHidden()]);
  renderMatchTab();
}

/* ---------- вкладка «повторы»: дубли, которые уже накопились ---------- */

let dupeGroups = [];

function dupeLine(l, isKeep) {
  const contact = contactInfo(l);
  return el('div', { class: `dupe-line${isKeep ? ' dupe-keep' : ''}` }, [
    el('span', { class: 'dupe-tag', text: isKeep ? 'оставить' : 'копия' }),
    el('a', { class: 'dupe-route', href: `/item/${l.id}`, text: `${l.fromCity} → ${l.toCity}` }),
    el('span', { text: l.departureDate ? fmtDate(l.departureDate) : 'без даты' }),
    l.status === 'expired' ? el('span', { class: 'stamp stamp-expired', text: 'архив' }) : null,
    el('span', { text: contact ? contact.label : 'нет контакта' }),
    el('span', { class: 'mono', text: `№ ${l.id.slice(0, 8)}` }),
    el('span', { class: 'dupe-ago', text: ago(l.publishedAt || l.createdAt) }),
    isKeep ? null : el('button', {
      class: 'link-btn', type: 'button', text: 'удалить',
      onclick: () => cleanDupes([l.id]),
    }),
  ].filter(Boolean));
}

function dupeGroup(g, i) {
  return el('article', { class: 'admin-card dupe-group' }, [
    el('p', { class: 'admin-contact' }, [
      `группа ${i + 1}: `,
      el('b', { text: `${g.duplicates.length} ${plural(g.duplicates.length, 'копия', 'копии', 'копий')}` }),
      ` — ${g.why}`,
    ]),
    dupeLine(g.keep, true),
    ...g.duplicates.map((d) => dupeLine(d, false)),
    el('div', { class: 'admin-card-actions' }, [
      el('button', {
        class: 'btn btn-line btn-sm', type: 'button',
        text: `удалить ${g.duplicates.length} ${plural(g.duplicates.length, 'копию', 'копии', 'копий')}`,
        onclick: () => cleanDupes(g.duplicates.map((d) => d.id)),
      }),
    ]),
  ]);
}

async function cleanDupes(ids) {
  const list = ids.filter(Boolean);
  if (!list.length) return;
  if (!window.confirm(`Удалить ${list.length} ${plural(list.length, 'копию', 'копии', 'копий')}? В каждой группе останется одна заявка.`)) return;
  let deleted = 0;
  try {
    // сервер принимает не больше 50 id за раз — режем на порции
    for (let i = 0; i < list.length; i += 50) {
      const res = await adminApi('/api/admin/duplicates/clean', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: list.slice(i, i + 50) }),
      });
      if (!res.ok) throw new Error();
      const data = await res.json().catch(() => ({}));
      deleted += data.deleted ?? 0;
    }
    toast(`Удалено копий: ${deleted}.`);
    await renderAdminDupes();
  } catch {
    toast('Не получилось удалить. Попробуйте ещё раз.');
  }
}

async function renderAdminDupes() {
  const listEl = $('#admin-list');
  $('#admin-count').textContent = 'Повторы: ищем одинаковые заявки, которые уже успели попасть на доску.';
  listEl.replaceChildren(el('p', { class: 'empty-note', text: 'ищу повторы…' }));
  try {
    const res = await adminApi('/api/admin/duplicates');
    if (res.status === 401) {
      localStorage.removeItem(ADMIN_KEY_STORAGE);
      $('#admin-login').hidden = false;
      $('#admin-panel').hidden = true;
      return;
    }
    if (!res.ok) throw new Error();
    const data = await res.json();
    dupeGroups = Array.isArray(data.groups) ? data.groups : [];
    const extra = data.extraCount ?? dupeGroups.reduce((n, g) => n + g.duplicates.length, 0);
    $('#admin-count').textContent = dupeGroups.length
      ? `Групп повторов: ${dupeGroups.length}, лишних заявок: ${extra}. Одну в группе оставляем, копии удаляем.`
      : `Повторов нет — проверено ${data.total ?? 0} ${plural(data.total ?? 0, 'заявка', 'заявки', 'заявок')}.`;
    listEl.replaceChildren();
    if (!dupeGroups.length) {
      listEl.append(el('p', {
        class: 'empty-note',
        text: 'Одинаковых заявок не нашлось: ни старых завалов, ни новых — защита от дублей работает.',
      }));
      return;
    }
    listEl.append(
      el('div', { class: 'admin-card-actions dupe-toolbar' }, [
        el('button', {
          class: 'btn btn-ink btn-sm', type: 'button', text: `удалить все копии (${extra})`,
          onclick: () => cleanDupes(dupeGroups.flatMap((g) => g.duplicates.map((d) => d.id))),
        }),
        el('span', {
          class: 'form-note',
          text: 'В каждой группе остаётся одна заявка — та, что на доске и с контактом. Копии удаляются вместе с жалобами на них.',
        }),
      ])
    );
    dupeGroups.forEach((g, i) => listEl.append(dupeGroup(g, i)));
  } catch {
    listEl.replaceChildren(el('p', {
      class: 'empty-note',
      text: 'Не получилось проверить повторы. Нажмите «обновить».',
    }));
  }
}

async function adminDelete(id) {
  if (!window.confirm('Удалить объявление навсегда? Вместе с жалобами.')) return;
  try {
    const res = await adminApi(`/api/admin/listings/${encodeURIComponent(id)}/delete`, { method: 'POST' });
    if (!res.ok) throw new Error();
    toast('Удалено.');
    dropAdminCard(id);
  } catch {
    toast('Не получилось удалить. Попробуйте ещё раз.');
  }
}

/* ---------- итоги месяца: текст для поста и цифры ---------- */

/* ---------- вкладка «отклонённые»: ведро для настройки фильтров ---------- */

const REJECT_REASONS = {
  admin: 'модератор',
  duplicate: 'повтор',
  reports: 'жалобы (3+)',
  no_contact: 'без контакта',
};

function rejectedText(l) {
  const contact = l.phone || l.telegram ? `контакт: ${[l.phone, l.telegram].filter(Boolean).join(', ')}` : 'без контакта';
  return [
    `№ ${l.id.slice(0, 8)} · ${l.fromCity} → ${l.toCity}` + (l.departureDate ? ` · ${l.departureDate}` : ''),
    `${l.type === 'offer' ? 'водитель везёт' : 'нужно передать'}` + (l.weightKg ? ` · ${l.weightKg} кг` : '') + (l.price ? ` · ${l.price}` : ''),
    l.description,
    contact,
    `источник: ${l.sourceChat || l.source}`,
    `причина: ${REJECT_REASONS[l.rejectReason] || l.rejectReason || 'не указана'}`,
    `подана: ${l.createdAt}`,
  ].join('\n');
}

// копирование — общий copyText() выше (с fallback на textarea)

async function renderAdminRejected() {
  const listEl = $('#admin-list');
  $('#admin-count').textContent = 'Отклонённые заявки — «ведро»: тексты для настройки фильтров, можно копировать.';
  let data;
  try {
    const res = await adminApi('/api/admin/rejected');
    if (!res.ok) throw new Error('network');
    data = await res.json();
  } catch {
    listEl.replaceChildren(el('p', { class: 'empty-note', text: 'Не получилось загрузить. Проверьте связь и нажмите «обновить».' }));
    return;
  }
  const items = data.items || [];
  if (items.length === 0) {
    listEl.replaceChildren(el('p', { class: 'empty-note', text: 'Ведро пустое — отклонённых заявок нет.' }));
    return;
  }
  listEl.replaceChildren(
    el('section', { class: 'admin-card' }, [
      el('h3', { text: `Отклонённых заявок: ${items.length}` }),
      el('p', { class: 'empty-note', text: 'Хранятся 90 дней. Причины: повтор — автодубль, жалобы — 3+ репортов, модератор — вручную.' }),
      el('button', {
        class: 'btn btn-ink btn-sm', type: 'button', text: 'скопировать всё',
        onclick: () => copyText(items.map(rejectedText).join('\n\n---\n\n'), { ok: 'Всё ведро скопировано.' }),
      }),
      ' ',
      el('button', {
        class: 'btn btn-line btn-sm', type: 'button', text: 'очистить ведро',
        onclick: async (ev) => {
          if (!confirm('Удалить все отклонённые заявки без возврата?')) return;
          ev.target.disabled = true;
          try {
            const res = await adminApi('/api/admin/rejected', { method: 'DELETE' });
            if (!res.ok) throw new Error('network');
            toast('Ведро вычищено.');
            loadAdmin();
          } catch {
            toast('Не получилось — попробуйте ещё раз.');
            ev.target.disabled = false;
          }
        },
      }),
    ])
  );
  for (const l of items) {
    listEl.append(
      el('details', { class: 'admin-card dupe-group' }, [
        el('summary', {}, [
          `${l.fromCity} → ${l.toCity}`,
          l.departureDate ? ` · ${fmtDate(l.departureDate)}` : '',
          ` · ${REJECT_REASONS[l.rejectReason] || l.rejectReason || 'без причины'}`,
          ` · ${ago(l.createdAt)}`,
        ].filter(Boolean)),
        el('pre', { class: 'plain', style: 'white-space:pre-wrap;margin:8px 0', text: rejectedText(l) }),
        el('button', {
          class: 'link-btn', type: 'button', text: 'скопировать',
          onclick: () => copyText(rejectedText(l), { ok: 'Скопировано.' }),
        }),
      ])
    );
  }
}

/* ---------- поток заявок и самые просматриваемые (вкладка «итоги») ---------- */

function flowLabel(row, unit) {
  if (unit === 'month') return fmtPeriodRu(row.key);
  if (unit === 'week') return `неделя с ${fmtDate(row.key)}`;
  return fmtDate(row.day);
}

/* Медиана и её подпись: уровень последних семи суток дневного ряда, с которым
   сравниваются столбцы — видно, растёт объём заявок или падает (просьба
   владельца 30.11.2026: «медиана считается по последней неделе»). */
function medianOf(values) {
  const list = values.filter((v) => typeof v === 'number' && isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}

function fmtMedian(v) {
  return Number.isInteger(v) ? String(v) : String(v).replace('.', ',');
}

/* График потока: столбики «везут» (оливковый) поверх «нужно передать»
   (терракотовый), пунктиром — медиана последних семи дней. SVG без библиотек
   — лёгкий и печатный. */
function flowChart(rows, unit, median) {
  const data = rows.slice(0, 40);
  if (data.length === 0) return null;
  const W = 720, H = 150, pad = 4, labelH = 18, chartH = H - labelH;
  const level = typeof median === 'number' && median > 0 && unit === 'day' ? median : null;
  const max = Math.max(1, level || 0, ...data.map((r) => (r.offers || 0) + (r.requests || 0)));
  const step = W / data.length;
  // столбцов теперь немного (неделя по дням, до 13 недель, до 3 месяцев) —
  // тонкие палочки на всю ширину карточки читались как пустой график
  const bar = Math.max(3, Math.min(56, step - 6));
  let bars = '';
  data.forEach((r, i) => {
    const total = (r.offers || 0) + (r.requests || 0) || 1;
    const hTotal = (total / max) * chartH;
    const hReq = ((r.requests || 0) / max) * chartH;
    const hOff = ((r.offers || 0) / max) * chartH;
    const x = i * step + (step - bar) / 2;
    const yReq = chartH - hTotal;
    const yOff = yReq + hReq;
    const label = `${flowLabel(r, unit)}: ${r.offers || 0} везут · ${r.requests || 0} передать`;
    if (r.requests > 0) bars += `<rect x="${x.toFixed(1)}" y="${yReq.toFixed(1)}" width="${bar.toFixed(1)}" height="${Math.max(hReq, r.requests > 0 ? 1 : 0).toFixed(1)}" fill="#a43a10"><title>${label}</title></rect>`;
    if (r.offers > 0) bars += `<rect x="${x.toFixed(1)}" y="${yOff.toFixed(1)}" width="${bar.toFixed(1)}" height="${Math.max(hOff, r.offers > 0 ? 1 : 0).toFixed(1)}" fill="#47571f"><title>${label}</title></rect>`;
  });
  // подписи дат — не чаще 8 штук, чтобы не сливались
  let labels = '';
  const every = Math.max(1, Math.ceil(data.length / 8));
  data.forEach((r, i) => {
    if (i % every !== 0 && i !== data.length - 1) return;
    // по дням подписываем «13 сен»: столбцов семь, место есть, а голое число
    // без месяца на недельном графике непонятно
    const d = unit === 'month' ? r.key.slice(5) : unit === 'day' ? fmtDate(r.day) : String(r.key || r.day).slice(8);
    labels += `<text x="${(i * step + step / 2).toFixed(1)}" y="${H - 4}" font-size="10" text-anchor="middle" fill="#6f675a">${d}</text>`;
  });
  // пунктир медианы — только в режиме «по дням»: у недельного и месячного
  // столбца другой масштаб, сравнивать его с медианой суток было бы враньём
  let medianLine = '';
  if (level != null) {
    const y = chartH - (level / max) * chartH;
    const ty = y < 14 ? y + 11 : y - 3;
    medianLine = `<line class="flow-median" x1="0" y1="${y.toFixed(1)}" x2="${W}" y2="${y.toFixed(1)}"` +
      ` stroke="#a43a10" stroke-width="1" stroke-dasharray="5 4" opacity="0.85">` +
      `<title>медиана нарисованных дней: ${fmtMedian(level)} заявок в день</title></line>` +
      `<text class="flow-median-label" x="${W - 4}" y="${ty.toFixed(1)}" font-size="10" text-anchor="end" fill="#a43a10">` +
      `медиана: ${fmtMedian(level)}</text>`;
  }
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  svg.setAttribute('class', 'flow-chart');
  svg.setAttribute('preserveAspectRatio', 'none');
  svg.innerHTML = bars + labels + medianLine;
  return svg;
}

/* ---------- автоодобрение ----------
   Заявки от админских аккаунтов (личка админа, его пересылки, копии радара)
   публикуются сами, если разбор не сомневается — правила в src/auto-publish.ts.
   Здесь видно, сколько ушло на доску без модератора, сколько задержано и по
   каким признакам. Счётчики ведутся с v0.4.70: задним числом их нет, поэтому
   период назван явно. */
let autoPubDays = 30;

function autoPubBox(d) {
  if (!d) return null;
  const t = d.totals ?? {};
  const n = (v) => Number(v ?? 0);
  const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)}%` : '—');
  const seg = (value, label) => el('button', {
    class: `btn btn-sm seg-btn${autoPubDays === value ? ' btn-ink' : ' btn-line'}`,
    type: 'button',
    text: label,
    onclick: () => { autoPubDays = value; renderAdminStats(); },
  });
  const arrived = n(t.adminArrived);
  const published = n(t.autoPublished);
  const held = n(t.held);
  const reasons = Array.isArray(d.reasons) ? d.reasons : [];
  const days = Array.isArray(d.byDay) ? d.byDay.slice().reverse() : []; // новые сверху
  const period = n(d.days) === 0
    ? 'за всё время'
    : `за ${n(d.days)} ${plural(n(d.days), 'день', 'дня', 'дней')} (с ${fmtDate(d.since)})`;

  const nodes = [
    el('h3', { class: 'match-history-head', text: 'Автоодобрение: что ушло на доску без модератора' }),
    el('p', {
      class: 'admin-contact',
      text: `Заявок от админских аккаунтов ${period}: ${arrived}. ` +
        `Опубликовано автоматически ${published} (${pct(published, arrived)}), ` +
        `задержано на модерацию ${held} (${pct(held, arrived)}). ` +
        `Отклонено без контакта ${n(t.rejectedNoContact)}, не создано как точный дубль ${n(t.dupSkipped)} — ` +
        `эти два правила общие для всех источников, не только админских.`,
    }),
    el('div', { class: 'admin-card-actions' }, [
      seg(1, 'сегодня'), seg(7, '7 дней'), seg(30, '30 дней'), seg(0, 'всё время'),
    ]),
  ];

  if (reasons.length) {
    nodes.push(el('table', { class: 'stats-table stats-table-wide' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'почему задержано' }), el('th', { text: 'заявок' }),
      ])]),
      el('tbody', {}, reasons.map((r) => el('tr', {}, [
        el('th', { scope: 'row', text: r.note || r.code }),
        el('td', { class: 'mono', text: String(n(r.n)) }),
      ]))),
    ]));
    nodes.push(el('p', {
      class: 'form-note',
      text: 'У одной заявки бывает несколько признаков сомнения, поэтому сумма строк может быть больше числа задержанных.',
    }));
  } else if (held > 0) {
    nodes.push(el('p', { class: 'empty-note', text: 'Задержанные есть, но признаки не записались — сообщите, это сбой счётчика.' }));
  }

  if (days.length) {
    nodes.push(el('table', { class: 'stats-table stats-table-wide' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'день' }), el('th', { text: 'админских' }), el('th', { text: 'авто' }),
        el('th', { text: 'задержано' }), el('th', { text: 'дубли' }), el('th', { text: 'без контакта' }),
      ])]),
      el('tbody', {}, days.slice(0, 40).map((r) => el('tr', {}, [
        el('th', { scope: 'row', text: fmtDate(r.day) }),
        el('td', { class: 'mono', text: String(n(r.adminArrived)) }),
        el('td', { class: 'mono', text: String(n(r.autoPublished)) }),
        el('td', { class: 'mono', text: String(n(r.held)) }),
        el('td', { class: 'mono', text: String(n(r.dupSkipped)) }),
        el('td', { class: 'mono', text: String(n(r.rejectedNoContact)) }),
      ]))),
    ]));
  } else {
    nodes.push(el('p', {
      class: 'empty-note',
      text: 'За этот период счётчики пусты: автоодобрение ещё ничего не решало (или период выбран раньше его включения).',
    }));
  }

  nodes.push(el('p', {
    class: 'form-note',
    text: 'Приход больше суммы исходов, когда заявку решило не автоодобрение, а общее правило: AUTO_APPROVE=1 публикует всё подряд, а просьба с сайта без контакта публикуется скрытой. Точный дубль заявку не создаёт вовсе — строки в базе нет, поэтому он считается отдельным счётчиком.',
  }));

  return el('section', { class: 'admin-card stats-autopub' }, nodes);
}

/* Сколько суток рисует график «по дням»: последняя неделя. Просьба владельца
   30.11.2026 — «на графике сократить до 1 недели визуал и расчёт медианы,
   а таблицу ниже не трогать»: 40 столбцов окна в 90 суток читались как «график
   уходит вдаль», а сравнить последний день с медианой было нельзя. */
const CHART_DAYS = 7;

function flowBox(flow) {
  if (!flow) return null;
  const unit = statsFlowUnit;
  // дни в payload идут «старые → новые», поэтому последняя неделя — хвост ряда
  const daily = Array.isArray(flow.days) ? flow.days : [];
  const rows = unit === 'day' ? daily : (unit === 'week' ? (flow.weeks || []) : (flow.months || []));
  // график «по дням» — только неделя; в неделях и месяцах столбцов и так мало
  const week = daily.slice(-CHART_DAYS);
  const chartRows = unit === 'day' ? week : rows;
  // медиана той же величины, что и высота столбца (везут + нужно передать),
  // и по тем же самым дням, которые нарисованы. Неделя без заявок (0) уровнем
  // не рисуется: линия на нуле ничего не значит
  const medianRaw = medianOf(week.map((r) => (r.offers || 0) + (r.requests || 0)));
  const median = medianRaw != null && medianRaw > 0 ? medianRaw : null;
  // «7 суток», «2 суток», «1 сутки» — без дыр в склонении, если окно короче недели
  const span = `${week.length} ${week.length === 1 ? 'сутки' : plural(week.length, 'сутки', 'суток', 'суток')}`;
  const totals = rows.reduce((a, r) => ({
    arrived: a.arrived + (r.arrived || 0),
    approved: a.approved + (r.approved || 0),
    rejected: a.rejected + (r.rejected || 0),
    offers: a.offers + (r.offers || 0),
    requests: a.requests + (r.requests || 0),
  }), { arrived: 0, approved: 0, rejected: 0, offers: 0, requests: 0 });
  const seg = (value, label) => el('button', {
    class: `btn btn-sm seg-btn${unit === value ? ' btn-ink' : ' btn-line'}`,
    type: 'button',
    text: label,
    onclick: () => { statsFlowUnit = value; renderAdminStats(); },
  });
  // Ряд идёт «старые → новые», поэтому в таблицу берём ХВОСТ (последние 40
  // строк окна) и переворачиваем: новые сверху. Баг 0.4.89: slice(0, 40) брал
  // начало окна — при 90 сутках истории владелец видел 14 сен … 25 окт, хотя
  // на календаре была середина декабря, и таблица выглядела «зависшей».
  const tableRows = rows.slice(-40).reverse();
  const table = el('table', { class: 'stats-table stats-table-wide' }, [
    el('thead', {}, [el('tr', {}, [
      el('th', { text: unit === 'day' ? 'день' : unit === 'week' ? 'неделя' : 'месяц' }),
      el('th', { text: 'пришло' }), el('th', { text: 'одобрено' }), el('th', { text: 'отклонено' }),
    ])]),
    el('tbody', {}, tableRows.map((r) => el('tr', {}, [
      el('th', { scope: 'row', text: flowLabel(r, unit) }),
      el('td', { class: 'mono', text: String(r.arrived ?? 0) }),
      el('td', { class: 'mono', text: String(r.approved ?? 0) }),
      el('td', { class: 'mono', text: String(r.rejected ?? 0) }),
    ]))),
  ]);
  return el('section', { class: 'admin-card stats-flow' }, [
    el('h3', { class: 'match-history-head', text: 'Поток заявок: пришло, одобрено, отклонено' }),
    el('p', {
      class: 'admin-contact',
      text: `Всего за период: пришло ${totals.arrived} (везут ${totals.offers} · передать ${totals.requests}), одобрено ${totals.approved}, отклонено ${totals.rejected}. Считается по дате подачи заявки; историю cron фиксирует снимком по дням.` +
        (unit === 'day'
          ? ` График — последние ${span} окна, таблица ниже — последние ${Math.min(40, rows.length)} ${plural(Math.min(40, rows.length), 'день', 'дня', 'дней')} окна, новые сверху.`
          : ` График — весь период, таблица — последние ${Math.min(40, rows.length)} ${plural(Math.min(40, rows.length), 'строка', 'строки', 'строк')}, новые сверху; сутки в них не дробятся.`),
    }),
    median != null ? el('p', {
      class: 'admin-contact flow-median-note',
      text: unit === 'day'
        ? `Медиана последних ${span} — пунктир на графике: ${fmtMedian(median)} ${plural(Math.round(median), 'заявка', 'заявки', 'заявок')} в день. Столбец выше линии — день объёмнее медианы недели, ниже — меньше.`
        : `Медиана последних 7 дней: ${fmtMedian(median)} ${plural(Math.round(median), 'заявка', 'заявки', 'заявок')} в день (пунктир рисуется только в режиме «по дням»).`,
    }) : null,
    el('p', { class: 'flow-legend' }, [
      el('span', { class: 'flow-leg flow-leg-offer', text: '■ везут' }),
      el('span', { class: 'flow-leg flow-leg-request', text: '■ нужно передать' }),
      median != null ? el('span', { class: 'flow-leg flow-leg-median', text: '┄ медиана недели' }) : null,
    ]),
    el('div', { class: 'admin-card-actions' }, [
      seg('day', 'по дням'), seg('week', 'по неделям'), seg('month', 'по месяцам'),
    ]),
    chartRows.length ? flowChart(chartRows, unit, median) : null,
    rows.length ? table : el('p', { class: 'empty-note', text: 'Данных пока нет — счётчики начнут накапливаться с первым прогоном (кнопка «пересчитать» или ночной cron).' }),
  ].filter(Boolean));
}

/* Значение колонки для сортировки: числа — числами, остальное — текстом. */
function viewedSortValue(l, key) {
  if (key === 'route') return `${l.fromCity} → ${l.toCity}`;
  if (key === 'departure') return l.departureDate || '';
  if (key === 'status') return l.status === 'expired' ? 'архив' : 'на доске';
  return Number(l[key] || 0);
}

const viewedRoute = (l) => `${l.fromCity} → ${l.toCity}`;

function sortViewed(items, key, dir) {
  const mul = dir === 'asc' ? 1 : -1;
  return items.slice().sort((a, b) => {
    // дата «не указана» — всегда в конец: она не больше и не меньше настоящей
    if (key === 'departure' && (!a.departureDate || !b.departureDate)) {
      return a.departureDate ? -1 : b.departureDate ? 1 : 0;
    }
    const va = viewedSortValue(a, key);
    const vb = viewedSortValue(b, key);
    const by = typeof va === 'number' && typeof vb === 'number'
      ? va - vb
      : String(va).localeCompare(String(vb), 'ru');
    // при равенстве порядок устойчивый — по маршруту, иначе строки прыгают
    return by * mul || viewedRoute(a).localeCompare(viewedRoute(b), 'ru');
  });
}

/** Клик по заголовку: та же колонка — перевернуть, другая — начать с
 *  убывания для чисел и с возрастания для текста/дат. */
function setViewedSort(key) {
  const textual = key === 'route' || key === 'departure' || key === 'status';
  statsViewedSort = statsViewedSort.key === key
    ? { key, dir: statsViewedSort.dir === 'desc' ? 'asc' : 'desc' }
    : { key, dir: textual ? 'asc' : 'desc' };
  if (!statsViewedData) return;
  const old = document.querySelector('.stats-viewed');
  const fresh = viewedBox(statsViewedData.topViewed, statsViewedData.viewWindows, statsViewedData.viewWindowsError);
  if (old && fresh) old.replaceWith(fresh);
}

function viewedBox(topViewed, viewWindows, viewWindowsError) {
  const items = Array.isArray(topViewed) ? topViewed : [];
  const w = viewWindows || null;
  if (!items.length && !w) return null;
  const num = (v) => Number(v || 0);
  // «просмотров N, объявлений M» — без склонений, чтобы подписи не врали
  const win = (label, d, day) => `${label}${day ? ` (${fmtDate(day)})` : ''}: просмотров ${num(d && d.views)}, объявлений ${num(d && d.listings)}`;
  const summary = w ? el('p', {
    class: 'admin-contact',
    text: `${win('Сегодня', w.today, w.todayDay)} · ${win('вчера', w.yesterday, w.yesterdayDay)} · ` +
      `за 7 дней (с ${fmtDate(w.sinceDay)}): просмотров ${num(w.week && w.week.views)}, объявлений ${num(w.week && w.week.listings)}.`,
  }) : null;
  // Окна не приехали из-за ошибки сервера — говорим прямо и показываем
  // причину: молчаливый откат на таблицу «за всё время» выглядит как «фичи
  // нет», а не как «сломалось» (так и было в v0.4.80–0.4.81)
  const failed = !w && viewWindowsError ? el('p', {
    class: 'admin-err',
    text: `Просмотры за сутки не посчитались: ${viewWindowsError}. Ниже — только просмотры за всё время.`,
  }) : null;
  // Если окна суток в ответе нет (сервер старше этой сборки), колонки
  // «сегодня / вчера / 7 дней» не рисуем вовсе: нули в них читались бы как
  // «никто не смотрел», а это неправда — их просто никто не посчитал.
  const columns = w
    ? [['route', 'заявка'], ['today', 'сегодня'], ['yesterday', 'вчера'], ['week', '7 дней'],
       ['views', 'всего'], ['departure', 'выезд'], ['status', 'статус']]
    : [['route', 'заявка'], ['views', 'просмотров'], ['departure', 'выезд'], ['status', 'статус']];
  // без окон суток сортировать нечего по-своему — оставляем порядок сервера
  const sortKey = columns.some(([k]) => k === statsViewedSort.key) ? statsViewedSort.key : (w ? 'week' : null);
  const dir = statsViewedSort.dir === 'asc' ? 'asc' : 'desc';
  const shown = sortKey ? sortViewed(items, sortKey, dir) : items;
  const head = columns.map(([key, label]) => {
    const active = key === sortKey;
    const th = el('th', { scope: 'col' }, [
      el('button', {
        class: 'sort-btn',
        type: 'button',
        text: label,
        title: active
          ? `Сортировка по «${label}» — нажмите, чтобы перевернуть`
          : `Сортировать по «${label}»`,
        onclick: () => setViewedSort(key),
      }),
    ]);
    // стрелку рисует CSS по aria-sort: в тексте заголовка мусора нет
    if (active) th.setAttribute('aria-sort', dir === 'asc' ? 'ascending' : 'descending');
    return th;
  });
  const counts = (l) => (w ? [num(l.today), num(l.yesterday), num(l.week), num(l.views)] : [num(l.views)]);
  const table = items.length ? el('table', { class: 'stats-table stats-table-wide' }, [
    el('thead', {}, [el('tr', {}, head)]),
    el('tbody', {}, shown.map((l) => el('tr', {}, [
      el('th', { scope: 'row' }, [el('a', { href: l.path, target: '_blank', rel: 'noopener', text: `${l.fromCity} → ${l.toCity}` })]),
      ...counts(l).map((n) => el('td', { class: 'mono', text: String(n) })),
      el('td', { class: 'mono', text: l.departureDate ? fmtDate(l.departureDate) : '—' }),
      el('td', { text: l.status === 'expired' ? 'архив' : 'на доске' }),
    ]))),
  ]) : el('p', {
    class: 'empty-note',
    text: w
      ? 'За последние 7 дней живых просмотров карточек не было — таблица появится с первым заходом.'
      : 'Живых просмотров карточек пока нет.',
  });
  return el('section', { class: 'admin-card stats-viewed' }, [
    el('h3', { class: 'match-history-head', text: 'Самые просматриваемые' }),
    failed,
    summary,
    table,
    el('p', {
      class: 'form-note',
      text: 'Уникальные люди: без ботов и без ваших собственных заходов, один человек засчитывается один раз в сутки на объявление. Считаются и прямые заходы (поиск, ссылки из Telegram), и клики по доске. Живые и архивные заявки; удалённые и скрытые из подсчёта выпадают.' + (w
        ? ' Клик по заголовку колонки сортирует таблицу, повторный клик переворачивает порядок (сортируются строки этого отчёта — сервер заново не спрашиваем). В отчёте сутки минские (МСК), как в потоке заявок выше; сама отметка хранится по UTC-дню, поэтому заход у границы полночи может попасть в соседние сутки. «Сегодня», «вчера» и «7 дней» — просмотры карточки за эти окна, «всего» — за всё время (метки живут 400 дней). Сверху — те, кого смотрят на этой неделе, даже если за всё время они не в топе.'
        : ''),
    }),
  ]);
}

function usernamesBox(data) {
  const rows = data && Array.isArray(data.rows) ? data.rows : [];
  if (!rows.length) return null;
  const withContact = Number((data && data.withContact) || 0);
  return el('section', { class: 'admin-card stats-usernames' }, [
    el('h3', { class: 'match-history-head', text: 'Чьи юзернеймы чаще всего в заявках' }),
    el('table', { class: 'stats-table stats-table-wide' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'юзернейм' }), el('th', { text: 'заявок' }),
        el('th', { text: 'везёт / ищет' }), el('th', { text: 'доля' }),
        el('th', { text: 'последняя' }),
      ])]),
      el('tbody', {}, rows.map((u) => {
        const uname = String(u.username || '').replace(/^@/, '');
        const share = withContact > 0 ? Math.round((Number(u.total || 0) / withContact) * 100) : 0;
        return el('tr', {}, [
          el('th', { scope: 'row' }, [el('a', {
            href: `https://t.me/${uname}`, target: '_blank', rel: 'noopener',
            text: String(u.username || ''),
          })]),
          el('td', { class: 'mono', text: String(u.total ?? 0) }),
          el('td', { class: 'mono', text: `${u.offers ?? 0} / ${u.requests ?? 0}` }),
          el('td', { class: 'mono', text: `${share}%` }),
          el('td', { class: 'mono', text: u.lastAt ? fmtDate(String(u.lastAt).slice(0, 10)) : '—' }),
        ]);
      })),
    ]),
    el('p', {
      class: 'form-note',
      text: `По всем заявкам с юзернеймом в контакте (живые и архив) — всего ${withContact}. Доля считается от этого числа; регистр не важен (@Ivan и @ivan — один человек).`,
    }),
    scrubBox(),
  ]);
}

/* «Нечеловеческие» контакты: ник чата-источника или аккаунта-релея.
   Очистить во всех заявках — останется настоящий автор, а способ связаться
   никуда не денется: ссылка на исходное сообщение живёт в тексте заявки. */
function scrubBox() {
  const input = el('input', {
    class: 'q', type: 'text', placeholder: '@granica_belarus_chat, @Daniil06496',
    'aria-label': 'Юзернеймы, которые не люди (через запятую)',
  });
  const result = el('p', { class: 'form-note', text: '' });
  const btn = el('button', { class: 'btn btn-line btn-sm', type: 'button', text: 'очистить контакт в заявках' });
  btn.addEventListener('click', async () => {
    // понимаем и голые ники, и вставленные ссылки/markdown: @чат, t.me/чат,
    // [@чат](https://t.me/чат) — из всего вылавливаем юзернеймы
    const found = [...input.value.matchAll(/(?:@|t\.me\/)([a-zA-Z0-9_]{4,32})/g)].map((m) => m[1]);
    const usernames = (found.length > 0 ? found : input.value.split(/[,\s]+/))
      .map((s) => String(s).trim().replace(/^@/, '')).filter(Boolean);
    if (usernames.length === 0) { input.focus(); return; }
    btn.disabled = true;
    result.textContent = 'чищу…';
    try {
      const res = await adminApi('/api/admin/listings/scrub-contacts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ usernames }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error('bad');
      result.textContent = `Очищено заявок: ${data.scrubbed ?? 0}. Нажмите «обновить», чтобы пересчитать отчёт.`;
      input.value = '';
    } catch {
      result.textContent = 'Не получилось — проверьте ключ и связь.';
    } finally {
      btn.disabled = false;
    }
  });
  return el('div', { class: 'scrub-contacts' }, [
    el('p', { class: 'form-note', text: 'Ник чата или релея в контактах — не человек: очистите, и в заявках останется только настоящий автор.' }),
    input, btn, result,
  ]);
}

/* «Что передают»: категории по словам в описаниях — темы для рекламных
   текстов и SEO-страниц. Заявка может попасть в несколько категорий
   (упоминания, не разделы), «прочее» — описания без совпадений. */
function carryBox(data) {
  const cats = data && Array.isArray(data.categories) ? data.categories : [];
  if (!cats.length) return null;
  const total = Number((data && data.total) || 0);
  const pct = (n) => (total > 0 ? Math.round((Number(n || 0) / total) * 100) : 0);
  const rows = cats.slice();
  if (data.other && Number(data.other.total) > 0) rows.push(data.other);
  return el('section', { class: 'admin-card stats-carry' }, [
    el('h3', { class: 'match-history-head', text: 'Что передают' }),
    el('table', { class: 'stats-table stats-table-wide' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'категория' }), el('th', { text: 'заявок' }), el('th', { text: 'доля' }),
        el('th', { text: 'везёт / ищет' }), el('th', { text: 'за 30 дней' }),
      ])]),
      el('tbody', {}, rows.map((c) => el('tr', {}, [
        el('th', { scope: 'row', text: String(c.label || c.key) }),
        el('td', { class: 'mono', text: String(c.total ?? 0) }),
        el('td', { class: 'mono', text: `${pct(c.total)}%` }),
        el('td', { class: 'mono', text: `${c.offers ?? 0} / ${c.requests ?? 0}` }),
        el('td', { class: 'mono', text: String(c.last30 ?? 0) }),
      ]))),
    ]),
    el('p', {
      class: 'form-note',
      text: `Поиск по словам в описаниях (живые и архив, без отклонённых) — всего заявок ${total}. Заявка может попадать в несколько категорий: это упоминания, а не разделы.`,
    }),
  ]);
}

async function renderAdminStats() {
  const listEl = $('#admin-list');
  $('#admin-count').textContent = 'Итоги месяца: сколько объявлений прошло через доску и по чём договаривались.';
  listEl.replaceChildren(el('p', { class: 'empty-note', text: 'считаю…' }));
  let data;
  try {
    const res = await adminApi('/api/admin/stats');
    if (!res.ok) throw new Error('network');
    data = await res.json();
  } catch {
    listEl.replaceChildren(el('p', {
      class: 'empty-note',
      text: 'Не получилось загрузить итоги. Проверьте связь и нажмите «обновить».',
    }));
    return;
  }
  const months = data.months || [];
  // Автоодобрение — отдельным запросом: его сбой не должен оставлять админку
  // без итогов месяца, а период у него свой («сегодня / 7 / 30 / всё время»).
  let autoPub = null;
  try {
    const autoRes = await adminApi(`/api/admin/auto-stats?days=${autoPubDays}`);
    if (autoRes.ok) autoPub = await autoRes.json();
  } catch { /* без блока автоодобрения итоги остаются читаемыми */ }
  const autoBox = autoPubBox(autoPub);
  // поток заявок и просмотры показываем всегда — даже если опубликованных
  // объявлений ещё нет (например, всё отклонили)
  const flow = flowBox(data.flow);
  statsViewedData = { topViewed: data.topViewed, viewWindows: data.viewWindows, viewWindowsError: data.viewWindowsError };
  const viewed = viewedBox(data.topViewed, data.viewWindows, data.viewWindowsError);
  const usernames = usernamesBox(data.topUsernames);
  const carry = carryBox(data.carry);
  if (months.length === 0) {
    listEl.replaceChildren();
    if (autoBox) listEl.append(autoBox);
    if (flow) listEl.append(flow);
    if (viewed) listEl.append(viewed);
    if (usernames) listEl.append(usernames);
    if (carry) listEl.append(carry);
    listEl.append(el('p', {
      class: 'empty-note',
      text: 'Итогов месяцев пока нет: на доске не было опубликованных объявлений. Как только появится первое, пересчитайте итоги здесь или дождитесь ночного cron.',
    }));
    return;
  }
  if (!statsMonth || !months.some((m) => m.month === statsMonth)) statsMonth = months[0].month;
  const stat = months.find((m) => m.month === statsMonth) || months[0];

  listEl.replaceChildren();

  // выбор месяца + пересчёт
  const select = el('select', {
    class: 'stats-month',
    onchange: (e) => { statsMonth = e.target.value; renderAdminStats(); },
  }, months.map((m) => el('option', {
    value: m.month,
    ...(m.month === stat.month ? { selected: true } : {}),
    text: `${fmtPeriodRu(m.month)} — ${m.total} объявл.`,
  })));
  const refreshBtn = el('button', {
    class: 'btn btn-line',
    type: 'button',
    onclick: async () => {
      refreshBtn.disabled = true;
      refreshBtn.textContent = 'пересчитываю…';
      try {
        const res = await adminApi('/api/admin/stats/refresh', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        if (!res.ok) throw new Error('network');
        const fresh = await res.json();
        toast(`Пересчитано месяцев: ${(fresh.saved || []).length || 0}.`);
        await renderAdminStats();
      } catch {
        toast('Пересчитать не получилось. Попробуйте ещё раз.');
        refreshBtn.disabled = false;
        refreshBtn.textContent = 'пересчитать';
      }
    },
  }, 'пересчитать');

  // страница месяца и аналитическая заметка (текст на /itogi/YYYY-MM)
  const pageLink = el('a', {
    class: 'btn btn-line',
    href: stat.path || `/itogi/${stat.month}`,
    target: '_blank',
    rel: 'noopener',
  }, 'страница месяца');
  const summaryBtn = el('button', {
    class: 'btn btn-line',
    type: 'button',
    onclick: async () => {
      summaryBtn.disabled = true;
      summaryBtn.textContent = 'пишу…';
      try {
        const res = await adminApi('/api/admin/stats/summary', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ month: stat.month }),
        });
        if (!res.ok) throw new Error('network');
        const fresh = await res.json();
        toast(fresh.ai ? 'Мнение месяца написал ИИ — страница обновится через минуту.' : 'ИИ недоступен, вставил шаблонное мнение из цифр.');
        await renderAdminStats();
      } catch {
        toast('Не получилось написать мнение. Попробуйте ещё раз.');
        summaryBtn.disabled = false;
        summaryBtn.textContent = 'написать мнение';
      }
    },
  }, 'написать мнение');

  if (autoBox) listEl.append(autoBox);
  if (flow) listEl.append(flow);
  if (viewed) listEl.append(viewed);
  if (usernames) listEl.append(usernames);
  if (carry) listEl.append(carry);

  listEl.append(el('div', { class: 'stats-controls' }, [select, refreshBtn, pageLink, summaryBtn]));

  // аналитическая заметка месяца — то, что видно на его странице
  if (stat.summary) {
    const summary = el('textarea', { class: 'stats-post', rows: '8', readonly: true, spellcheck: 'false' });
    summary.value = stat.summary;
    listEl.append(el('p', { class: 'admin-hint', text: 'Мнение месяца на странице /itogi/' + stat.month + ':' }));
    listEl.append(summary);
  }

  // готовый текст поста
  const post = el('textarea', { class: 'stats-post', rows: '16', readonly: true, spellcheck: 'false' });
  post.value = stat.post || '';
  listEl.append(el('p', { class: 'admin-hint', text: 'Текст для поста в канал — копируйте как есть:' }));
  listEl.append(post);
  listEl.append(el('div', { class: 'cta-row' }, [
    el('button', {
      class: 'btn btn-ink',
      type: 'button',
      onclick: () => copyText(post.value, {
        ok: 'Текст поста скопирован — вставляйте в канал.',
        fail: 'Скопировать не получилось: выделите текст в поле и скопируйте вручную.',
      }),
    }, 'скопировать текст'),
    el('a', { class: 'btn btn-line', href: '/itogi', target: '_blank', rel: 'noopener' }, 'страница итогов'),
  ]));

  // цифры месяца
  const price = stat.prices || [];
  const rows = price.map((p) => el('tr', {}, [
    el('th', { scope: 'row', text: currencyWordRu(p.currency) }),
    el('td', { class: 'mono', text: fmtMoney(p.avg) }),
    el('td', { class: 'mono', text: p.min === p.max ? '—' : `${fmtMoney(p.min)}–${fmtMoney(p.max)}` }),
    el('td', { class: 'mono', text: String(p.count) }),
  ]));
  listEl.append(el('table', { class: 'stats-table' }, [
    el('thead', {}, [el('tr', {}, [
      el('th', { text: 'валюта' }), el('th', { text: 'средняя цена' }),
      el('th', { text: 'от и до' }), el('th', { text: 'объявлений' }),
    ])]),
    el('tbody', {}, rows),
  ]));
  if (price.length === 0) {
    listEl.append(el('p', { class: 'empty-note', text: 'Цену в этом месяце никто не указал.' }));
  }
  listEl.append(el('p', {
    class: 'admin-hint',
    text: `${stat.cities} городов · ${stat.directions} направлений · из чатов ${stat.fromChats}, с сайта ${stat.fromSite} · бесплатно ${stat.free}.`,
  }));
  const tops = stat.topDirections || [];
  if (tops.length) {
    listEl.append(el('p', {
      class: 'admin-hint',
      text: `Топ направлений: ${tops.map((d) => `${d.pair} (${d.count})`).join(', ')}.`,
    }));
  }
  listEl.append(el('p', {
    class: 'admin-hint',
    text: 'Прошлые месяцы сохраняются снимком: удаление старого архива цифры не меняет. Ночной cron пересчитывает текущий месяц сам.',
  }));
}

/** '2026-09' → 'сентябрь 2026' — подпись месяца в админке. */
function fmtPeriodRu(period) {
  const m = /^(\d{4})-(\d{2})$/.exec(period || '');
  if (!m) return period || '';
  const names = ['январь', 'февраль', 'март', 'апрель', 'май', 'июнь',
    'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь'];
  const name = names[Number(m[2]) - 1];
  return name ? `${name} ${m[1]}` : period;
}

function currencyWordRu(code) {
  return {
    EUR: 'евро', PLN: 'злотых', USD: 'долларов', BYN: 'белорусских рублей',
    RUB: 'российских рублей', UAH: 'гривен', GBP: 'фунтов', CZK: 'чешских крон',
    none: 'валюта не указана',
  }[code] || code;
}

function fmtMoney(n) {
  const r = Math.round(Number(n) * 10) / 10;
  return String(r).replace('.', ',');
}

/* ---------- канал: попадание заявок в Telegram ---------- */

async function renderAdminForum() {
  const listEl = $('#admin-list');
  $('#admin-count').textContent = 'Попадание заявок в Telegram-канал: комнаты и «прочее».';
  listEl.replaceChildren(el('p', { class: 'empty-note', text: 'считаю…' }));
  let data;
  try {
    const res = await adminApi(`/api/admin/forum-stats?days=${forumDays}`);
    if (!res.ok) throw new Error('network');
    data = await res.json();
  } catch {
    listEl.replaceChildren(el('p', {
      class: 'empty-note',
      text: 'Не получилось загрузить статистику канала. Проверьте связь и нажмите «обновить».',
    }));
    return;
  }
  const seg = (value, label) => el('button', {
    class: `btn btn-sm seg-btn${forumDays === value ? ' btn-ink' : ' btn-line'}`,
    type: 'button', text: label,
    onclick: () => { forumDays = value; renderAdminForum(); },
  });
  const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)}%` : '—');
  const period = forumDays === 0 ? 'за всё время' : `за ${forumDays} дней`;

  if (!data.configured) {
    listEl.replaceChildren(el('section', { class: 'admin-card' }, [
      el('h3', { class: 'match-history-head', text: 'Форум-канал не настроен' }),
      el('p', {
        class: 'admin-contact',
        text: 'Создайте группу с включёнными «Темами», добавьте бота админом и в нужной теме напишите /здесь <направление> — пара («Варшава → Минск»), регион («Польша ↔ Беларусь») или город («Дубай»); /здесь прочее — комната по умолчанию. После первой публикации здесь будет видно, какой процент заявок доходит до канала.',
      }),
    ]));
    return;
  }

  const segs = el('div', { class: 'admin-card-actions' }, [
    seg(7, '7 дней'), seg(30, '30 дней'), seg(0, 'всё время'),
    // после перенастройки комнат (/здесь) старые счётчики не про новые
    // комнаты — обнуляем по явному нажатию, с подтверждением
    el('button', {
      class: 'btn btn-sm btn-line', type: 'button', text: 'сбросить счётчики',
      title: 'Комнаты перенастроили командой /здесь — старая статистика не соответствует новым комнатам',
      onclick: async () => {
        if (!confirm('Сбросить статистику канала? Актуально после перенастройки комнат (/здесь): счётчики комнат и «прочего» обнулятся и накопятся заново. Заявки и доска не затрагиваются.')) return;
        try {
          const r = await adminApi('/api/admin/forum-stats/reset', { method: 'POST' });
          if (!r.ok) throw new Error();
          toast('Счётчики канала сброшены — копим заново.');
          await renderAdminForum();
        } catch {
          toast('Не получилось сбросить. Попробуйте ещё раз.');
        }
      },
    }),
  ]);
  const summary = el('p', {
    class: 'admin-contact',
    text: `Заявок ${period}: ${data.arrived} · опубликовано ${data.published} · ушло в канал ${data.posted}` +
      ` (${pct(data.posted, data.published)} от опубликованных, ${pct(data.posted, data.arrived)} от всех заявок).` +
      ` В тематические комнаты ${data.inRooms} (${pct(data.inRooms, data.posted)}), в «прочее» ${data.inFallback} (${pct(data.inFallback, data.posted)}).`,
  });

  if (!data.posted) {
    listEl.replaceChildren(segs, summary, el('p', {
      class: 'empty-note',
      text: 'Публикаций в канал пока не было: одобрите заявку — она уйдёт в комнату своего направления и появится здесь.',
    }));
    return;
  }

  const roomsTable = el('table', { class: 'stats-table stats-table-wide' }, [
    el('thead', {}, [el('tr', {}, [
      el('th', { text: 'комната' }), el('th', { text: 'вид' }),
      el('th', { text: 'тема' }), el('th', { text: 'публикаций' }), el('th', { text: 'доля' }),
    ])]),
    el('tbody', {}, (data.rooms || []).map((r) => el('tr', {}, [
      el('th', { scope: 'row', text: r.label }),
      el('td', { text: r.kind }),
      el('td', { class: 'mono', text: String(r.thread) }),
      el('td', { class: 'mono', text: String(r.posts) }),
      el('td', { class: 'mono', text: pct(r.posts, data.posted) }),
    ]))),
  ]);

  const fallbackBlock = data.inFallback > 0 ? el('section', { class: 'admin-card' }, [
    el('h3', { class: 'match-history-head', text: 'Что не попало в свои комнаты' }),
    el('table', { class: 'stats-table stats-table-wide' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'направление (в «прочем»)' }), el('th', { text: 'публикаций' }),
      ])]),
      el('tbody', {}, (data.fallbackTop || []).map((t) => el('tr', {}, [
        el('th', { scope: 'row', text: `${t.from} → ${t.to}` }),
        el('td', { class: 'mono', text: String(t.posts) }),
      ]))),
    ]),
    el('p', {
      class: 'form-note',
      text: 'Верхние строки — кандидаты на новые комнаты: создайте тему и напишите в ней /здесь <направление>. Если в одной комнате топ-направление забирает большую часть публикаций — дробите её отдельной парой.',
    }),
  ]) : null;

  const parts = [
    segs,
    summary,
    el('section', { class: 'admin-card' }, [
      el('h3', { class: 'match-history-head', text: 'Комнаты' }),
      roomsTable,
    ]),
    fallbackBlock,
  ].filter(Boolean);
  listEl.replaceChildren(...parts);
}

function switchAdminTab(tab, syncGoogle = false) {
  adminTab = tab;
  // оба фильтра доски — только внутри доски
  if (tab !== 'board') { adminBoardOdd = false; adminBoardStale = false; }
  $('#admin-tab-pending').classList.toggle('on', tab === 'pending');
  $('#admin-tab-board').classList.toggle('on', tab === 'board');
  $('#admin-tab-chats').classList.toggle('on', tab === 'chats');
  $('#admin-tab-match').classList.toggle('on', tab === 'match');
  $('#admin-tab-dupes').classList.toggle('on', tab === 'dupes');
  $('#admin-tab-rejected').classList.toggle('on', tab === 'rejected');
  $('#admin-tab-stats').classList.toggle('on', tab === 'stats');
  $('#admin-tab-audience').classList.toggle('on', tab === 'audience');
  $('#admin-tab-forum').classList.toggle('on', tab === 'forum');
  $('#admin-tab-seo').classList.toggle('on', tab === 'seo');
  $('#admin-tab-settings').classList.toggle('on', tab === 'settings');
  if (syncGoogle) {
    $('#admin-login').hidden = true;
    $('#admin-panel').hidden = false;
    $('#admin-list').replaceChildren(el('p',{text:'Загружаю статистику Search Console…'}));
    void adminSeoCheck('/api/admin/seo/growth');
  } else loadAdmin();
}

/* ---------- SEO: позиции и присутствие в корпусах ИИ ---------- */

let seoBusy = false; // проверка идёт — кнопки не дёргаем повторно

/** Позиция с динамикой: № 7 (+2 к прошлой проверке) / — / новое. */
function serpPositionCell(last, prev) {
  if (!last || last.position == null) {
    return last && last.top && last.top.length
      ? el('span', { class: 'mono', text: `— (топ: ${last.top.slice(0, 3).join(', ')})` })
      : el('span', { class: 'mono', text: '—' });
  }
  const parts = [el('b', { text: `№ ${last.position}` })];
  if (prev && prev.position != null) {
    const d = prev.position - last.position; // позиции растут вверх: 5 -> 3 = +2
    if (d > 0) parts.push(` ▲${d}`);
    else if (d < 0) parts.push(` ▼${-d}`);
  } else if (prev) {
    parts.push(' · новое');
  }
  return el('span', { class: 'mono' }, parts);
}

let googleReturn = '';
const gscMessages = {
  tokenNetwork: 'Сервер не получил ответ от Google при обмене кода входа. Повторите подключение позже.',
  sitesNetwork: 'Вход подтверждён, но получить список сайтов Search Console не удалось. Повторите подключение позже.',
  encryption: 'Вход подтверждён, но сервер не смог зашифровать токен Google.',
  storage: 'Вход подтверждён, но не удалось записать подключение в базу D1.',
  cookie: 'Браузер не вернул cookie входа. Откройте pop-utka.app в обычном браузере, разрешите cookie сайта и повторите вход в той же вкладке.',
  client: 'Google отклонил данные клиента. Проверьте, что GSC_CLIENT_ID и новый GSC_CLIENT_SECRET относятся к одному веб-клиенту.',
  grant: 'Google отклонил код входа. Начните заново и проверьте адрес возврата https://pop-utka.app/api/admin/google/callback.',
  disabled: 'В проекте OAuth-клиента выключен Google Search Console API. Включите его в Google Cloud, подождите несколько минут и повторите вход.',
  scope: 'Google не предоставил разрешение на чтение Search Console. Повторите вход с разрешением на просмотр статистики.',
  unverified: 'Ресурс найден, но аккаунт не имеет подтверждённого доступа. Проверьте права в Search Console.',
  connected: 'Google подключён. Загружаю статистику…',
  choose: 'Выберите ресурс для синхронизации.',
  expired: 'Ссылка устарела. Начните подключение заново в этом браузере.',
  cancelled: 'Вход отменён. Настройки не изменились.',
  exchange: 'Не удалось обменять код. Проверьте секрет и адрес возврата в Google Cloud.',
  refresh: 'Google не выдал токен обновления. Повторите вход с подтверждением доступа.',
  api: 'Проверьте, включён ли Google Search Console API в проекте.',
  missing: 'Аккаунт не имеет доступа к pop-utka.app в Search Console. Выберите другой аккаунт.',
  failed: 'Не удалось завершить подключение. Повторите попытку.',
};

async function googleAction(action, property) {
  if (action === 'disconnect' && !confirm('Отключить Google и отозвать доступ приложения? Сохранённые сводки останутся.')) return;
  try {
    const response = await adminApi('/api/admin/google/'+action, {
      method:'POST', headers:{'Content-Type':'application/json'},body:JSON.stringify({property}),
    });
    const data = await response.json();
    if (!response.ok) return toast(data.error || 'Проверьте ключ администратора.');
    if (action === 'connect') {
      sessionStorage.setItem('gsc:connecting','yes');
      location.assign(data.url);
      return;
    }
    googleReturn = '';
    if (action === 'select') return adminSeoCheck('/api/admin/seo/growth');
    toast(data.revoked ? 'Google отключён.' : 'Синхронизация остановлена. Проверьте доступ приложения в аккаунте Google.');
    await renderAdminSeo();
  } catch { toast('Ошибка связи с сервером. Попробуйте ещё раз.'); }
}

function googleCard(g) {
  const connected = g.sites.length || g.legacy;
  const card = el('section',{class:'admin-card'},[
    el('h3',{text:'Google Search Console'}),
    el('p',{text:!g.configured ? 'В Cloudflare нужны GSC_CLIENT_ID и GSC_CLIENT_SECRET.' :
      g.property ? 'Ресурс: '+g.property : connected ? 'Выберите ресурс Попутки' : 'Google не подключён. Запросим доступ только для чтения.'}),
  ]);
  if (g.pending && !googleReturn) card.append(el('p',{role:'status',text:'Ожидаем возврата из Google. Если окно закрылось, повторите вход в этой вкладке.'}));
  const result = googleReturn || (!g.pending && g.attempt?.result);
  if (result && Object.hasOwn(gscMessages,result) && result !== 'connected' && result !== 'choose') {
    card.append(el('p',{role:'alert',class:'admin-err',text:gscMessages[result]}));
  }
  if (g.property && g.last?.property !== g.property) card.append(el('p',{role:'status',text:'Ресурс выбран. Если первая сводка ещё не появилась, нажмите «Обновить сводку».'}));
  if (g.last && g.last.property === g.property) card.append(el('p',{text:'Последняя успешная синхронизация: '+new Date(g.last.at).toLocaleString('ru-RU')}));
  if (g.configured) {
    for (const site of g.sites) {
      if (site !== g.property) card.append(el('button',{class:'btn btn-line',text:'Выбрать '+site,onclick:()=>googleAction('select',site)}));
    }
    card.append(el('button',{class:'btn btn-ink',text:connected?'Подключить заново':'Подключить Google Search Console',onclick:()=>googleAction('connect')}));
  }
  if (connected) card.append(el('button',{class:'btn btn-line',text:'Отключить Google',onclick:()=>googleAction('disconnect')}));
  return card;
}


async function renderAdminSeo() {
  const listEl = $('#admin-list');
  $('#admin-count').textContent = 'SEO-видимость · поиск, индексация и веб-архивы';
  if (seoBusy) return;
  listEl.replaceChildren(el('p', { class: 'empty-note', text: 'загружаю…' }));
  let data;
  let status = 0;
  let reason = '';
  const key = adminKey();
  const stale = () => adminTab !== 'seo' || key !== adminKey();
  try {
    const res = await adminApi('/api/admin/seo');
    status = res.status;
    if (res.ok) {
      const parsed = await res.json();
      if (!parsed?.serp || !parsed?.ai) throw new Error('schema');
      data = parsed;
    } else reason = 'Сводка SEO недоступна (HTTP ' + status + ').';
  } catch {
    reason = status ? 'Сервер вернул некорректную сводку SEO.' : 'Нет ответа от сервера SEO. Проверьте соединение и блокировщик запросов.';
  }
  if (stale()) return;
  if (status === 401) {
    localStorage.removeItem(ADMIN_KEY_STORAGE);
    $('#admin-login').hidden = false;
    $('#admin-panel').hidden = true;
    $('#admin-key').value = '';
    $('#admin-err').textContent = 'Ключ администратора не принят (401). Войдите ещё раз.';
    $('#admin-err').hidden = false;
    return;
  }
  let google = data?.google;
  if (!google) {
    try {
      const response = await adminApi('/api/admin/google/status');
      if (response.ok) google = await response.json();
    } catch { /* покажем отдельное сообщение о настройках */ }
  }
  if (stale()) return;
  listEl.replaceChildren();
  if (google) listEl.append(googleCard(google));
  else listEl.append(el('p',{text:'Не удалось получить состояние подключения Google.'}));
  if (!data) {
    listEl.append(el('p',{class:'empty-note',text:reason+' Нажмите «обновить», чтобы повторить.'}));
    return;
  }
  if (data.warnings?.length) {
    listEl.append(el('p',{class:'empty-note',text:'Временно недоступны разделы: '+data.warnings.join(', ')+'.'}));
  }
  const snapshots = data.growth || [];
  if(data.traffic || data.checks || data.missing) listEl.append(seoDiagnostics(data));
  if (data.yandexConfigured !== undefined) listEl.append(yandexCard(data,snapshots[0]?.yandex));
  const card = el('section', { class:'admin-card' }, [
    el('h3', { text:'Поиск и изменения сайта' }),
    el('p', {class:'empty-note',text:'Ежедневно, с задержкой данных в 4 дня. История за 90 запусков. Изменения трафика сами по себе не доказывают эффект обновления.'}),
    el('button', {class:'btn btn-line', text:'Обновить сводку', onclick:()=>adminSeoCheck('/api/admin/seo/growth')}),
  ]);
  if (snapshots[0]?.analytics) card.append(googleTrends(snapshots[0].analytics));
  if (!snapshots.length) card.append(el('p',{text:'Пока нет сводок. Запустите первую проверку.'}));
  for (const [i,s] of snapshots.entries()) {
    const row = el('details',{},[
      el('summary',{text:s.day}),
      ...s.report.split('\n').map(text=>el('p',{text})),
      el('p',{text:'На главной: '+s.top.join(', ')}),
      el('p',{text:'Без прямых заявок: '+(s.empty.join(', ') || 'нет')}),
      el('p',{text:'Проверить совпадения: '+(s.duplicates.join(', ') || 'нет')}),
    ]);
    row.open = i === 0;
    card.append(row);
  }
  listEl.append(card);

  /* --- позиции (SerpApi) --- */
  const serpRows = (data.serp && data.serp.queries) || [];
  const found = serpRows.filter((q) => q.last && q.last.position != null).length;
  const posCard = el('section', { class: 'admin-card' }, [
    el('h3', { text: 'Позиции в поиске' }),
    el('p', { class: 'empty-note' }, [
      `${serpRows.length} запросов · в топ-20: ${found}`,
      data.serp.lastCheckAt ? ` · последняя проверка: ${ago(data.serp.lastCheckAt)}` : ' · ещё не проверяли',
      ' · движки: Google (Беларусь, ru) и Яндекс (Минск)',
    ]),
    el('button', {
      class: 'btn btn-ink btn-sm',
      type: 'button',
      text: data.serp.keyMissing ? 'проверить позиции (нужен ключ)' : 'проверить позиции',
      onclick: () => adminSeoCheck('/api/admin/seo/serp-check'),
    }),
  ]);
  if (!data.serp.keyMissing) listEl.append(posCard);

  if (!data.serp.keyMissing && serpRows.length > 0) {
    posCard.append(el('table', { class: 'stats-table stats-table-wide' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'запрос' }),
        el('th', { text: 'движок' }),
        el('th', { text: 'позиция' }),
      ])]),
      el('tbody', {}, serpRows.map((q) => el('tr', {}, [
        el('td', { text: q.query }),
        el('td', { text: q.engine === 'yandex' ? 'Яндекс' : 'Google' }),
        el('td', {}, [serpPositionCell(q.last, q.prev)]),
      ]))),
    ]));
  }

  /* --- присутствие в корпусах ИИ --- */
  const runs = (data.ai && data.ai.runs) || [];
  const ccRuns = runs.filter((r,i) => r.kind === 'commoncrawl' && runs.findIndex(x=>x.label===r.label)===i);
  const wayback = runs.find((r) => r.kind === 'wayback');
  const aiCard = el('section', { class: 'admin-card' }, [
    el('h3', { text: 'Common Crawl и Wayback Machine' }),
    el('p', { class: 'empty-note', text: 'Проверяем до 500 записей на коллекцию. Если каталог Wayback недоступен, отдельно проверяем главную. Наличие страниц в архиве не подтверждает их использование для обучения ИИ.' }),
    el('button', {
      class: 'btn btn-line btn-sm',
      type: 'button',
      text: 'проверить сейчас',
      onclick: () => adminSeoCheck('/api/admin/seo/ai-check'),
    }),
  ]);
  listEl.append(aiCard);

  if (data.ai?.warning) aiCard.append(el('p',{text:data.ai.warning}));
  if (runs.length === 0 && !data.ai?.warning) {
    aiCard.append(el('p', { class: 'empty-note', text: 'Проверок ещё не было — нажмите «проверить сейчас». Cron тоже меряет сам раз в неделю.' }));
    return;
  }

  // коллекции CC: свежая сверху, по одной строке на коллекцию
  for (const r of ccRuns.slice(0, 4)) {
    const urls = Array.isArray(r.urls) ? r.urls : [];
    aiCard.append(el('p', { class: 'empty-note' }, [
      el('b', { text: `${r.label}: ${r.pages} стр.` }),
      ` · проверено ${ago(r.checkedAt)}`,
    ]));
    if (urls.length > 0) {
      aiCard.append(el('details', { class: 'qa' }, [
        el('summary', { text: 'какие страницы в крауле' }),
        el('ul', { class: 'plain-list' }, urls.map((u) => el('li', { text: u }))),
      ]));
    }
  }
  if (wayback) {
    aiCard.append(el('p', { class: 'empty-note' }, [
      el('b', { text: `Wayback: ${wayback.pages} стр.` }),
      ` · проверено ${ago(wayback.checkedAt)}`,
    ]));
  }
}

/** Кнопка «проверить»: ждём ответ (SerpApi может думать около минуты). */
function seoDiagnostics(data) {
  const box=el('section',{class:'admin-card'},[el('h3',{text:'Статьи, индексация и ошибки 404'})]);
  function table(labels,rows) {
    return el('div',{style:'overflow:auto'},[el('table',{class:'stats-table'},[
      el('thead',{},[el('tr',{},labels.map(text=>el('th',{text})))]),
      el('tbody',{},rows.map(row=>el('tr',{},row.map(v=>el('td',{},[String(v)]))))),
    ])]);
  }
  if(data.traffic) box.append(el('h4',{text:'Статьи · 28 дней'}),
    el('p',{class:'empty-note',text:'Засчитываем просмотры с подтверждением браузера с момента обновления. Посетители суммируются по дням, сутки по UTC.'}),
    table(['Материал','Просмотры','Посетители'],data.traffic.map(r=>[r.title,r.views,r.visitors])));
  const entries=Object.entries(data.checks||{}).sort((a,b)=>b[1].day.localeCompare(a[1].day));
  const select=el('select',{'aria-label':'Фильтр по индексу'},['Все адреса','Статьи','Без подтверждения','Ошибки API'].map(text=>el('option',{text})));
  const search=el('input',{type:'search',placeholder:'Часть адреса','aria-label':'Поиск адреса'});
  const output=el('div');
  function draw() {
    const rows=entries.filter(([path,r])=>path.includes(search.value.trim().toLowerCase()) &&
      [true,path.startsWith('/blog/'),r.verdict!=='PASS',!!r.error][select.selectedIndex]);
    output.replaceChildren(el('p',{text:'Адресов в выборке · '+rows.length}));
    let cursor=0;
    const more=el('button',{class:'btn btn-line',text:'Ещё адреса',onclick:next});
    function next(){
      more.remove();
      for (const [path,r] of rows.slice(cursor,cursor+25)) output.append(el('details',{class:'qa'},[
        el('summary',{text:path+' · '+r.state}),
        el('p',{text:'Проверка '+r.day+' · последний обход Google '+(r.crawl?new Date(r.crawl).toLocaleString('ru-RU'):'—')}),
        r.details?el('p',{text:r.details}):null,
        r.error?el('p',{text:'Сбой '+(r.attempt||r.day)+' · '+r.error}):null,
        el('p',{},[el('a',{href:'https://pop-utka.app'+path,text:'Открыть страницу',target:'_blank',rel:'noopener'})]),
      ]));
      cursor+=25;
      if(cursor<rows.length) output.append(more);
    }
    next();
  }
  select.onchange=draw;
  search.oninput=draw;
  box.append(el('h4',{text:'Индекс Google'}),el('p',{class:'empty-note',text:'До 24 адресов за ночь. Повтор статей через 3 дня, после индексации через 7. Прочерк означает, что дата обхода неизвестна.'}),select,search,output);
  draw();
  if(data.missing) box.append(el('h4',{text:'404 · 7 дней'}),el('p',{class:'empty-note',text:'До 30 групп по числу запросов к Worker. Роботы определены по User-Agent, внутренние переходы — по Referer. API и админка исключены.'}),
    data.missing.length?table(['Адрес','Всего','Роботы','С сайта'],data.missing.map(r=>[r.path,r.hits,r.bots,r.internal])):el('p',{text:'Пока нет записей.'}));
  return box;
}

function yandexCard(data,saved) {
  const box=el('section',{class:'admin-card'},[el('h3',{text:'Яндекс Вебмастер'})]);
  if (!data.yandexConfigured) {
    box.append(el('p',{text:'Сайт не видит YANDEX_WEBMASTER_TOKEN. Проверьте секрет в Production и опубликуйте изменения в Cloudflare Workers.'}));
    return box;
  }
  const output=el('div');
  const button=el('button',{class:'btn btn-line',text:'Проверить Яндекс',onclick:refresh});
  box.append(output,button);
  function show(check) {
    const {result:r,period,checkedAt}=check;
    output.replaceChildren(el('p',{class:'empty-note',text:'Проверка '+new Date(checkedAt).toLocaleString('ru-RU')}));
    if (typeof r==='string') {
      output.append(el('p',{text:r}));
      return;
    }
    const m=r.current;
    output.append(el('p',{text:'Подключён · '+period.startDate+' — '+period.endDate}),
      el('p',{text:'Показы '+m.impressions+' · клики '+m.clicks+' · CTR '+(m.impressions?(100*m.clicks/m.impressions).toFixed(1)+'%':'—')+' · средняя позиция '+(m.position?m.position.toFixed(1):'—')}));
    if (r.terms?.length) output.append(queryTable(r.terms));
    else output.append(el('p',{text:r.termsError?'Список запросов недоступен. '+r.termsError:'За период нет поисковых фраз.'}));
  }
  async function refresh() {
    button.disabled=true;
    output.replaceChildren(el('p',{text:'Токен задан. Запрашиваю статистику Яндекса…'}));
    try {
      const res=await adminApi('/api/admin/seo/yandex',{method:'POST'});
      const check=await res.json();
      if (res.ok) show(check);
      else output.replaceChildren(el('p',{text:check.error || 'Проверка недоступна.'}));
    } catch { output.replaceChildren(el('p',{text:'Не удалось получить ответ сайта. Повторите проверку.'})); }
    finally {button.disabled=false;}
  }
  const latest=data.yandexCheck || saved;
  if (latest?.checkedAt) show(latest);
  else void refresh();
  return box;
}

function queryTable(terms) {
  return el('div',{style:'overflow:auto'},[el('table',{class:'stats-table'},[
      el('thead',{},[el('tr',{},['Запрос','Показы','Клики','CTR','Ср. позиция'].map(text=>el('th',{text})))]),
      el('tbody',{},terms.map(r=>el('tr',{},[r.keys[0],r.impressions,r.clicks,r.impressions?(100*r.clicks/r.impressions).toFixed(1)+'%':'—',r.position?r.position.toFixed(1):'—'].map(text=>el('td',{text}))))),
    ])]);
}

function googleTrends(stats) {
  const box = el('section',{class:'admin-card'},[el('h3',{text:'Google · динамика поиска'})]);
  if (stats.daily?.length) {
    const days = new Map(stats.daily.map(r=>[r.keys[0],r]));
    const plot = el('div');
    function show(n) {
      const dates = Array.from({length:n},(_,i)=>new Date(Date.parse(stats.end)-(n-1-i)*86400000).toISOString().slice(0,10));
      plot.replaceChildren(el('p',{text:dates[0]+' — '+stats.end+' · серым отмечены дни без данных'}));
      for (const [field,label] of [['impressions','Показы'],['clicks','Клики']]) {
        const values = dates.map(date=>days.get(date)?.[field]);
        const max = Math.max(1,...values.map(x=>x||0));
        const bars = el('div',{style:'display:flex;height:70px;gap:1px;align-items:end'});
        values.forEach((v,i)=>{
          const title = dates[i]+' · '+(v ?? 'нет данных');
          bars.append(el('span',{title,'aria-label':title,style:'flex:1;background:currentColor;opacity:'+(v==null?'.15':'.85')+';height:'+(v==null?100:Math.max(2,100*v/max))+'%'}));
        });
        plot.append(el('p',{text:label+' · '+values.reduce((a,b)=>a+(b||0),0)}),bars);
      }
    }
    for (const n of [7,28,90]) box.append(el('button',{class:'btn btn-line btn-sm',text:n+' дней',onclick:()=>show(n)}));
    box.append(plot);
    show(28);
  } else box.append(el('p',{text:'Нет дневной статистики.'}));
  box.append(el('h3',{text:'Запросы Google · 28 дней'}));
  if (stats.terms?.length) {
    box.append(queryTable(stats.terms));
  } else box.append(el('p',{text:stats.terms?'Google не раскрыл запросы за период.':'Запросы временно недоступны.'}));
  if (stats.articles?.length) {
    box.append(el('h3',{text:'Полезное · Google по статьям'}),el('p',{class:'empty-note',text:'Периоды заканчиваются '+stats.end+'. Отсутствие строки в выгрузке не означает ноль показов.'}));
    for (const article of stats.articles) box.append(el('details',{class:'qa'},[
      el('summary',{text:article.title}),el('p',{text:article.index || 'Проверка индекса в очереди'}),
      ...article.windows.map(text=>el('p',{text})),el('p',{},[el('a',{href:article.path,text:'Открыть статью'})]),
    ]));
  }
  box.append(el('h3',{text:'Какие заголовки проверить'}));
  for (const r of stats.suggestions || []) {
    box.append(el('p',{},[el('a',{href:r.keys[1],text:String(r.keys[1]).replace(/^https?:\/\/[^/]+/,'')}),
      ' · '+r.impressions+' показов, '+r.clicks+' кликов, позиция '+r.position.toFixed(1)+'. Проверьте, отражает ли заголовок запрос «'+r.keys[0]+'».']));
  }
  // Порог показов считается от объёма данных окна, поэтому объяснение приходит
  // с сервера: вписанное здесь «минимум 10 показов» при нашем трафике было
  // недостижимо и выглядело как «всё хорошо», хотя зацепок просто не было.
  if (!stats.suggestions?.length) box.append(el('p',{text:stats.suggestions
    ? (stats.suggestionsNote || 'Нет страниц маршрутов с позицией 8–30 и CTR ниже 5% при текущем пороге показов.')
    : 'Данные о маршрутах временно недоступны.'}));
  return box;
}

async function adminSeoCheck(path) {
  if (seoBusy) return;
  seoBusy = true;
  toast('Проверяю… позиции и краулы бывают небыстрыми, до минуты.');
  try {
    const res = await adminApi(path, { method: 'POST' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(data.error || 'Не получилось проверить.');
    } else {
      const s = data.summary;
      toast(s?.growth ? (s.googleError || `Проверено направлений: ${s.checked}.`) : s && s.cc
        ? (s.warnings?.length ? 'Проверка завершена с предупреждениями. Подробности в разделе архивов.' : `Готово: Common Crawl ${s.cc.map(x=>x.pages).join('/')} стр., Wayback ${s.wayback?.pages} стр.`)
        : `Готово: проверено ${s.checked}, в топ-20 — ${s.found}.`);
    }
  } catch {
    toast('Не получилось проверить. Попробуйте ещё раз.');
  } finally {
    seoBusy = false;
    if (adminTab === 'seo') await renderAdminSeo();
  }
}

/* ---------- аудитория: действия людей и подписки на направления ---------- */

/* Рабочие цифры вовлечения: что люди делают с заявкой — копируют ссылку, жмут
   «поделиться», подписываются на направление и приходят по еженедельному
   дайджесту. До 0.4.89 они печатались в /mediakit, владелец перенёс их в
   админку: медиакит остаётся витриной для рекламодателя. Числа отдаёт
   /api/admin/engagement (src/index.ts → gatherActionStats, gatherWatchStats);
   «люди» в них те же, что в медиаките: маячок исполнен, проверка сигналами
   пройдена, без роботов, визитов владельца и браузерных автоматов. */
let adminAudienceDays = 7;

function audiencePeriod(days) {
  const d = Number(days);
  return d === 1 ? '24 часа' : `${d} ${plural(d, 'день', 'дня', 'дней')}`;
}

/** Таблица вкладки: строки [показатель, раз, человек]; null в числе — «—». */
function audienceTable(head, rows) {
  return el('table', { class: 'stats-table stats-table-wide' }, [
    el('thead', {}, [el('tr', {}, head.map((h) => el('th', { text: h })))]),
    el('tbody', {}, rows.map((r) => el('tr', {}, [
      el('th', { scope: 'row', text: r[0] }),
      el('td', { class: 'mono', text: r[1] == null ? '—' : String(r[1]) }),
      ...(head.length > 2 ? [el('td', { class: 'mono', text: r[2] == null ? '—' : String(r[2]) })] : []),
    ]))),
  ]);
}

/** Действия на карточке: копирование ссылки, «поделиться», уход в бота. */
function audienceActionsBox(a, days) {
  if (!a) return null;
  const ev = (o) => Number((o && o.events) || 0);
  const pp = (o) => Number((o && o.people) || 0);
  const copyRest = Math.max(0, ev(a.copy) - ev(a.copyOk));
  const shareSystem = ev(a.shareSystem);
  const shareCopy = ev(a.shareCopy);
  const shareRest = Math.max(0, ev(a.share) - shareSystem - shareCopy);
  const nodes = [
    el('h3', { class: 'match-history-head', text: 'Действия людей на карточках' }),
    el('p', {
      class: 'admin-contact',
      text: `За ${audiencePeriod(days)}: ссылку скопировали ${ev(a.copy)} ${plural(ev(a.copy), 'раз', 'раза', 'раз')} (${pp(a.copy)} ${plural(pp(a.copy), 'человек', 'человека', 'человек')}), `
        + `«поделиться» нажали ${ev(a.share)} ${plural(ev(a.share), 'раз', 'раза', 'раз')} (${pp(a.share)} ${plural(pp(a.share), 'человек', 'человека', 'человек')}).`,
    }),
    audienceTable(['действие', 'раз', 'человек'], [
      ['Скопировали ссылку', ev(a.copy), pp(a.copy)],
      ['— ссылка ушла в буфер обмена', ev(a.copyOk), pp(a.copyOk)],
      ['— копировали из окна (буфер не дали)', copyRest, null],
      ['Нажали «поделиться»', ev(a.share), pp(a.share)],
      ['— сработал системный шеринг', shareSystem, pp(a.shareSystem)],
      ['— текст объявления ушёл в буфер', shareCopy, pp(a.shareCopy)],
      ['— копировали текст из окна', shareRest, null],
      ['Нажали «подписаться на направление»', ev(a.watchStart), pp(a.watchStart)],
      ['Пришли по дайджесту подписки', ev(a.watchArrivals), pp(a.watchArrivals)],
      ['— из них на карточку заявки', ev(a.watchClicks), pp(a.watchClicks)],
    ]),
    el('p', {
      class: 'form-note',
      text: 'Нажатие «поделиться» не равно отправке в чат: системный диалог можно отменить, а браузер и Telegram о факте пересылки не сообщают — поэтому виден исход нажатия (шеринг, буфер, окно), а не «сколько раз отправили». Кнопка «поделиться» показывается только на телефоне, так что её нажатия почти все мобильные. Клик по «подписаться на направление» — уход в бота, а не подписка: подписка появляется, когда человек дошёл до бота и задал направление. Считаются только люди: без роботов, ваших визитов (кука «не считать мои визиты» в /mediakit) и браузерных автоматов, одно действие человека на одну заявку в сутки — один раз. Сырые данные действий хранятся 400 дней.',
    }),
  ];
  return el('section', { class: 'admin-card' }, nodes);
}

/** Подписки на направления (/watch) и доставка еженедельного дайджеста. */
function audienceWatchBox(w, a, days) {
  if (!w) return null;
  const head = [
    el('h3', { class: 'match-history-head', text: 'Подписки на направления (/watch)' }),
  ];
  if (Number(w.watchers || 0) === 0 && Number(w.adminWatchers || 0) === 0) {
    head.push(el('p', {
      class: 'empty-note',
      text: 'Подписок пока нет: команда /watch Варшава Минск работает в личном диалоге с ботом, дайджест новых заявок направления уходит по понедельникам. Цифры появятся после первой подписки.',
    }));
    return el('section', { class: 'admin-card' }, head);
  }
  head.push(el('p', {
    class: 'admin-contact',
    text: `Подписчиков (чатов, без админов): ${Number(w.watchers || 0)}, направлений: ${Number(w.routes || 0)}. `
      + `За ${audiencePeriod(days)} доставлено ${Number(w.digestsSent || 0)} ${plural(Number(w.digestsSent || 0), 'дайджест', 'дайджеста', 'дайджестов')}.`,
  }));
  head.push(audienceTable(['показатель', 'число'], [
    ['Подписчиков (чатов, без админов)', Number(w.watchers || 0)],
    ['Направлений под наблюдением', Number(w.routes || 0)],
    ['Новых подписок за 7 дней', Number(w.newRoutes7 || 0)],
    ['Дайджестов доставлено за период', Number(w.digestsSent || 0)],
    ['— получателей', Number(w.digestChats || 0)],
    ['— направлений в них', Number(w.digestRoutes || 0)],
    ['— заявок в них', Number(w.digestItems || 0)],
    ['Пришли по дайджесту: человек', a ? Number((a.watchArrivals && a.watchArrivals.people) || 0) : null],
    ['— переходов', a ? Number((a.watchArrivals && a.watchArrivals.events) || 0) : null],
    ['— из них на карточку заявки', a ? Number((a.watchClicks && a.watchClicks.events) || 0) : null],
    ['Чатов потеряно (заблокировали бота)', Number(w.dropped || 0)],
    ['Админских подписок (в цифры не входят)', Number(w.adminWatchers || 0)],
  ]));
  const top = Array.isArray(w.top) ? w.top : [];
  if (top.length > 0) {
    head.push(audienceTable(['направление', 'подписчиков'], top.map((r) => [
      `${r.from || '?'} → ${r.to || '?'}`, Number(r.watchers || 0),
    ])));
  }
  head.push(el('p', {
    class: 'form-note',
    text: '«Смотрят» измеряется переходами: Telegram не сообщает, прочитано ли сообщение, поэтому ссылки дайджеста несут метку ?src=watch и считаются люди, пришедшие на карточку или на доску направления. Доставленные дайджесты и переходы по ним — разные числа. Подписки администраторов бота (ADMIN_IDS) в «подписчиков» не входят и показаны отдельной строкой: вы проверяете команду сами. Чат, заблокировавший бота, теряет подписки — рассылка в мёртвые диалоги не копится.',
  }));
  return el('section', { class: 'admin-card' }, head);
}

async function renderAdminAudience() {
  const listEl = $('#admin-list');
  $('#admin-count').textContent = 'Аудитория: что люди делают с заявкой и сколько подписок на направления.';
  listEl.replaceChildren(el('p', { class: 'empty-note', text: 'считаю…' }));
  let data;
  try {
    const res = await adminApi(`/api/admin/engagement?days=${adminAudienceDays}`);
    if (!res.ok) throw new Error('network');
    data = await res.json();
  } catch {
    listEl.replaceChildren(el('p', {
      class: 'empty-note',
      text: 'Не получилось загрузить. Проверьте связь и нажмите «обновить».',
    }));
    return;
  }
  const days = Number((data && data.days) || adminAudienceDays);
  const seg = (value, label) => el('button', {
    class: `btn btn-sm seg-btn${days === value ? ' btn-ink' : ' btn-line'}`,
    type: 'button',
    text: label,
    onclick: () => { adminAudienceDays = value; renderAdminAudience(); },
  });
  listEl.replaceChildren();
  listEl.append(el('div', { class: 'admin-card-actions' }, [seg(1, '24 часа'), seg(7, '7 дней'), seg(30, '30 дней')]));
  const actions = audienceActionsBox(data.actions, days);
  if (actions) listEl.append(actions);
  const watch = audienceWatchBox(data.watch, data.actions, days);
  if (watch) listEl.append(watch);
  listEl.append(el('p', { class: 'form-note' }, [
    'Посетители, география, устройства, источники, сверка с Яндекс.Метрикой и диагностика когорт — на странице ',
    el('a', { href: '/mediakit', text: 'статистика аудитории' }),
    ' (вход по логину и паролю медиакита).',
  ]));
}

/* ---------- настройки: доступ партнёров к статистике ---------- */

async function renderAdminSettings() {
  const listEl = $('#admin-list');
  $('#admin-count').textContent = 'Настройки сайта.';
  listEl.replaceChildren(el('p', { class: 'empty-note', text: 'загружаю…' }));
  let data;
  try {
    const res = await adminApi('/api/admin/mediakit-creds');
    if (!res.ok) throw new Error('network');
    data = await res.json();
  } catch {
    listEl.replaceChildren(el('p', {
      class: 'empty-note',
      text: 'Не получилось загрузить. Проверьте связь и нажмите «обновить».',
    }));
    return;
  }
  // цифры Метрики — отдельным запросом: их сбой не должен оставлять вкладку
  // без доступа к медиакиту (карточка сверки просто останется пустой)
  let metrika = null;
  try {
    const mres = await adminApi('/api/admin/metrika-check');
    if (mres.ok) metrika = await mres.json();
  } catch { /* без сверки настройки работают */ }
  // список стран, исключённых из живых цифр (по умолчанию пуст)
  let excluded = null;
  try {
    const eres = await adminApi('/api/admin/excluded-countries');
    if (eres.ok) excluded = await eres.json();
  } catch { /* карточка останется с пустым полем */ }

  const status = data.source === 'db'
    ? `задан здесь · логин: ${data.login}`
    : data.source === 'env'
      ? 'задан секретами воркера (MEDIA_LOGIN / MEDIA_PASSWORD)'
      : 'не задан — страница закрыта для всех';
  const card = el('section', { class: 'admin-card' }, [
    el('h3', { text: 'Медиакит — вход для партнёров' }),
    el('p', { class: 'empty-note' }, [
      el('b', { text: 'Сейчас: ' }),
      status,
    ]),
    el('p', { class: 'empty-note' }, [
      'Страница статистики для рекламных бирж: ',
      el('a', { href: '/mediakit', target: '_blank', rel: 'noopener', text: 'pop-utka.app/mediakit' }),
      ' — аудитория, география, устройства, источники и сводка доски.',
    ]),
    el('p', { class: 'empty-note', text: 'Задайте логин и пароль — они сработают сразу, деплой не нужен. Пароль хранится только хешем.' }),
    el('label', {}, [
      'логин ',
      el('input', { type: 'text', id: 'media-login', autocomplete: 'off', placeholder: 'например, partner' }),
    ]),
    el('label', {}, [
      'пароль ',
      el('input', { type: 'text', id: 'media-password', autocomplete: 'off', placeholder: 'минимум 4 символа' }),
    ]),
    el('div', { style: 'display:flex;gap:8px;margin-top:10px' }, [
      el('button', { class: 'btn btn-ink btn-sm', type: 'button', text: 'сохранить', onclick: () => adminSaveMediaCreds(false) }),
      el('button', {
        class: 'btn btn-line btn-sm', type: 'button', text: 'сбросить (вернуться к секретам воркера)',
        onclick: () => adminSaveMediaCreds(true),
      }),
    ]),
  ]);
  listEl.replaceChildren(card, metrikaCard(metrika), excludedCountriesCard(excluded));
}

/* ---------- настройки: исключение стран из живых цифр ---------- */

/* Список — исключение, а не правило: по умолчанию он пуст, и по стране не
   срезан никто. В 0.4.86 Китай был зашит в код, но на доске есть заявки с
   китайскими городами — живых людей резать нельзя. Поэтому решение принимается
   здесь, по таблице «Диагностика когорт по странам» в /mediakit, и действует
   сразу, без деплоя. */
function excludedCountriesCard(data) {
  const list = (data && data.countries) || [];
  return el('section', { class: 'admin-card' }, [
    el('h3', { text: 'Исключение стран из живых цифр' }),
    el('p', { class: 'empty-note' }, [
      el('b', { text: 'Сейчас: ' }),
      list.length
        ? `срезаны ${list.join(', ')} — медиакит печатает сноску с числом срезанных просмотров.`
        : 'список пуст — по стране не срезан никто, в цифрах все живые посетители.',
    ]),
    el('label', {}, [
      'коды стран (ISO, через запятую) ',
      el('input', {
        type: 'text', id: 'excluded-countries', autocomplete: 'off',
        placeholder: 'пусто — никто не срезан', value: list.join(', '),
        style: 'width:24ch',
      }),
    ]),
    el('p', {
      class: 'empty-note',
      text: 'Автоматы отсекаются по поведению, независимо от страны: проверка сигналами браузера и ночная перепроверка (много страниц, ни одной карточки, ни одной загрузки Метрики). Сюда стоит вписывать страну только если когорта доказанно не живая — например, половина её посетителей уже отсечена как автоматы, а карточки она не открывает вовсе. «Яндекс.Метрика не загрузилась» доказательством не считается: счётчик режут блокировщики, а из части стран он недоступен.',
    }),
    el('p', {
      class: 'empty-note',
      text: 'Признаки смотрят в /mediakit → «Диагностика когорт по странам». Срез действует сразу после сохранения: цифры пересчитываются и в медиаките, и в отчёте «Самые просматриваемые».',
    }),
    el('div', { style: 'display:flex;gap:8px;margin-top:10px' }, [
      el('button', { class: 'btn btn-ink btn-sm', type: 'button', text: 'сохранить список', onclick: () => adminSaveExcluded() }),
      el('button', { class: 'btn btn-line btn-sm', type: 'button', text: 'очистить (никто не срезан)', onclick: () => adminSaveExcluded(true) }),
      el('a', { class: 'btn btn-line btn-sm', href: '/mediakit', target: '_blank', rel: 'noopener', text: 'открыть медиакит' }),
    ]),
  ]);
}

async function adminSaveExcluded(clear) {
  const node = document.querySelector('#excluded-countries');
  const raw = clear ? '' : (node ? String(node.value || '') : '');
  if (!clear) {
    for (const part of raw.split(/[\s,;]+/).filter(Boolean)) {
      if (!/^[A-Za-z]{2}$/.test(part.trim())) {
        toast(`«${part}» не похоже на код страны: нужны две буквы, например CN или PL.`);
        return;
      }
    }
  }
  try {
    const res = await adminApi('/api/admin/excluded-countries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ countries: raw }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(data.error || 'Не получилось сохранить.');
      return;
    }
    const saved = (data.countries || []).join(', ');
    if (node) node.value = saved;
    toast(saved ? `Срезаны страны: ${saved}.` : 'Список пуст — по стране никто не срезан.');
  } catch {
    toast('Не получилось сохранить: проверьте связь.');
  }
}

/* ---------- настройки: сверка аудитории с Яндекс.Метрикой ---------- */

/* Независимая цифра аудитории: наш маячок живёт в том же домене и не
   вырезается блокировщиками, а счётчик Метрики грузится с mc.yandex.ru —
   за неделю 16–22.11.2026 у нас вышло 496 живых посетителей, у Метрики 145.
   Чтобы в медиаките не висела одна непроверяемая цифра, владелец вносит сюда,
   что показал отчёт Метрики «Обзор» за те же периоды; /mediakit печатает обе
   цифры рядом и объясняет разницу методик (Метрика считает уникальных за весь
   период, наш счётчик — сумму суточных). */
const METRIKA_PERIODS_UI = [
  { days: 1, label: '24 часа' },
  { days: 7, label: '7 дней' },
  { days: 30, label: '30 дней' },
];

function metrikaCard(metrika) {
  const saved = (metrika && metrika.periods) || {};
  const at = metrika && metrika.at ? String(metrika.at) : '';
  const field = (days, kind) => {
    const row = saved[days] || saved[String(days)] || {};
    const v = row[kind];
    return el('input', {
      type: 'text', inputmode: 'numeric', autocomplete: 'off',
      id: `metrika-${kind}-${days}`,
      'aria-label': `${days === 1 ? '24 часа' : `${days} дней`}: ${kind === 'visitors' ? 'посетители' : 'просмотры'}`,
      value: v === null || v === undefined ? '' : String(v),
      placeholder: '—',
      style: 'width:9ch;text-align:right',
    });
  };
  const rows = METRIKA_PERIODS_UI.map((p) => el('tr', {}, [
    el('th', { scope: 'row', text: p.label }),
    el('td', {}, [field(p.days, 'visitors')]),
    el('td', {}, [field(p.days, 'views')]),
  ]));
  return el('section', { class: 'admin-card' }, [
    el('h3', { text: 'Сверка с Яндекс.Метрикой' }),
    el('p', { class: 'empty-note' }, [
      el('b', { text: 'Сейчас: ' }),
      at
        ? `цифры внесены ${at.slice(0, 10)} в ${at.slice(11, 16)} UTC — медиакит печатает обе цифры.`
        : 'не внесено — медиакит показывает только наш счётчик.',
    ]),
    el('p', { class: 'empty-note', text: 'Перепишите сюда, что показал отчёт Метрики «Обзор» (посетители и просмотры) за те же периоды, что открыты в /mediakit. Вручную: доступ к API Метрики — это отдельный OAuth-токен, а цифры нужны несколько раз в месяц.' }),
    el('table', { class: 'stats-table' }, [
      el('thead', {}, [el('tr', {}, [
        el('th', { text: 'период' }), el('th', { text: 'посетители' }), el('th', { text: 'просмотры' }),
      ])]),
      el('tbody', {}, rows),
    ]),
    el('p', { class: 'empty-note', text: 'Пустое поле — «не вносил»: медиакит напечатает прочерк. Период в Метрике выбирается руками, поэтому дата внесения запоминается и показывается рядом со сравнением.' }),
    el('div', { style: 'display:flex;gap:8px;margin-top:10px' }, [
      el('button', { class: 'btn btn-ink btn-sm', type: 'button', text: 'сохранить цифры', onclick: () => adminSaveMetrika(false) }),
      el('button', { class: 'btn btn-line btn-sm', type: 'button', text: 'очистить цифры', onclick: () => adminSaveMetrika(true) }),
      el('a', { class: 'btn btn-line btn-sm', href: 'https://metrika.yandex.ru/', target: '_blank', rel: 'noopener', text: 'открыть Метрику' }),
    ]),
  ]);
}

async function adminSaveMetrika(reset) {
  const read = (days, kind) => {
    const node = document.querySelector(`#metrika-${kind}-${days}`);
    return node ? String(node.value || '').trim() : '';
  };
  let body;
  if (reset) {
    body = { reset: true };
  } else {
    const periods = {};
    for (const p of METRIKA_PERIODS_UI) {
      const visitors = read(p.days, 'visitors');
      const views = read(p.days, 'views');
      for (const [what, v] of [['посетители', visitors], ['просмотры', views]]) {
        if (v !== '' && !/^\d{1,9}$/.test(v)) {
          toast(`«${p.label}», ${what}: нужно целое число или пустое поле.`);
          return;
        }
      }
      periods[String(p.days)] = { visitors, views };
    }
    body = { periods };
  }
  try {
    const res = await adminApi('/api/admin/metrika-check', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(data.error || 'Не получилось сохранить.');
      return;
    }
    toast(reset || !data.at
      ? 'Цифры Метрики убраны — медиакит печатает только наш счётчик.'
      : 'Сохранено — медиакит печатает обе цифры рядом.');
    await renderAdminSettings();
  } catch {
    toast('Не получилось сохранить. Попробуйте ещё раз.');
  }
}

async function adminSaveMediaCreds(reset) {
  const body = reset
    ? { reset: true }
    : {
        login: String($('#media-login').value || '').trim(),
        password: String($('#media-password').value || ''),
      };
  try {
    const res = await adminApi('/api/admin/mediakit-creds', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      toast(data.error || 'Не получилось сохранить.');
      return;
    }
    toast(reset ? 'Сброшено — работают секреты воркера.' : 'Сохранено — новые логин и пароль уже действуют.');
    await renderAdminSettings();
  } catch {
    toast('Не получилось сохранить. Попробуйте ещё раз.');
  }
}

async function adminTogglePin(id, on) {
  try {
    const res = await adminApi(`/api/admin/listings/${encodeURIComponent(id)}/pin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ on }),
    });
    if (!res.ok) throw new Error();
    const data = await res.json();
    const item = adminItems.find((x) => x.id === id);
    if (item) item.pinnedUntil = data.pinnedUntil ?? null;
    toast(on ? 'Закреплено на месяц — заявка вверху доски.' : 'Закрепление снято.');
    renderAdminItems();
  } catch {
    toast('Не получилось. Попробуйте ещё раз.');
  }
}

async function adminSetStatus(id, status) {
  try {
    const res = await adminApi(`/api/admin/listings/${encodeURIComponent(id)}/status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status }),
    });
    if (!res.ok) throw new Error();
    const data = await res.json().catch(() => ({}));
    const labels = { published: 'Опубликовано.', rejected: 'Отклонено.', expired: 'Отправлено в архив.' };
    // Сервер проверяет дубли и при публикации: вдруг такая заявка уже на доске
    toast(data.duplicate && data.duplicate.id
      ? `${labels[status] || 'Готово.'} Но на доске уже есть такая заявка № ${data.duplicate.id.slice(0, 8)} — проверьте, не дубль ли.`
      : (labels[status] || 'Готово.'));
    // Список не перезагружаем: карточка уходит на месте, прокрутка и открытые
    // «связи» соседних заявок остаются как были.
    if (adminTab === 'pending') {
      dropAdminCard(id);
    } else {
      const item = adminItems.find((x) => x.id === id);
      if (item) {
        item.status = status;
        rerenderAdminCard(item);
      } else {
        await loadAdmin();
      }
    }
  } catch {
    toast('Не получилось. Попробуйте ещё раз.');
  }
}

function bindAdmin() {
  $('#admin-tab-pending').addEventListener('click', () => switchAdminTab('pending'));
  $('#admin-tab-board').addEventListener('click', () => switchAdminTab('board'));
  $('#admin-tab-chats').addEventListener('click', () => switchAdminTab('chats'));
  $('#admin-tab-match').addEventListener('click', () => switchAdminTab('match'));
  $('#admin-tab-dupes').addEventListener('click', () => switchAdminTab('dupes'));
  $('#admin-tab-rejected').addEventListener('click', () => switchAdminTab('rejected'));
  $('#admin-tab-stats').addEventListener('click', () => switchAdminTab('stats'));
  $('#admin-tab-audience').addEventListener('click', () => switchAdminTab('audience'));
  $('#admin-tab-forum').addEventListener('click', () => switchAdminTab('forum'));
  $('#admin-tab-seo').addEventListener('click', () => switchAdminTab('seo'));
  $('#admin-tab-settings').addEventListener('click', () => switchAdminTab('settings'));
  $('#admin-key-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const key = $('#admin-key').value.trim();
    if (!key) return;
    localStorage.setItem(ADMIN_KEY_STORAGE, key);
    loadAdmin();
  });
  $('#admin-refresh').addEventListener('click', () => loadAdmin());
  $('#admin-logout').addEventListener('click', () => {
    localStorage.removeItem(ADMIN_KEY_STORAGE);
    $('#admin-key').value = '';
    loadAdmin();
  });
}

/* ---------- шапка и прочее ---------- */

/* ---------- Сверка с Яндекс.Метрикой (v0.4.72) ---------- */
/* Наш маячок живёт в том же домене, и его не вырезает ни один блокировщик.
   Счётчик Метрики грузится с чужого домена mc.yandex.ru — его режут и
   расширения у людей, и браузеры-автоматы (stealth-настройки headless-ферм
   блокируют известную аналитику по умолчанию). Сверять наши «живые» цифры с
   Метрикой напрямую поэтому нельзя: за неделю 16–22.11.2026 медиакит насчитал
   496 посетителей и 595 просмотров, Метрика — 145 и 263. Прибор отвечает на
   вопрос «кто эти лишние»: маячок смотрит в ленту ресурсов браузера и
   сообщает, состоялась ли загрузка с mc.yandex.*. Не измерить — лучше, чем
   соврать: при пустой или переполненной ленте (лимит 250 записей) молчим. */
let metrikaReported = false;

/* Цели Метрики (v0.4.76): Директ наконец видит конверсии, а не только клики.
   Тип цели в интерфейсе Метрики — «JavaScript-событие», идентификаторы должны
   совпадать с этими: contact_open — клик по телеграму/телефону заявки,
   form_submit — форма сайта закончилась созданием заявки,
   link_copy — клик по «скопировать ссылку» (0.4.88),
   item_share — клик по «поделиться» (0.4.88). Последние две поднимаются по
   нажатию, независимо от исхода (буфер дали или нет): наш маячок
   /api/item-action пишет исход отдельно, а цель Метрики — независимая сверка
   числа нажатий. Свои клики владельца
   (кука poputka_own=1 из /mediakit) цель не поднимают: его проверки иначе
   загрязняли бы CPA кампании. Нет счётчика (заблокирован, админка, медиакит) —
   молча пропускаем: цель не важнее самого действия. */
function metrikaGoal(name) {
  try {
    if (document.cookie.indexOf('poputka_own=1') !== -1) return;
    if (typeof window.ym === 'function') window.ym(114285172, 'reachGoal', name); // id = src/metrika.ts
  } catch { /* цель не важнее клика */ }
}

function reportMetrikaLoad(final) {
  if (metrikaReported) return;
  let entries;
  try { entries = performance.getEntriesByType('resource'); } catch { return; }
  if (!entries) return;
  // заблокированный запрос в ленте либо не появляется вовсе, либо появляется
  // нулевым (responseEnd/duration/transferSize = 0) — такой загрузкой не считаем
  // та же проверка подстрокой, что и в инлайн-маячке SEO-страниц: два счётчика
  // должны видеть одно и то же, иначе доли несравнимы
  const loaded = entries.some((e) => String(e.name).indexOf('//mc.yandex.') !== -1
    && (e.responseEnd > 0 || e.transferSize > 0 || e.duration > 0));
  if (!loaded && (!final || entries.length === 0 || entries.length >= 250)) return;
  metrikaReported = true;
  try { fetch(`/api/visit-confirm?ym=${loaded ? 1 : 0}`, { keepalive: true }).catch(() => {}); } catch { /* не важно */ }
}

function setToday() {
  const now = new Date();
  $('#today').textContent = `${WEEKDAYS[now.getDay()]}, ${now.getDate()} ${MONTHS_SHORT[now.getMonth()]}`;
}

let chatLinks = {}; // публичные ссылки на чаты-источники (id чата → t.me/…)

async function init() {
  // Маячок статистики — самым первым: «этот браузер живой» (роботы JS не
  // исполняют). Если ниже что-то бросит исключение в редком браузере,
  // посетитель всё равно уже отмечен — на /mediakit это «подтверждены
  // браузером» и вся таблица живой аудитории.
  // Параметр ?s= несёт сигналы браузера (флаг автоматизации webdriver,
  // экран, языки, часовой пояс, платформа): headless-фермы на резидентных
  // прокси тоже исполняют JS, но проваливают проверку сигналами — сервер
  // режет их из живых цифр медиакита. Если сигналы собрать не удалось
  // (совсем старый браузер), шлём голый маячок — живых не теряем.
  try {
    const sig = JSON.stringify({
      wd: navigator.webdriver ? 1 : 0,
      tz: Intl.DateTimeFormat().resolvedOptions().timeZone || '',
      tzo: new Date().getTimezoneOffset(),
      w: screen.width || 0,
      h: screen.height || 0,
      dpr: window.devicePixelRatio || 0,
      lang: (navigator.languages && navigator.languages[0]) || navigator.language || '',
      langs: navigator.languages ? navigator.languages.length : 0,
      cores: navigator.hardwareConcurrency || 0,
      touch: navigator.maxTouchPoints || 0,
      plat: navigator.platform || '',
    });
    fetch(`/api/visit-confirm?s=${encodeURIComponent(sig)}`, { keepalive: true }).catch(() => {});
  } catch {
    try { fetch('/api/visit-confirm', { keepalive: true }).catch(() => {}); } catch { /* не важно */ }
  }
  // сверка с Метрикой: первая проверка через 3 с (tag.js обычно успевает),
  // окончательная — через 12 с, когда медленный мобильный точно догрузился
  setTimeout(() => reportMetrikaLoad(false), 3000);
  setTimeout(() => reportMetrikaLoad(true), 12000);

  // Маркер ставим только на контакты объявлений, включая серверные карточки.
  document.addEventListener('click', (e) => {
    const link = e.target.closest?.('a[data-contact]');
    if (!link) return;
    metrikaGoal('contact_open');
    metrikaGoal(link.dataset.contact === 'driver' ? 'driver_contact' : 'sender_contact');
  }, true);

  setToday();
  bindBoard();
  bindForm();
  bindAdmin();

  // Сервер вставил объявления и карточку прямо в HTML (src/ssr.ts) и передал
  // данные сюда: кладём их в кэш, чтобы первый же клик открыл карточку без
  // запроса, и показываем счётчик, не дожидаясь API.
  const ssr = window.__SSR__;
  if (ssr) {
    if (Array.isArray(ssr.items)) cacheListings(ssr.items);
    if (ssr.item) cacheListings([ssr.item]);
    if (typeof ssr.total === 'number') {
      state.total = ssr.total;
      $('#total-count').textContent = `${ssr.total} ${plural(ssr.total, 'объявление', 'объявления', 'объявлений')}`;
    }
  }

  try {
    const res = await api('/api/config');
    config = await res.json();
  } catch { /* оставляем дефолт */ }

  try {
    const res = await api('/api/chat-links');
    const data = await res.json();
    chatLinks = data.links || {};
  } catch { /* без ссылок — подписи просто не кликабельны */ }

  if (config.botLink) {
    $('#nav-bot').hidden = false;
    $('#bot-link').href = config.botLink;
    $('#foot-bot').href = config.botLink;
    $('#foot-bot').target = '_blank';
  } else {
    $('#bot-link').href = '/bot';
  }

  // версия сборки — в шапку админки: сразу видно, доехал ли деплой
  if (config.version) {
    const sub = $('#admin-sub');
    if (sub) sub.textContent = `Модерация заявок · v${config.version}`;
  }

  bindRide();
  await route();
}

init();
