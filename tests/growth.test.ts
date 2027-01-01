import { afterEach, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';
import { checkYandex, collectGrowth, growthReport, impressionFloor, periods, opportunities, yaTotal } from '../src/growth';

// Аудит маршрутов подменяем изменяемым объектом: разным тестам нужны разные
// наборы адресов (ротация проверки индекса идёт по этому списку).
const audit = vi.hoisted(() => ({
  ranked: [{ slug: 'minsk-brest' }] as Array<{ slug: string }>,
  duplicates: ['А / Б'], empty: ['empty'], countries: [] as string[],
}));
vi.mock('../src/seo-routes',()=>({growthRoutes:async()=>audit}));
function setup() {
  const values = new Map<string,string>();
  const env = {
    KV:{get:async(k:string)=>JSON.parse(values.get(k) || 'null'),put:async(k:string,v:string)=>values.set(k,v)},
    GSC_CLIENT_ID:'test',GSC_CLIENT_SECRET:'hidden',GSC_REFRESH_TOKEN:'private',YANDEX_WEBMASTER_TOKEN:'secret',
  } as unknown as Env;
  return {env,values};
}
afterEach(()=>{vi.unstubAllGlobals();vi.useRealTimers();});
it('сравнивает равные интервалы и взвешивает позицию по показам',()=>{
  const [a,b]=periods('2026-01-08');
  expect(a).toEqual({startDate:'2025-12-29',endDate:'2026-01-04'});
  expect(b.endDate).toBe('2025-12-28');
  const points=(x:number,y:number)=>[{date:a.endDate,value:x},{date:a.startDate,value:y},{date:b.endDate,value:300}];
  expect(yaTotal({TOTAL_SHOWS:points(3,1),TOTAL_CLICKS:points(0,1),AVG_SHOW_POSITION:points(4,8)},a))
    .toEqual({clicks:1,impressions:4,position:5});
  expect(opportunities([1,5,21].map(position=>({position,keys:[String(position)],impressions:20,clicks:0})))).toEqual(['5']);
});
it('отчёт работает без ключей и повторный запуск за день заменяет снимок',async()=>{
  const {env}=setup();
  env.GSC_REFRESH_TOKEN=undefined;
  env.YANDEX_WEBMASTER_TOKEN=undefined;
  await collectGrowth(env);
  const log = await collectGrowth(env);
  expect(log.length).toBe(1);
  expect(growthReport(log[0]!)).toContain('нужен доступ');
});
it('Google и Яндекс, падение, инспекция и приоритет только существующего маршрута',async()=>{
  const {env,values}=setup();
  vi.useFakeTimers();vi.setSystemTime(new Date('2026-01-08T05:00:00Z'));
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    const json=(data:unknown)=>new Response(JSON.stringify(data));
    if(url.includes('oauth2.'))return json({access_token:'access'});
    if(url.includes('urlInspection'))return json({inspectionResult:{indexStatusResult:{coverageState:'OK'}}});
    if(url.includes('searchAnalytics')){
      const body=JSON.parse(String(init.body));
      return json({rows:[{keys:[body.dimensions[0]==='page'?'https://pop-utka.app/r/minsk-brest':'пример'],impressions:body.endDate==='2026-01-04'?10:50,clicks:0,position:9}]});
    }
    if(url.endsWith('/user'))return json({user_id:1});
    if(url.includes('all/history'))return json({indicators:{TOTAL_SHOWS:[{date:'2026-01-04',value:33}]}});
    return json({queries:[{query_text:'доставка',indicators:{TOTAL_SHOWS:20,AVG_SHOW_POSITION:7}}]});
  });
  const log=await collectGrowth(env);
  const report=growthReport(log[0]!);
  expect(report).toContain('50 → 10');
  // 50 → 10 это −80%: порог предупреждения снижен до 20 показов, поэтому
  // отчёт обязан кричать. Раньше стояло 100, и реальное падение 61 → 10
  // (−84%, данные Search Console за 14–20.12) прошло молча.
  expect(report).toContain('⚠ Показы упали на 80% (50 → 10)');
  expect(report).toContain('OK');
  expect(report).toContain('доставка');
  expect(report).toContain('0 → 33');
  expect(values.get('growth:boost')).toBe('["minsk-brest"]');
  expect(JSON.stringify(log)).not.toMatch(/hidden|private|secret/);
});
it('при отказе Google остаются диагностика маршрутов и безопасный статус ошибки', async()=>{
  const {env}=setup();
  env.YANDEX_WEBMASTER_TOKEN=undefined;
  vi.stubGlobal('fetch',async()=>new Response('private',{status:403}));
  const log=await collectGrowth(env);
  expect(log[0]?.google).toContain('проверьте права на ресурс');
  expect(log[0]?.top).toEqual(['minsk-brest']);
  expect(JSON.stringify(log)).not.toContain('private');
});

