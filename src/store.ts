import type { Env, ListFilters, Listing, ListingInput, ListingSource, ListingStatus } from './types';
import type { MatchPair, ListingSnapshot } from './match';
import { listingSnapshot, parseSnapshot } from './match';
import type { DedupeSubject, DuplicateHit, DuplicateKind } from './dedupe';
import { DUPLICATE_TEXT_SIMILARITY, pickDuplicate, textSimilarity } from './dedupe';
import { admins, hasContactHint, mskDayIso, mskTodayIso, normalizeContacts } from './util';
import { autoPublishVerdict, doubtLabel, type AutoPublishVerdict } from './auto-publish';
import { nextRecurringDate } from './parser';
// «Живой» посетитель тот же, что в медиаките: браузер исполнил маячок и
// прошёл проверку сигналами. Отчёт просмотров заявок и колонка «просмотров»
// вкладки «на доске» считают только таких — иначе число накручивают ползунки
// с браузерными User-Agent без JavaScript.
import { excludedCountries, excludedCountrySql, lastDays, LIVE_JOIN, type WatchStats } from './visit-stats';
// IndexNow: очередь адресов на переиндексацию (см. src/indexnow.ts)
import { boardPaths, listingPaths, queueListingChange, queuePaths } from './indexnow';

/** Цепочка городов из колонки stops (JSON): битые/несогласованные данные
 *  лечатся обычной парой [from, to] — заявка не теряет маршрут. */
function parseStops(raw: unknown, fromCity: string, toCity: string): string[] {
  if (typeof raw === 'string' && raw) {
    try {
      const stops = normalizeStops(JSON.parse(raw), fromCity, toCity);
      if (stops.length > 2) return stops;
    } catch { /* мусор в колонке — обычная пара */ }
  }
  return [fromCity, toCity];
}

function mapRow(row: Record<string, unknown>): Listing {
  return {
    id: String(row.id),
    type: row.type as Listing['type'],
    fromCity: String(row.from_city),
    toCity: String(row.to_city),
    stops: parseStops(row.stops, String(row.from_city), String(row.to_city)),
    departureDate: row.departure_date ? String(row.departure_date) : null,
    recurring: row.recurring ? String(row.recurring) : null,
    weightKg: row.weight_kg === null || row.weight_kg === undefined ? null : Number(row.weight_kg),
    price: row.price ? String(row.price) : null,
    description: String(row.description),
    phone: row.phone ? String(row.phone) : null,
    telegram: row.telegram ? String(row.telegram) : null,
    status: row.status as ListingStatus,
    source: row.source as Listing['source'],
    sourceChat: row.source_chat ? String(row.source_chat) : null,
    sourceChatId: row.source_chat_id ? String(row.source_chat_id) : null,
    sourceMessageId: row.source_message_id ? Number(row.source_message_id) : null,
    sourceChatUsername: row.source_chat_username ? String(row.source_chat_username) : null,
    sourceThreadId: row.source_thread_id != null ? Number(row.source_thread_id) : null,
    byAdmin: Number(row.by_admin ?? 0) === 1,
    fromPerson: Number(row.by_admin ?? 0) === 2,
    hidden: Number(row.hidden ?? 0) === 1,
    pinnedUntil: row.pinned_until ? String(row.pinned_until) : null,
    createdAt: String(row.created_at),
    publishedAt: row.published_at ? String(row.published_at) : null,
    views: Number(row.views ?? 0),
  };
}

/** Заявка для публичных ответов (доска, /api/listings, кэш __SSR__):
 *  происхождение с точностью до сообщения — username чата, тема форума, номер
 *  сообщения — данные админов, ссылка по ним ведёт к автору и истории чата.
 *  Публично остаются только название чата и его id (подпись источника и
 *  ссылка, которую админ задал сам). */
export function publicListing(l: Listing): Listing {
  if (l.sourceMessageId == null && l.sourceChatUsername == null && l.sourceThreadId == null) return l;
  return { ...l, sourceMessageId: null, sourceChatUsername: null, sourceThreadId: null };
}

/** Валидная цепочка маршрута: без пустых и идущих подряд дублей, первый город
 *  = fromCity, последний = toCity. Несогласованная цепочка схлопывается
 *  в обычную пару — endpoints всегда важнее промежуточных. */
export function normalizeStops(stops: unknown, fromCity: string, toCity: string): string[] {
  const pair = [fromCity, toCity];
  if (!Array.isArray(stops)) return pair;
  const chain: string[] = [];
  for (const raw of stops) {
    const city = typeof raw === 'string' ? raw.trim() : '';
    if (!city || chain[chain.length - 1] === city) continue;
    chain.push(city);
  }
  if (chain.length < 2) return pair;
  if (chain[0] !== fromCity || chain[chain.length - 1] !== toCity) return pair;
  return chain;
}

export async function createListing(
  env: Env,
  input: ListingInput,
  opts: { approvedCopyOf?: string | null } = {}
): Promise<Listing> {
  // Колонки *_lc и recurring должны существовать до записи: на проде миграцию
  // могут применить позже деплоя, а без них INSERT упадёт.
  await ensureSearchColumns(env);
  await ensureRecurringColumn(env);
  await ensureByAdminColumn(env);
  await ensureHiddenColumn(env);
  await ensureSourceOriginColumns(env);
  await ensureRejectReasonColumn(env).catch(() => undefined);
  const now = new Date().toISOString();
  const id = crypto.randomUUID();
  // Единая точка нормализации контактов: номер не должен лежать в поле telegram,
  // а один и тот же контакт — в обоих полях (иначе дубли в карточке и битая
  // ссылка t.me/+48… на сайте). Через createListing проходят все источники.
  const { telegram, phone } = normalizeContacts(input.telegram, input.phone);
  // Приговор заявке без контакта — здесь, единым правилом для всех источников:
  // совсем без контакта отклоняем, а «ищу передачу» с сайта публикуем скрытой
  const auto = autoStatusFor(input, { telegram, phone });
  // Автопубликация заявок от админских аккаунтов (личка админа, его пересылки,
  // копии радара): публикуем сразу, если правило выше не вынесло приговор и
  // разбор не сомневается — см. src/auto-publish.ts. Контакты передаём уже
  // нормализованными: номер не должен считаться «контактом в тексте».
  const autoPublish = auto
    ? null
    : autoPublishVerdict(env, { ...input, telegram, phone, approvedCopyOf: opts.approvedCopyOf ?? null });
  const status = auto ? auto.status : autoPublish?.publish ? 'published' : input.status;
  const hidden = auto ? auto.hidden : input.hidden === true;
  const publishedAt = status === 'published' ? now : null;
  // Цепочка маршрута (v0.4.55): «Минск-Брест-Белосток-Варшава» хранится целиком.
  // Рядом — три нижнерегистровые колонки для поиска: вся цепочка (порядок
  // городов через instr), города посадки (все кроме последнего) и города
  // высадки (все кроме первого). Обычная пара — те же колонки из двух городов.
  const stops = normalizeStops(input.stops, input.fromCity, input.toCity);
  const lc = stops.map((c) => c.toLowerCase());
  const routeLc = lc.join(' ');
  const fromStopsLc = lc.slice(0, -1).join(' ');
  const toStopsLc = lc.slice(1).join(' ');
  await env.DB.prepare(
    `INSERT INTO listings
      (id, type, from_city, to_city, departure_date, recurring, weight_kg, price, description,
       phone, telegram, status, source, source_chat, source_chat_id, source_message_id,
       source_chat_username, source_thread_id,
       by_admin, hidden, created_at, published_at, from_city_lc, to_city_lc, description_lc, reject_reason,
       stops, route_lc, from_stops_lc, to_stops_lc)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  )
    .bind(
      id, input.type, input.fromCity, input.toCity,
      input.departureDate ?? null, input.recurring ?? null, input.weightKg ?? null, input.price ?? null,
      input.description, phone, telegram,
      status, input.source, input.sourceChat ?? null, input.sourceChatId ?? null,
      input.sourceMessageId ?? null, input.sourceChatUsername ?? null, input.sourceThreadId ?? null,
      // 1 — подал админ, 2 — посторонний человек сам (личка бота, форма без ключа),
      // 0 — взято из чата или старая строка до появления колонки
      input.byAdmin ? 1 : input.fromPerson ? 2 : 0,
      hidden ? 1 : 0, now, publishedAt,
      // поиск не зависит от регистра: нижний регистр кладём рядом с текстом
      input.fromCity.toLowerCase(), input.toCity.toLowerCase(), (input.description ?? '').toLowerCase(),
      // авто-отказ «водитель без контакта» — сразу с причиной, чтобы в ведре
      // отклонённых было видно, почему заявка туда попала
      auto?.status === 'rejected' ? 'no_contact' : null,
      JSON.stringify(stops), routeLc, fromStopsLc, toStopsLc
    )
    .run();
  const row = (await env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(id).first()) as
    | Record<string, unknown>
    | null;
  if (!row) throw new Error('Failed to create listing');
  // опубликовали (в том числе авто-публикация) — сообщаем поисковикам сразу,
  // не дожидаясь краулера; сбой очереди не должен ронять создание заявки
  if (status === 'published') {
    await queuePaths(env, [...listingPaths(id, input.fromCity, input.toCity), ...boardPaths()])
      .catch(() => undefined);
  }
  // Счётчики автоодобрения (админка → «итоги»): сбой счёта не должен ронять
  // создание заявки — статистика важна меньше самой заявки.
  await countAutoPublish(env, input, auto, autoPublish).catch(() => undefined);
  return mapRow(row);
}

export async function listListings(
  env: Env,
  f: ListFilters
): Promise<{ items: Listing[]; hasMore: boolean }> {
  // buildWhere упоминает recurring при фильтре «published» (регулярные рейсы
  // показываем и с прошедшей датой) — на свежей базе колонку создаёт воркер,
  // поэтому чтение тоже обязано её гарантировать, а не только запись.
  await ensureRecurringColumn(env);
  await ensurePinColumn(env);
  if (f.from || f.to || f.q) await ensureSearchColumns(env);
  const { sql, params } = buildWhere(f);
  let fullSql = `SELECT * FROM listings${sql}`;
  if (f.type) { fullSql += ' AND type = ?'; params.push(f.type); }

  const page = Math.max(1, f.page ?? 1);
  const perPage = Math.min(50, Math.max(1, f.perPage ?? 20));
  // закреплённые — вверху доски (пока не истёк срок), затем свежие как обычно
  fullSql += ' ORDER BY (CASE WHEN pinned_until IS NOT NULL AND pinned_until > datetime(\'now\') THEN 0 ELSE 1 END), datetime(COALESCE(published_at, created_at)) DESC LIMIT ? OFFSET ?';
  params.push(perPage + 1, (page - 1) * perPage);

  const res = await env.DB.prepare(fullSql).bind(...params).all();
  const rows = (res.results ?? []) as unknown as Array<Record<string, unknown>>;
  const hasMore = rows.length > perPage;
  return { items: rows.slice(0, perPage).map(mapRow), hasMore };
}

/** Соседние заявки того же маршрута (кроме этой) — блок «Ещё по этому маршруту».
 *  Один и тот же набор нужен и серверной карточке (src/pages.ts), и API, по
 *  которому клиент дорисовывает карточку: иначе при переходе кликом с доски
 *  блок похожих пропадает. */
export async function relatedListings(env: Env, l: Listing, limit = 5): Promise<Listing[]> {
  const { items } = await listListings(env, {
    from: l.fromCity, to: l.toCity, perPage: limit + 1,
  });
  return items.filter((x) => x.id !== l.id).slice(0, limit);
}

export async function getListingById(env: Env, id: string): Promise<Listing | null> {
  const row = (await env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(id).first()) as
    | Record<string, unknown>
    | null;
  return row ? mapRow(row) : null;
}

/** +1 к сырому счётчику просмотров заявки (его видно на доске в режиме
 *  «сырые данные»). Зовётся только когда строка stat_item_views действительно
 *  добавилась, то есть не чаще раза в сутки на человека на заявку
 *  (trackItemView → counted): обновление страницы и повторные клики одного
 *  человека счётчик больше не накручивают, и лишняя запись в D1 не тратится.
 *  Честное число людей для отчётов — по-прежнему stat_item_views. */
export async function bumpListingView(env: Env, id: string): Promise<void> {
  await env.DB.prepare('UPDATE listings SET views = views + 1 WHERE id = ?').bind(id).run();
}

/** Колонка pinned_until («закреплено до») — тот же сценарий, что у hidden:
 *  ALTER делает сам воркер, миграция не нужна. */
let pinColumnReady: Promise<void> | null = null;
function ensurePinColumn(env: Env): Promise<void> {
  if (!pinColumnReady) {
    pinColumnReady = (async () => {
      const info = await env.DB.prepare(`PRAGMA table_info(listings)`).all();
      const names = new Set(
        ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
      );
      if (!names.has('pinned_until')) {
        await env.DB.prepare(`ALTER TABLE listings ADD COLUMN pinned_until TEXT`).run();
      }
    })();
    pinColumnReady.catch(() => { pinColumnReady = null; });
  }
  return pinColumnReady;
}

/** Закрепить заявку вверху доски на месяц (on) или снять закрепление (off). */
export async function setListingPin(env: Env, id: string, on: boolean): Promise<string | null> {
  await ensurePinColumn(env);
  const until = on ? new Date(Date.now() + 30 * 86400e3).toISOString() : null;
  await env.DB.prepare('UPDATE listings SET pinned_until = ? WHERE id = ?').bind(until, id).run();
  return until;
}

/** Колонка reject_reason («почему отклонено») — создаётся воркером на лету,
 *  как recurring/by_admin/hidden: миграция не нужна. */
let rejectReasonReady: Promise<void> | null = null;
function ensureRejectReasonColumn(env: Env): Promise<void> {
  if (!rejectReasonReady) {
    rejectReasonReady = (async () => {
      const info = await env.DB.prepare(`PRAGMA table_info(listings)`).all();
      const names = new Set(
        ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
      );
      if (!names.has('reject_reason')) {
        await env.DB.prepare(`ALTER TABLE listings ADD COLUMN reject_reason TEXT`).run();
      }
    })();
    rejectReasonReady.catch(() => { rejectReasonReady = null; });
  }
  return rejectReasonReady;
}

export async function updateListingStatus(
  env: Env,
  id: string,
  status: ListingStatus,
  reason?: string
): Promise<boolean> {
  const publishedAt = status === 'published' ? new Date().toISOString() : null;
  // причина — только для отклонённых: опубликованная заявка из «ведра» уходит сама
  if (reason && status === 'rejected') {
    await ensureRejectReasonColumn(env).catch(() => undefined);
    const res = await env.DB.prepare(
      'UPDATE listings SET status = ?, published_at = COALESCE(?, published_at), reject_reason = ? WHERE id = ?'
    ).bind(status, publishedAt, reason, id).run();
    const ok = (res.meta.changes ?? 0) > 0;
    if (ok) await queueListingChange(env, id).catch(() => undefined);
    return ok;
  }
  const res = await env.DB.prepare(
    'UPDATE listings SET status = ?, published_at = COALESCE(?, published_at) WHERE id = ?'
  ).bind(status, publishedAt, id).run();
  const ok = (res.meta.changes ?? 0) > 0;
  if (ok) await queueListingChange(env, id).catch(() => undefined);
  return ok;
}

export async function listPending(env: Env, limit = 50): Promise<Listing[]> {
  const res = await env.DB.prepare(
    'SELECT * FROM listings WHERE status = ? ORDER BY created_at DESC LIMIT ?'
  ).bind('pending', limit).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
}

/**
 * Сколько заявок реально ждёт модерации — COUNT(*), без лимита выборки.
 * Раньше число брали из длины загруженного списка — и когда заявок
 * скапливалось больше лимита (50), счётчик в админке молча застревал
 * на этом лимите: «Необработано заявок: 50» при 80 ждущих.
 */
export async function countPending(env: Env): Promise<number> {
  const row = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM listings WHERE status = 'pending'"
  ).first() as { n: number } | null;
  return row?.n ?? 0;
}

/**
 * Удалить из очереди модерации заявки с уже прошедшей датой выезда.
 * Модерация смотрит на «сегодня», а не на дату подачи: заявка «везу 5 числа»
 * 10-го числа бесполезна — публиковать её на доску смысла нет. Регулярные
 * рейсы (recurring) не трогаем: их расписание живёт дальше даты заезда.
 * Возвращает число удалённых.
 */
export async function pruneStalePending(env: Env): Promise<number> {
  await ensureRecurringColumn(env);
  const res = await env.DB.prepare(
    `DELETE FROM listings
     WHERE status = 'pending' AND recurring IS NULL
       AND departure_date IS NOT NULL AND departure_date < date('now', '+3 hours')`
  ).run();
  return res.meta.changes ?? 0;
}

/**
 * Убрать с доски объявления с подозрительно далёкой датой выезда (дальше
 * horizonDays): почти наверняка парсер подставил следующий год дате без
 * года — «выезд 29 сентября», добавлено 30 сентября → 2027. Уходят в
 * архив, кнопка «на доску» возвращает; published_at сохраняется.
 * Регулярные рейсы (recurring) не трогаем: расписание живёт дальше даты.
 * Возвращает число убранных.
 */
export async function archiveFarDepartures(env: Env, horizonDays = 90): Promise<number> {
  await ensureRecurringColumn(env);
  const days = Math.max(1, Math.floor(horizonDays));
  const res = await env.DB.prepare(
    `UPDATE listings SET status = 'expired'
     WHERE status = 'published' AND recurring IS NULL
       AND departure_date IS NOT NULL
       AND departure_date > date('now', '+${days} days')`
  ).run();
  return res.meta.changes ?? 0;
}

/**
 * Вычистить из очереди модерации явные повторы: копию объявления, которое
 * уже на доске, и лишние копии внутри самой очереди (чат с автоперепостом
 * заводил по 20 одинаковых карточек). Остаётся первая копия, повторные
 * отклоняются — модератор видит только действительно новые заявки.
 *
 * Заявку, которую подал сам человек (сайт, личка бота), не трогаем: это
 * конфликт «владелец подал сам, а копию уже принесли из чата» — решение
 * («заменить старую») за модератором, а не за автоочисткой.
 * Возвращает число отклонённых.
 */
export async function pruneDuplicatePending(env: Env): Promise<number> {
  const pending = await listPending(env, 200);
  if (pending.length === 0) return 0;
  // обходим с самых старых: первая копия остаётся, повторные — отклоняются
  const ordered = [...pending].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const keptIds = new Set<string>();
  let rejected = 0;
  for (const l of ordered) {
    if (isPersonOrigin(env, l)) {
      keptIds.add(l.id);
      continue;
    }
    const candidates = await findDuplicateCandidates(env, l);
    // кандидаты из очереди учитываем, только если мы решили такую копию
    // оставить: иначе пачка одинаковых отклонит друг друга целиком
    const visible = candidates.filter(
      (c) => c.id !== l.id && (c.status !== 'pending' || keptIds.has(c.id))
    );
    const hit = pickDuplicate(visible, l);
    if (hit && hit.kind === 'duplicate') {
      await updateListingStatus(env, l.id, 'rejected', 'duplicate');
      rejected += 1;
    } else {
      keptIds.add(l.id);
    }
  }
  return rejected;
}

/**
 * Заявки по городу (куда ИЛИ откуда), без учёта регистра.
 * Кроме действующих показывает и архив — заявки с прошедшей датой,
 * которые ещё не удалились (7 дней после даты выезда). Активные — выше.
 */
export async function searchByCity(env: Env, city: string, limit = 30): Promise<Listing[]> {
  // ORDER BY ниже смотрит в recurring — гарантируем и его
  await ensureRecurringColumn(env);
  await ensureSearchColumns(env);
  await ensureHiddenColumn(env);
  const pattern = likeContains(city);
  const res = await env.DB.prepare(
    `SELECT * FROM listings
     WHERE status IN ('published', 'expired')
       AND (hidden IS NULL OR hidden != 1)
       AND (from_city_lc LIKE ? ESCAPE '\\' OR to_city_lc LIKE ? ESCAPE '\\' OR route_lc LIKE ? ESCAPE '\\')
       AND (departure_date IS NULL OR departure_date >= date('now', '+3 hours', '-7 days'))
     ORDER BY (CASE WHEN status = 'expired' OR (recurring IS NULL AND departure_date < date('now', '+3 hours')) THEN 1 ELSE 0 END),
              COALESCE(published_at, created_at) DESC
     LIMIT ?`
  ).bind(pattern, pattern, pattern, limit).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
}

/**
 * Архивация по расписанию (cron, раз в сутки):
 * 1) регулярные рейсы («каждый четверг») не архивируются — дата выезда
 *    катится на ближайший заезд по расписанию. Водитель возит постоянно,
 *    заявка не «на один раз» и не должна пропадать в пятницу утром.
 *    Живёт, пока её освежают (пересылки, touchListing); 45 дней тишины —
 *    расписание считается закончившимся, заявка уходит в архив;
 * 2) опубликованные заявки с прошедшей датой выезда → статус 'expired' (архив):
 *    они пропадают с доски, но неделю ещё доступны по ссылке и в /поиск;
 * 3) заявки старше 7 дней с даты выезда — удаляются насовсем (вместе с жалобами, ON DELETE CASCADE);
 * 4) регулярные рейсы без обновлений 45 дней — удаляются (расписание умерло).
 */
export async function archiveExpired(env: Env, now: Date = new Date()): Promise<{
  archived: number; deleted: number; rolled: number; pruned: number;
  /** сколько видимых заявок без даты выезда состарилось (архив + удаление) */
  dateless: number;
}> {
  await ensureRecurringColumn(env);
  await ensureHiddenColumn(env);

  // 1) Катим дату регулярных рейсов на ближайший заезд — только живые
  //    (освежённые за последние 45 дней), мёртвые трогать не нужно.
  //    Катим с догоном: если cron простаивал, за один прогон догоняем сегодня.
  const todayIso = new Date(now.getTime() + 3 * 3600 * 1000).toISOString().slice(0, 10);
  let rolled = 0;
  const stale = await env.DB.prepare(
    `SELECT id, recurring, departure_date FROM listings
     WHERE status = 'published' AND recurring IS NOT NULL
       AND departure_date IS NOT NULL AND departure_date < date('now', '+3 hours')
       AND datetime(COALESCE(published_at, created_at)) > datetime('now', '-45 days')
     LIMIT 200`
  ).all();
  for (const row of (stale.results ?? []) as unknown as Array<Record<string, unknown>>) {
    const from = String(row.departure_date);
    let next = from;
    for (let i = 0; i < 8 && next < todayIso; i++) {
      const step = nextRecurringDate(String(row.recurring), next);
      if (!step || step === next) break;
      next = step;
    }
    if (next !== from && next >= todayIso) {
      await env.DB.prepare('UPDATE listings SET departure_date = ? WHERE id = ?')
        .bind(next, String(row.id)).run();
      rolled++;
    }
  }

  // 2) Разовые заявки с прошедшей датой → архив (регулярные не трогаем:
  //    живым уже катнут дату, мёртвые уйдут пунктом 4)
  const upd = await env.DB.prepare(
    `UPDATE listings SET status = 'expired'
     WHERE status = 'published'
       AND departure_date IS NOT NULL
       AND recurring IS NULL
       AND departure_date < date('now', '+3 hours')`
  ).run();

  // 3) Архив старше 7 дней с даты выезда — удаляем
  const del = await env.DB.prepare(
    `DELETE FROM listings
     WHERE departure_date IS NOT NULL
       AND recurring IS NULL
       AND departure_date < date('now', '+3 hours', '-7 days')`
  ).run();

  // 4) Мёртвые регулярные: 45 дней никто не пересылал и не освежал
  const prune = await env.DB.prepare(
    `DELETE FROM listings
     WHERE recurring IS NOT NULL
       AND datetime(COALESCE(published_at, created_at)) < datetime('now', '-45 days')`
  ).run();

  // 5) Скрытые заявки без даты выезда (сайт, без контакта): дата в форме
  //    необязательна, поэтому живём по возрасту — 30 дней на доске-невидимке,
  //    потом архив, ещё через 7 — удаление (архив везде живёт неделю).
  //    С датой разбираются пункты 2–3.
  const updHidden = await env.DB.prepare(
    `UPDATE listings SET status = 'expired'
     WHERE hidden = 1 AND status = 'published'
       AND departure_date IS NULL
       AND datetime(created_at) < datetime('now', '-30 days')`
  ).run();
  const delHidden = await env.DB.prepare(
    `DELETE FROM listings
     WHERE hidden = 1 AND status = 'expired'
       AND departure_date IS NULL
       AND datetime(created_at) < datetime('now', '-37 days')`
  ).run();

  // 6) Видимые заявки БЕЗ даты выезда: стареть им было не от чего, поэтому
  //    пункты 2–3 их не касались, а пункт 5 написан только для hidden = 1.
  //    На доске таких накопилось 422 (из 951 заявка без даты), 317 старше
  //    недели, 21 старше месяца — и куча росла бы вечно. Живём по возрасту:
  //    21 день на доске → архив, ещё 7 → удаление (архив живёт неделю). Регулярные рейсы не
  //    трогаем: у них дату катит пункт 1, а мёртвых убирает пункт 4.
  const updNoDate = await env.DB.prepare(
    `UPDATE listings SET status = 'expired'
     WHERE COALESCE(hidden, 0) = 0 AND status = 'published'
       AND departure_date IS NULL AND recurring IS NULL
       AND datetime(COALESCE(published_at, created_at)) < datetime('now', '-21 days')`
  ).run();
  const delNoDate = await env.DB.prepare(
    `DELETE FROM listings
     WHERE COALESCE(hidden, 0) = 0 AND status = 'expired'
       AND departure_date IS NULL AND recurring IS NULL
       AND datetime(COALESCE(published_at, created_at)) < datetime('now', '-28 days')`
  ).run();

  return {
    archived: (upd.meta.changes ?? 0) + (updHidden.meta.changes ?? 0) + (updNoDate.meta.changes ?? 0),
    deleted: (del.meta.changes ?? 0) + (delHidden.meta.changes ?? 0) + (delNoDate.meta.changes ?? 0),
    rolled,
    pruned: prune.meta.changes ?? 0,
    // отдельно — сколько бездатных заявок состарилось (видно в логе cron)
    dateless: (updNoDate.meta.changes ?? 0) + (delNoDate.meta.changes ?? 0),
  };
}

/** Заявка по префиксу id (от 4 символов): «a1b2» из «№ A1B2» на сайте,
 *  короткий id из сообщения бота (#a1b2c3d4) или полный uuid из ссылки. */
export async function findByIdPrefix(env: Env, prefix: string): Promise<Listing[]> {
  const clean = prefix.toLowerCase().replace(/[^0-9a-f-]/g, '');
  if (clean.length < 4 || clean.length > 36) return [];
  const res = await env.DB.prepare('SELECT * FROM listings WHERE id LIKE ?').bind(`${clean}%`).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
}

/** Сколько суток на доске считается «долго» (второй признак подозрительной
 *  заявки в админке, просьба владельца 05.12.2026). Порог отдаётся клиенту
 *  вместе со счётчиком, чтобы надпись «больше 30 дней» не разъезжалась с SQL. */
export const STALE_BOARD_DAYS = 30;

/** Фильтры вкладки «на доске»: '' — всё, 'far' — аномальная дата выезда,
 *  'stale' — долго лежит на доске. `true` принят как 'far' (старый вызов). */
export type BoardFilter = boolean | '' | 'far' | 'stale';

/** Заявки на доске (действующие + архив) — для админ-панели сайта. */
export async function listAdminBoard(
  env: Env,
  limit = 200,
  q?: string,
  filter: BoardFilter = false,
  staleDays = STALE_BOARD_DAYS
): Promise<Listing[]> {
  await ensurePinColumn(env);
  await ensureRecurringColumn(env);
  const mode = filter === true || filter === 'far' ? 'far' : filter === 'stale' ? 'stale' : '';
  // Долго лежит на доске: только действующие (не архив), возраст — от
  // публикации, а для строк без неё — от создания (тот же COALESCE, что в
  // сортировке доски и в чистках). Порог строгий: «больше 30 дней» — это
  // 30 суток и хотя бы секунда. Самые забытые сверху.
  if (mode === 'stale') {
    const days = Math.max(1, Math.floor(staleDays));
    const res = await env.DB.prepare(
      `SELECT * FROM listings
        WHERE status = 'published'
          AND datetime(COALESCE(published_at, created_at)) < datetime('now', '-${days} days')
        ORDER BY datetime(COALESCE(published_at, created_at)) ASC
        LIMIT ?`
    ).bind(limit).all();
    return withHumanViews(env, ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow));
  }
  // только объявления с подозрительно далёкой датой выезда (дальше 90 дней):
  // кнопка «показать все такие» в админке — парсер подставил следующий год
  // дате без года; поиск по контакту в этом режиме не нужен
  if (mode === 'far') {
    const res = await env.DB.prepare(
      `SELECT * FROM listings
       WHERE status IN ('published', 'expired') AND recurring IS NULL
         AND departure_date IS NOT NULL AND departure_date > date('now', '+90 days')
       ORDER BY departure_date DESC LIMIT ?`
    ).bind(limit).all();
    return withHumanViews(env, ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow));
  }
  // поиск по контакту: телефон или @username — как записаны, так и «только цифры»
  // (номер в базе может быть с пробелами и дефисами, а ищут обычно слитно)
  const query = (q ?? '').trim();
  const like = `%${query.toLowerCase()}%`;
  const digits = query.replace(/\D/g, '');
  const where = query
    ? `AND (LOWER(telegram) LIKE ?
         OR phone LIKE ?
         OR LOWER(REPLACE(REPLACE(telegram, '@', ''), ' ', '')) LIKE ?
         ${digits.length >= 4 ? "OR REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', '') LIKE ?" : ''})`
    : '';
  const params = query
    ? [like, like, like, ...(digits.length >= 4 ? [`%${digits}%`] : [])]
    : [];
  const res = await env.DB.prepare(
    `SELECT * FROM listings WHERE status IN ('published', 'expired') ${where}
     ORDER BY (CASE WHEN pinned_until IS NOT NULL AND pinned_until > datetime('now') THEN 0 ELSE 1 END),
              datetime(COALESCE(published_at, created_at)) DESC LIMIT ?`
  ).bind(...params, limit).all();
  return withHumanViews(env, ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow));
}

/* ----- подписка на направление: дайджест новых заявок раз в неделю ----- */

let routeWatchersReady: Promise<void> | null = null;
export function ensureRouteWatchers(env: Env): Promise<void> {
  if (!routeWatchersReady) {
    routeWatchersReady = (async () => {
      await env.DB.batch([
        env.DB.prepare(
          `CREATE TABLE IF NOT EXISTS route_watchers (
             chat_id TEXT NOT NULL,
             from_lc TEXT NOT NULL,
             to_lc TEXT NOT NULL,
             from_city TEXT NOT NULL,
             to_city TEXT NOT NULL,
             created_at TEXT NOT NULL,
             PRIMARY KEY (chat_id, from_lc, to_lc)) WITHOUT ROWID`
        ),
        // Доставка еженедельного дайджеста: одна строка на чат в сутки, ok=0 —
        // Telegram ответил 403 (человек заблокировал бота), подписки сняты.
        // Без этой таблицы «сколько подписок» видно, а «сколько дайджестов
        // реально ушло и сколько чатов отвалилось» — нет (0.4.88).
        env.DB.prepare(
          `CREATE TABLE IF NOT EXISTS route_digest_sends (
             day TEXT NOT NULL, chat_id TEXT NOT NULL,
             routes INTEGER NOT NULL DEFAULT 0, items INTEGER NOT NULL DEFAULT 0,
             ok INTEGER NOT NULL DEFAULT 1, ts TEXT NOT NULL,
             PRIMARY KEY (day, chat_id)) WITHOUT ROWID`
        ),
      ]);
    })();
    routeWatchersReady.catch(() => { routeWatchersReady = null; });
  }
  return routeWatchersReady;
}

/** Подписка на направление: города уже нормализованы вызывающим (бот). */
export async function watchRoute(env: Env, chatId: string, from: string, to: string): Promise<void> {
  await ensureRouteWatchers(env);
  await env.DB.prepare(
    `INSERT OR IGNORE INTO route_watchers (chat_id, from_lc, to_lc, from_city, to_city, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(chatId, from.toLowerCase(), to.toLowerCase(), from, to, new Date().toISOString()).run();
}

export async function unwatchRoute(env: Env, chatId: string, from: string, to: string): Promise<boolean> {
  await ensureRouteWatchers(env);
  const res = await env.DB.prepare(
    'DELETE FROM route_watchers WHERE chat_id = ? AND from_lc = ? AND to_lc = ?'
  ).bind(chatId, from.toLowerCase(), to.toLowerCase()).run();
  return Number((res as { meta?: { changes?: number } }).meta?.changes ?? 0) > 0;
}

export interface RouteWatch { chatId: string; fromCity: string; toCity: string; fromLc: string; toLc: string }

export async function listRouteWatchers(env: Env): Promise<RouteWatch[]> {
  await ensureRouteWatchers(env);
  const res = await env.DB.prepare(
    'SELECT chat_id, from_lc, to_lc, from_city, to_city FROM route_watchers ORDER BY chat_id, from_lc, to_lc'
  ).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    chatId: String(r.chat_id),
    fromLc: String(r.from_lc),
    toLc: String(r.to_lc),
    fromCity: String(r.from_city),
    toCity: String(r.to_city),
  }));
}

