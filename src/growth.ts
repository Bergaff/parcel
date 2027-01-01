import {diagnose,schedule,indexKey,type Coverage,type Entry} from './inspection';
import { posts,blogPaths } from './blog-catalog';
import { googleCredentials } from './google-console';
import { setSetting } from './store';
import type { Env } from './types';
import { growthRoutes } from './seo-routes';
import { mskTodayIso } from './util';
import { SITE_VERSION } from './version';

type Metric = { clicks: number; impressions: number; position: number };
type Row = Metric & { keys: string[] };
type Window = { startDate: string; endDate: string };
type Search = { articles?: {title:string;path:string;index?:string;windows:string[]}[]; checkedAt?:string; termsError?:string; daily?: Row[]; terms?: Row[]; suggestions?: Row[]; suggestionsNote?: string | null; current: Metric; previous: Metric; queries: string[]; pages: string[]; inspection?: string; inspected?: Inspected; routes?: Record<string,Metric> };
/** Один адрес, проверенный URL Inspection: вердикт (PASS/FAIL/NEUTRAL) и
 *  человеческая формулировка состояния из Search Console. */
type Inspected = {url:string} & Omit<Entry,'day'>;
type Point = { date: string; value: number };
type Indicators = { TOTAL_SHOWS?: Point[]; TOTAL_CLICKS?: Point[]; AVG_SHOW_POSITION?: Point[] };
type Snapshot = {
  day: string; version: string; period: Window; google: Search | string; yandex: Search | string;
  top: string[]; empty: string[]; duplicates: string[]; active: number; boost: string[];
  coverage?: { checked: number; indexed: number; problems: Array<[string, string]> };
};
const key = 'growth:history:v1';
const COVERAGE_LIMIT=1600;
/** Показов в окне должно быть не меньше этого числа, чтобы падение на 50%+
 *  считалось событием, а не шумом. Ровно то, что обещает
 *  docs/search-automation.md; раньше в коде стояло 100, и на нашем объёме
 *  (61 → 10 показов за неделю, −84%) отчёт молчал. */
const DROP_FLOOR = 20;
/** Меньше этого числа показов за неделю CTR и среднюю позицию показываем с
 *  оговоркой: 30% CTR на трёх кликах и десяти показах — шум, а не успех. */
const SMALL_SAMPLE = 30;
export async function growthHistory(env: Env): Promise<Snapshot[]> {
  return await env.KV.get<Snapshot[]>(key,'json') ?? [];
}
export function periods(day: string) {
  const date = (ago: number) => new Date(Date.parse(day)-ago*86400000).toISOString().slice(0,10);
  return [{startDate:date(10),endDate:date(4)}, {startDate:date(17),endDate:date(11)}] as const;
}
/** Порог показов для отбора «что подтянуть». Считается от объёма данных окна:
 *  1/40 всех показов, но не ниже 2 и не выше потолка (5 для запросов, 10 для
 *  пар «запрос + страница»). Причина: при 128 показах за 28 дней ни один запрос
 *  не набирает 10 показов, и блок рекомендаций был пуст ВСЕГДА — владелец
 *  видел «Нет маршрутов с позицией 8–30, минимум 10 показами» и не получал ни
 *  одной зацепки. На большом сайте порог упирается в потолок и ведёт себя как
 *  раньше. */
export function impressionFloor(total: number, cap: number): number {
  return Math.max(2, Math.min(cap, Math.round(total / 40)));
}

export function opportunities(rows: Row[]) {
  const floor = impressionFloor(rows.reduce((s,r)=>s+r.impressions,0), 5);
  return rows.filter(r => r.impressions >= floor && r.position >= 4 && r.position <= 20 && r.clicks/r.impressions < .08)
    .sort((a,b) => b.impressions-a.impressions).slice(0,8).map(r => r.keys[0]!.slice(0,100));
}

