import { afterEach, expect, it, vi } from 'vitest';
import type { Env } from '../src/types';
import type { ExecutionContext } from '@cloudflare/workers-types';
import { CALLBACK, googleCredentials, googleStatus } from '../src/google-console';
vi.mock('../src/og',()=>({renderOgImage:async()=>new Uint8Array(),renderRouteOg:async()=>new Uint8Array()}));
import worker from '../src/index';

function setup() {
  const values = new Map<string,string>();
  const env = {
    ADMIN_API_TOKEN:'admin', GSC_CLIENT_ID:'client-id',GSC_CLIENT_SECRET:'test-only',
    KV:{delete:async()=>{},get:async()=>null},
    DB:{prepare:(sql:string)=>{
      let k='',v='';
      const stmt = {
        bind(key:string,val:string){k=key;v=val;return stmt;},
        async first(){return values.has(k) ? {value:values.get(k)} : null;},
        async all(){return {results:[]};},
        async run(){
          let changes=0;
          if(sql.startsWith('INSERT INTO settings')) values.set(k,v);
          if(sql.startsWith('DELETE FROM settings') && (!v || v===values.get(k))) changes=Number(values.delete(k));
          return {meta:{changes}};
        },
      };
      return stmt;
    }},
  } as unknown as Env;
  const call = (path:string,init:RequestInit={})=>worker.fetch(new Request(new URL(path,CALLBACK),init),env,{waitUntil(){}} as unknown as ExecutionContext);
  const post = (path:string,body={})=>call(path,{method:'POST',headers:{Authorization:'Bearer admin','Content-Type':'application/json'},body:JSON.stringify(body)});
  async function start(){
    const res=await post('connect');
    expect(res.status).toBe(200);
    const cookie=res.headers.get('set-cookie')!;
    expect(cookie).toContain('HttpOnly; Secure; SameSite=Lax');
    const url=new URL((await res.json() as {url:string}).url);
    expect(url.searchParams.get('redirect_uri')).toBe(CALLBACK);
    expect(url.searchParams.get('scope')).toBe('https://www.googleapis.com/auth/webmasters.readonly');
    expect(url.searchParams.get('code_challenge_method')).toBe('S256');
    expect(url.href).not.toContain('test-only');
    return {path:CALLBACK+'?code=example&state='+url.searchParams.get('state'),headers:{cookie:cookie.split(';')[0]!}};
  }
  return {env,call,post,start,values};
}
afterEach(()=>vi.unstubAllGlobals());
it('только администратор начинает, выбирает и отключает ресурс',async()=>{
  const {call}=setup();
  for(const path of ['connect','disconnect','select']) expect((await call(path,{method:'POST'})).status).toBe(401);
  expect((await call('connect',{method:'POST',headers:{Origin:'https://example.org',Authorization:'Bearer admin'}})).status).toBe(403);
});
it('одноразовый возврат, только свой сайт, шифрование, отключение и отзыв',async()=>{
  const {env,call,post,start,values}=setup();
  const {path,headers}=await start();
  const mock=vi.fn(async (url:string,init:RequestInit)=>{
    if(url.endsWith('/token')){
      expect(String(init.body)).toContain('code_verifier=');
      return Response.json({refresh_token:'refresh-value',access_token:'access-value'});
    }
    if(url.endsWith('/revoke'))return new Response('');
    return Response.json({siteEntry:['sc-domain:other.net','https://pop-utka.app/'].map(siteUrl=>({siteUrl,permissionLevel:'siteOwner'}))});
  });
  vi.stubGlobal('fetch',mock);
  expect((await call(path)).headers.get('location')).toBe('/admin?gsc=cookie');
  expect((await call(path+'X',{headers})).headers.get('location')).toBe('/admin?gsc=expired');
  expect(mock).not.toHaveBeenCalled();
  const result=await call(path,{headers});
  expect(result.headers.get('location')).toBe('/admin?gsc=connected');
  expect(result.headers.get('cache-control')).toBe('no-store');
  expect((await call(path,{headers})).headers.get('location')).toBe('/admin?gsc=expired');
  expect(mock).toHaveBeenCalledTimes(2);
  expect(JSON.stringify([...values.values()])).not.toContain('refresh-value');
  expect(await googleCredentials(env)).toEqual({token:'refresh-value',property:'https://pop-utka.app/'});
  expect((await googleStatus(env)).sites).toEqual(['https://pop-utka.app/']);
  expect((await post('select',{property:'sc-domain:other.net'})).status).toBe(400);
  expect(await (await post('disconnect')).json()).toEqual({revoked:true});
  expect(await googleCredentials(env)).toBeNull();
});
it('два ресурса требуют выбора и отмена повторного входа сохраняет прежний доступ',async()=>{
  const {env,call,post,start}=setup();
  const {path,headers}=await start();
  vi.stubGlobal('fetch',async(url:string)=>Response.json(url.endsWith('/token')?
    {refresh_token:'test',access_token:'abc'}:
    {siteEntry:['sc-domain:pop-utka.app','https://pop-utka.app/'].map(siteUrl=>({siteUrl,permissionLevel:'siteRestrictedUser'}))}));
  expect((await call(path,{headers})).headers.get('location')).toBe('/admin?gsc=choose');
  expect(await googleCredentials(env)).toBeNull();
  expect((await post('select',{property:'sc-domain:pop-utka.app'})).status).toBe(200);
  const next=await start();
  expect((await call(next.path+'&error=access_denied',{headers:next.headers})).headers.get('location')).toBe('/admin?gsc=cancelled');
  expect((await googleCredentials(env))?.property).toBe('sc-domain:pop-utka.app');
});
it.each(['SITE_OWNER','SITE_FULL_USER','SITE_RESTRICTED_USER'])('роль Google %s подключает домен',async permissionLevel=>{
  const {env,call,start}=setup();
  const {path,headers}=await start();
  vi.stubGlobal('fetch',async(url:string,init:RequestInit)=>{
    if(url.endsWith('/token')) {
      expect(new Headers(init.headers).get('Content-Type')).toBe('application/x-www-form-urlencoded');
      return Response.json({refresh_token:'new-refresh',access_token:'access'});
    }
    expect(url).toBe('https://searchconsole.googleapis.com/webmasters/v3/sites');
    return Response.json({siteEntry:[{siteUrl:'sc-domain:pop-utka.app',permissionLevel}]});
  });
  expect((await call(path,{headers})).headers.get('location')).toBe('/admin?gsc=connected');
  expect(await googleStatus(env)).toMatchObject({pending:false,property:'sc-domain:pop-utka.app',attempt:{result:'connected'}});
});
it('после отказа Google причина видна при повторном открытии вкладки, секреты не сохраняются',async()=>{
  const {env,call,start,values}=setup();
  const {path,headers}=await start();
  vi.stubGlobal('fetch',async(url:string)=>url.endsWith('/token')?
    Response.json({refresh_token:'private-refresh',access_token:'private-access'}):
    Response.json({error:{details:[{reason:'SERVICE_DISABLED'}],message:'private-data'}},{status:403}));
  expect((await call(path,{headers})).headers.get('location')).toBe('/admin?gsc=disabled');
  expect(await googleStatus(env)).toMatchObject({attempt:{result:'disabled'},pending:false});
  expect(JSON.stringify([...values.values()])).not.toContain('private');
});