export async function listWatchesForChat(env: Env, chatId: string): Promise<RouteWatch[]> {
  return (await listRouteWatchers(env)).filter((w) => w.chatId === chatId);
}

/** Бот заблокирован или чат удалён — подписки такого чата мертвы. */
export async function removeRouteWatcherChat(env: Env, chatId: string): Promise<void> {
  await ensureRouteWatchers(env);
  await env.DB.prepare('DELETE FROM route_watchers WHERE chat_id = ?').bind(chatId).run();
}

/** Записать доставку дайджеста (cron по понедельникам, sendRouteDigests).
 *  Повторный прогон в тот же день не плодит строку: берём максимум по
 *  направлениям/заявкам и «доставлено» перекрывает «не доставлено». */
export async function logRouteDigest(
  env: Env,
  d: { chatId: string; routes: number; items: number; ok: boolean }
): Promise<void> {
  await ensureRouteWatchers(env);
  const now = new Date();
  await env.DB.prepare(
    `INSERT INTO route_digest_sends (day, chat_id, routes, items, ok, ts)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(day, chat_id) DO UPDATE SET
       routes = MAX(routes, excluded.routes), items = MAX(items, excluded.items),
       ok = MAX(ok, excluded.ok), ts = excluded.ts`
  ).bind(
    now.toISOString().slice(0, 10), String(d.chatId),
    Math.max(0, Math.floor(d.routes)), Math.max(0, Math.floor(d.items)),
    d.ok ? 1 : 0, now.toISOString()
  ).run();
}

/** Подписки на направления и доставка дайджестов — цифры для страницы
 *  «Статистика аудитории» (0.4.88). Подписки администраторов бота (ADMIN_IDS)
 *  считаются отдельно и в «подписчиков» не входят: владелец проверяет команду
 *  сам, а вопрос был «сколько /watch прописали и смотрят (админы не в счёт)». */
export async function gatherWatchStats(env: Env, days = 7): Promise<WatchStats> {
  await ensureRouteWatchers(env);
  const period = Math.max(1, Math.floor(days));
  const from = lastDays(period)[0]!;
  // ADMIN_IDS — числа; всё, что не число, в SQL не пускаем (срежем мусор)
  const adminIds = admins(env).filter((id) => /^\d+$/.test(id.trim())).map((id) => id.trim());
  const holes = adminIds.map(() => '?').join(', ');
  const notAdmin = adminIds.length > 0 ? `AND chat_id NOT IN (${holes})` : '';
  const onlyAdmin = adminIds.length > 0 ? `WHERE chat_id IN (${holes})` : 'WHERE 0';
  const peopleRes = adminIds.length > 0
    ? await env.DB.prepare(
      `SELECT COUNT(DISTINCT chat_id) AS chats, COUNT(*) AS routes,
              SUM(CASE WHEN datetime(created_at) >= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS fresh
       FROM route_watchers WHERE 1 = 1 ${notAdmin}`
    ).bind(...adminIds).first()
    : await env.DB.prepare(
      `SELECT COUNT(DISTINCT chat_id) AS chats, COUNT(*) AS routes,
              SUM(CASE WHEN datetime(created_at) >= datetime('now', '-7 days') THEN 1 ELSE 0 END) AS fresh
       FROM route_watchers`
    ).first();
  const [adminRes, topRes, sentRes, droppedRes] = await Promise.all([
    adminIds.length > 0
      ? env.DB.prepare(`SELECT COUNT(DISTINCT chat_id) AS chats FROM route_watchers ${onlyAdmin}`).bind(...adminIds).first()
      : Promise.resolve(null),
    env.DB.prepare(
      `SELECT from_city, to_city, COUNT(DISTINCT chat_id) AS n FROM route_watchers
       WHERE 1 = 1 ${notAdmin} GROUP BY from_city, to_city ORDER BY n DESC, from_city LIMIT 8`
    ).bind(...adminIds).all(),
    env.DB.prepare(
      `SELECT COUNT(*) AS sent, COUNT(DISTINCT chat_id) AS chats,
              COALESCE(SUM(routes), 0) AS routes, COALESCE(SUM(items), 0) AS items
       FROM route_digest_sends WHERE ok = 1 AND day >= ? ${notAdmin}`
    ).bind(from, ...adminIds).first(),
    env.DB.prepare(
      `SELECT COUNT(DISTINCT chat_id) AS n FROM route_digest_sends
       WHERE ok = 0 AND day >= ? ${notAdmin} AND chat_id NOT IN
         (SELECT chat_id FROM route_digest_sends WHERE ok = 1 AND day >= ?)`
    ).bind(from, ...adminIds, from).first(),
  ]);
  const num = (row: unknown, key: string): number => Number(((row ?? {}) as Record<string, unknown>)[key] ?? 0);
  return {
    watchers: num(peopleRes, 'chats'),
    adminWatchers: num(adminRes, 'chats'),
    routes: num(peopleRes, 'routes'),
    newRoutes7: num(peopleRes, 'fresh'),
    top: ((topRes?.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
      from: String(r.from_city ?? ''), to: String(r.to_city ?? ''), watchers: Number(r.n ?? 0),
    })),
    digestsSent: num(sentRes, 'sent'),
    digestChats: num(sentRes, 'chats'),
    digestRoutes: num(sentRes, 'routes'),
    digestItems: num(sentRes, 'items'),
    dropped: num(droppedRes, 'n'),
  };
}

