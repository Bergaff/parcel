import { afterEach, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';
import { collectGrowth, growthReport, periods, opportunities, yaTotal } from '../src/growth';

vi.mock('../src/seo-routes',()=>({growthRoutes:async()=>({
  ranked:[{slug:'minsk-brest'}],duplicates:['А / Б'],empty:['empty'],
})}));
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
  expect(report).not.toContain('⚠');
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