/* --- задача 93: отчёт молчал о падении и не давал зацепок ---------------- */

/** Снимок отчёта без похода в сеть: проверяем сам текст. */
function snap(over: Record<string, unknown> = {}) {
  return {
    day: '2026-12-21', version: '0.0.0', period: { startDate: '2026-12-14', endDate: '2026-12-20' },
    google: {
      current: { clicks: 3, impressions: 10, position: 26.5 },
      previous: { clicks: 4, impressions: 61, position: 20 },
      queries: [], pages: [], suggestions: [],
      inspection: '/r/minsk-vitebsk — Страница отправлена и проиндексирована',
    },
    yandex: 'нужен доступ Вебмастера',
    top: [], empty: [], duplicates: [], active: 468, boost: [],
    ...over,
  } as unknown as Parameters<typeof growthReport>[0];
}

it('порог показов считается от объёма данных: на 128 показах зацепки есть', () => {
  // 1/40 окна, не ниже 2 и не выше потолка
  expect(impressionFloor(128, 10)).toBe(3);
  expect(impressionFloor(66, 5)).toBe(2);
  expect(impressionFloor(40, 10)).toBe(2);
  expect(impressionFloor(5000, 10)).toBe(10);
  // реальные запросы владельца за 28 дней (128 показов всего): старый порог 5
  // отбрасывал «попутки» с двумя показами, новый оставляет
  const rows = [
    { keys: ['попутка'], impressions: 40, clicks: 0, position: 10.0 },
    { keys: ['poputka'], impressions: 22, clicks: 1, position: 4.0 },
    { keys: ['доставка київ львів'], impressions: 2, clicks: 0, position: 82.0 },
    { keys: ['попутки'], impressions: 2, clicks: 0, position: 7.0 },
  ];
  expect(opportunities(rows)).toEqual(['попутка', 'poputka', 'попутки']);
});

it('падение 61 → 10 показов поднимает тревогу, а CTR на малой базе помечен', () => {
  const report = growthReport(snap());
  expect(report).toContain('⚠ Показы упали на 84% (61 → 10)');
  // 3 клика из 10 показов формально дают CTR 30%, но цифра выглядит как успех
  expect(report).toContain('CTR 30.0%');
  expect(report).toContain('на 10 показах CTR и позиция не показательны');
  expect(report).toContain('Яндекс — нужен доступ Вебмастера');
});

it('нулевые показы и разгон позиции вниз тоже видны', () => {
  const gone = snap({ google: {
    current: { clicks: 0, impressions: 0, position: 0 },
    previous: { clicks: 2, impressions: 12, position: 9 }, queries: [], pages: [], suggestions: [],
  } });
  expect(growthReport(gone)).toContain('⚠ Показов за неделю нет вовсе');
  const worse = snap({ google: {
    current: { clicks: 1, impressions: 30, position: 26.5 },
    previous: { clicks: 2, impressions: 40, position: 10 }, queries: [], pages: [], suggestions: [],
  } });
  expect(growthReport(worse)).toContain('⚠ Средняя позиция ухудшилась с 10.0 до 26.5');
});

it('покрытие индекса и дубли городов попадают в отчёт', () => {
  const report = growthReport(snap({
    coverage: { checked: 12, indexed: 9, problems: [['/r/varshava-lvov', 'Обнаружен дубль, Google выбрал другую страницу']] },
    duplicates: ['Гуанчжоу / Гуаньчжоу'],
  }));
  expect(report).toContain('Индекс проверен по 12 адресам, проиндексировано 9');
  expect(report).toContain('/r/varshava-lvov — Обнаружен дубль');
  expect(report).toContain('Проверить написание городов: Гуанчжоу / Гуаньчжоу');
});