/** Новые живые заявки направления за окно суток — тело еженедельного дайджеста. */
export async function listNewListingsForRoute(
  env: Env, fromLc: string, toLc: string, days = 7, limit = 3
): Promise<Listing[]> {
  const window = Math.max(1, Math.floor(days));
  const res = await env.DB.prepare(
    `SELECT * FROM listings
      WHERE from_city_lc = ? AND to_city_lc = ? AND status = 'published'
        AND datetime(COALESCE(published_at, created_at)) >= datetime('now', '-${window} days')
      ORDER BY datetime(COALESCE(published_at, created_at)) DESC
      LIMIT ?`
  ).bind(fromLc, toLc, Math.min(10, Math.max(1, limit))).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
}

/** Тот же джойн «живых», что в медиаките, плюс срез по списку стран
 *  владельца (настройка stats:excluded_countries). По умолчанию списка нет —
 *  возвращается чистый LIVE_JOIN: по стране не срезан никто. */
async function liveJoin(env: Env): Promise<string> {
  const cut = excludedCountrySql(await excludedCountries(env));
  return cut ? `${LIVE_JOIN} ${cut}` : LIVE_JOIN;
}

/** «Просмотры карточек людьми» для медиакита — те же «люди», что в отчёте
 *  «Самые просматриваемые»: визит, подтверждённый JS-маячком (LIVE_JOIN),
 *  без роботов, без визитов владельца и без браузерных автоматов. Окно —
 *  последние `days` суток, как у соседней плитки «новых заявок за 30 дней».
 *  До 0.4.85 медиакит считал это число без джойна с маячком и вообще без
 *  окна: превью ссылок в мессенджерах и прочие загрузки /item без
 *  JavaScript попадали в «людей», а счётчик рос бесконечно («накапливаются
 *  с момента включения»), из-за чего разница за месяц выглядела как
 *  кратный рост аудитории (письмо владельца 09.12.2026). */
export async function countHumanItemViews(env: Env, days = 30): Promise<number> {
  const window = Math.max(1, Math.floor(days));
  const live = await liveJoin(env);
  /* Грубая граница по индексируемому столбцу day (15.12.2026: /mediakit
     открывался 5+ секунд). Точное окно по ts остаётся прежним — методика не
     меняется, — но без границы по day SQLite читал всю stat_item_views: она
     хранит 400 суток, а в окне отчёта только последние 30. day пишется тем же
     мигом, что и ts (UTC), запас в двое суток покрывает расхождение суток и
     момента внутри них, поэтому в выборку попадают ровно те же строки. */
  const coarseDay = new Date(Date.now() - (window + 2) * 86400000).toISOString().slice(0, 10);
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS v FROM stat_item_views v
       ${live}
      WHERE v.bot = 0 AND v.own = 0 AND v.day >= ?
        AND datetime(v.ts) >= datetime('now', '-${window} days')`
  ).bind(coarseDay).first<Record<string, unknown> | null>().catch(() => null);
  return Number(row?.v ?? 0);
}

/**
 * Просмотры заявок людьми в строках вкладки «на доске» — те же числа, что в
 * отчёте «Самые просматриваемые» (stat_item_views + LIVE_JOIN). Владелец
 * сверял отчёт с вкладкой и видел расхождение вдесятеро: сырой счётчик
 * listings.views крутится только на кликах внутри сайта, а отчёт считает все
 * живые заходы. Одно число в двух местах убирает вопрос «кто врёт».
 * Сбой (таблицы статистики ещё нет) — строки остаются как есть.
 */
async function withHumanViews(env: Env, rows: Listing[]): Promise<Listing[]> {
  if (rows.length === 0) return rows;
  try {
    const ids = rows.map((r) => r.id);
    const ph = ids.map(() => '?').join(', ');
    const live = await liveJoin(env);
    const res = await env.DB.prepare(
      `SELECT v.listing_id, COUNT(*) AS n
         FROM stat_item_views v
         ${live}
        WHERE v.bot = 0 AND v.own = 0 AND v.listing_id IN (${ph})
        GROUP BY v.listing_id`
    ).bind(...ids).all();
    const n = new Map<string, number>();
    for (const r of (res.results ?? []) as Array<Record<string, unknown>>) {
      n.set(String(r.listing_id), Number(r.n ?? 0));
    }
    return rows.map((r) => ({ ...r, views: n.get(r.id) ?? 0 }));
  } catch {
    return rows;
  }
}

/**
 * Все заявки для выгрузки в таблицу — любые статусы, не только доска.
 *
 * Отдельная функция, потому что listAdminBoard отдаёт лишь published+expired
 * и режется 200 строками под интерфейс, а в таблице хочется видеть всё: и
 * очередь модерации, и отклонённые, и архив — со статусом в колонке.
 * Сортировка по дате выезда вниз: свежие рейсы сверху, заявки без даты уходят
 * в конец (в SQLite NULL при DESC последний).
 */
export async function listAllForExport(
  env: Env,
  limit = 5000,
  status?: ListingStatus,
): Promise<Listing[]> {
  await ensurePinColumn(env);
  await ensureRecurringColumn(env);
  const sql = status
    ? `SELECT * FROM listings WHERE status = ?
       ORDER BY departure_date DESC, created_at DESC LIMIT ?`
    : `SELECT * FROM listings
       ORDER BY departure_date DESC, created_at DESC LIMIT ?`;
  const stmt = env.DB.prepare(sql);
  const res = status ? await stmt.bind(status, limit).all() : await stmt.bind(limit).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
}

/** Сколько объявлений с подозрительно далёкой датой выезда — раздельно:
 *  на доске (published — их уберёт кнопка «убрать все такие») и уже
 *  в архиве (expired — фильтр их только показывает). Раньше счётчик
 *  смешивал статусы: после архивации строка говорила «N объявлений»,
 *  а кнопка отвечала «Убрано в архив: 0» — все N уже были в архиве. */
/** Сколько объявлений лежит на доске дольше `days` суток и сколько дней
 *  самому старому из них — числа для строки «⏳ Больше N дней на доске».
 *  Считаем только published: архивные лежать и должны. */
export async function countStaleBoard(
  env: Env,
  days = STALE_BOARD_DAYS
): Promise<{ total: number; oldestDays: number | null; days: number }> {
  const threshold = Math.max(1, Math.floor(days));
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, MIN(COALESCE(published_at, created_at)) AS oldest
       FROM listings
      WHERE status = 'published'
        AND datetime(COALESCE(published_at, created_at)) < datetime('now', '-${threshold} days')`
  ).first<Record<string, unknown> | null>();
  const total = Number(row?.n ?? 0);
  const oldest = row?.oldest ? String(row.oldest) : null;
  // в базе ISO с «Z» (created_at = new Date().toISOString()); без суффикса
  // Date разобрал бы строку как местное время и возраст съехал бы на часы
  const ts = oldest ? new Date(/Z|[+-]\d{2}:?\d{2}$/.test(oldest) ? oldest : `${oldest}Z`).getTime() : NaN;
  const oldestDays = Number.isFinite(ts) ? Math.max(0, Math.floor((Date.now() - ts) / 86400000)) : null;
  return { total, oldestDays, days: threshold };
}

export async function countFarDepartures(env: Env): Promise<{ published: number; archived: number }> {
  await ensureRecurringColumn(env);
  const row = await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END) AS published,
       SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) AS archived
     FROM listings
     WHERE recurring IS NULL
       AND departure_date IS NOT NULL AND departure_date > date('now', '+90 days')`
  ).first<Record<string, unknown> | null>();
  return { published: Number(row?.published ?? 0), archived: Number(row?.archived ?? 0) };
}

/** Редактирование заявки в админ-панели: обновляет поля и возвращает обновлённую заявку. */
export async function updateListing(
  env: Env,
  id: string,
  patch: Partial<Pick<ListingInput,
    'type' | 'fromCity' | 'toCity' | 'departureDate' | 'recurring' | 'weightKg' | 'price' | 'description' | 'telegram' | 'phone'>>
): Promise<Listing | null> {
  await ensureSearchColumns(env);
  await ensureRecurringColumn(env);
  // Те же правила, что при создании: контакты без дублей и каждый в своём поле
  const { telegram, phone } = normalizeContacts(patch.telegram, patch.phone);
  // Цепочка промежуточных городов: в админ-форме полей цепочки нет, поэтому
  // правка ГОРОДОВ схлопывает её в обычную пару (старая цепочка врала бы про
  // новый маршрут), а правка остальных полей (цена, описание…) цепочку бережёт.
  const before = (await env.DB.prepare(
    'SELECT from_city, to_city, stops, route_lc, from_stops_lc, to_stops_lc FROM listings WHERE id = ?'
  ).bind(id).first()) as Record<string, unknown> | null;
  if (!before) return null;
  const citiesChanged =
    String(before.from_city ?? '') !== (patch.fromCity ?? '') ||
    String(before.to_city ?? '') !== (patch.toCity ?? '');
  const res = await env.DB.prepare(
    `UPDATE listings SET
       type = ?, from_city = ?, to_city = ?, departure_date = ?, recurring = ?, weight_kg = ?,
       price = ?, description = ?, telegram = ?, phone = ?,
       from_city_lc = ?, to_city_lc = ?, description_lc = ?,
       stops = ?, route_lc = ?, from_stops_lc = ?, to_stops_lc = ?
     WHERE id = ?`
  ).bind(
    patch.type ?? 'offer', patch.fromCity ?? '', patch.toCity ?? '',
    patch.departureDate ?? null, patch.recurring ?? null, patch.weightKg ?? null, patch.price ?? null,
    patch.description ?? '', telegram, phone,
    (patch.fromCity ?? '').toLowerCase(), (patch.toCity ?? '').toLowerCase(),
    (patch.description ?? '').toLowerCase(),
    citiesChanged ? null : before.stops ?? null,
    citiesChanged ? null : before.route_lc ?? null,
    citiesChanged ? null : before.from_stops_lc ?? null,
    citiesChanged ? null : before.to_stops_lc ?? null,
    id
  ).run();
  if ((res.meta.changes ?? 0) === 0) return null;
  const row = (await env.DB.prepare('SELECT * FROM listings WHERE id = ?').bind(id).first()) as
    | Record<string, unknown>
    | null;
  if (row) {
    // правка меняет и карточку, и страницу маршрута (города могли смениться)
    await queuePaths(env, listingPaths(String(row.id), String(row.from_city ?? ''), String(row.to_city ?? '')))
      .catch(() => undefined);
  }
  return row ? mapRow(row) : null;
}

/** «Ведро» отклонённых: заявка со статусом rejected остаётся в базе и видна
 *  админу на вкладке «отклонённые» — можно пересмотреть текст и подтянуть
 *  фильтры (что и зачем отклоняется). Плюс причины: duplicate/reports/admin. */
export interface RejectedItem {
  id: string; type: string; fromCity: string; toCity: string; departureDate: string | null;
  description: string; phone: string | null; telegram: string | null;
  price: string | null; weightKg: number | null;
  source: string; sourceChat: string | null; rejectReason: string | null;
  createdAt: string; publishedAt: string | null;
}

export async function listRejected(env: Env, limit = 200): Promise<RejectedItem[]> {
  const res = await env.DB.prepare(
    `SELECT id, type, from_city, to_city, departure_date, description, phone, telegram,
            price, weight_kg, source, source_chat, reject_reason, created_at, published_at
     FROM listings WHERE status = 'rejected' ORDER BY created_at DESC LIMIT ?`
  ).bind(Math.min(500, Math.max(1, limit))).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    type: String(r.type ?? ''),
    fromCity: String(r.from_city ?? ''),
    toCity: String(r.to_city ?? ''),
    departureDate: r.departure_date ? String(r.departure_date) : null,
    description: String(r.description ?? ''),
    phone: r.phone ? String(r.phone) : null,
    telegram: r.telegram ? String(r.telegram) : null,
    price: r.price ? String(r.price) : null,
    weightKg: r.weight_kg != null ? Number(r.weight_kg) : null,
    source: String(r.source ?? ''),
    sourceChat: r.source_chat ? String(r.source_chat) : null,
    rejectReason: r.reject_reason ? String(r.reject_reason) : null,
    createdAt: String(r.created_at ?? ''),
    publishedAt: r.published_at ? String(r.published_at) : null,
  }));
}

/** Вычистить ведро целиком (кнопка в админке). */
export async function clearRejected(env: Env): Promise<number> {
  const res = await env.DB.prepare("DELETE FROM listings WHERE status = 'rejected'").run();
  return res.meta.changes ?? 0;
}

/** Cron: отклонённые старше 90 дней не нужны никому. */
export async function pruneRejected(env: Env): Promise<void> {
  await env.DB.prepare(
    "DELETE FROM listings WHERE status = 'rejected' AND datetime(COALESCE(published_at, created_at)) < datetime('now', '-90 days')"
  ).run();
}

/** Разово создать таблицу chat_links, если её нет (тот же DDL, что в миграции 0002).
 *  Идемпотентно: IF NOT EXISTS, существующие данные не затрагиваются. */
export async function ensureChatLinksTable(env: Env): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS chat_links (
       chat_id TEXT PRIMARY KEY,
       url TEXT NOT NULL,
       updated_at TEXT NOT NULL DEFAULT (datetime('now'))
     ) WITHOUT ROWID`
  ).run();
}

/** Таблица «хочу узнать, когда заявку опубликуют»: ссылку на бота с
 *  ?start=watch_<id> человек получает после подачи заявки с сайта (по желанию).
 *  Одноразовая: после публикации запись забирается и удаляется. */
export async function ensureWatchersTable(env: Env): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS listing_watchers (
       listing_id TEXT NOT NULL,
       chat_id TEXT NOT NULL,
       created_at TEXT NOT NULL,
       PRIMARY KEY (listing_id, chat_id)
     ) WITHOUT ROWID`
  ).run();
}

export async function addWatcher(env: Env, listingId: string, chatId: string): Promise<void> {
  await ensureWatchersTable(env);
  await env.DB.prepare(
    'INSERT OR IGNORE INTO listing_watchers (listing_id, chat_id, created_at) VALUES (?, ?, ?)'
  ).bind(listingId, chatId, new Date().toISOString()).run();
}

/** Наблюдатели заявки (кому сообщить, когда опубликуют). */
export async function listWatchers(env: Env, listingId: string): Promise<string[]> {
  await ensureWatchersTable(env);
  const res = await env.DB.prepare(
    'SELECT chat_id FROM listing_watchers WHERE listing_id = ?'
  ).bind(listingId).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.chat_id));
}

/** Убрать наблюдателя — только после успешной отправки: сбой сети не должен
 *  съедать уведомление (человек нажал кнопку, а сообщения так и не будет). */
export async function removeWatcher(env: Env, listingId: string, chatId: string): Promise<void> {
  await ensureWatchersTable(env);
  await env.DB.prepare(
    'DELETE FROM listing_watchers WHERE listing_id = ? AND chat_id = ?'
  ).bind(listingId, chatId).run();
}

/** Статистика форум-канала: сколько заявок ушло в каждую комнату (тему).
 *  Считаем по направлениям — видно, какую комнату дробить, какую сливать. */
export interface ForumStat {
  routeKey: string; fromCity: string; toCity: string;
  thread: number; posts: number; lastAt: string;
}

export async function ensureForumStatsTable(env: Env): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS forum_stats (
       route_key TEXT PRIMARY KEY,
       from_city TEXT NOT NULL,
       to_city TEXT NOT NULL,
       thread INTEGER NOT NULL,
       posts INTEGER NOT NULL DEFAULT 0,
       last_at TEXT NOT NULL
     ) WITHOUT ROWID`
  ).run();
}

/** События публикаций (по строчке на публикацию): по ним админка считает
 *  «какой % заявок доходит до канала» за период — forum_stats только счётчик. */
export async function ensureForumStatEventsTable(env: Env): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS forum_stat_events (
       id INTEGER PRIMARY KEY AUTOINCREMENT,
       route_key TEXT NOT NULL,
       from_city TEXT NOT NULL,
       to_city TEXT NOT NULL,
       thread INTEGER NOT NULL,
       created_at TEXT NOT NULL
     )`
  ).run();
  await env.DB.prepare(
    'CREATE INDEX IF NOT EXISTS idx_forum_stat_events_at ON forum_stat_events(created_at)'
  ).run();
}

/** +1 публикация направления в комнату (тема могла перенастроиться — обновляем). */
export async function bumpForumStat(
  env: Env, routeKey: string, fromCity: string, toCity: string, thread: number
): Promise<void> {
  await ensureForumStatsTable(env);
  await ensureForumStatEventsTable(env);
  const now = new Date().toISOString();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO forum_stats (route_key, from_city, to_city, thread, posts, last_at)
       VALUES (?, ?, ?, ?, 1, ?)
       ON CONFLICT(route_key) DO UPDATE SET
         posts = posts + 1, thread = excluded.thread, last_at = excluded.last_at`
    ).bind(routeKey, fromCity, toCity, thread, now),
    env.DB.prepare(
      `INSERT INTO forum_stat_events (route_key, from_city, to_city, thread, created_at)
       VALUES (?, ?, ?, ?, ?)`
    ).bind(routeKey, fromCity, toCity, thread, now),
  ]);
}

export async function listForumStats(env: Env, limit = 200): Promise<ForumStat[]> {
  await ensureForumStatsTable(env);
  const res = await env.DB.prepare(
    'SELECT * FROM forum_stats ORDER BY posts DESC, last_at DESC LIMIT ?'
  ).bind(Math.min(500, Math.max(1, limit))).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    routeKey: String(r.route_key),
    fromCity: String(r.from_city),
    toCity: String(r.to_city),
    thread: Number(r.thread),
    posts: Number(r.posts ?? 0),
    lastAt: String(r.last_at ?? ''),
  }));
}

export interface ForumStatEventRow {
  thread: number;
  routeKey: string;
  fromCity: string;
  toCity: string;
  posts: number;
}

/** Публикации в форум-канал за период (sinceIso = null — за всё время),
 *  сгруппированные по темам и направлениям. */
export async function listForumStatEvents(env: Env, sinceIso: string | null): Promise<ForumStatEventRow[]> {
  await ensureForumStatEventsTable(env);
  const stmt = env.DB.prepare(
    `SELECT thread, route_key, from_city, to_city, COUNT(*) AS posts
     FROM forum_stat_events ${sinceIso ? 'WHERE created_at >= ?' : ''}
     GROUP BY thread, route_key, from_city, to_city`
  );
  const res = await (sinceIso ? stmt.bind(sinceIso) : stmt).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    thread: Number(r.thread),
    routeKey: String(r.route_key),
    fromCity: String(r.from_city),
    toCity: String(r.to_city),
    posts: Number(r.posts ?? 0),
  }));
}

/** Сброс статистики форум-канала: комнаты перенастроили (/здесь) — прежние
 *  счётчики и события описывают уже неактуальные комнаты. Обнуляем обе
 *  таблицы (сводную и события) и копим заново; сами заявки, публикации
 *  на доске и настройки комнат не затрагиваются. */
export async function resetForumStats(env: Env): Promise<void> {
  await ensureForumStatsTable(env);
  await ensureForumStatEventsTable(env);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM forum_stats'),
    env.DB.prepare('DELETE FROM forum_stat_events'),
  ]);
}

/** Заявки за период: сколько пришло (любой статус) и сколько опубликовано —
 *  база для «% заявок, дошедших до канала». sinceIso = null — за всё время. */
