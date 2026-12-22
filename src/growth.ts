import { googleCredentials } from './google-console';
import { setSetting } from './store';
import type { Env } from './types';
import { growthRoutes } from './seo-routes';
import { mskTodayIso } from './util';
import { SITE_VERSION } from './version';

type Metric = { clicks: number; impressions: number; position: number };
type Row = Metric & { keys: string[] };
type Window = { startDate: string; endDate: string };
type Search = { daily?: Row[]; terms?: Row[]; suggestions?: Row[]; current: Metric; previous: Metric; queries: string[]; pages: string[]; inspection?: string; routes?: Record<string,Metric> };
type Point = { date: string; value: number };
type Indicators = { TOTAL_SHOWS?: Point[]; TOTAL_CLICKS?: Point[]; AVG_SHOW_POSITION?: Point[] };
type Snapshot = {
  day: string; version: string; period: Window; google: Search | string; yandex: Search | string;
  top: string[]; empty: string[]; duplicates: string[]; active: number; boost: string[];
};
const key = 'growth:history:v1';
export async function growthHistory(env: Env): Promise<Snapshot[]> {
  return await env.KV.get<Snapshot[]>(key,'json') ?? [];
}
export function periods(day: string) {
  const date = (ago: number) => new Date(Date.parse(day)-ago*86400000).toISOString().slice(0,10);
  return [{startDate:date(10),endDate:date(4)}, {startDate:date(17),endDate:date(11)}] as const;
}
export function opportunities(rows: Row[]) {
  return rows.filter(r => r.impressions >= 5 && r.position >= 4 && r.position <= 20 && r.clicks/r.impressions < .08)
    .sort((a,b) => b.impressions-a.impressions).slice(0,8).map(r => r.keys[0]!.slice(0,100));
}
async function request<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url,{...init,signal:AbortSignal.timeout(9000),redirect:'manual'});
  if (!response.ok) throw new Error('HTTP '+response.status);
  return response.json<T>();
}
const zero = {clicks:0, impressions:0, position:0};
function googleFailure(error:unknown) {
  if (error instanceof Error) {
    if (/^HTTP (400|401)$/.test(error.message)) return 'срок доступа истёк или изменились ключи. Подключите Google заново';
    if (error.message === 'HTTP 403') return 'проверьте права на ресурс и включение Search Console API';
    if (error.message === 'HTTP 429') return 'лимит запросов исчерпан, повторите позднее';
  }
  return failure(error);
}
async function google(env: Env, windows: ReturnType<typeof periods>, inspect: string): Promise<Search|string> {
  const {GSC_CLIENT_ID:client_id,GSC_CLIENT_SECRET:client_secret} = env;
  if (!client_id || !client_secret) return 'нужен доступ Search Console';
  const account = await googleCredentials(env).catch(()=>undefined);
  if (account === undefined) return 'не удалось прочитать подключение. Подключите Google заново';
  if (!account) return 'нужен доступ Search Console';
  const {token:refresh_token,property:siteUrl} = account;
  const {access_token} = await request<{access_token:string}>('https://oauth2.googleapis.com/token',{
    method:'POST', headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({client_id:client_id.trim(),client_secret:client_secret.trim(),refresh_token,grant_type:'refresh_token'}).toString(),
  });
  const headers = {Authorization:'Bearer '+access_token,'Content-Type':'application/json'};
  const query = async (window:Window,dimensions:string[]) => {
    const data = await request<{rows?: Row[]}>('https://searchconsole.googleapis.com/webmasters/v3/sites/'+encodeURIComponent(siteUrl)+'/searchAnalytics/query',{
      method:'POST',headers,body:JSON.stringify({...window,dimensions,type:'web',rowLimit:1000,dataState:'final'}),
    });
    return data.rows ?? [];
  };
  const [a,b,q,p] = await Promise.all([query(windows[0],[]),query(windows[1],[]),query(windows[0],['query']),query(windows[0],['page'])]);
  const ending = windows[0].endDate;
  const span = (days:number) => ({endDate:ending,startDate:new Date(Date.parse(ending)-(days-1)*86400000).toISOString().slice(0,10)});
  const [daily,terms,pairs] = await Promise.all([
    query(span(90),['date']).catch(()=>undefined),
    query(span(28),['query']).catch(()=>undefined),
    query(span(28),['query','page']).catch(()=>undefined),
  ]);
  const byShows = (a:Row,b:Row)=>b.impressions-a.impressions;
  const suggestions = pairs?.filter(r=>r.keys[1]?.startsWith('https://pop-utka.app/r/') &&
    r.impressions>=10 && r.position>=8 && r.position<=30 && r.clicks/r.impressions<.05)
    .sort(byShows).slice(0,8);
  const pages = opportunities(p.map(r => ({...r,keys:[new URL(r.keys[0]!).pathname]})));
  const routes:Record<string,Metric> = {};
  for (const row of p) {
    const slug = /^\/r\/([a-z0-9-]+)$/.exec(new URL(row.keys[0]!).pathname)?.[1];
    if (slug) routes[slug] = {clicks:row.clicks, impressions:row.impressions,position:row.position};
  }
  const inspection = await request<{inspectionResult:{indexStatusResult?:{verdict?:string;coverageState?:string}}}>(
    'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',{method:'POST',headers,
      body:JSON.stringify({siteUrl,inspectionUrl:new URL(inspect,env.SITE_URL || 'https://pop-utka.app').href,languageCode:'ru-RU'})})
    .then(d => d.inspectionResult.indexStatusResult?.coverageState || 'нет сведений').catch(() => 'ошибка проверки URL');
  if (env.DB) await setSetting(env,'gsc:last',JSON.stringify({at:new Date().toISOString(),property:siteUrl}));
  return {daily,terms:terms?.sort(byShows).slice(0,30),suggestions,current:a[0] ?? zero,previous:b[0] ?? zero,queries:opportunities(q),pages,routes,inspection:inspect+' — '+inspection};
}

