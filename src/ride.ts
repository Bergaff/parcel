import type { Env, Listing } from './types';
import { normalizeCity } from './parser';
import { CARRY_CATEGORIES } from './store';
import { escapeHtml, mskDayIso, mskTodayIso } from './util';

const DAY = 86400000;
const kinds = ['any', 'docs', 'parcel', 'things', 'tech', 'medicine'];
type Ride = { chat: number; src: string; dst: string; first: string; last: string; kind: string };
const help = 'Пришлите /ride Минск → Варшава для поиска на ближайшие три дня или /ride Минск → Варшава | завтра | docs для документов. Категории: any, docs, parcel, things, tech, medicine. Остановить поиск: /stopride.';
const ready = new WeakSet<object>();
async function init(env: Env) {
  if (ready.has(env.DB)) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS ride_alerts(chat INTEGER PRIMARY KEY, src TEXT, dst TEXT, first TEXT, last TEXT, kind TEXT)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS ride_alert_src ON ride_alerts(src,last)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS ride_sent(chat INTEGER, item TEXT, expires TEXT, PRIMARY KEY(chat,item)) WITHOUT ROWID'),
  ]);
  ready.add(env.DB);
}

export async function cleanRides(env: Env) {
  await init(env);
  for (const [table, col] of [['ride_alerts','last'],['ride_sent','expires']]) {
    await env.DB.prepare(`DELETE FROM ${table} WHERE ${col} < ?`).bind(mskTodayIso()).run();
  }
}

export function parseRide(input: string, now = Date.now()) {
  const [route, date = '', kind = 'any', extra] = input.split('|').map(v => v.trim());
  const cities = route?.split(/→|->/).map(v => v.trim());
  if (extra !== undefined || !cities || cities.length !== 2 || !cities.every(c => /^[\p{L}][\p{L} .'-]{1,49}$/u.test(c)) || !kinds.includes(kind)) return null;
  const src = normalizeCity(cities[0]!);
  const dst = normalizeCity(cities[1]!);
  if (!src || !dst || src === dst || typeof src !== 'string' || typeof dst !== 'string') return null;
  const today = mskDayIso(now);
  const first = date === 'завтра' ? mskDayIso(now + DAY) : !date || date === 'сегодня' ? today : date;
  const stamp = Date.parse(first);
  if (!Number.isFinite(stamp) || new Date(stamp).toISOString().slice(0,10) !== first || first < today || first > mskDayIso(now + 30*DAY)) return null;
  return { src, dst, first, last: date ? first : mskDayIso(now + 2*DAY), kind };
}

export async function changeRide(env: Env, chat: number, input: string | null) {
  const ride = input === null ? null : parseRide(input);
  if (input !== null && !ride) return 'Проверьте города и дату (до 30 дней вперёд). ' + help;
  await init(env);
  if (!ride) {
    await env.DB.prepare('DELETE FROM ride_alerts WHERE chat=?').bind(chat).run();
    return 'Срочный поиск остановлен. Еженедельные подписки не изменились.';
  }
  const {src,dst,first,last,kind} = ride;
  await env.DB.prepare('INSERT OR REPLACE INTO ride_alerts(chat,src,dst,first,last,kind) VALUES(?,?,?,?,?,?)')
    .bind(chat,src,dst,first,last,kind).run();
  const label = CARRY_CATEGORIES.find(c => c.key === kind)?.label ?? 'Любая передача';
  return `Ищу водителя: ${escapeHtml(src)} → ${escapeHtml(dst)}. ${label}. Выезд: ${first}${last === first ? '' : ' — ' + last} (Минск). Пришлю новые предложения с указанной датой. Новый поиск заменяет предыдущий. Остановить: /stopride`;
}

export function matchesRide(r: Ride, l: Listing, today = mskTodayIso()) {
  const stops = l.stops?.length ? l.stops : [l.fromCity, l.toCity];
  const i = stops.indexOf(r.src);
  return l.type === 'offer' && l.status === 'published' && !l.hidden && !!l.departureDate
    && l.departureDate >= today && l.departureDate >= r.first && l.departureDate <= r.last
    && i >= 0 && stops.indexOf(r.dst, i+1) >= 0 && Number(l.sourceChatId) !== r.chat
    && (r.kind === 'any' || !!CARRY_CATEGORIES.find(c => c.key === r.kind)?.words.some(w => l.description.toLowerCase().replace(/ё/g,'е').includes(w)));
}

export async function alertRides(env: Env, l: Listing, send: (env: Env, chat: number, text: string) => Promise<{ok:boolean;code:number}>) {
  if (!env.DB || l.type !== 'offer' || l.hidden || l.status !== 'published' || !l.departureDate || l.departureDate < mskTodayIso()) return;
  await init(env);
  const stops = l.stops?.length ? l.stops : [l.fromCity,l.toCity];
  const origins = stops.slice(0,-1);
  if (!origins.length) return;
  const rows = await env.DB.prepare(`SELECT * FROM ride_alerts WHERE src IN (${origins.map(() => '?').join(',')}) AND ? BETWEEN first AND last`)
    .bind(...origins,l.departureDate).all<Ride>();
  const url = (env.SITE_URL || 'https://pop-utka.app').replace(/\/$/,'') + '/item/' + encodeURIComponent(l.id);
  for (const r of rows.results) {
    if (!matchesRide(r,l)) continue;
    const claim = await env.DB.prepare('INSERT OR IGNORE INTO ride_sent(chat,item,expires) SELECT chat,?,last FROM ride_alerts WHERE chat=? AND src=? AND dst=? AND first=? AND last=? AND kind=?')
      .bind(l.id,r.chat,r.src,r.dst,r.first,r.last,r.kind).run();
    if (!claim.meta.changes) continue;
    const result = await send(env,r.chat,`Новый водитель: ${escapeHtml(r.src)} → ${escapeHtml(r.dst)} · ${l.departureDate}\n<a href="${escapeHtml(url)}">Открыть объявление</a>\nОстановить поиск: /stopride`).catch(() => ({ok:false,code:0}));
    if (result.code === 403) await changeRide(env,r.chat,null);
    if (!result.ok) await env.DB.prepare('DELETE FROM ride_sent WHERE chat=? AND item=?').bind(r.chat,l.id).run();
  }
}

// Telegram /start: до 64 символов. Дата — номер дня UTC для указанной календарной даты.
export function ridePayload(token: string): string {
  const match = /^ride([0-5])([0-9a-z]{1,4})_([A-Za-z0-9_-]+)$/.exec(token);
  if (!match || token.length > 64) return '';
  try {
    const bytes = atob(match[3]!.replace(/-/g,'+').replace(/_/g,'/'));
    const route = new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(bytes,c => c.charCodeAt(0)));
    if (route.includes('|')) return '';
    const n = parseInt(match[2]!,36);
    return route + '|' + (n ? new Date(n*DAY).toISOString().slice(0,10) : '') + '|' + kinds[Number(match[1])];
  } catch { return ''; }
}