export async function listingFlowCounts(
  env: Env, sinceIso: string | null
): Promise<{ arrived: number; published: number }> {
  const since = sinceIso ?? '0000-01-01';
  const row = await env.DB.prepare(
    `SELECT
       SUM(CASE WHEN created_at >= ?1 THEN 1 ELSE 0 END) AS arrived,
       SUM(CASE WHEN published_at IS NOT NULL AND published_at >= ?1 THEN 1 ELSE 0 END) AS published
     FROM listings`
  ).bind(since).first<Record<string, unknown> | null>();
  return {
    arrived: Number(row?.arrived ?? 0),
    published: Number(row?.published ?? 0),
  };
}

/* ------------------------------------------------------------------ */
/* Счётчики автоодобрения (админка → «итоги», блок «Автоодобрение»)     */
/* ------------------------------------------------------------------ */

/**
 * Что случилось с заявкой в конвейере автопубликации. Имена совпадают с
 * колонками auto_pub_days и потому идут в SQL без экранирования: список
 * закрытый, пользовательского ввода здесь не бывает (bumpAutoPubStat на
 * всякий случай сверяет имя со списком).
 *
 * Зачем отдельные счётчики, а не выборка из listings: точный дубль заявку
 * НЕ создаёт (см. createListingSafe), то есть строки в базе нет вовсе, —
 * посчитать такие события задним числом неоткуда. Плюс история: заявки
 * удаляются cron'ом, а счётчик дня остаётся.
 */
export type AutoPubEvent =
  | 'admin_arrived' | 'auto_published' | 'held' | 'dup_skipped' | 'rejected_no_contact';

const AUTO_PUB_EVENTS: readonly AutoPubEvent[] = [
  'admin_arrived', 'auto_published', 'held', 'dup_skipped', 'rejected_no_contact',
];

let autoPubTablesReady: Promise<void> | null = null;

/** Таблицы счётчиков воркер создаёт на лету (как chat_links и forum_stats):
 *  на проде миграцию 0012 могут применить позже деплоя. CREATE TABLE
 *  IF NOT EXISTS идемпотентен, существующие счётчики не затрагивает. */
export function ensureAutoPubTables(env: Env): Promise<void> {
  if (!autoPubTablesReady) {
    autoPubTablesReady = (async () => {
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS auto_pub_days (
           day TEXT PRIMARY KEY,
           admin_arrived INTEGER NOT NULL DEFAULT 0,
           auto_published INTEGER NOT NULL DEFAULT 0,
           held INTEGER NOT NULL DEFAULT 0,
           dup_skipped INTEGER NOT NULL DEFAULT 0,
           rejected_no_contact INTEGER NOT NULL DEFAULT 0
         ) WITHOUT ROWID`
      ).run();
      await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS auto_pub_reasons (
           day TEXT NOT NULL,
           code TEXT NOT NULL,
           n INTEGER NOT NULL DEFAULT 0,
           PRIMARY KEY (day, code)) WITHOUT ROWID`
      ).run();
    })();
    autoPubTablesReady.catch(() => { autoPubTablesReady = null; });
  }
  return autoPubTablesReady;
}

/** +1 к счётчику дня. День по МСК — как в остальной статистике сайта. */
export async function bumpAutoPubStat(
  env: Env,
  event: AutoPubEvent,
  day: string = mskTodayIso()
): Promise<void> {
  if (!AUTO_PUB_EVENTS.includes(event)) return; // опечатка в имени не должна ломать SQL
  await ensureAutoPubTables(env);
  await env.DB.prepare(
    `INSERT INTO auto_pub_days (day, ${event}) VALUES (?, 1)
     ON CONFLICT(day) DO UPDATE SET ${event} = ${event} + 1`
  ).bind(day).run();
}

/** +1 к признаку сомнения, из-за которого автопубликация задержала заявку.
 *  Одна заявка с тремя сомнениями даст +1 в held и по единице на каждый признак. */
export async function bumpAutoPubReason(
  env: Env,
  code: string,
  day: string = mskTodayIso()
): Promise<void> {
  if (!/^[a-z_]{3,32}$/.test(code)) return;
  await ensureAutoPubTables(env);
  await env.DB.prepare(
    `INSERT INTO auto_pub_reasons (day, code, n) VALUES (?, ?, 1)
     ON CONFLICT(day, code) DO UPDATE SET n = n + 1`
  ).bind(day, code).run();
}

/**
 * Записать в счётчики, чем кончилась заявка в конвейере автопубликации.
 * Отдельная функция, чтобы правило «что считаем» жило в одном месте:
 *  - отклонено без контакта — считаем у всех источников (правило общее);
 *  - заявки от админских аккаунтов — считаем приход и исход: опубликована
 *    автоматически или задержана (и почему);
 *  - прочее (AUTO_APPROVE=1, скрытая заявка с сайта) попадает только в приход,
 *    поэтому admin_arrived ≥ auto_published + held: разница видна в админке.
 */
export async function countAutoPublish(
  env: Env,
  input: Pick<ListingInput, 'byAdmin'>,
  auto: { status: 'rejected' | 'published'; hidden: boolean } | null,
  verdict: AutoPublishVerdict | null
): Promise<void> {
  if (auto?.status === 'rejected') await bumpAutoPubStat(env, 'rejected_no_contact');
  if (!input.byAdmin) return;
  await bumpAutoPubStat(env, 'admin_arrived');
  if (verdict?.publish) {
    await bumpAutoPubStat(env, 'auto_published');
    return;
  }
  if (verdict && verdict.doubts.length > 0) {
    await bumpAutoPubStat(env, 'held');
    for (const code of new Set(verdict.doubts.map((d) => d.code))) {
      await bumpAutoPubReason(env, code);
    }
  }
}

/** Итоги одного дня. */
export interface AutoPubDay {
  day: string;
  adminArrived: number;
  autoPublished: number;
  held: number;
  dupSkipped: number;
  rejectedNoContact: number;
}

export interface AutoPublishStats {
  /** Ширина окна в днях; 0 — за всё время. */
  days: number;
  /** Первый день окна (включительно) — показываем в админке, чтобы период не врал. */
  since: string;
  /** По дням, старые → новые. */
  byDay: AutoPubDay[];
  totals: Omit<AutoPubDay, 'day'>;
  /** Почему задерживали: по убыванию количества. */
  reasons: Array<{ code: string; note: string; n: number }>;
}

/**
 * Сводка автоодобрения за последние `days` дней (0 — за всё время).
 * «За 7 дней» — сегодня и шесть предыдущих: окно в семь календарных суток.
 */
export async function autoPublishStats(env: Env, days: number): Promise<AutoPublishStats> {
  await ensureAutoPubTables(env);
  const since = days > 0 ? mskDayIso(Date.now() - (days - 1) * 86_400_000) : '0000-01-01';
  const [dayRes, reasonRes] = await Promise.all([
    env.DB.prepare('SELECT * FROM auto_pub_days WHERE day >= ? ORDER BY day ASC LIMIT 400').bind(since).all(),
    env.DB.prepare(
      'SELECT code, SUM(n) AS n FROM auto_pub_reasons WHERE day >= ? GROUP BY code ORDER BY n DESC LIMIT 30'
    ).bind(since).all(),
  ]);
  const num = (v: unknown) => Number(v ?? 0);
  const byDay: AutoPubDay[] = ((dayRes.results ?? []) as unknown as Array<Record<string, unknown>>)
    .map((r) => ({
      day: String(r.day),
      adminArrived: num(r.admin_arrived),
      autoPublished: num(r.auto_published),
      held: num(r.held),
      dupSkipped: num(r.dup_skipped),
      rejectedNoContact: num(r.rejected_no_contact),
    }));
  const totals = byDay.reduce<Omit<AutoPubDay, 'day'>>(
    (acc, d) => ({
      adminArrived: acc.adminArrived + d.adminArrived,
      autoPublished: acc.autoPublished + d.autoPublished,
      held: acc.held + d.held,
      dupSkipped: acc.dupSkipped + d.dupSkipped,
      rejectedNoContact: acc.rejectedNoContact + d.rejectedNoContact,
    }),
    { adminArrived: 0, autoPublished: 0, held: 0, dupSkipped: 0, rejectedNoContact: 0 }
  );
  const reasons = ((reasonRes.results ?? []) as unknown as Array<Record<string, unknown>>)
    .map((r) => ({ code: String(r.code), note: doubtLabel(String(r.code)), n: num(r.n) }))
    .filter((r) => r.n > 0);
  return { days: Math.max(0, Math.floor(days)), since, byDay, totals, reasons };
}

/** Публичные ссылки на чаты-источники (админ задаёт вручную): id чата → ссылка t.me/… */
export async function getChatLinks(env: Env): Promise<Record<string, string>> {
  const res = await env.DB.prepare('SELECT chat_id, url FROM chat_links').all();
  const out: Record<string, string> = {};
  for (const row of (res.results ?? []) as Array<Record<string, unknown>>) {
    if (typeof row.chat_id === 'string' && typeof row.url === 'string' && row.url) out[row.chat_id] = row.url;
  }
  return out;
}

/** Сохранить публичную ссылку на чат (пустая строка — убрать ссылку). */
export async function upsertChatLink(env: Env, chatId: string, url: string): Promise<void> {
  if (!url) {
    await env.DB.prepare('DELETE FROM chat_links WHERE chat_id = ?').bind(chatId).run();
    return;
  }
  await env.DB.prepare(
    `INSERT INTO chat_links (chat_id, url, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(chat_id) DO UPDATE SET url = excluded.url, updated_at = excluded.updated_at`
  ).bind(chatId, url, new Date().toISOString()).run();
}

/** Чаты-источники для админки: сколько из них заявок и какая ссылка задана. */
export async function listSourceChats(
  env: Env
): Promise<Array<{ chatId: string; title: string | null; count: number; url: string | null }>> {
  const res = await env.DB.prepare(
    `SELECT l.source_chat_id AS chatId, MAX(l.source_chat) AS title, COUNT(*) AS cnt, cl.url AS url
     FROM listings l LEFT JOIN chat_links cl ON cl.chat_id = l.source_chat_id
     WHERE l.source_chat_id IS NOT NULL AND l.source_chat_id LIKE '-%'
     GROUP BY l.source_chat_id ORDER BY cnt DESC LIMIT 100`
  ).all();
  return ((res.results ?? []) as Array<Record<string, unknown>>).map((r) => ({
    chatId: typeof r.chatId === 'string' ? r.chatId : '',
    title: typeof r.title === 'string' ? r.title : null,
    count: Number(r.cnt ?? 0),
    url: typeof r.url === 'string' ? r.url : null,
  }));
}

/** Связи заявки: встречные рейсы, тот же маршрут (±3 дня), другие заявки того же контакта. */
export async function findRelated(
  env: Env,
  l: Listing,
  opts: { includePending?: boolean } = {}
): Promise<{ reverse: Listing[]; same: Listing[]; sameContact: Listing[] }> {
  const statuses = opts.includePending
    ? "('published', 'expired', 'pending')"
    : "('published', 'expired')";
  const run = async (sql: string, ...params: (string | number | null)[]): Promise<Listing[]> => {
    const res = await env.DB.prepare(sql).bind(...params).all();
    return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
  };
  const reverse = await run(
    `SELECT * FROM listings WHERE status IN ${statuses} AND id <> ? AND from_city = ? AND to_city = ?
     ORDER BY datetime(COALESCE(published_at, created_at)) DESC LIMIT 5`,
    l.id, l.toCity, l.fromCity
  );
  const same = l.departureDate
    ? await run(
        `SELECT * FROM listings WHERE status IN ${statuses} AND id <> ? AND from_city = ? AND to_city = ?
         AND departure_date IS NOT NULL AND ABS(julianday(departure_date) - julianday(?)) <= 3
         ORDER BY departure_date LIMIT 5`,
        l.id, l.fromCity, l.toCity, l.departureDate)
    : await run(
        `SELECT * FROM listings WHERE status IN ${statuses} AND id <> ? AND from_city = ? AND to_city = ?
         ORDER BY datetime(COALESCE(published_at, created_at)) DESC LIMIT 5`,
        l.id, l.fromCity, l.toCity);
  const sameContact = await run(
    `SELECT * FROM listings WHERE status IN ${statuses} AND id <> ?
     AND ((telegram IS NOT NULL AND telegram = ?) OR (phone IS NOT NULL AND phone = ?))
     ORDER BY datetime(COALESCE(published_at, created_at)) DESC LIMIT 5`,
    l.id, l.telegram ?? '', l.phone ?? ''
  );
  return { reverse, same, sameContact };
}

/** Полное удаление заявки (админ-панель): вместе с жалобами и отметками обработанных сообщений. */
export async function deleteListing(env: Env, id: string): Promise<boolean> {
  const res = await env.DB.batch([
    env.DB.prepare('DELETE FROM reports WHERE listing_id = ?').bind(id),
    env.DB.prepare('DELETE FROM tg_seen WHERE listing_id = ?').bind(id),
    env.DB.prepare('DELETE FROM listings WHERE id = ?').bind(id),
  ]);
  return Number(res[2]?.meta.changes ?? 0) > 0;
}

export async function addReport(env: Env, listingId: string, reason: string | null, ip: string | null): Promise<{ ok: boolean; autoRejected: boolean; count: number }> {
  const listing = await getListingById(env, listingId);
  // Жаловаться можно и на архивную заявку: она неделю висит по ссылке, автору
  // всё ещё пишут. Раньше принимались только 'published' — кнопка на странице
  // архивной заявки отвечала «не получилось отправить жалобу».
  if (!listing || (listing.status !== 'published' && listing.status !== 'expired')) {
    return { ok: false, autoRejected: false, count: 0 };
  }

  await env.DB.prepare(
    'INSERT INTO reports (id, listing_id, reason, reporter_ip, created_at) VALUES (?, ?, ?, ?, ?)'
  ).bind(crypto.randomUUID(), listingId, reason, ip, new Date().toISOString()).run();

  const countRes = await env.DB.prepare('SELECT COUNT(*) AS n FROM reports WHERE listing_id = ?').bind(listingId).first();
  const count = Number((countRes as { n?: number } | null)?.n ?? 0);
  let autoRejected = false;
  if (count >= 3) {
    await updateListingStatus(env, listingId, 'rejected', 'reports');
    autoRejected = true;
  }
  return { ok: true, autoRejected, count };
}