export function yaTotal(data: Indicators, window:Window):Metric {
  const within = (p:Point) => p.date.slice(0,10)>=window.startDate && p.date.slice(0,10)<=window.endDate;
  const shows = (data.TOTAL_SHOWS ?? []).filter(within);
  const impressions = shows.reduce((s,p)=>s+p.value,0);
  const clicks = (data.TOTAL_CLICKS ?? []).filter(within).reduce((s,p)=>s+p.value,0);
  const pos = new Map(data.AVG_SHOW_POSITION?.map(p=>[p.date.slice(0,10),p.value]));
  const position = shows.reduce((s,p)=>s+p.value*(pos.get(p.date.slice(0,10)) ?? 0),0)/(impressions || 1);
  return {clicks,impressions,position};
}
async function yandex(env:Env, [a,b]:ReturnType<typeof periods>):Promise<Search|string> {
  if (!env.YANDEX_WEBMASTER_TOKEN) return 'нужен доступ Вебмастера';
  const headers = {Authorization:'OAuth '+env.YANDEX_WEBMASTER_TOKEN,Accept:'application/json'};
  const base = 'https://api.webmaster.yandex.net/v4/user';
  const user = await request<{user_id:number}>(base,{headers});
  const host = env.YANDEX_HOST_ID || 'https:pop-utka.app:443';
  const url = base+'/'+user.user_id+'/hosts/'+encodeURIComponent(host)+'/search-queries/';
  const params = (w:Window) => {
    const q = new URLSearchParams({date_from:w.startDate+'T00:00:00+03:00',date_to:w.endDate+'T23:59:59+03:00'});
    for (const indicator of ['TOTAL_SHOWS','TOTAL_CLICKS','AVG_SHOW_POSITION']) q.append('query_indicator',indicator);
    return q;
  };
  type Popular = {queries?:{query_text:string;indicators:Record<string,number>}[]};
  const [history,popular] = await Promise.all([
    request<{indicators:Indicators}>(url+'all/history?'+params({...a,startDate:b.startDate}),{headers}),
    request<Popular>(url+'popular?order_by=TOTAL_SHOWS&'+params(a),{headers}),
  ]);
  const rows = (popular.queries ?? []).map(({query_text,indicators:i}) => ({
    keys:[query_text], clicks:i.TOTAL_CLICKS ?? 0, impressions:i.TOTAL_SHOWS ?? 0, position:i.AVG_SHOW_POSITION ?? 0,
  }));
  return {current:yaTotal(history.indicators,a),previous:yaTotal(history.indicators,b),queries:opportunities(rows),pages:[]};
}
function failure(e:unknown) {
  return e instanceof Error && /^HTTP \d{3}$/.test(e.message) ? 'ошибка '+e.message : 'ошибка загрузки';
}
export async function collectGrowth(env: Env) {
  const day = mskTodayIso();
  const windows = periods(day);
  const [audit,history] = await Promise.all([growthRoutes(env),growthHistory(env)]);
  if (!audit.ranked.length) throw new Error('Нет данных маршрутов');
  const top = audit.ranked.slice(0,6).map(r=>r.slug);
  // После главной идём по стабильному списку адресов, независимо от рейтинга.
  const urls = ['/',...audit.ranked.map(r=>'/r/'+r.slug).sort()];
  const last = history.find(h=>h.day!==day && typeof h.google==='object' && h.google.inspection)?.google;
  const previousUrl = typeof last==='object' ? last.inspection?.split(' — ')[0] : undefined;
  const nextUrl = urls.find(url=>!previousUrl || url>previousUrl) ?? '/';
  const [g,y] = await Promise.all([
    google(env,windows,nextUrl).catch(googleFailure),
    yandex(env,windows).catch(failure),
  ]);
  const boost = typeof g === 'string' ? [] : audit.ranked.filter(r=>g.pages.includes('/r/'+r.slug) || g.suggestions?.some(x=>x.keys[1]==='https://pop-utka.app/r/'+r.slug)).map(r=>r.slug);
  if (typeof g !== 'string') await env.KV.put('growth:boost',JSON.stringify(boost),{expirationTtl:172800});
  if (typeof g !== 'string' && g.routes) {
    // Храним только данные по ссылкам, для которых оцениваем изменение.
    const tracked = new Set([...audit.ranked.slice(0,100).map(r=>r.slug),...top,...history.slice(0,32).flatMap(s=>s.top)]);
    g.routes = Object.fromEntries(Object.entries(g.routes).filter(([slug])=>tracked.has(slug)));
  }
  const snapshot:Snapshot = {day,version:SITE_VERSION,period:windows[0],google:g,yandex:y,top,
    empty:audit.empty,duplicates:audit.duplicates.slice(0,50),active:audit.ranked.length,boost};
  const log = [snapshot,...history.filter(s=>s.day!==day)].slice(0,90);
  await env.KV.put(key,JSON.stringify(log));
  return log;
}
export function growthReport(s:Snapshot, prev?:Snapshot, history:Snapshot[] = []) {
  const lines = [`Попутка · SEO · ${s.day} · v${s.version}`,`${s.period.startDate} — ${s.period.endDate} к предыдущим 7 дням`];
  for (const [name,data] of [['Google',s.google],['Яндекс',s.yandex]] as const) {
    if (typeof data === 'string') {lines.push(name+' — '+data);continue;}
    const {current:c,previous:p} = data;
    lines.push(`${name} · показы ${p.impressions} → ${c.impressions}, клики ${p.clicks} → ${c.clicks}, CTR ${c.impressions ? (100*c.clicks/c.impressions).toFixed(1)+'%' : '—'}, позиция ${c.position ? c.position.toFixed(1) : '—'}`);
    if (p.impressions>=100 && c.impressions<=p.impressions/2) lines.push('⚠ Показы упали минимум на 50%. Проверьте индексирование и доступность сайта.');
    if (data.queries.length) lines.push('Запросы для проверки: '+data.queries.slice(0,3).join(', '));
    if (data.suggestions?.length) lines.push('Проверьте заголовки (28 дней): '+data.suggestions.slice(0,3).map(r=>r.keys[0]+' → '+r.keys[1]?.replace('https://pop-utka.app','')).join(', '));
    if (data.inspection) lines.push('Индекс Google: '+data.inspection);
  }
  lines.push(`Маршрутов с заявками: ${s.active}. Без прямых заявок: ${s.empty.length}. Возможных дублей: ${s.duplicates.length}.`);
  if (s.duplicates.length) lines.push('Проверить: '+s.duplicates.slice(0,3).join(', '));
  if (s.boost.length) lines.push('Приоритет ссылок: '+s.boost.join(', '));
  if (prev) {
    const added = s.top.filter(x=>!prev.top.includes(x));
    if (added.length) lines.push('Новые на главной: '+added.join(', '));
  }
  // Складываем непересекающиеся недельные окна, пропуски не заменяем нулями.
  const shift = (date:string,n:number)=>new Date(Date.parse(date)+n*86400000).toISOString().slice(0,10);
  const byDay = new Map(history.map(h=>[h.day,h]));
  const byEnd = new Map(history.map(h=>[h.period.endDate,h]));
  for (const n of [7,14,28]) {
    const start = shift(s.period.endDate,1-n);
    const prior = byDay.get(shift(start,-1));
    if (!prior) continue;
    for (const slug of byDay.get(start)?.top ?? []) {
      if (prior.top.includes(slug) || !Array.from({length:n},(_,i)=>byDay.get(shift(start,i))?.top.includes(slug)).every(Boolean)) continue;
      function total(end:string) {
        let impressions=0,clicks=0;
        for(let i=0;i<n;i+=7) {
          const g=byEnd.get(shift(end,-i))?.google;
          const row=typeof g==='object' && g.routes?.[slug];
          if (!row) return;
          impressions+=row.impressions;
          clicks+=row.clicks;
        }
        return {impressions,clicks};
      }
      const a=total(prior.day), b=total(s.period.endDate);
      if (a && b) lines.push(n+' дней на главной · '+slug+': показы Google '+a.impressions+' → '+b.impressions+', клики '+a.clicks+' → '+b.clicks);
    }
  }
  return lines.join('\n');
}