/**
 * Почему рекомендаций нет. Пустой блок «Какие заголовки проверить» владелец
 * читал как «всё хорошо», хотя на деле фильтр был недостижим: при 128 показах
 * за 28 дней ни одна страница не набирала 10 показов. Теперь вместо строки с
 * жёстким порогом объясняем текущие числа.
 */
function emptyNote(rows: Row[], floor: number, total: number): string {
  const best = [...rows].sort((a,b)=>b.impressions-a.impressions)[0];
  return `Нет страниц маршрутов с позицией 8–30 и CTR ниже 5% при пороге ${floor} показов за 28 дней `
    + `(всего показов на /r/* ${total}${best ? `, больше всего у «${best.keys[0]?.slice(0,60)}» — ${best.impressions}` : ''}). `
    + 'Порог считается от объёма данных: 1/40 показов окна, не ниже 2 и не выше 10.';
}
async function request<T>(url: string, init: RequestInit): Promise<T> {
  const response = await fetch(url,{...init,signal:AbortSignal.timeout(9000),redirect:'manual'});
  if (!response.ok) throw new Error('HTTP '+response.status);
  return response.json<T>();
}
const zero = {clicks:0, impressions:0, position:0};
/** Origin сайта для фильтра адресов из Search Console: GSC отдаёт полные URL
 *  страниц, и сравнение обязано идти с доменом из SITE_URL, а не с вписанным в
 *  код. На проде это один и тот же адрес, но на тестовом домене или после
 *  переезда старый фильтр молча обнулил бы все рекомендации. */