export async function markSeen(env: Env, chatId: string, messageId: number): Promise<boolean> {
  const res = await env.DB.prepare(
    'INSERT OR IGNORE INTO tg_seen (chat_id, message_id, seen_at) VALUES (?, ?, ?)'
  ).bind(chatId, messageId, new Date().toISOString()).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function getSeenListing(env: Env, chatId: string, messageId: number): Promise<string | null> {
  const row = (await env.DB.prepare(
    'SELECT listing_id FROM tg_seen WHERE chat_id = ? AND message_id = ?'
  ).bind(chatId, messageId).first()) as { listing_id?: string } | null;
  return row?.listing_id ? row.listing_id : null;
}

export async function setSeenListing(env: Env, chatId: string, messageId: number, listingId: string): Promise<void> {
  await env.DB.prepare(
    'UPDATE tg_seen SET listing_id = ? WHERE chat_id = ? AND message_id = ?'
  ).bind(listingId, chatId, messageId).run();
}

/** Дозаписать происхождение заявки (username чата, тему форума, номер сообщения).
 *  Радар шлёт ссылку на исходное сообщение отдельным ответом на пересылку:
 *  сама пересылка темы не несёт — Bot API её не отдаёт, а в ссылке она есть.
 *  Пустые поля не трогает: заполняются только те, что пришли в ссылке. */
export async function updateSourceOrigin(
  env: Env,
  listingId: string,
  origin: { username?: string | null; chatId?: string | null; threadId?: number | null; messageId?: number | null }
): Promise<boolean> {
  await ensureSourceOriginColumns(env);
  const sets: string[] = [];
  const params: unknown[] = [];
  if (origin.username != null) { sets.push('source_chat_username = ?'); params.push(origin.username); }
  if (origin.threadId != null) { sets.push('source_thread_id = ?'); params.push(origin.threadId); }
  if (origin.messageId != null) { sets.push('source_message_id = ?'); params.push(origin.messageId); }
  if (origin.chatId != null) { sets.push('source_chat_id = ?'); params.push(origin.chatId); }
  if (sets.length === 0) return false;
  params.push(listingId);
  const res = await env.DB.prepare(
    `UPDATE listings SET ${sets.join(', ')} WHERE id = ?`
  ).bind(...params).run();
  const ok = (res.meta.changes ?? 0) > 0;
  // Исходный чат — не автор заявки: если его ник записан контактом (старый
  // парсер брал его из ссылок t.me/чат/123), обнуляем. Ссылка на сообщение
  // остаётся в тексте заявки, карточка без контакта не становится мёртвой.
  if (ok && origin.username) {
    const uname = String(origin.username).replace(/^@/, '').toLowerCase();
    await env.DB.prepare(
      `UPDATE listings SET telegram = NULL WHERE id = ? AND telegram IS NOT NULL
         AND (lower(telegram) = '@' || lower(?) OR lower(telegram) = lower(?))`
    ).bind(listingId, uname, uname).run().catch(() => undefined);
  }
  return ok;
}

/** Разовая чистка «нечеловеческих» контактов: ник чата-источника и ники из
 *  списка (аккаунты радара-релея). Явный список — решение админа («этот ник
 *  не человек»), он не зависит от source_chat_username: у релейных копий его
 *  часто нет (ссылка-ответ радара не приходила), а контакт всё равно неверный.
 *  Заявки не удаляются: обнуляется только контакт. */
export async function scrubContactUsernames(env: Env, usernames: string[]): Promise<number> {
  const bare = [...new Set(
    usernames.map((u) => String(u ?? '').trim().replace(/^@/, '').toLowerCase())
      .filter((u) => u.length >= 2 && u.length <= 32)
  )].slice(0, 20);
  const clauses: string[] = [];
  const params: unknown[] = [];
  if (bare.length > 0) {
    clauses.push(`lower(replace(telegram, '@', '')) IN (${bare.map(() => '?').join(', ')})`);
    params.push(...bare);
  }
  // ник совпал с ником чата-источника — чат не автор (автоматическое правило;
  // здесь source_chat_username обязателен — иначе сравнивать не с чем)
  clauses.push("(source_chat_username IS NOT NULL AND lower(replace(telegram, '@', '')) = lower(replace(source_chat_username, '@', '')))");
  const res = await env.DB.prepare(
    `UPDATE listings SET telegram = NULL
     WHERE telegram IS NOT NULL AND (${clauses.join(' OR ')})`
  ).bind(...params).run();
  return Number(res.meta.changes ?? 0);
}

function escapeLike(s: string): string {
  return s.replace(/([%_\\])/g, '\\$1');
}

/**
 * Поиск по городам и тексту без учёта регистра.
 *
 * Раньше здесь был GLOB-шаблон «*[Аа][Мм][Сс]…» — по классу на каждую букву.
 * SQLite отвергает такие шаблоны целиком: «LIKE or GLOB pattern too complex»,
 * лимит 10 спецэлементов. То есть доска падала в 500 на любом городе от девяти
 * букв (Амстердам, Санкт-Петербург, Ивано-Франковск) и на любом поисковом
 * запросе от девяти символов («лекарства», «документы»). Встроенный lower()
 * в SQLite знает только ASCII, поэтому нижний регистр храним в колонках *_lc:
 * их заполняет JS при записи и один раз — SQL при миграции.
 */
const CYR_UPPER = 'АБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯІЇЄҐ';

/**
 * SQL-выражение «нижний регистр, включая кириллицу»: цепочка REPLACE.
 * Дорого на каждую строку, поэтому используется только в разовом заполнении
 * колонок (миграция), а не в запросах.
 */
export function sqlLowerCyr(expr: string): string {
  let out = expr;
  for (const ch of CYR_UPPER) out = `REPLACE(${out}, '${ch}', '${ch.toLowerCase()}')`;
  return out;
}

/** Шаблон «содержит» для LIKE: спецсимволы экранированы, регистр свёрнут. */
export function likeContains(q: string): string {
  const esc = q.toLowerCase().replace(/[\\%_]/g, (m) => `\\${m}`);
  return `%${esc}%`;
}

const LC_COLUMNS = ['from_city_lc', 'to_city_lc', 'description_lc'] as const;
const STOPS_COLUMNS = ['stops', 'route_lc', 'from_stops_lc', 'to_stops_lc'] as const;

let searchColumnsReady: Promise<void> | null = null;
let recurringColumnReady: Promise<void> | null = null;
let byAdminColumnReady: Promise<void> | null = null;
let hiddenColumnReady: Promise<void> | null = null;

/** Сбросить отметку «колонки готовы» (тесты и смена базы). */
export function resetSearchColumnsCache(): void {
  searchColumnsReady = null;
  recurringColumnReady = null;
  byAdminColumnReady = null;
  hiddenColumnReady = null;
  statsSummaryReady = null;
}

/**
 * Колонки *_lc на месте и заполнены. Вызывается перед любым поиском:
 * на проде миграцию могут применить позже деплоя, а без колонок запрос
 * упадёт. Повторно не выполняется — ни в этом isolate, ни по данным.
 */
export function ensureSearchColumns(env: Env): Promise<void> {
  if (!searchColumnsReady) {
    searchColumnsReady = (async () => {
      const info = await env.DB.prepare(`PRAGMA table_info(listings)`).all();
      const names = new Set(
        ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
      );
      for (const col of LC_COLUMNS) {
        if (!names.has(col)) await env.DB.prepare(`ALTER TABLE listings ADD COLUMN ${col} TEXT`).run();
      }
      // цепочка маршрута + поисковые колонки сегментов (v0.4.55). Старые строки
      // не заполняем: NULL читается как «обычная пара» (COALESCE в запросах,
      // parseStops в mapRow) — backfill не нужен.
      for (const col of STOPS_COLUMNS) {
        if (!names.has(col)) await env.DB.prepare(`ALTER TABLE listings ADD COLUMN ${col} TEXT`).run();
      }
      // Все новые заявки уже записываются с *_lc. Проверка NULL без
      // индекса по description_lc обходила всю базу на каждом холодном старте.
      const marker='schema:search-lc:v1';
      if (LC_COLUMNS.every(col=>names.has(col)) && await getSetting(env,marker)==='done') return;
      await env.DB.prepare(
        `CREATE INDEX IF NOT EXISTS idx_listings_from_lc ON listings(from_city_lc)`
      ).run();
      await env.DB.prepare(
        `CREATE INDEX IF NOT EXISTS idx_listings_to_lc ON listings(to_city_lc)`
      ).run();
      await env.DB.prepare(
        `UPDATE listings SET
           from_city_lc = ${sqlLowerCyr(`COALESCE(from_city, '')`)},
           to_city_lc = ${sqlLowerCyr(`COALESCE(to_city, '')`)},
           description_lc = ${sqlLowerCyr(`COALESCE(description, '')`)}
         WHERE from_city_lc IS NULL OR to_city_lc IS NULL OR description_lc IS NULL`
      ).run();
      await setSetting(env,marker,'done');
    })();
    searchColumnsReady.catch(() => { searchColumnsReady = null; });
  }
  return searchColumnsReady;
}

/**
 * Колонка recurring (регулярные рейсы, «каждый четверг») на месте — тот же
 * сценарий, что у *_lc: миграцию на проде могут применить позже деплоя,
 * а INSERT/UPDATE без колонки упадут и заявка не сохранится.
 */
export function ensureRecurringColumn(env: Env): Promise<void> {
  if (!recurringColumnReady) {
    recurringColumnReady = (async () => {
      const info = await env.DB.prepare(`PRAGMA table_info(listings)`).all();
      const names = new Set(
        ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
      );
      if (!names.has('recurring')) {
        await env.DB.prepare(`ALTER TABLE listings ADD COLUMN recurring TEXT`).run();
        // Бэкфилл ниже читает description_lc, а на свежей базе *_lc может
        // ещё не быть (их добавляет ensureSearchColumns) — просим заранее,
        // иначе ALTER recurring проходит, а UPDATE падает.
        await ensureSearchColumns(env);
        // Одноразовый бэкфилл: только что добавленная колонка везде NULL, а в
        // описаниях регулярные рейсы уже писали («возим каждый четверг»).
        // description_lc — честный нижний регистр для кириллицы: встроенный
        // lower() в SQLite знает только ASCII, «Каждый» он не понижает.
        await env.DB.prepare(
          `UPDATE listings SET recurring = CASE
             WHEN COALESCE(description_lc, lower(description)) LIKE '%ежедневн%'
               OR COALESCE(description_lc, lower(description)) LIKE '%каждый день%' THEN 'ежедневно'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%по будням%'
               OR COALESCE(description_lc, lower(description)) LIKE '%пн-пт%'
               OR COALESCE(description_lc, lower(description)) LIKE '%пн - пт%' THEN 'по будням'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%кажд%воскресен%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по воскресень%' THEN 'каждое воскресенье'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%кажд%понедельн%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по понедельн%' THEN 'каждый понедельник'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%кажд%вторник%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по вторник%' THEN 'каждый вторник'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%кажд%сред%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по средам%' THEN 'каждую среду'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%кажд%четверг%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по четверг%' THEN 'каждый четверг'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%кажд%пятниц%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по пятниц%' THEN 'каждую пятницу'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%кажд%суббот%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по суббот%' THEN 'каждую субботу'
             WHEN COALESCE(description_lc, lower(description)) LIKE '%кажд%недел%'
               OR COALESCE(description_lc, lower(description)) LIKE '%раз в недел%'
               OR COALESCE(description_lc, lower(description)) LIKE '%еженедел%' THEN 'раз в неделю'
             ELSE recurring
           END
           WHERE recurring IS NULL
             AND (COALESCE(description_lc, lower(description)) LIKE '%кажд%'
               OR COALESCE(description_lc, lower(description)) LIKE '%ежедн%'
               OR COALESCE(description_lc, lower(description)) LIKE '%еженедел%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по будням%'
               OR COALESCE(description_lc, lower(description)) LIKE '%раз в недел%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по понедельн%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по вторник%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по средам%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по четверг%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по пятниц%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по суббот%'
               OR COALESCE(description_lc, lower(description)) LIKE '%по воскресень%')`
        ).run();
      }
    })();
    recurringColumnReady.catch(() => { recurringColumnReady = null; });
  }
  return recurringColumnReady;
}

/**
 * Колонка by_admin («заявку подал администратор») — тот же сценарий, что у
 * recurring: ALTER делает сам воркер, миграция не нужна. Отделяет заявки,
 * которые принёс сам админ (свой Telegram боту, форма с ключом админки),
 * от заявок посторонних людей с сайта: дедупликация для них работает
 * по-разному, и в очереди модерации происхождение видно штампом.
 */
let sourceOriginColumnsReady: Promise<void> | null = null;

/** Колонки происхождения сообщения (username чата и тема форума): на проде
 *  миграцию могут применить позже деплоя, а INSERT с ними упадёт. */
export function ensureSourceOriginColumns(env: Env): Promise<void> {
  if (!sourceOriginColumnsReady) {
    sourceOriginColumnsReady = (async () => {
      const info = await env.DB.prepare(`PRAGMA table_info(listings)`).all();
      const names = new Set(
        ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
      );
      if (!names.has('source_chat_username')) {
        await env.DB.prepare(`ALTER TABLE listings ADD COLUMN source_chat_username TEXT`).run();
      }
      if (!names.has('source_thread_id')) {
        await env.DB.prepare(`ALTER TABLE listings ADD COLUMN source_thread_id INTEGER`).run();
      }
    })();
    sourceOriginColumnsReady.catch(() => { sourceOriginColumnsReady = null; });
  }
  return sourceOriginColumnsReady;
}

export function ensureByAdminColumn(env: Env): Promise<void> {
  if (!byAdminColumnReady) {
    byAdminColumnReady = (async () => {
      const info = await env.DB.prepare(`PRAGMA table_info(listings)`).all();
      const names = new Set(
        ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
      );
      if (!names.has('by_admin')) {
        await env.DB.prepare(`ALTER TABLE listings ADD COLUMN by_admin INTEGER DEFAULT 0`).run();
      }
    })();
    byAdminColumnReady.catch(() => { byAdminColumnReady = null; });
  }
  return byAdminColumnReady;
}

/**
 * Заявка от администратора? Колонке по умолчанию доверяем, а старые строки
 * (заявки админа из Telegram до появления колонки) узнаём по sourceChatId —
 * личные сообщения боту от админских ID.
 */
export function isAdminOrigin(env: Env, l: Listing): boolean {
  if (l.byAdmin) return true;
  return l.source === 'telegram'
    && !!l.sourceChatId
    && admins(env).includes(l.sourceChatId);
}

/**
 * Колонка hidden («скрыта с публичной доски») — тот же сценарий, что у
 * recurring и by_admin: ALTER делает сам воркер, миграция не нужна.
 */
export function ensureHiddenColumn(env: Env): Promise<void> {
  if (!hiddenColumnReady) {
    hiddenColumnReady = (async () => {
      const info = await env.DB.prepare(`PRAGMA table_info(listings)`).all();
      const names = new Set(
        ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
      );
      if (!names.has('hidden')) {
        await env.DB.prepare(`ALTER TABLE listings ADD COLUMN hidden INTEGER DEFAULT 0`).run();
      }
    })();
    hiddenColumnReady.catch(() => { hiddenColumnReady = null; });
  }
  return hiddenColumnReady;
}

/**
 * Заявка «ищу попутчика» С САЙТА без контакта: публикуем автоматически, но
 * прячем с доски — видна только в подборе. Человек ждёт ответа «подбираем
 * попутчика», владелец рейса пишет ему сам, а заявка живёт ограниченный срок
 * и удаляется cron'ом.
 * Заявки из бота и чатов сюда не попадают: дойти до автора там нечем, их
 * отклоняет autoStatusFor.
 */
export function isHiddenRequestInput(input: ListingInput): boolean {
  return input.type === 'request'
    && input.source === 'site'
    && !input.telegram
    && !input.phone;
}

/**
 * Что сразу делать с заявкой без контакта — правило для всех источников
 * (форма сайта, личка бота, пересылки, чаты), чтобы такие не висели в
 * очереди модерации:
 *  - контакт, написанный в тексте (телефон, @юзернейм или ссылка на исходное
 *    сообщение — радар оставляет её в копиях из защищённых чатов), считается
 *    контактом: заявку оставляем модератору, он перенесёт его в поле;
 *  - offer («могу передать») совсем без контакта — отклоняем сразу:
 *    пассажирам некуда писать, модерировать нечего;
 *  - request («ищу передачу») совсем без контакта — отклоняем, если заявка
 *    пришла из бота или чата: дойти до автора нечем, а подбор такая заявка
 *    только засоряет (решение владельца 2026-09-19). С сайта — публикуем
 *    и прячем с доски: там человек получил обещание «подбираем попутчика»,
 *    и отклонить заявку молча значило бы соврать (см. isHiddenRequestInput).
 * null — обычный путь: модерация, AUTO_APPROVE или автопубликация админского.
 */
export function autoStatusFor(
  input: Pick<ListingInput, 'type' | 'description'> & { source?: ListingSource | null },
  contacts: { telegram: string | null; phone: string | null }
): { status: 'rejected' | 'published'; hidden: boolean } | null {
  if (contacts.telegram || contacts.phone) return null;
  if (input.description && hasContactHint(input.description)) return null;
  if (input.type === 'request' && input.source === 'site') return { status: 'published', hidden: true };
  return { status: 'rejected', hidden: false };
}

/**
 * Заявку подал посторонний человек сам: написал боту в личку или отправил
 * форму на сайте без ключа админки. Заявки из чатов (парсер) сюда не входят —
 * там человек нам ничего не подавал. Старые строки до колонки узнаём по
 * sourceChat «Личное сообщение боту».
 */
export function isPersonOrigin(env: Env, l: Listing): boolean {
  if (l.fromPerson) return true;
  if (isAdminOrigin(env, l)) return false;
  return !!l.sourceChat && l.sourceChat.startsWith('Личное сообщение боту');
}

interface WhereClause { sql: string; params: (string | number)[] }

function buildWhere(f: ListFilters): WhereClause {
  let sql: string;
  const params: (string | number)[] = [];
  if (f.archive) {
    // Архив (вкладка на доске): помеченные cron'ом ('expired')
    // и ещё не помеченные просроченные ('published' с прошедшей датой).
    // Регулярные рейсы в архив не попадают: cron катит их дату вперёд.
    // Скрытые (без контакта, только для подбора) в публичном архиве не показываем
    sql = " WHERE (status = 'expired' OR (status = 'published' AND recurring IS NULL AND departure_date IS NOT NULL AND departure_date < date('now', '+3 hours'))) AND (hidden IS NULL OR hidden != 1)";
  } else {
    sql = ' WHERE status = ?';
    params.push(f.status ?? 'published');
    // Доска показывает только актуальные заявки: дата выезда не прошла
    // (или не указана). Просроченные живут в архиве — см. archiveExpired.
    // Регулярные показываем и с прошедшей датой: расписание ещё живо,
    // ближайший заезд cron посчитает.
    if ((f.status ?? 'published') === 'published') {
      sql += " AND (departure_date IS NULL OR departure_date >= date('now', '+3 hours') OR recurring IS NOT NULL)";
      // скрытые заявки — не для публичной доски (видны в подборе и админке)
      sql += ' AND (hidden IS NULL OR hidden != 1)';
    }
  }
  // Города посадки/высадки: для цепочки «Минск-Брест-Белосток-Варшава» сесть
  // можно в любом городе кроме последнего, выйти — в любом кроме первого.
  // У обычных заявок from_stops_lc NULL — COALESCE возвращает прежнее поведение.
  if (f.from) { sql += ` AND COALESCE(from_stops_lc, from_city_lc) LIKE ? ESCAPE '\\'`; params.push(likeContains(f.from)); }
  if (f.to) { sql += ` AND COALESCE(to_stops_lc, to_city_lc) LIKE ? ESCAPE '\\'`; params.push(likeContains(f.to)); }
  // Оба города: направление имеет значение — «Брест → Варшава» по цепочке
  // Минск-Брест-Белосток-Варшава едет, а «Варшава → Брест» нет. instr —
  // позиция подстроки: from должен встречаться в цепочке раньше to.
  // (LIKE-условия выше гарантируют, что оба города в цепочке есть, поэтому
  // нулевые instr не мешают: нет города — нет и строки.)
  if (f.from && f.to) {
    const route = `COALESCE(route_lc, from_city_lc || ' ' || to_city_lc)`;
    sql += ` AND instr(${route}, ?) < instr(${route}, ?)`;
    params.push(f.from.toLowerCase().trim(), f.to.toLowerCase().trim());
  }
  if (f.date) { sql += ' AND departure_date = ?'; params.push(f.date); }
  if (f.q) {
    const pattern = likeContains(f.q);
    // q ищет и по промежуточным городам цепочки (route_lc)
    sql += ` AND (description_lc LIKE ? ESCAPE '\\' OR from_city_lc LIKE ? ESCAPE '\\' OR to_city_lc LIKE ? ESCAPE '\\' OR route_lc LIKE ? ESCAPE '\\')`;
    params.push(pattern, pattern, pattern, pattern);
  }
  return { sql, params };
}

/** Количество объявлений по типам с учётом фильтров поиска (без учёта вкладки-типа). */
export async function getCounts(env: Env, f: ListFilters): Promise<{ offer: number; request: number }> {
  // тот же buildWhere, что у listListings: recurring нужен всегда
  await ensureRecurringColumn(env);
  if (f.from || f.to || f.q) await ensureSearchColumns(env);
  const { sql, params } = buildWhere(f);
  const res = await env.DB.prepare(
    `SELECT type, COUNT(*) AS n FROM listings${sql} GROUP BY type`
  ).bind(...params).all();
  let offer = 0;
  let request = 0;
  for (const row of (res.results ?? []) as unknown as Array<{ type?: string; n?: number }>) {
    if (row.type === 'offer') offer = Number(row.n ?? 0);
    if (row.type === 'request') request = Number(row.n ?? 0);
  }
  return { offer, request };
}

/* ------------------------------------------------------------------ */
/* Подбор пар «водитель ↔ нужно передать» и история прогонов           */
/* ------------------------------------------------------------------ */

export interface MatchRun {
  id: string;
  createdAt: string;
  fromCity: string | null;
  toCity: string | null;
  daysWindow: number;
  includeArchive: boolean;
  partial: boolean;
  offersTotal: number;
  requestsTotal: number;
  pairsFound: number;
  notified: boolean;
  note: string | null;
}

export interface StoredMatchPair {
  id: string;
  runId: string;
  offerId: string;
  requestId: string;
  score: number;
  reason: string | null;
  offer: ListingSnapshot | null;
  request: ListingSnapshot | null;
  createdAt: string;
}

function mapRun(row: Record<string, unknown>): MatchRun {
  return {
    id: String(row.id),
    createdAt: String(row.created_at),
    fromCity: row.from_city ? String(row.from_city) : null,
    toCity: row.to_city ? String(row.to_city) : null,
    daysWindow: Number(row.days_window ?? 3),
    includeArchive: Number(row.include_archive ?? 0) === 1,
    partial: Number(row.partial ?? 0) === 1,
    offersTotal: Number(row.offers_total ?? 0),
    requestsTotal: Number(row.requests_total ?? 0),
    pairsFound: Number(row.pairs_found ?? 0),
    notified: Number(row.notified ?? 0) === 1,
    note: row.note ? String(row.note) : null,
  };
}

function mapPair(row: Record<string, unknown>): StoredMatchPair {
  return {
    id: String(row.id),
    runId: String(row.run_id),
    offerId: String(row.offer_id),
    requestId: String(row.request_id),
    score: Number(row.score ?? 0),
    reason: row.reason ? String(row.reason) : null,
    offer: parseSnapshot(row.offer_json ? String(row.offer_json) : null),
    request: parseSnapshot(row.request_json ? String(row.request_json) : null),
    createdAt: String(row.created_at ?? ''),
  };
}

/** Разово создать таблицы подбора, если их нет (тот же DDL, что в миграции 0005).
 *  Идемпотентно — можно звать перед каждым прогоном. */
export async function ensureMatchTables(env: Env): Promise<void> {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS match_runs (
      id TEXT PRIMARY KEY,
      created_at TEXT NOT NULL,
      from_city TEXT,
      to_city TEXT,
      days_window INTEGER NOT NULL DEFAULT 3,
      include_archive INTEGER NOT NULL DEFAULT 0,
      partial INTEGER NOT NULL DEFAULT 0,
      offers_total INTEGER NOT NULL DEFAULT 0,
      requests_total INTEGER NOT NULL DEFAULT 0,
      pairs_found INTEGER NOT NULL DEFAULT 0,
      notified INTEGER NOT NULL DEFAULT 0,
      note TEXT
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_match_runs_created ON match_runs (created_at DESC)'),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS match_pairs (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES match_runs(id) ON DELETE CASCADE,
      offer_id TEXT NOT NULL,
      request_id TEXT NOT NULL,
      score INTEGER NOT NULL DEFAULT 0,
      reason TEXT,
      offer_json TEXT NOT NULL,
      request_json TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )`),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_match_pairs_run ON match_pairs (run_id)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS idx_match_pairs_offer ON match_pairs (offer_id)'),
  ]);
}

/** Заявки для подбора: опубликованные (и, если попросят, архив). Города и даты
 *  дальше фильтрует src/match.ts — тут только статус и актуальность. */
/**
 * Заявки для подбора пар. Включает и скрытые (hidden) — в этом весь смысл:
 * заявка без контакта невидима на доске, но в подборе владелец её видит.
 */
export async function listForMatching(
  env: Env,
  opts: { includeArchive?: boolean; limit?: number } = {}
): Promise<Listing[]> {
  const limit = Math.min(500, Math.max(1, opts.limit ?? 400));
  const statuses = opts.includeArchive ? "('published', 'expired')" : "('published')";
  // Без архива берём только будущие даты: заявка со вчерашним выездом уже не полезна
  const fresh = opts.includeArchive
    ? ''
    : "AND (departure_date IS NULL OR departure_date >= date('now', '+3 hours'))";
  const res = await env.DB.prepare(
    `SELECT * FROM listings WHERE status IN ${statuses} ${fresh}
     ORDER BY (departure_date IS NULL), departure_date ASC, COALESCE(published_at, created_at) DESC
     LIMIT ?`
  ).bind(limit).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
}

/** Сохранить прогон подбора вместе с парами (история). */
export async function saveMatchRun(
  env: Env,
  input: {
    fromCity: string | null;
    toCity: string | null;
    daysWindow: number;
    includeArchive: boolean;
    partial: boolean;
    offersTotal: number;
    requestsTotal: number;
    notified: boolean;
    note?: string | null;
  },
  pairs: MatchPair[]
): Promise<MatchRun> {
  await ensureMatchTables(env);
  const id = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  const statements = [
    env.DB.prepare(
      `INSERT INTO match_runs
        (id, created_at, from_city, to_city, days_window, include_archive, partial,
         offers_total, requests_total, pairs_found, notified, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).bind(
      id, createdAt, input.fromCity, input.toCity, input.daysWindow,
      input.includeArchive ? 1 : 0, input.partial ? 1 : 0,
      input.offersTotal, input.requestsTotal, pairs.length,
      input.notified ? 1 : 0, input.note ?? null
    ),
  ];
  for (const p of pairs) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO match_pairs
          (id, run_id, offer_id, request_id, score, reason, offer_json, request_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        crypto.randomUUID(), id, p.offer.id, p.request.id, p.score,
        p.reasons.join('; ').slice(0, 400),
        JSON.stringify(listingSnapshot(p.offer)), JSON.stringify(listingSnapshot(p.request)), createdAt
      )
    );
  }
  // D1 batch ограничен по числу запросов — режем на порции
  for (let i = 0; i < statements.length; i += 50) {
    await env.DB.batch(statements.slice(i, i + 50));
  }
  return {
    id, createdAt,
    fromCity: input.fromCity, toCity: input.toCity, daysWindow: input.daysWindow,
    includeArchive: input.includeArchive, partial: input.partial,
    offersTotal: input.offersTotal, requestsTotal: input.requestsTotal,
    pairsFound: pairs.length, notified: input.notified, note: input.note ?? null,
  };
}