/** Fetch-заглушка: Google отвечает парами «запрос + страница» и инспекцией. */
function stubGoogle(pages: Array<[string, string, number, number]>, inspected: string[], verdict = 'PASS', state = 'URL есть в Google') {
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const json = (data: unknown) => new Response(JSON.stringify(data));
    if (url.includes('oauth2.')) return json({ access_token: 'access' });
    if (url.includes('urlInspection')) {
      inspected.push(JSON.parse(String(init.body)).inspectionUrl);
      return json({ inspectionResult: { indexStatusResult: { verdict, coverageState: state } } });
    }
    if (url.includes('searchAnalytics')) {
      const body = JSON.parse(String(init.body));
      if (body.dimensions?.length === 2) {
        return json({ rows: pages.map(([q, page, impressions, position]) => ({ keys: [q, page], impressions, clicks: 0, position })) });
      }
      return json({ rows: [] });
    }
    return json({});
  });
}

it('заголовки на проверку находятся и при трёх показах на страницу', async () => {
  const { env, values } = setup();
  env.YANDEX_WEBMASTER_TOKEN = undefined;
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-08T05:00:00Z'));
  const inspected: string[] = [];
  stubGoogle([
    ['попутка минск брест', 'https://pop-utka.app/r/minsk-brest', 3, 12],
    ['доставка', 'https://pop-utka.app/gorod/minsk', 9, 15],
  ], inspected);
  const log = await collectGrowth(env);
  const g = log[0]!.google;
  if (typeof g === 'string') throw new Error(g);
  expect(g.suggestions?.map((r) => r.keys[0])).toEqual(['попутка минск брест']);
  expect(g.suggestionsNote).toBeNull();
  // адрес проверки — не последний по алфавиту маршрут, а полезная страница
  expect(inspected).toEqual(['https://pop-utka.app/']);
  expect(values.get('growth:boost')).toBe('["minsk-brest"]');
});

it('пустой блок заголовков объясняет причину числами, а не недостижимым порогом', async () => {
  const { env } = setup();
  env.YANDEX_WEBMASTER_TOKEN = undefined;
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-08T05:00:00Z'));
  stubGoogle([['попутка', 'https://pop-utka.app/r/minsk-brest', 4, 45]], []);
  const log = await collectGrowth(env);
  const g = log[0]!.google;
  if (typeof g === 'string') throw new Error(g);
  expect(g.suggestions).toEqual([]);
  expect(g.suggestionsNote).toContain('при пороге 2 показов за 28 дней');
  expect(g.suggestionsNote).toContain('больше всего у «попутка» — 4');
  expect(growthReport(log[0]!)).toContain('Заголовки: Нет страниц маршрутов');
});

it('домен берётся из SITE_URL, а не вписан в код', async () => {
  const { env, values } = setup();
  env.YANDEX_WEBMASTER_TOKEN = undefined;
  env.SITE_URL = 'https://test.example/';
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-08T05:00:00Z'));
  const inspected: string[] = [];
  stubGoogle([['попутка', 'https://test.example/r/minsk-brest', 6, 11]], inspected);
  const log = await collectGrowth(env);
  const g = log[0]!.google;
  if (typeof g === 'string') throw new Error(g);
  expect(g.suggestions?.length).toBe(1);
  expect(values.get('growth:boost')).toBe('["minsk-brest"]');
  expect(inspected).toEqual(['https://test.example/']);
});