function siteOrigin(env: Env): string {
  const url = (env.SITE_URL || 'https://pop-utka.app').trim().replace(/\/+$/,'');
  return /^https?:\/\//.test(url) ? url : 'https://'+url;
}
function googleFailure(error:unknown) {
  if (error instanceof Error) {
    if (/^HTTP (400|401)$/.test(error.message)) return 'срок доступа истёк или изменились ключи. Подключите Google заново';
    if (error.message === 'HTTP 403') return 'проверьте права на ресурс и включение Search Console API';
    if (error.message === 'HTTP 429') return 'лимит запросов исчерпан, повторите позднее';
  }
  return failure(error);
}
async function google(env: Env, windows: ReturnType<typeof periods>, targets:string[], results:Inspected[]): Promise<Search|string> {
  const origin = siteOrigin(env);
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
  const query = async (window:Window,dimensions:string[],blog=false) => {
    const data = await request<{rows?: Row[]}>('https://searchconsole.googleapis.com/webmasters/v3/sites/'+encodeURIComponent(siteUrl)+'/searchAnalytics/query',{
      method:'POST',headers,body:JSON.stringify({...window,dimensions,
        ...(blog?{dimensionFilterGroups:[{filters:[{dimension:'page',operator:'contains',expression:origin+'/blog/'}]}]}:{}),
        type:'web',rowLimit:1000,dataState:'final'}),
    });
    return data.rows ?? [];
  };
  const [a,b,q,p] = await Promise.all([query(windows[0],[]),query(windows[1],[]),query(windows[0],['query']),query(windows[0],['page'])]);
  const ending = windows[0].endDate;
  const span = (days:number) => ({endDate:ending,startDate:new Date(Date.parse(ending)-(days-1)*86400000).toISOString().slice(0,10)});
  const [blogRows,daily,terms,pairs] = await Promise.all([
    query(span(90),['page','date'],true).catch(()=>undefined),
    query(span(90),['date']).catch(()=>undefined),
    query(span(28),['query']).catch(()=>undefined),
    query(span(28),['query','page']).catch(()=>undefined),
  ]);
  const byShows = (a:Row,b:Row)=>b.impressions-a.impressions;
  const routePairs = pairs?.filter(r=>r.keys[1]?.startsWith(origin+'/r/')) ?? [];
  const pairShows = routePairs.reduce((s,r)=>s+r.impressions,0);
  const pairFloor = impressionFloor(pairShows, 10);
  const suggestions = routePairs.filter(r=>r.impressions>=pairFloor && r.position>=8 && r.position<=30 && r.clicks/r.impressions<.05)
    .sort(byShows).slice(0,8);
  const pages = opportunities(p.map(r => ({...r,keys:[new URL(r.keys[0]!).pathname]})));
  const routes:Record<string,Metric> = {};
  for (const row of p) {
    const slug = /^\/r\/([a-z0-9-]+)$/.exec(new URL(row.keys[0]!).pathname)?.[1];
    if (slug) routes[slug] = {clicks:row.clicks, impressions:row.impressions,position:row.position};
  }
  // Вердикт (PASS/FAIL/NEUTRAL) не зависит от языка ответа, поэтому покрытие
  // считаем по нему, а человеку показываем русскую формулировку состояния.
  // Четыре одновременных запроса оставляют запас соединений для остальных служб.
  for(let i=0;i<targets.length;i+=4) {
    const group=await Promise.all(targets.slice(i,i+4).map(async url=>{
      const inspectionUrl=new URL(url,origin).href;
      try {
        const data=await request<{inspectionResult:{indexStatusResult?:Parameters<typeof diagnose>[1]}}>(
          'https://searchconsole.googleapis.com/v1/urlInspection/index:inspect',{method:'POST',headers,
            body:JSON.stringify({siteUrl,inspectionUrl,languageCode:'ru-RU'})});
        const status=data.inspectionResult.indexStatusResult;
        if(!status) throw Error();
        return {url,...diagnose(inspectionUrl,status)};
      } catch(e) {return {url,verdict:'',state:'ошибка проверки URL',error:googleFailure(e)};}
    }));
    results.push(...group);
    if(group.every(row=>'error' in row)) break;
  }
  const inspected=results[0];
  if (env.DB) await setSetting(env,'gsc:last',JSON.stringify({at:new Date().toISOString(),property:siteUrl}));
  const suggestionsNote = !pairs || suggestions.length ? null : routePairs.length
    ? emptyNote(routePairs, pairFloor, pairShows)
    : 'Google вернул пары «запрос + страница», но ни одна страница не относится к маршрутам (/r/*) за 28 дней.';
  const articles=posts.map(({path,title,date})=>{
    const rows=blogRows?.filter(r=>r.keys[0]===origin+path && r.keys[1] && r.keys[1]>=date);
    const windows=[7,14,28,90].map(days=>{
      const start=span(days).startDate;
      const selected=rows?.filter(r=>r.keys[1]!>=start);
      const label=days+' дн.'+(date>start && date<=ending?' (с публикации)':'');
      if (ending<date) return days+' дн. — ждём данные';
      if (!selected?.length) return label+(rows?' — нет строк':' — ошибка загрузки');
      return label+' — показы '+selected.reduce((sum,r)=>sum+r.impressions,0)+', клики '+selected.reduce((sum,r)=>sum+r.clicks,0);
    });
    return {path,title,windows};
  });
  return {articles,daily,terms:terms?.sort(byShows).slice(0,30),suggestions,suggestionsNote,
    current:a[0] ?? zero,previous:b[0] ?? zero,queries:opportunities(q),pages,routes,
    inspection:inspected ? inspected.url+' — '+inspected.state+(results.length>1?' · проверок за запуск '+results.length:'') : undefined, inspected};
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
  const token=env.YANDEX_WEBMASTER_TOKEN?.trim().replace(/^OAuth\s+/i,'');
  if (!token) return 'нужен доступ Вебмастера';
  const headers = {Authorization:'OAuth '+token,Accept:'application/json'};
  const base = 'https://api.webmaster.yandex.net/v4/user';
  const user = await request<{user_id:number}>(base,{headers});
  if (!user.user_id) return 'Вебмастер не вернул идентификатор пользователя';
  const host = env.YANDEX_HOST_ID?.trim() || 'https:pop-utka.app:443';
  const url = base+'/'+user.user_id+'/hosts/'+encodeURIComponent(host)+'/search-queries/';
  const params = (w:Window) => {
    const q = new URLSearchParams({date_from:w.startDate+'T00:00:00+03:00',date_to:w.endDate+'T23:59:59+03:00'});
    for (const indicator of ['TOTAL_SHOWS','TOTAL_CLICKS','AVG_SHOW_POSITION']) q.append('query_indicator',indicator);
    return q;
  };
  type Popular = {queries?:{query_text:string;indicators:Record<string,number>}[]};
  const [history,popular] = await Promise.all([
    request<{indicators:Indicators}>(url+'all/history?'+params({...a,startDate:b.startDate}),{headers}),
    request<Popular>(url+'popular?order_by=TOTAL_SHOWS&limit=30&'+params(a),{headers}).catch(yandexError),
  ]);
  if (!history.indicators?.TOTAL_SHOWS?.some(p=>p.date.slice(0,10)>=a.startDate && p.date.slice(0,10)<=a.endDate))
    return 'Вебмастер ответил, но за '+a.startDate+' — '+a.endDate+' пока нет данных о показах';
  const rows = (typeof popular==='string' ? [] : popular.queries ?? []).map(({query_text,indicators:i={}}) => ({
    keys:[query_text], clicks:i.TOTAL_CLICKS ?? 0, impressions:i.TOTAL_SHOWS ?? 0, position:i.AVG_SHOW_POSITION ?? 0,
  }));
  return {terms:rows.slice(0,30),termsError:typeof popular==='string'?popular:undefined,current:yaTotal(history.indicators,a),previous:yaTotal(history.indicators,b),queries:opportunities(rows),pages:[]};
}
function yandexError(error:unknown) {
  const code = error instanceof Error ? error.message : '';
  switch(code) {
    case 'HTTP 401': return 'Яндекс отклонил токен (401). Обновите YANDEX_WEBMASTER_TOKEN.';
    case 'HTTP 403': return 'Яндекс отказал в доступе (403). Проверьте право webmaster:hostinfo и подтверждение сайта в этом аккаунте.';
    case 'HTTP 404': return 'Ресурс не найден (404). Проверьте https://pop-utka.app/ в Вебмастере и YANDEX_HOST_ID.';
    case 'HTTP 429': return 'Лимит Яндекса исчерпан (429). Повторите позже.';
    default: return failure(error);
  }
}