export async function listMatchRuns(env: Env, limit = 30): Promise<MatchRun[]> {
  await ensureMatchTables(env);
  const res = await env.DB.prepare(
    'SELECT * FROM match_runs ORDER BY created_at DESC LIMIT ?'
  ).bind(Math.min(100, Math.max(1, limit))).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRun);
}

export async function getMatchRun(
  env: Env,
  id: string
): Promise<{ run: MatchRun; pairs: StoredMatchPair[] } | null> {
  await ensureMatchTables(env);
  const row = (await env.DB.prepare('SELECT * FROM match_runs WHERE id = ?').bind(id).first()) as
    | Record<string, unknown> | null;
  if (!row) return null;
  const pairsRes = await env.DB.prepare(
    'SELECT * FROM match_pairs WHERE run_id = ? ORDER BY score DESC, created_at ASC LIMIT 200'
  ).bind(id).all();
  const pairs = ((pairsRes.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapPair);
  return { run: mapRun(row), pairs };
}

/* ------------------------------------------------------------------ */
/* SEO-видимость: корпуса (Common Crawl, Wayback) и позиции (SerpApi)   */
/* ------------------------------------------------------------------ */

/** Один замер присутствия в открытом корпусе. */
export interface AiRun {
  id: string;
  kind: 'commoncrawl' | 'wayback';
  label: string;
  pages: number;
  urls: string[];
  checkedAt: string;
}

// Для D1, где пропустили миграцию 0008. Запускаем только при отсутствии
// таблицы, без перезаписи прежних результатов и выбранных запросов.
export async function restoreSeoTables(env: Env) {
  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS ai_runs ( id TEXT PRIMARY KEY, kind TEXT NOT NULL, label TEXT NOT NULL, pages INTEGER NOT NULL DEFAULT 0, urls TEXT, checked_at TEXT NOT NULL )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS serp_queries ( id TEXT PRIMARY KEY, engine TEXT NOT NULL DEFAULT 'google', query TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS serp_checks ( id TEXT PRIMARY KEY, query_id TEXT NOT NULL, checked_at TEXT NOT NULL, position INTEGER, found_url TEXT, top TEXT )`),
    env.DB.prepare(`CREATE INDEX IF NOT EXISTS idx_serp_checks_query_time ON serp_checks(query_id, checked_at DESC)`),
    env.DB.prepare(`INSERT OR IGNORE INTO serp_queries (id, engine, query, active, created_at) VALUES ('q01', 'google', 'передать посылку варшава минск', 1, datetime('now')),
      ('q02', 'google', 'передать посылку минск варшава', 1, datetime('now')),
      ('q03', 'google', 'попутка передачка груз', 1, datetime('now')),
      ('q04', 'google', 'передать посылку брест варшава', 1, datetime('now')),
      ('q05', 'google', 'доставка посылок попутным транспортом', 1, datetime('now')),
      ('q06', 'google', 'попутка груз гродно белосток', 1, datetime('now')),
      ('q07', 'google', 'передать документы варшава минск', 1, datetime('now')),
      ('q08', 'google', 'поиск попутки для посылки', 1, datetime('now')),
      ('q09', 'google', 'посылка попутчикам минск москва', 1, datetime('now')),
      ('q10', 'google', 'передать посылку варшава гродно', 1, datetime('now')),
      ('q11', 'yandex', 'попутка передача посылок', 1, datetime('now')),
      ('q12', 'yandex', 'передать посылку варшава минск', 1, datetime('now')),
      ('q13', 'yandex', 'доска объявлений попутки посылки', 1, datetime('now')),
      ('q14', 'yandex', 'возить посылки попутно варшава', 1, datetime('now')),
      ('q15', 'yandex', 'передачка груза брест минск', 1, datetime('now')),
      ('q16', 'yandex', 'попутный перевозчик посылок польша беларусь', 1, datetime('now')),
      ('q17', 'yandex', 'найти попутку для передачи посылки', 1, datetime('now')),
      ('q18', 'yandex', 'посылки попутками минск варшава', 1, datetime('now')),
      ('q19', 'yandex', 'передача вещей попутчиками гродно', 1, datetime('now')),
      ('q20', 'yandex', 'попутка доставка белосток минск', 1, datetime('now'))`),
  ]);
}

function seoStrings(value: unknown): string[] {
  try {
    const list: unknown = JSON.parse(String(value ?? '[]'));
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === 'string') : [];
  } catch { return []; }
}

/** Записать замер присутствия. */
export async function saveAiRun(
  env: Env,
  run: { kind: 'commoncrawl' | 'wayback'; label: string; pages: number; urls?: string[] }
): Promise<void> {
  await env.DB.prepare(
    'INSERT INTO ai_runs (id, kind, label, pages, urls, checked_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).bind(
    crypto.randomUUID(), run.kind, run.label, run.pages,
    JSON.stringify(run.urls ?? []), new Date().toISOString()
  ).run();
}

/** Свежие замеры (свежие сверху) — история для динамики. */
export async function listAiRuns(env: Env, limit = 80): Promise<AiRun[]> {
  const res = await env.DB.prepare(
    'SELECT * FROM ai_runs ORDER BY checked_at DESC LIMIT ?'
  ).bind(limit).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    kind: r.kind as AiRun['kind'],
    label: String(r.label),
    pages: Number(r.pages ?? 0),
    urls: seoStrings(r.urls),
    checkedAt: String(r.checked_at),
  }));
}

/** Когда был последний замер — cron по нему понимает, пора ли новый. */
export async function lastAiRunAt(env: Env): Promise<string | null> {
  const row = await env.DB.prepare(
    'SELECT checked_at AS t FROM ai_runs ORDER BY checked_at DESC LIMIT 1'
  ).first() as { t: string } | null;
  return row?.t ?? null;
}

/** Отслеживаемый поисковый запрос. */
export interface SerpQuery { id: string; engine: string; query: string }

export async function listSerpQueries(env: Env): Promise<SerpQuery[]> {
  const res = await env.DB.prepare(
    'SELECT id, engine, query FROM serp_queries WHERE active = 1 ORDER BY id'
  ).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id), engine: String(r.engine), query: String(r.query),
  }));
}

/** Одна проверка позиции. */
export interface SerpCheck {
  id: string;
  queryId: string;
  checkedAt: string;
  position: number | null;
  foundUrl: string | null;
  top: string[];
}

/** Записать пачку проверок позиций (одна строка на запрос). */
export async function saveSerpChecks(
  env: Env,
  rows: Array<{ queryId: string; position: number | null; foundUrl: string | null; top: string[] }>
): Promise<void> {
  const now = new Date().toISOString();
  await env.DB.batch(rows.map((r) =>
    env.DB.prepare(
      'INSERT INTO serp_checks (id, query_id, checked_at, position, found_url, top) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(crypto.randomUUID(), r.queryId, now, r.position, r.foundUrl, JSON.stringify(r.top))
  ));
}

/** История проверок (свежие сверху) — для позиции сейчас и «было раньше». */
export async function listSerpHistory(env: Env, limit = 400): Promise<SerpCheck[]> {
  const res = await env.DB.prepare(
    'SELECT * FROM serp_checks ORDER BY checked_at DESC LIMIT ?'
  ).bind(limit).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    queryId: String(r.query_id),
    checkedAt: String(r.checked_at),
    position: r.position == null ? null : Number(r.position),
    foundUrl: r.found_url ? String(r.found_url) : null,
    top: seoStrings(r.top),
  }));
}

export async function lastSerpCheckAt(env: Env): Promise<string | null> {
  const row = await env.DB.prepare(
    'SELECT checked_at AS t FROM serp_checks ORDER BY checked_at DESC LIMIT 1'
  ).first() as { t: string } | null;
  return row?.t ?? null;
}

/* ------------------------------------------------------------------ */
/* Настройки сайта (key-value): например, доступ к медиакиту            */
/* ------------------------------------------------------------------ */

let settingsReady: Promise<void> | null = null;

export async function ensureSettingsTable(env: Env): Promise<void> {
  if (!settingsReady) {
    settingsReady = (async () => {
      await env.DB.prepare('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID').run();
    })();
    settingsReady.catch(() => { settingsReady = null; });
  }
  return settingsReady;
}

export async function getSetting(env: Env, key: string): Promise<string | null> {
  await ensureSettingsTable(env);
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first() as { value: string } | null;
  return row?.value ?? null;
}

export async function setSetting(env: Env, key: string, value: string): Promise<void> {
  await ensureSettingsTable(env);
  await env.DB.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).bind(key, value).run();
}

export async function deleteSetting(env: Env, key: string): Promise<void> {
  await ensureSettingsTable(env);
  await env.DB.prepare('DELETE FROM settings WHERE key = ?').bind(key).run();
}

export async function deleteMatchRun(env: Env, id: string): Promise<boolean> {
  const res = await env.DB.batch([
    env.DB.prepare('DELETE FROM match_pairs WHERE run_id = ?').bind(id),
    env.DB.prepare('DELETE FROM match_runs WHERE id = ?').bind(id),
  ]);
  return Number(res[1]?.meta.changes ?? 0) > 0;
}

/** История прогонов подбора живёт 3 дня: пары хранят снимки заявок, и уже
 *  через пару дней они никому не нужны — заявки либо разобраны, либо устарели.
 *  Удаляет cron раз в сутки и админка прямо перед показом истории.
 *  Пары вычищаются явно, до прогонов: на ON DELETE CASCADE у match_pairs
 *  полагаться не будем. Порог — через datetime() с обеих сторон: created_at
 *  пишется toISOString(), а голое сравнение строк ломается на 'T' (урок v0.4.44). */
export async function pruneMatchRuns(env: Env, days = 3): Promise<number> {
  await ensureMatchTables(env);
  const edge = `-${Math.max(1, Math.floor(days))} days`;
  const res = await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM match_pairs WHERE run_id IN
         (SELECT id FROM match_runs WHERE datetime(created_at) < datetime('now', ?))`
    ).bind(edge),
    env.DB.prepare(
      `DELETE FROM match_runs WHERE datetime(created_at) < datetime('now', ?)`
    ).bind(edge),
  ]);
  return Number(res[1]?.meta.changes ?? 0);
}

/* ------------------------------------------------------------------ */
/* Дубликаты: одно и то же объявление, присланное несколько раз         */
/* ------------------------------------------------------------------ */

/**
 * Кандидаты в дубликаты: тот же тип и дата выезда рядом (±1 день), статус
 * живой (на модерации, на доске или в архиве). Маршрут, контакты и текст
 * сравнивает src/dedupe.ts — там города нормализуются, а телефоны сверяются
 * по последним цифрам, поэтому в SQL эти условия не унести.
 *
 * Окно — САМЫЕ СВЕЖИЕ заявки, а не «сначала все опубликованные»: раньше
 * сортировка «published вперёд» при большом объёме доски и архива (>200)
 * вытесняла из лимита свежие pending-копии, и повтор не видел предыдущую
 * копию — чат с автоперепостом каждые 10 минут заводил в очередь десяток
 * одинаковых карточек. Какую из найденных предпочесть (дубль важнее
 * «похожей», доска важнее очереди), решает pickDuplicate сам.
 */
export async function findDuplicateCandidates(env: Env, input: DedupeSubject): Promise<Listing[]> {
  const date = input.departureDate ?? null;
  const res = await env.DB.prepare(
    `SELECT * FROM listings
      WHERE status IN ('pending', 'published', 'expired')
        AND type = ?
        AND (? IS NULL OR departure_date IS NULL
             OR ABS(julianday(departure_date) - julianday(?)) <= 1)
      ORDER BY COALESCE(published_at, created_at) DESC
      LIMIT 300`
  ).bind(input.type, date, date).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
}

/**
 * Есть ли уже такая заявка: 'duplicate' — уверенно та же (не создаём вторую),
 * 'similar' — похожая (создаём, но модератора предупредим).
 */
export async function findDuplicate(
  env: Env,
  input: DedupeSubject
): Promise<DuplicateHit<Listing> | null> {
  const candidates = await findDuplicateCandidates(env, input);
  return pickDuplicate(candidates, input);
}

/**
 * Освежить существующую заявку вместо создания дубля: published поднимается
 * наверх доски (повторное «еду 20 сентября» снова свежее), pending остаётся
 * в очереди модерации, архив не трогаем — его вернул туда модератор или дата.
 */
export async function touchListing(env: Env, id: string): Promise<Listing | null> {
  const listing = await getListingById(env, id);
  if (!listing) return null;
  if (listing.status === 'published') {
    await env.DB.prepare(
      "UPDATE listings SET published_at = ? WHERE id = ?"
    ).bind(new Date().toISOString(), id).run();
  }
  return getListingById(env, id);
}

/**
 * Создать заявку, но не плодить дубликаты: если такая уже есть — вернуть её
 * (и освежить, если она на доске). Через неё идут все источники: пересылки,
 * сообщения в чатах, мастер /post и форма на сайте.
 *
 * Точный дубль — красное предупреждение «♻️ Это повтор» в очереди модерации —
 * новую заявку не создаёт никогда и ни от какого источника: заявка, полностью
 * повторяющая существующую на сайте, отклоняется сама, не дожидаясь клика
 * модератора (решение владельца 2026-09-19). Живую заявку при этом освежаем:
 * повторный анонс той же поездки снова оказывается вверху доски, то есть
 * пересылка не проходит впустую.
 * «Похожая» заявка — серое предупреждение, kind='similar' («пересылка от того
 * же автора, но контакт другой», «текст почти тот же») — создаётся как обычно:
 * люди могут быть разные, и старую заявку мы не заменяем и не снимаем.
 */
export async function createListingSafe(
  env: Env,
  input: ListingInput
): Promise<{
  listing: Listing;
  created: boolean;
  duplicateOf: Listing | null;
  kind: DuplicateKind | null;
  why: string;
}> {
  const hit = await findDuplicate(env, input);
  if (hit && hit.kind === 'duplicate') {
    // Счётчик для статистики автоодобрения: строки в listings не будет вовсе,
    // поэтому посчитать такие события задним числом неоткуда — считаем здесь.
    await bumpAutoPubStat(env, 'dup_skipped').catch(() => undefined);
    const refreshed = await touchListing(env, hit.listing.id);
    const listing = refreshed ?? hit.listing;
    return { listing, created: false, duplicateOf: listing, kind: 'duplicate', why: hit.why };
  }
  // «Одобренная копия» (v0.4.74): похожая заявка уже одобрена модератором и
  // висит на доске, текст почти дословный — поля проверил человек, одобрив
  // оригинал, поэтому неуверенность парсера новую заявку не держит. Только
  // опубликованная оригинал и только уверенное совпадение текста: «похожая»
  // с 60 % текста такой поблажки не получает.
  const approvedCopyOf = hit
    && hit.kind === 'similar'
    && hit.listing.status === 'published'
    && textSimilarity(input.description, hit.listing.description) >= DUPLICATE_TEXT_SIMILARITY
    ? hit.listing.id
    : null;
  const listing = await createListing(env, input, { approvedCopyOf });
  return {
    listing,
    created: true,
    duplicateOf: hit ? hit.listing : null,
    kind: hit ? hit.kind : null,
    why: hit ? hit.why : '',
  };
}

/* ------------------------------------------------------------------ */
/* Разбор накопившихся дублей                                          */
/* ------------------------------------------------------------------ */

/** Все живые заявки — для поиска дублей, которые накопились до защиты. */
export async function listForDuplicateSweep(
  env: Env,
  opts: { includeArchive?: boolean; limit?: number } = {}
): Promise<Listing[]> {
  const limit = Math.min(500, Math.max(1, opts.limit ?? 500));
  const statuses = opts.includeArchive
    ? "('pending', 'published', 'expired')"
    : "('pending', 'published')";
  const res = await env.DB.prepare(
    `SELECT * FROM listings WHERE status IN ${statuses}
     ORDER BY datetime(COALESCE(published_at, created_at)) DESC LIMIT ?`
  ).bind(limit).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map(mapRow);
}

