/**
 * IndexNow — мгновенная переиндексация в Яндексе, Bing и остальных участниках.
 *
 * Повод: разбор Search Console показал, что сайт в индексе Google только с
 * 18 сентября и растёт, а Яндекса в инструментах нет вообще (ни IndexNow, ни
 * Метрики), хотя для Беларуси и России это половина поиска. Новые и правленые
 * объявления попадают в индекс «когда дойдут руки у краулера» — IndexNow
 * сообщает поисковикам сразу.
 *
 * Устроено так, чтобы не тормозить запросы и не терять уведомления:
 *  1. любое изменение объявления кладёт набор URL одной строкой в `indexnow_events`
 *     (чистая запись в D1, без сети — см. хуки в `src/store.ts`);
 *  2. обработчик `/api/*` после мутирующего запроса сливает очередь через
 *     `ctx.waitUntil` — ответ пользователю этого не ждёт;
 *  3. если сеть не ответила, URL остаются в очереди и уходят следующим
 *     разом (плюс ежедневный слив в cron);
 *  4. ключ IndexNow живёт в KV и отдаётся по `/indexnow-key.txt` — так его не
 *     нужно заводить руками в секретах.
 */

import type { Env } from './types';
import { routeSlug, citySlug } from './seo';
import { carryPaths } from './carry-pages';

/**
 * Минимальный образ fetch: в тестах удобно подделывать, а настоящий `fetch`
 * подходит под него структурно (принимает более широкий тип аргументов).
 */
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string }
) => Promise<{ status: number }>;

/** Путь, по которому поисковики проверяют владение ключом. */
export const KEY_LOCATION_PATH = '/indexnow-key.txt';

const KEY_KV = 'indexnow:key';
const ORIGIN_FALLBACK = 'https://pop-utka.app';

/** Куда шлём: один общий вход IndexNow и запасной — напрямую Яндексу. */
const ENDPOINTS = [
  'https://api.indexnow.org/indexnow',
  'https://yandex.com/indexnow',
];

/** Сколько URL за один слив (лимит IndexNow — 10 000, нам столько не нужно). */
const FLUSH_LIMIT = 500;

const ready = new WeakSet<D1Database>();
export async function ensureIndexNowTable(env: Env): Promise<void> {
  const db = env.DB;
  if (ready.has(db)) return;
  // D1 batch атомарен. Переносим старые URL, в том числе оставшиеся при
  // постепенной смене версий. Новые события получают неповторяющийся id.
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS indexnow_queue (
       path TEXT PRIMARY KEY,
       queued_at TEXT NOT NULL
     ) WITHOUT ROWID`),
    db.prepare(`CREATE TABLE IF NOT EXISTS indexnow_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, paths TEXT NOT NULL)`),
    db.prepare(`INSERT INTO indexnow_events(paths)
      SELECT json_array(path) FROM indexnow_queue ORDER BY queued_at`),
    db.prepare('DELETE FROM indexnow_queue'),
  ]);
  ready.add(db);
}

/** 32 шестнадцатеричных символа — формат ключа IndexNow. */
export function generateKey(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Ключ IndexNow: из секретов, иначе из KV, иначе создаём и кладём в KV. */
export async function getIndexNowKey(env: Env): Promise<string> {
  const explicit = env.INDEXNOW_KEY?.trim();
  if (explicit) return explicit;
  const cached = await env.KV.get(KEY_KV).catch(() => null);
  if (cached) return cached;
  const key = generateKey();
  await env.KV.put(KEY_KV, key).catch(() => undefined);
  return key;
}

/** Адреса, которые стоит сообщить поисковикам при изменении объявления. */
export function listingPaths(id: string, fromCity: string, toCity: string): string[] {
  const paths = [`/item/${encodeURIComponent(id)}`];
  // страница маршрута меняется вместе с объявлением: число заявок, даты.
  // Без городов слаг вырождается в «-» — такой адрес сообщать нельзя: он 404
  const hasCities = fromCity.trim().length > 0 && toCity.trim().length > 0;
  const route = hasCities ? routeSlug(fromCity, toCity) : '';
  if (route && route !== '-') paths.push(`/r/${route}`);
  // страницы городов меняются вместе с заявкой (списки «из города» и «в город»,
  // счётчики, lastmod): без них краулер узнаёт об обновлении только по sitemap
  if (hasCities) {
    for (const city of [fromCity, toCity]) {
      const slug = citySlug(city);
      if (slug && slug !== '-') paths.push(`/gorod/${slug}`);
    }
  }
  return paths;
}

/** Страницы-каталоги, которые меняются вместе с доской: хаб «что передают»
 *  и его категории. Рычаг роста №3 (14.12.2026): эти адреса приводят людей из
 *  поиска и от ИИ-ассистентов (ChatGPT), а обновляются они на каждую новую
 *  заявку — сообщаем IndexNow сразу, не дожидаясь планового обхода. */
export function boardPaths(): string[] {
  return carryPaths();
}

/** Одна публикация — одна запись, независимо от числа рубрик. */
export async function queuePaths(env: Env, paths: string[]): Promise<number> {
  const unique = [...new Set(paths.map(p=>p.trim()).filter(Boolean))];
  if (!unique.length) return 0;
  await ensureIndexNowTable(env);
  for (let i=0;i<unique.length;i+=FLUSH_LIMIT) {
    await env.DB.prepare('INSERT INTO indexnow_events(paths) VALUES (?)')
      .bind(JSON.stringify(unique.slice(i,i+FLUSH_LIMIT))).run();
  }
  return unique.length;
}

/** Тело запроса к IndexNow. */
export function submitBody(host: string, key: string, keyLocation: string, paths: string[]): string {
  return JSON.stringify({
    host,
    key,
    keyLocation,
    urlList: paths.map((p) => `https://${host}${p}`),
  });
}