export async function checkYandex(env:Env,windows=periods(mskTodayIso())) {
  const result=await yandex(env,windows).catch(yandexError);
  const checkedAt=new Date().toISOString();
  if (typeof result==='object') result.checkedAt=checkedAt;
  const check={checkedAt,period:windows[0],result};
  if (env.DB && env.YANDEX_WEBMASTER_TOKEN?.trim()) await setSetting(env,'ya:check',JSON.stringify(check)).catch(()=>undefined);
  return check;
}

function failure(e:unknown) {
  return e instanceof Error && /^HTTP \d{3}$/.test(e.message) ? 'ошибка '+e.message : 'ошибка загрузки';
}
export async function collectGrowth(env: Env, nightly=false) {
  const day = mskTodayIso();
  const windows = periods(day);
  const [audit,history] = await Promise.all([growthRoutes(env),growthHistory(env)]);
  if (!audit.ranked.length) throw new Error('Нет данных маршрутов');
  const top = audit.ranked.slice(0,6).map(r=>r.slug);
  // Адреса на проверку — по полезности, а не по алфавиту. Раньше список был
  // «главная + все маршруты по алфавиту» и ротация шла сравнением строк:
  // при 468 маршрутах полный обход занимал больше года, а страницы, которые
  // реально дают показы, и новые разделы (/segodnya, /zavtra, /country/*) не
  // проверялись вовсе. Теперь первыми идут главная и разделы, затем маршруты с
  // главной и те, что давали показы в прошлом снимке, затем остальные.
  const lastRoutes = history.find(h=>h.day!==day && typeof h.google==='object' && h.google.routes)?.google;
  const shownSlugs = typeof lastRoutes==='object' && lastRoutes.routes
    ? Object.entries(lastRoutes.routes).filter(([,m])=>m.impressions>0).sort((a,b)=>b[1].impressions-a[1].impressions).slice(0,20).map(([slug])=>slug)
    : [];
  const urls = [...new Set(['/','/segodnya','/zavtra','/routes','/gorod',...blogPaths,
    ...top.map(slug=>'/r/'+slug),
    ...shownSlugs.map(slug=>'/r/'+slug),
    ...audit.ranked.map(r=>'/r/'+r.slug).sort(),
    ...audit.countries.map(slug=>'/country/'+slug)])];
  const last = history.find(h=>h.day!==day && typeof h.google==='object' && h.google.inspection)?.google;
  const previousUrl = typeof last==='object' ? last.inspection?.split(' — ')[0] : undefined;
  const at = previousUrl ? urls.indexOf(previousUrl) : -1;
  // Если обход уже ушёл в длинный список маршрутов, не ждём следующего круга.
  const seen=new Set(history.map(h=>typeof h.google==='object'?h.google.inspected?.url:undefined));
  const pending=previousUrl?.startsWith('/r/') && posts.some(p=>Date.parse(day)-Date.parse(p.date)<14*86400000 && p.date<=day)
    ? blogPaths.find(path=>!seen.has(path)) : undefined;
  const nextUrl = pending ?? urls[(at+1)%urls.length] ?? '/';
  const store=await env.KV.get<Coverage>(indexKey,'json') ?? {};
  const results:Inspected[]=[];
  const targets=nightly?schedule(urls,store,day):[nextUrl];
  const [g,y] = await Promise.all([
    google(env,windows,targets,results).catch(googleFailure),
    checkYandex(env,windows).then(check=>check.result),
  ]);
  const origin = siteOrigin(env);
  const boost = typeof g === 'string' ? [] : audit.ranked.filter(r=>g.pages.includes('/r/'+r.slug) || g.suggestions?.some(x=>x.keys[1]===origin+'/r/'+r.slug)).map(r=>r.slug);
  if (typeof g !== 'string') await env.KV.put('growth:boost',JSON.stringify(boost),{expirationTtl:172800});
  if (typeof g !== 'string' && g.routes) {
    // Храним только данные по ссылкам, для которых оцениваем изменение.
    const tracked = new Set([...audit.ranked.slice(0,100).map(r=>r.slug),...top,...history.slice(0,32).flatMap(s=>s.top)]);
    g.routes = Object.fromEntries(Object.entries(g.routes).filter(([slug])=>tracked.has(slug)));
  }
  let coverage: Snapshot['coverage'];
  if (typeof g === 'object') {
    for(const {url,...entry} of results){
      const old=store[url];
      store[url]=entry.error && old ? {...old,attempt:day,error:entry.error} : {...entry,day};
    }
    const trimmed = Object.fromEntries(Object.entries(store)
      .sort((a,b)=>b[1].day.localeCompare(a[1].day)).slice(0,COVERAGE_LIMIT));
    await env.KV.put(indexKey,JSON.stringify(trimmed));
    for (const article of g.articles ?? []) {
      const entry=trimmed[article.path];
      if(entry) article.index=entry.day+' · '+entry.state+(entry.crawl?' · обход '+entry.crawl.slice(0,10):'')+(entry.error?' · '+entry.error:'');
    }
    const values = Object.values(trimmed).filter(v=>v.verdict);
    coverage = {
      checked: values.length,
      indexed: values.filter(v=>v.verdict==='PASS').length,
      problems: Object.entries(trimmed).filter(([,v])=>v.verdict && v.verdict!=='PASS')
        .slice(0,5).map(([url,v])=>[url,v.state] as [string,string]),
    };
  }
  const snapshot:Snapshot = {day,version:SITE_VERSION,period:windows[0],google:g,yandex:y,top,
    empty:audit.empty,duplicates:audit.duplicates.slice(0,50),active:audit.ranked.length,boost,coverage};
  const log = [snapshot,...history.filter(s=>s.day!==day)].slice(0,90);
  await env.KV.put(key,JSON.stringify(log));
  return log;
}
export function growthReport(s:Snapshot, prev?:Snapshot, history:Snapshot[] = []) {
  const lines = [`Попутка · SEO · ${s.day} · v${s.version}`,`${s.period.startDate} — ${s.period.endDate} к предыдущим 7 дням`];
  for (const [name,data] of [['Google',s.google],['Яндекс',s.yandex]] as const) {
    if (typeof data === 'string') {lines.push(name+' — '+data);continue;}
    const {current:c,previous:p} = data;
    // 3 клика на 10 показах дают «CTR 30.0%» — формально верно, но в отчёте
    // такая цифра читалась как успех. На малой базе CTR и средняя позиция
    // шумят, поэтому помечаем их прямо в строке.
    const noisy = c.impressions>0 && c.impressions<SMALL_SAMPLE ? `, на ${c.impressions} показах CTR и позиция не показательны` : '';
    lines.push(`${name} · показы ${p.impressions} → ${c.impressions}, клики ${p.clicks} → ${c.clicks}, CTR ${c.impressions ? (100*c.clicks/c.impressions).toFixed(1)+'%' : '—'}, позиция ${c.position ? c.position.toFixed(1) : '—'}${noisy}`);
    if (p.impressions>=DROP_FLOOR && c.impressions<=p.impressions/2) {
      lines.push(`⚠ Показы упали на ${Math.round(100*(1-c.impressions/p.impressions))}% (${p.impressions} → ${c.impressions}). Проверьте индексирование и доступность сайта.`);
    } else if (p.impressions>=5 && c.impressions===0) {
      lines.push('⚠ Показов за неделю нет вовсе, хотя неделей раньше были. Похоже на недоступность сайта или выпадение из индекса — проверьте, что страницы отдают 200.');
    }
    if (p.impressions>=DROP_FLOOR && c.impressions>=DROP_FLOOR && p.position>0 && c.position>=p.position*1.5) {
      lines.push(`⚠ Средняя позиция ухудшилась с ${p.position.toFixed(1)} до ${c.position.toFixed(1)}.`);
    }
    if (data.queries.length) lines.push('Запросы для проверки: '+data.queries.slice(0,3).join(', '));
    if (data.suggestions?.length) lines.push('Проверьте заголовки (28 дней): '+data.suggestions.slice(0,3).map(r=>r.keys[0]+' → '+String(r.keys[1]).replace(/^https?:\/\/[^/]+/,'')).join(', '));
    else if (data.suggestionsNote) lines.push('Заголовки: '+data.suggestionsNote);
    if (data.inspection) lines.push('Индекс Google: '+data.inspection);
  }
  if (s.coverage) {
    lines.push(`Индекс проверен по ${s.coverage.checked} адресам, проиндексировано ${s.coverage.indexed}.`
      + (s.coverage.problems.length ? ' Проблемы: '+s.coverage.problems.map(([u,st])=>u+' — '+st).join('; ') : ''));
  }
  lines.push(`Маршрутов с заявками: ${s.active}. Без прямых заявок: ${s.empty.length}. Возможных дублей: ${s.duplicates.length}.`);
  if (s.duplicates.length) lines.push('Проверить написание городов: '+s.duplicates.slice(0,3).join(', ')
    + ' (страницы у таких написаний уже общие — заявки считаются вместе, но в объявлениях город стоит писать одинаково)');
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