/** Удалить несколько заявок разом (чистка дублей). */
export async function deleteListings(env: Env, ids: string[]): Promise<number> {
  let deleted = 0;
  for (const id of ids) {
    if (await deleteListing(env, id)) deleted++;
  }
  return deleted;
}

/* ------------------------------------------------------------------ */
/* Для SEO-страниц: пары городов, города, ссылки для sitemap            */
/* ------------------------------------------------------------------ */

/**
 * Что вообще видно на сайте: опубликованные заявки с не прошедшей датой
 * и архив (неделю после даты выезда, потом cron удаляет). Регулярные рейсы
 * («каждый четверг») видны всегда, пока cron катит их дату вперёд.
 * Тот же набор, что показывают доска и /api/listings — иначе страницы
 * маршрутов появлялись бы и исчезали каждый день.
 */
const VISIBLE_WHERE = `(
    (status = 'published' AND (departure_date IS NULL OR departure_date >= date('now', '+3 hours') OR recurring IS NOT NULL))
    OR (status = 'expired' AND departure_date IS NOT NULL AND departure_date >= date('now', '+3 hours', '-7 days'))
  ) AND (hidden IS NULL OR hidden != 1)`;

/** Активная заявка: на доске прямо сейчас (не архив). */
const ACTIVE_EXPR = `CASE WHEN status = 'published' AND (departure_date IS NULL OR departure_date >= date('now', '+3 hours') OR recurring IS NOT NULL) THEN 1 ELSE 0 END`;

type RouteDay = { day:string; from_city:string; to_city:string; n:number };
type DailyHistory = { since:string; through:string; rows:RouteDay[] };

// Ночью до чистки архива фиксируем завершившиеся дни. Повторный запуск
// не перезаписывает историю оставшимися после удаления объявлениями.
export async function saveRouteDays(env:Env) {
  const today = mskTodayIso();
  const through = mskDayIso(Date.now()-86400000);
  const cutoff = mskDayIso(Date.now()-29*86400000);
  const old = await env.KV.get<DailyHistory>('growth:days','json');
  if (old && old.through >= through) return;
  const rows = await env.DB.prepare(`SELECT date(COALESCE(published_at,created_at),'+3 hours') AS day,
      from_city,to_city,COUNT(*) AS n FROM listings
    WHERE status IN ('published','expired') AND COALESCE(hidden,0)=0
      AND date(COALESCE(published_at,created_at),'+3 hours') BETWEEN ? AND ?
    GROUP BY day,from_city,to_city`).bind(cutoff,through).all<RouteDay>();
  const history:DailyHistory = {
    since:old?.since ?? today, through,
    rows:[...(old?.rows ?? []).filter(r=>r.day>=cutoff),...rows.results.filter(r=>!old || r.day>old.through)],
  };
  await env.KV.put('growth:days',JSON.stringify(history),{expirationTtl:35*86400});
}

export interface RoutePair {
  recent?: { partial?:boolean; week: number; month: number; today: number; tomorrow: number };
  fromCity: string;
  toCity: string;
  /** сколько заявок видно на сайте (активные + архив недели) */
  total: number;
  /** сколько из них на доске прямо сейчас */
  active: number;
  /** когда последний раз публиковали — для lastmod в sitemap */
  lastmod: string;
}

/**
 * Пары городов, которые реально встречаются в заявках.
 * Страница маршрута создаётся, только если есть хотя бы одна активная заявка:
 * пустые страницы — это тонкий контент, который поисковик не любит.
 */
export async function listRoutePairs(env: Env, limit = 500): Promise<RoutePair[]> {
  const history = env.KV?.get ? await env.KV.get<DailyHistory>('growth:days','json').catch(()=>null) : null;
  const week = mskDayIso(Date.now()-6*86400000);
  const month = mskDayIso(Date.now()-29*86400000);
  const previous = new Map<string,{week:number;month:number}>();
  for (const row of history?.rows ?? []) {
    if (row.day < month) continue;
    const k = JSON.stringify([row.from_city,row.to_city]);
    const counts = previous.get(k) ?? {week:0,month:0};
    counts.month += row.n;
    if (row.day >= week) counts.week += row.n;
    previous.set(k,counts);
  }
  const after = history?.through ?? '';
  const res = await env.DB.prepare(
    `SELECT from_city, to_city,
            SUM(CASE WHEN ${VISIBLE_WHERE} THEN 1 ELSE 0 END) AS total,
            SUM(CASE WHEN date(COALESCE(published_at,created_at),'+3 hours') > ? AND date(COALESCE(published_at,created_at),'+3 hours') >= ? THEN 1 ELSE 0 END) AS week_count,
            SUM(CASE WHEN date(COALESCE(published_at,created_at),'+3 hours') > ? AND date(COALESCE(published_at,created_at),'+3 hours') >= ? THEN 1 ELSE 0 END) AS month_count,
            SUM(CASE WHEN type='offer' AND status='published' AND departure_date=date('now','+3 hours') THEN 1 ELSE 0 END) AS offers_today,
            SUM(CASE WHEN type='offer' AND status='published' AND departure_date=date('now','+3 hours','+1 day') THEN 1 ELSE 0 END) AS offers_tomorrow,
            SUM(${ACTIVE_EXPR}) AS active,
            MAX(COALESCE(published_at, created_at)) AS lastmod
       FROM listings
      WHERE (hidden IS NULL OR hidden != 1) AND status IN ('published','expired')
      GROUP BY from_city, to_city
     HAVING active >= 1
      ORDER BY active DESC, total DESC, from_city
      LIMIT ?`
  ).bind(after,week,after,month,Math.min(1000, Math.max(1, limit))).all();

  return (res.results ?? []).map(r => {
    const past = previous.get(JSON.stringify([r.from_city,r.to_city]));
    return {
      fromCity: String(r.from_city), toCity: String(r.to_city),
      total: Number(r.total ?? 0), active: Number(r.active ?? 0),
      recent: {
        week: (past?.week ?? 0) + Number(r.week_count),
        month: (past?.month ?? 0) + Number(r.month_count),
        partial: !history || history.since > month,
        today: Number(r.offers_today), tomorrow: Number(r.offers_tomorrow),
      },
      lastmod: String(r.lastmod ?? '').slice(0, 10),
    };
  });
}

export interface CityStat {
  city: string;
  /** заявок, где город — точка отправления или назначения */
  count: number;
  active: number;
  lastmod: string;
}

/** Города, которые встречаются в заявках (откуда или куда). */
export async function listCityStats(env: Env, limit = 300): Promise<CityStat[]> {
  const res = await env.DB.prepare(
    `SELECT city, COUNT(*) AS count, SUM(active) AS active, MAX(lastmod) AS lastmod
       FROM (
         SELECT from_city AS city, ${ACTIVE_EXPR} AS active, COALESCE(published_at, created_at) AS lastmod
           FROM listings WHERE ${VISIBLE_WHERE}
         UNION ALL
         SELECT to_city AS city, ${ACTIVE_EXPR} AS active, COALESCE(published_at, created_at) AS lastmod
           FROM listings WHERE ${VISIBLE_WHERE}
       )
      GROUP BY city
      ORDER BY active DESC, count DESC, city
      LIMIT ?`
  ).bind(Math.min(1000, Math.max(1, limit))).all();

  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    city: String(r.city),
    count: Number(r.count ?? 0),
    active: Number(r.active ?? 0),
    lastmod: String(r.lastmod ?? '').slice(0, 10),
  }));
}

export interface SitemapItem {
  id: string;
  lastmod: string;
}

/** Объявления для sitemap: только те, что на доске ПРЯМО СЕЙЧАС, последними
 *  изменениями вперёд. Просроченные (VISIBLE_WHERE пускал их ещё 7 дней)
 *  убраны из карты сайта в v0.4.66: карточка быстро уходит в архив
 *  (noindex), потом удаляется (404) — тысячи короткоживущих URL сжигали
 *  доверие и крауловый бюджет Google (GSC за 09–11.16.11: «noindex» 590,
 *  «обнаружено, но не индексируется» 1920, «404» 138), а поисковой отдачи
 *  от /item/* нет: 0 кликов и 11 показов за 3 месяца. Живые карточки
 *  Google находит и по внутренним ссылкам со страниц маршрутов и городов. */
export async function listSitemapItems(env: Env, limit = 5000): Promise<SitemapItem[]> {
  const res = await env.DB.prepare(
    `SELECT id, COALESCE(published_at, created_at) AS lastmod
       FROM listings
      WHERE status = 'published'
        AND (departure_date IS NULL OR departure_date >= date('now', '+3 hours') OR recurring IS NOT NULL)
        AND (hidden IS NULL OR hidden != 1)
      ORDER BY lastmod DESC
      LIMIT ?`
  ).bind(Math.min(20000, Math.max(1, limit))).all();

  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    lastmod: String(r.lastmod ?? '').slice(0, 10),
  }));
}

/* ------------------------------------------------------------------ */
/* Статистика по месяцам: исходные строки и снимки итогов              */
/* ------------------------------------------------------------------ */

/**
 * Месяц объявления — когда оно попало на доску (published_at), а не когда
 * было создано черновиком. Считаем только то, что реально публиковали:
 * снятые за фейк «rejected» в итоги не идут.
 */
const MONTH_EXPR = `strftime('%Y-%m', COALESCE(published_at, created_at))`;