/** Один слив очереди. Вернулось false — адреса останутся в очереди. */
export async function submitPaths(
  env: Env,
  origin: string,
  paths: string[],
  fetchImpl: FetchLike = fetch
): Promise<{ ok: boolean; status: number; endpoint: string | null }> {
  const host = new URL(origin).host;
  const key = await getIndexNowKey(env);
  const body = submitBody(host, key, `${origin}${KEY_LOCATION_PATH}`, paths);
  for (const endpoint of ENDPOINTS) {
    try {
      const res = await fetchImpl(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body,
      });
      // 200 и 202 — принято; остальное пробуем на следующем входе
      if (res.status === 200 || res.status === 202) return { ok: true, status: res.status, endpoint };
      if (res.status >= 500) continue;
      // 4xx: менять вход бессмысленно (ключ или адреса не понравились)
      return { ok: false, status: res.status, endpoint };
    } catch {
      // сеть недоступна (локальная разработка) — пробуем следующий вход
    }
  }
  return { ok: false, status: 0, endpoint: null };
}

/**
 * Слить очередь в IndexNow. Возвращает число отправленных адресов.
 * Не бросает исключений: переиндексация не должна ломать запрос.
 */
export async function flushIndexNow(
  env: Env,
  origin = env.SITE_URL?.trim() || ORIGIN_FALLBACK,
  fetchImpl: FetchLike = fetch
): Promise<number> {
  const pauseKey='indexnow:retry-after';

  await ensureIndexNowTable(env);
  const rows=await env.DB.prepare('SELECT id, paths FROM indexnow_events ORDER BY id LIMIT 100')
    .all<{id:number;paths:string}>();
  if (!rows.results?.length || Number(await env.KV.get(pauseKey).catch(()=>null))>Date.now()) return 0;
  const unique=new Set<string>();
  let through=0;
  for (const row of rows.results ?? []) {
    const urls=JSON.parse(row.paths) as string[];
    if (unique.size+urls.length>FLUSH_LIMIT) break;
    for (const url of urls) unique.add(url);
    through=row.id;
  }
  if (!through) return 0;
  const res=await submitPaths(env,origin,[...unique],fetchImpl);
  if (!res.ok) {
    // Не удаляем и не вставляем заново при каждой доставке из Telegram.
    const delay=res.status===429 ? 1800 : 300;
    await env.KV.put(pauseKey,String(Date.now()+delay*1000),{expirationTtl:delay}).catch(()=>undefined);
    console.warn('IndexNow: отложена отправка',res.status,unique.size);
    return 0;
  }
  // Новая правка той же страницы во время fetch получает больший id.
  await env.DB.prepare('DELETE FROM indexnow_events WHERE id <= ?').bind(through).run();
  return unique.size;
}

/**
 * Поставить в очередь адреса объявления по его id: используется хуками в
 * `src/store.ts`, где под рукой только идентификатор.
 */
export async function queueListingChange(env: Env, id: string): Promise<number> {
  const row = await env.DB.prepare(
    'SELECT id, from_city, to_city FROM listings WHERE id = ?'
  ).bind(id).first<Record<string, unknown> | null>();
  if (!row?.id) return 0;
  return queuePaths(env, listingPaths(String(row.id), String(row.from_city ?? ''), String(row.to_city ?? '')));
}