it('проверка индекса идёт по кругу полезных адресов и копит вердикты', async () => {
  const { env, values } = setup();
  env.YANDEX_WEBMASTER_TOKEN = undefined;
  audit.ranked = [{ slug: 'zzz-route' }, { slug: 'aaa-route' }];
  audit.countries = ['polsha-belarus'];
  // прошлый снимок: проверяли главную, показы были у zzz-route
  values.set('growth:history:v1', JSON.stringify([{
    day: '2026-01-07', version: '0.0.0', period: { startDate: '2026-12-28', endDate: '2026-01-03' },
    google: { current: { clicks: 0, impressions: 0, position: 0 }, previous: { clicks: 0, impressions: 0, position: 0 },
      queries: [], pages: [], suggestions: [], inspection: '/ — OK',
      routes: { 'zzz-route': { clicks: 1, impressions: 7, position: 9 } } },
    yandex: 'нужен доступ', top: ['zzz-route'], empty: [], duplicates: [], active: 2, boost: [],
  }]));
  vi.useFakeTimers(); vi.setSystemTime(new Date('2026-01-08T05:00:00Z'));
  const inspected: string[] = [];
  stubGoogle([], inspected, 'FAIL', 'Обнаружен дубль, Google выбрал другую страницу');
  const log = await collectGrowth(env);
  // после главной — разделы и маршруты с показами, а не /r/aaa-route по алфавиту
  expect(inspected).toEqual(['https://pop-utka.app/segodnya']);
  expect(log[0]!.coverage).toEqual({ checked: 1, indexed: 0,
    problems: [['/segodnya', 'Обнаружен дубль, Google выбрал другую страницу']] });
  expect(values.get('growth:index:v1')).toContain('/segodnya');

  // следующий день: круг дошёл до конца и вернулся в начало, вердикт не потерян
  vi.setSystemTime(new Date('2026-01-09T05:00:00Z'));
  const log2 = await collectGrowth(env);
  expect(inspected.slice(1)).toEqual(['https://pop-utka.app/zavtra']);
  expect(log2[0]!.coverage?.checked).toBe(2);
  // свежие проверки сверху — хранение сортировано по дню убыванием
  expect(log2[0]!.coverage?.problems.map((p) => p[0])).toEqual(['/zavtra', '/segodnya']);
  audit.ranked = [{ slug: 'minsk-brest' }];
  audit.countries = [];
});
it('Вебмастер сохраняет общие показатели при ошибке списка фраз',async()=>{
  const {env}=setup();
  env.YANDEX_WEBMASTER_TOKEN=' OAuth example ';
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    expect(new Headers(init.headers).get('Authorization')).toBe('OAuth example');
    if(url.endsWith('/user'))return Response.json({user_id:2});
    if(url.includes('all/history'))return Response.json({indicators:{TOTAL_SHOWS:[{date:'2026-01-04',value:88}]}});
    return new Response('private',{status:429});
  });
  const result=await checkYandex(env,periods('2026-01-08'));
  expect(result.result).toMatchObject({current:{impressions:88},termsError:expect.stringContaining('429')});
  expect(JSON.stringify(result)).not.toMatch(/example|private/);
});
it.each([401,403,404,429])('Вебмастер объясняет HTTP %i без текста ответа',async status=>{
  vi.stubGlobal('fetch',async()=>new Response('private',{status}));
  const {result}=await checkYandex(setup().env);
  expect(result).toContain(String(status));
  expect(result).not.toContain('private');
});

it('для статей различает окна и отсутствие строк',async()=>{
  const {env}=setup();
  env.YANDEX_WEBMASTER_TOKEN=undefined;
  vi.useFakeTimers();vi.setSystemTime(new Date('2027-01-15T10:00:00Z'));
  stubGoogle([['https://pop-utka.app/blog/cena','2026-12-30',12,6],['https://pop-utka.app/blog/cena','2027-01-10',3,5]],[]);
  const g=(await collectGrowth(env))[0]!.google;
  if (typeof g==='string') throw Error(g);
  const windows=g.articles!.find(a=>a.path==='/blog/cena')!.windows;
  expect(windows[0]).toContain('показы 3');
  expect(windows[1]).toContain('показы 15');
  expect(g.articles![0]!.windows[0]).toContain('нет строк');
});

it('ночной обход сохраняет результаты всех 24 проверок',async()=>{
  const {env,values}=setup();
  const original=audit.ranked;
  const inspected:string[]=[];
  env.YANDEX_WEBMASTER_TOKEN=undefined;
  try {
    audit.ranked=Array.from({length:50},(_,i)=>({slug:'route-'+i}));
    stubGoogle([],inspected);
    await collectGrowth(env,true);
    expect(new Set(inspected).size).toBe(24);
    expect(Object.keys(JSON.parse(values.get('growth:index:v1')!))).toHaveLength(24);
  } finally {audit.ranked=original;}
});