/** Таблица снимков: итоги месяца переживают удаление самих объявлений. */
export async function ensureStatsTable(env: Env): Promise<void> {
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS stats_months (
       month TEXT PRIMARY KEY,
       total INTEGER NOT NULL DEFAULT 0,
       payload TEXT NOT NULL DEFAULT '{}',
       updated_at TEXT NOT NULL DEFAULT (datetime('now'))
     )`
  ).run();
  await ensureStatsSummaryColumn(env);
  await env.DB.prepare(
    `CREATE TABLE IF NOT EXISTS stats_daily (
       day       TEXT PRIMARY KEY,          -- '2026-09-22' (МСК)
       arrived   INTEGER NOT NULL DEFAULT 0, -- пришло заявок
       approved  INTEGER NOT NULL DEFAULT 0, -- из них когда-либо одобрено
       rejected  INTEGER NOT NULL DEFAULT 0, -- из них сейчас отклонено
       offers    INTEGER NOT NULL DEFAULT 0, -- из пришедших — «водитель везёт»
       requests  INTEGER NOT NULL DEFAULT 0, -- из пришедших — «нужно передать»
       updated_at TEXT NOT NULL DEFAULT (datetime('now'))
     )`
  ).run();
  // таблица могла быть создана до разбивки по типам — дорастим колонки
  const info = await env.DB.prepare(`PRAGMA table_info(stats_daily)`).all();
  const names = new Set(
    ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
  );
  if (!names.has('offers')) {
    await env.DB.prepare(`ALTER TABLE stats_daily ADD COLUMN offers INTEGER NOT NULL DEFAULT 0`).run();
  }
  if (!names.has('requests')) {
    await env.DB.prepare(`ALTER TABLE stats_daily ADD COLUMN requests INTEGER NOT NULL DEFAULT 0`).run();
  }
}

let statsSummaryReady: Promise<void> | null = null;

/**
 * Колонка summary (аналитическое «мнение» месяца для страницы /itogi/…) —
 * тот же сценарий, что у recurring и *_lc: ALTER делает сам воркер,
 * отдельная миграция не нужна и не мешает порядку «миграции → деплой».
 */
export function ensureStatsSummaryColumn(env: Env): Promise<void> {
  if (!statsSummaryReady) {
    statsSummaryReady = (async () => {
      const info = await env.DB.prepare(`PRAGMA table_info(stats_months)`).all();
      const names = new Set(
        ((info.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.name))
      );
      if (!names.has('summary')) {
        await env.DB.prepare(`ALTER TABLE stats_months ADD COLUMN summary TEXT`).run();
      }
    })();
    statsSummaryReady.catch(() => { statsSummaryReady = null; });
  }
  return statsSummaryReady;
}

export interface MonthRow {
  id: string;
  type: 'offer' | 'request';
  fromCity: string;
  toCity: string;
  price: string | null;
  source: string | null;
}

/* ------------------ Поток заявок по дням (админка) ------------------- */

export interface DailyCount {
  day: string;      // YYYY-MM-DD по МСК
  arrived: number;  // пришло заявок
  approved: number; // из них когда-либо одобрено (published_at не пуст)
  rejected: number; // из них сейчас отклонено
  offers: number;   // из пришедших — «водитель везёт»
  requests: number; // из пришедших — «нужно передать»
}

/**
 * Поток модерации из живых строк: считаем ПО ДАТЕ ПОДАЧИ заявки — «за день
 * пришло 10, из них 7 одобрил, 2 отклонил». Считаем только по живым строкам,
 * поэтому старые дни (заявки уже удалены) фиксируются снимком stats_daily.
 */
export async function listModerationCounts(env: Env, sinceDay: string): Promise<DailyCount[]> {
  const res = await env.DB.prepare(
    `SELECT date(created_at, '+3 hours') AS day,
            COUNT(*) AS arrived,
            COALESCE(SUM(CASE WHEN published_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS approved,
            COALESCE(SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END), 0) AS rejected,
            COALESCE(SUM(CASE WHEN type = 'offer' THEN 1 ELSE 0 END), 0) AS offers,
            COALESCE(SUM(CASE WHEN type = 'request' THEN 1 ELSE 0 END), 0) AS requests
       FROM listings
      WHERE date(created_at, '+3 hours') >= ?
      GROUP BY day`
  ).bind(sinceDay).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    day: String(r.day),
    arrived: Number(r.arrived ?? 0),
    approved: Number(r.approved ?? 0),
    rejected: Number(r.rejected ?? 0),
    offers: Number(r.offers ?? 0),
    requests: Number(r.requests ?? 0),
  }));
}

/** Какие дни уже есть в stats_daily — чтобы не пересчитывать историю. */
export async function listDailyDays(env: Env): Promise<Set<string>> {
  await ensureStatsTable(env);
  const res = await env.DB.prepare('SELECT day FROM stats_daily').all();
  return new Set(((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => String(r.day)));
}

/**
 * Записать дневные счётчики. Пересчитываем только пропущенные дни и
 * вчера-сегодня; историю не трогаем — если заявка из старого дня удалилась,
 * цифра «пришло за тот день» не должна худеть (как у месячных снимков).
 */
export async function upsertDailyCounts(env: Env, rows: DailyCount[]): Promise<void> {
  if (rows.length === 0) return;
  await ensureStatsTable(env);
  const stmt = env.DB.prepare(
    `INSERT INTO stats_daily (day, arrived, approved, rejected, offers, requests, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
     ON CONFLICT(day) DO UPDATE SET
       arrived = MAX(excluded.arrived, stats_daily.arrived),
       approved = MAX(excluded.approved, stats_daily.approved),
       rejected = MAX(excluded.rejected, stats_daily.rejected),
       offers = MAX(excluded.offers, stats_daily.offers),
       requests = MAX(excluded.requests, stats_daily.requests),
       updated_at = datetime('now')`
  );
  await env.DB.batch(rows.map((r) => stmt.bind(r.day, r.arrived, r.approved, r.rejected, r.offers ?? 0, r.requests ?? 0)));
}

/** Дневные счётчики из снимков — новые сверху. */
export async function listDailyStats(env: Env, limit = 90): Promise<DailyCount[]> {
  await ensureStatsTable(env);
  const res = await env.DB.prepare(
    'SELECT day, arrived, approved, rejected, offers, requests FROM stats_daily ORDER BY day DESC LIMIT ?'
  ).bind(Math.min(400, Math.max(1, limit))).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    day: String(r.day),
    arrived: Number(r.arrived ?? 0),
    approved: Number(r.approved ?? 0),
    rejected: Number(r.rejected ?? 0),
    offers: Number(r.offers ?? 0),
    requests: Number(r.requests ?? 0),
  }));
}

/** Самые просматриваемые заявки (живые и архив — не удалённые).
 *  Просмотры считаем из stat_item_views и только по живым людям в смысле
 *  медиакита (LIVE_JOIN): браузер исполнил JS-маячок и прошёл проверку
 *  сигналами. Без маячка заход не считается человеком: ползунки с браузерными
 *  User-Agent открывают карточки пачками, и без джойна отчёт показывал «12
 *  просмотров» у заявки, которую видел один настоящий человек (неделя
 *  22.11.2026). Боты по User-Agent и собственные заходы владельца исключены
 *  флагами строки, 1 человек = 1 просмотр в сутки на заявку (PRIMARY KEY).
 *  Учитываются и прямые/поисковые заходы на карточку, и клики внутри сайта.
 *  Сырой счётчик listings.views для отчёта не используется. */
export async function listMostViewed(env: Env, limit = 10): Promise<Listing[]> {
  const cap = Math.min(50, Math.max(1, limit));
  const live = await liveJoin(env);
  const res = await env.DB.prepare(
    `SELECT l.*, COUNT(*) AS human_views
       FROM stat_item_views v
       ${live}
       JOIN listings l ON l.id = v.listing_id
      WHERE v.bot = 0 AND v.own = 0
        AND l.status IN ('published', 'expired') AND (l.hidden IS NULL OR l.hidden != 1)
      GROUP BY v.listing_id
      ORDER BY human_views DESC, datetime(COALESCE(l.published_at, l.created_at)) DESC
      LIMIT ?`
  ).bind(cap).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>)
    .map((r) => ({ ...mapRow(r), views: Number(r.human_views ?? 0) }));
}

/* ----- просмотры карточек за сегодня / вчера / 7 дней (блок «Самые
   просматриваемые» в админке) ------------------------------------------- */

/** Итог одних суток в окне «сегодня / вчера / 7 дней». */
export interface ItemViewDayTotal {
  /** сутки по МСК (YYYY-MM-DD) — как весь поток заявок в админке */
  day: string;
  /** живых просмотров: 1 человек = 1 просмотр заявки в сутки */
  views: number;
  /** сколько разных объявлений посмотрели за эти сутки */
  listings: number;
}

/** Объявление в окне: сегодня, вчера, за 7 дней и всего за всё время. */
export interface ItemViewWindowRow {
  id: string;
  fromCity: string;
  toCity: string;
  status: string;
  departureDate: string | null;
  createdAt: string;
  today: number;
  yesterday: number;
  week: number;
  total: number;
}

export interface ItemViewWindows {
  /** границы окна по МСК — подписи в админке должны совпадать с цифрами */
  todayDay: string;
  yesterdayDay: string;
  sinceDay: string;
  /** null, если за сутки живых просмотров не было */
  today: ItemViewDayTotal | null;
  yesterday: ItemViewDayTotal | null;
  /** за 7 дней: `listings` — разные объявления (не сумма по дням) */
  week: { views: number; listings: number };
  /** сутки окна, старые сверху — для строчки «по дням» */
  days: ItemViewDayTotal[];
  rows: ItemViewWindowRow[];
}

/**
 * Какие объявления и сколько раз посмотрели сегодня, вчера и за 7 дней.
 *
 * Сутки — по МСК (+3), как поток заявок в админке: stat_item_views.day
 * пишется по UTC, поэтому день здесь берётся из ts строки, иначе «сегодня»
 * обнулялось бы в три часа ночи по Минску и не совпадало с соседними
 * отчётами. Люди — в смысле медиакита (LIVE_JOIN: маячок исполнен, проверка
 * сигналами пройдена), без роботов по User-Agent и без собственных заходов
 * владельца; 1 человек = 1 просмотр заявки в сутки (PRIMARY KEY строки).
 * В hidden-заявки и удалённые не смотрим — как и отчёт «за всё время»: все
 * три запроса (сутки, итоги недели, строки по объявлениям) джойнят listings с
 * одним и тем же фильтром, иначе «просмотров сегодня» и таблица ниже были бы
 * про разные объявления.
 */
export async function itemViewWindows(env: Env, limit = 12): Promise<ItemViewWindows> {
  const cap = Math.min(50, Math.max(1, limit));
  const now = Date.now();
  const todayDay = mskDayIso(now);
  const yesterdayDay = mskDayIso(now - 86400000);
  const sinceDay = mskDayIso(now - 6 * 86400000);
  // тот же джойн «живых» для подзапроса «всего за время» — под другим алиасом
  const live = await liveJoin(env);
  const liveAll = live.split('v.').join('v2.');
  const [dayRes, weekRes, rowRes] = await Promise.all([
    env.DB.prepare(
      // псевдоним msk_day, а не day: в запросе два стола с колонкой day
      // (stat_item_views и stat_js из LIVE_JOIN), и голое `GROUP BY day`
      // SQLite отклоняет как ambiguous column name — отчёт молча пустел
      `SELECT date(v.ts, '+3 hours') AS msk_day, COUNT(*) AS views,
              COUNT(DISTINCT v.listing_id) AS listings
         FROM stat_item_views v
         ${live}
         JOIN listings l ON l.id = v.listing_id
        WHERE v.bot = 0 AND v.own = 0 AND date(v.ts, '+3 hours') >= ?
          AND l.status IN ('published', 'expired') AND (l.hidden IS NULL OR l.hidden != 1)
        GROUP BY msk_day ORDER BY msk_day`
    ).bind(sinceDay).all(),
    env.DB.prepare(
      `SELECT COUNT(*) AS views, COUNT(DISTINCT v.listing_id) AS listings
         FROM stat_item_views v
         ${live}
         JOIN listings l ON l.id = v.listing_id
        WHERE v.bot = 0 AND v.own = 0 AND date(v.ts, '+3 hours') >= ?
          AND l.status IN ('published', 'expired') AND (l.hidden IS NULL OR l.hidden != 1)`
    ).bind(sinceDay).all(),
    env.DB.prepare(
      `SELECT l.id, l.from_city, l.to_city, l.status, l.departure_date, l.created_at,
              COALESCE(SUM(CASE WHEN date(v.ts, '+3 hours') = ? THEN 1 ELSE 0 END), 0) AS today,
              COALESCE(SUM(CASE WHEN date(v.ts, '+3 hours') = ? THEN 1 ELSE 0 END), 0) AS yesterday,
              COUNT(*) AS week,
              (SELECT COUNT(*) FROM stat_item_views v2 ${liveAll}
                WHERE v2.listing_id = l.id AND v2.bot = 0 AND v2.own = 0) AS total
         FROM stat_item_views v
         ${live}
         JOIN listings l ON l.id = v.listing_id
        WHERE v.bot = 0 AND v.own = 0 AND date(v.ts, '+3 hours') >= ?
          AND l.status IN ('published', 'expired') AND (l.hidden IS NULL OR l.hidden != 1)
        GROUP BY l.id
        ORDER BY week DESC, today DESC, total DESC
        LIMIT ?`
    ).bind(todayDay, yesterdayDay, sinceDay, cap).all(),
  ]);
  const pick = (res: unknown): Array<Record<string, unknown>> =>
    ((res as { results?: unknown }).results ?? []) as Array<Record<string, unknown>>;
  const days = pick(dayRes).map((r) => ({
    day: String(r.msk_day), views: Number(r.views ?? 0), listings: Number(r.listings ?? 0),
  }));
  const weekRow = pick(weekRes)[0] ?? {};
  const rows = pick(rowRes).map((r) => ({
    id: String(r.id),
    fromCity: String(r.from_city ?? ''),
    toCity: String(r.to_city ?? ''),
    status: String(r.status ?? ''),
    departureDate: r.departure_date ? String(r.departure_date) : null,
    createdAt: String(r.created_at ?? ''),
    today: Number(r.today ?? 0),
    yesterday: Number(r.yesterday ?? 0),
    week: Number(r.week ?? 0),
    total: Number(r.total ?? 0),
  }));
  return {
    todayDay,
    yesterdayDay,
    sinceDay,
    today: days.find((d) => d.day === todayDay) ?? null,
    yesterday: days.find((d) => d.day === yesterdayDay) ?? null,
    week: { views: Number(weekRow.views ?? 0), listings: Number(weekRow.listings ?? 0) },
    days,
    rows,
  };
}

/** Один юзернейм в отчёте «кто чаще всего мелькает в заявках». */
export interface UsernameStat {
  /** как сохранён в заявке — с @ («@ivan») */
  username: string;
  /** всего заявок с этим контактом */
  total: number;
  /** из них «везёт» (offer) */
  offers: number;
  /** из них «ищет попутчика» (request) */
  requests: number;
  /** когда последний раз попадался (datetime или null) */
  lastAt: string | null;
}

/** Отчёт по юзернеймам: какие контакты чаще всего встречаются в заявках.
 *  Считаем живые и архивные (status != 'rejected'), удалённых в базе нет.
 *  Группируем без учёта регистра (Telegram-юзернеймы регистронезависимы),
 *  показываем вариант написания из базы. `withContact` — сколько всего
 *  заявок с юзернеймом: знаменатель для доли в таблице. */
/* ------------------------------------------------------------------ */
/* «Что передают»: категории по словам в описаниях                     */
/* ------------------------------------------------------------------ */

/** Категории передач по ключевым словам в описаниях. Описания заполнены на
 *  100% (в отличие от «цены» — 1%), поэтому что реально передают — видно
 *  только из текста. Слова — основы без ловушек: «договор» (цена договорная),
 *  «телефон» (контакт), «детали», «машина»→«шин», «который»→«кот» исключены.
 *  Заявка может попасть в несколько категорий — это упоминания, не разделы. */
export const CARRY_CATEGORIES: Array<{ key: string; label: string; words: string[] }> = [
  { key: 'docs', label: 'Документы', words: ['документ', 'паспорт', 'виза', 'визу', 'визы', 'шенген', 'справк', 'доверенност', 'свидетельств', 'диплом', 'нотари', 'конверт'] },
  { key: 'medicine', label: 'Лекарства', words: ['лекарст', 'таблет', 'медикамент', 'препарат', 'инсулин', 'витамин', 'бады', 'аптек'] },
  { key: 'food', label: 'Продукты и еда', words: ['продукт', 'колбас', 'сыр', 'консерв', 'конфет', 'шоколад', 'сладост', 'кофе', 'вино', 'торт', 'печен'] },
  { key: 'tech', label: 'Техника и электроника', words: ['смартфон', 'айфон', 'iphone', 'ноутбук', 'планшет', 'техник', 'электроник', 'наушник', 'зарядк', 'гаджет', 'монитор', 'камер', 'фото'] },
  { key: 'keys', label: 'Ключи', words: ['ключ'] },
  { key: 'animals', label: 'Животные', words: ['животн', 'кошк', 'кота', 'коту', 'котен', 'собак', 'щен', 'питомец', 'попугай', 'хомяк'] },
  { key: 'parts', label: 'Автозапчасти', words: ['запчаст', 'колес', 'покрыш', 'аккумулятор'] },
  { key: 'money', label: 'Деньги', words: ['деньг', 'наличн', 'валют', 'купюр'] },
  { key: 'kids', label: 'Детское', words: ['детск', 'ребенк', 'малыш', 'коляск', 'подгузник'] },
  { key: 'flowers', label: 'Цветы', words: ['цвет'] },
  { key: 'things', label: 'Вещи, сумки, чемоданы', words: ['вещ', 'сумк', 'чемодан', 'рюкзак', 'одежд', 'обув', 'пакет'] },
  { key: 'parcel', label: 'Посылки и коробки', words: ['посылк', 'посылоч', 'коробк', 'ящик', 'груз'] },
];

export interface CarryStat { key: string; label: string; total: number; offers: number; requests: number; last30: number }
export interface CarryStats { total: number; categories: CarryStat[]; other: CarryStat; updatedAt: string | null }

/** Условие поиска слов категории по нижнерегистровому описанию. */
function carryHit(words: string[]): string {
  return `(${words.map((w) => `description_lc LIKE '%${escapeLike(w)}%'`).join(' OR ')})`;
}

/** Окно «30 дней» (+3 часа — граница суток по Москве). */
const CARRY_WINDOW30 = "datetime(created_at) >= datetime('now', '-30 days', '+3 hours')";

/** Отчёт «что передают»: один проход по descriptions_lc (живые и архив, без
 *  отклонённых). Пустые категории не возвращаем; «прочее» — описания, где не
 *  нашлось ни одного ключевого слова. boardOnly — публичные цифры для
 *  GEO-страниц /peredat: только то, что реально на доске сейчас. */
export async function listCarryStats(env: Env, opts: { boardOnly?: boolean } = {}): Promise<CarryStats> {
  const window30 = CARRY_WINDOW30;
  const hit = carryHit;
  const statusCond = opts.boardOnly ? `status = 'published'` : `status IN ('published','expired')`;
  const cells: string[] = ['COUNT(*) AS total', 'MAX(datetime(COALESCE(published_at, created_at))) AS upd'];
  const cell4 = (alias: string, cond: string) => {
    cells.push(`SUM(CASE WHEN ${cond} THEN 1 ELSE 0 END) AS ${alias}`);
    cells.push(`SUM(CASE WHEN ${cond} AND type = 'offer' THEN 1 ELSE 0 END) AS ${alias}_o`);
    cells.push(`SUM(CASE WHEN ${cond} AND type = 'request' THEN 1 ELSE 0 END) AS ${alias}_r`);
    cells.push(`SUM(CASE WHEN ${cond} AND ${window30} THEN 1 ELSE 0 END) AS ${alias}_30`);
  };
  CARRY_CATEGORIES.forEach((c, i) => cell4(`c${i}`, hit(c.words)));
  cell4('oth', `NOT ${hit(CARRY_CATEGORIES.flatMap((c) => c.words))}`);
  const row = (await env.DB.prepare(
    `SELECT ${cells.join(', ')} FROM listings
      WHERE ${statusCond} AND description_lc IS NOT NULL AND description_lc != ''`
  ).first()) as Record<string, unknown> | null;
  const num = (k: string) => Number((row ?? {})[k] ?? 0);
  const stat = (key: string, label: string, alias: string): CarryStat => ({
    key, label,
    total: num(alias), offers: num(`${alias}_o`), requests: num(`${alias}_r`), last30: num(`${alias}_30`),
  });
  const categories = CARRY_CATEGORIES
    .map((c, i) => stat(c.key, c.label, `c${i}`))
    .filter((c) => c.total > 0)
    .sort((a, b) => b.total - a.total);
  return {
    total: num('total'), categories, other: stat('other', 'Прочее (без ключевых слов)', 'oth'),
    updatedAt: row?.upd == null ? null : String(row.upd),
  };
}

/* ---- Публичные цифры GEO-страниц «что передают» (/peredat/:slug) ---- */

export interface CarryBoardStat { board: number; offers: number; requests: number; last30: number; updatedAt: string | null }
export interface CarryRouteStat { from: string; to: string; total: number }

/** Цифры категории для публичной страницы: только живые заявки (published);
 *  updatedAt — когда тему последний раз публиковали (свежесть страницы). */
export async function carryCategoryBoard(env: Env, words: string[]): Promise<CarryBoardStat> {
  const row = (await env.DB.prepare(
    `SELECT COUNT(*) AS board,
            SUM(CASE WHEN type = 'offer' THEN 1 ELSE 0 END) AS offers,
            SUM(CASE WHEN type = 'request' THEN 1 ELSE 0 END) AS requests,
            SUM(CASE WHEN ${CARRY_WINDOW30} THEN 1 ELSE 0 END) AS last30,
            MAX(datetime(COALESCE(published_at, created_at))) AS upd
       FROM listings
      WHERE status = 'published' AND description_lc IS NOT NULL AND description_lc != ''
        AND ${carryHit(words)}`
  ).first()) as Record<string, unknown> | null;
  const num = (k: string) => Number((row ?? {})[k] ?? 0);
  return {
    board: num('board'), offers: num('offers'), requests: num('requests'), last30: num('last30'),
    updatedAt: row?.upd == null ? null : String(row.upd),
  };
}

/** Популярные направления категории: какие пары откуда→куда чаще везут груз. */
export async function carryTopRoutes(env: Env, words: string[], limit = 6): Promise<CarryRouteStat[]> {
  const cap = Math.min(20, Math.max(1, limit));
  const res = await env.DB.prepare(
    `SELECT from_city, to_city, COUNT(*) AS total
       FROM listings
      WHERE status = 'published' AND description_lc IS NOT NULL AND description_lc != ''
        AND ${carryHit(words)}
      GROUP BY from_city, to_city
      ORDER BY total DESC, from_city
      LIMIT ?`
  ).bind(cap).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>)
    .map((r) => ({ from: String(r.from_city ?? ''), to: String(r.to_city ?? ''), total: Number(r.total ?? 0) }))
    .filter((r) => r.from && r.to);
}

/** Свежие живые заявки категории — строки для GEO-страницы. Публичная
 *  проекция: происхождение с точностью до сообщения срезано (publicListing). */
export async function carryListings(env: Env, words: string[], limit = 6): Promise<Listing[]> {
  const cap = Math.min(20, Math.max(1, limit));
  const res = await env.DB.prepare(
    `SELECT * FROM listings
      WHERE status = 'published' AND description_lc IS NOT NULL AND description_lc != ''
        AND ${carryHit(words)}
      ORDER BY datetime(COALESCE(published_at, created_at)) DESC
      LIMIT ?`
  ).bind(cap).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>)
    .map((r) => publicListing(mapRow(r)));
}

export async function listTopUsernames(
  env: Env,
  limit = 20
): Promise<{ rows: UsernameStat[]; withContact: number }> {
  const cap = Math.min(100, Math.max(1, limit));
  const res = await env.DB.prepare(
    `SELECT telegram AS username,
            COUNT(*) AS total,
            SUM(CASE WHEN type = 'offer' THEN 1 ELSE 0 END) AS offers,
            SUM(CASE WHEN type = 'request' THEN 1 ELSE 0 END) AS requests,
            MAX(datetime(COALESCE(published_at, created_at))) AS last_at
       FROM listings
      WHERE telegram IS NOT NULL AND trim(telegram) != '' AND status != 'rejected'
      GROUP BY lower(telegram)
      ORDER BY total DESC, last_at DESC
      LIMIT ?`
  ).bind(cap).all();
  const rows = ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    username: String(r.username ?? ''),
    total: Number(r.total ?? 0),
    offers: Number(r.offers ?? 0),
    requests: Number(r.requests ?? 0),
    lastAt: r.last_at == null ? null : String(r.last_at),
  }));
  const totalRes = (await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM listings
      WHERE telegram IS NOT NULL AND trim(telegram) != '' AND status != 'rejected'`
  ).first()) as Record<string, unknown> | null;
  const withContact = Number(totalRes?.n ?? 0);
  return { rows, withContact };
}

/** Объявления месяца — сырьё для подсчёта (цена как написана человеком). */
export async function listMonthRows(env: Env, month: string): Promise<MonthRow[]> {
  const res = await env.DB.prepare(
    `SELECT id, type, from_city, to_city, price, source
       FROM listings
      WHERE status IN ('published', 'expired')
        AND ${MONTH_EXPR} = ?
      ORDER BY datetime(COALESCE(published_at, created_at))`
  ).bind(month).all();

  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    id: String(r.id),
    type: r.type === 'request' ? 'request' : 'offer',
    fromCity: String(r.from_city ?? ''),
    toCity: String(r.to_city ?? ''),
    price: r.price == null ? null : String(r.price),
    source: r.source == null ? null : String(r.source),
  }));
}

/** В каких месяцах есть опубликованные объявления. */
export async function listMonthsPresent(env: Env): Promise<string[]> {
  const res = await env.DB.prepare(
    `SELECT DISTINCT ${MONTH_EXPR} AS month
       FROM listings
      WHERE status IN ('published', 'expired')
      ORDER BY month DESC
      LIMIT 60`
  ).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>)
    .map((r) => String(r.month))
    .filter((m) => /^\d{4}-\d{2}$/.test(m));
}

export interface StatsSnapshot {
  month: string;
  total: number;
  /** итог месяца целиком (см. MonthStat в src/stats.ts) */
  payload: string;
  /** аналитическая заметка месяца (ИИ или шаблон) — для страницы /itogi/… */
  summary: string | null;
  updatedAt: string;
}

/** Все сохранённые итоги, свежими вперёд. */
export async function loadStatsSnapshots(env: Env): Promise<StatsSnapshot[]> {
  await ensureStatsTable(env);
  const res = await env.DB.prepare(
    `SELECT month, total, payload, summary, updated_at FROM stats_months ORDER BY month DESC LIMIT 60`
  ).all();
  return ((res.results ?? []) as unknown as Array<Record<string, unknown>>).map((r) => ({
    month: String(r.month),
    total: Number(r.total ?? 0),
    payload: String(r.payload ?? '{}'),
    summary: r.summary ? String(r.summary) : null,
    updatedAt: String(r.updated_at ?? ''),
  }));
}

/** Один снимок месяца (страница /itogi/:month) или null. */
export async function getMonthSnapshot(env: Env, month: string): Promise<StatsSnapshot | null> {
  await ensureStatsTable(env);
  const row = (await env.DB.prepare(
    `SELECT month, total, payload, summary, updated_at FROM stats_months WHERE month = ?`
  ).bind(month).first()) as Record<string, unknown> | null;
  if (!row) return null;
  return {
    month: String(row.month),
    total: Number(row.total ?? 0),
    payload: String(row.payload ?? '{}'),
    summary: row.summary ? String(row.summary) : null,
    updatedAt: String(row.updated_at ?? ''),
  };
}

/** Сохранить итог месяца. summary передан — перезаписываем, нет — не трогаем
 *  (снимок пересчитывается ежедневно, а текст живёт своим сроком). */
export async function saveStatsSnapshot(
  env: Env,
  month: string,
  total: number,
  payload: unknown,
  summary?: string | null
): Promise<void> {
  await ensureStatsTable(env);
  await env.DB.prepare(
    `INSERT INTO stats_months (month, total, payload, summary, updated_at)
     VALUES (?, ?, ?, ?, datetime('now'))
     ON CONFLICT(month) DO UPDATE SET
       total = excluded.total,
       payload = excluded.payload,
       summary = COALESCE(excluded.summary, stats_months.summary),
       updated_at = excluded.updated_at`
  ).bind(month, total, JSON.stringify(payload), summary ?? null).run();
}

/** Сохранить только аналитическую заметку месяца (кнопка в админке, ИИ). */
export async function saveMonthSummary(env: Env, month: string, summary: string): Promise<boolean> {
  await ensureStatsTable(env);
  const res = await env.DB.prepare(
    'UPDATE stats_months SET summary = ? WHERE month = ?'
  ).bind(summary, month).run();
  return (res.meta.changes ?? 0) > 0;
}

/* (сохранение снимков — saveStatsSnapshot выше, рядом с StatsSnapshot) */
