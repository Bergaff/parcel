// Проверяем настоящий fetch workerd. Подменяем только внешние серверы,
// чтобы неподдерживаемые параметры запроса обнаруживались до деплоя.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { build } from 'esbuild';
import { Miniflare, convertV4MiniflareOptions } from 'miniflare';

const date = readFileSync('wrangler.toml','utf8').match(/^compatibility_date = "([^"]+)"/m)[1];
const {outputFiles} = await build({
  bundle:true, write:false, format:'esm',
  stdin:{resolveDir:process.cwd(),contents:`
    import { startGoogle, finishGoogle, googleStatus, disconnectGoogle } from './src/google-console';
    import { collectGrowth } from './src/growth';
    export default { async fetch(req,env) {
      await env.DB.exec("CREATE TABLE listings(from_city,to_city,type,status,departure_date,recurring,hidden,published_at,created_at)");
      await env.DB.exec("INSERT INTO listings VALUES ('Минск','Брест','offer','published',NULL,NULL,0,NULL,datetime('now'))");
      async function login(code) {
        const {verifier,url}=await startGoogle(env);
        const state=new URL(url).searchParams.get('state');
        return finishGoogle(env,new URLSearchParams({state,code}),verifier);
      }
      const result=await login('test-code');
      if(result!=='connected') return Response.json({result});
      const [report]=await collectGrowth(env);
      const status=await googleStatus(env);
      const blocked=await login('redirect');
      const revoked=await disconnectGoogle(env);
      return Response.json({result,google:report.google,property:status.last?.property,blocked,revoked});
    }};
  `},
});
const calls=[];
const mf = new Miniflare(await convertV4MiniflareOptions({
  compatibilityDate:date,modules:true,script:outputFiles[0].text,
  d1Databases:['DB'],kvNamespaces:['KV'],
  bindings:{GSC_CLIENT_ID:'test-id',GSC_CLIENT_SECRET:'fixture'},
  outboundService:async request=>{
    const url=new URL(request.url);
    calls.push(url.hostname+url.pathname);
    if(url.hostname==='oauth2.googleapis.com'){
      const params=new URLSearchParams(await request.text());
      if (params.get('code')==='redirect') return new Response(null,{status:307,headers:{Location:'https://other.invalid/token'}});
      if(url.pathname==='/revoke') return new Response('',{status:params.get('token')==='refresh'?200:400});
      if(params.get('grant_type')==='refresh_token' && params.get('refresh_token')==='refresh') return Response.json({access_token:'second'});
      if(params.get('code')==='test-code') return Response.json({access_token:'first',refresh_token:'refresh'});
    }
    if(url.hostname==='searchconsole.googleapis.com'){
      const auth=request.headers.get('authorization');
      if(auth==='Bearer first' && url.pathname.endsWith('/sites')) return Response.json({siteEntry:[{siteUrl:'sc-domain:pop-utka.app',permissionLevel:'SITE_OWNER'}]});
      if(auth==='Bearer second' && url.pathname.endsWith('/query')){
        const {dimensions}=await request.json();
        return Response.json({rows:dimensions.length?[]:[{clicks:2,impressions:25,position:5}]});
      }
      if(auth==='Bearer second' && url.pathname.endsWith(':inspect')) return Response.json({inspectionResult:{indexStatusResult:{coverageState:'OK'}}});
    }
    return new Response(null,{status:403});
  },
}));
try {
  const response=await mf.dispatchFetch('https://pop-utka.app/');
  assert.equal(response.status,200);
  const data=await response.json();
  assert.equal(data.result,'connected');
  assert.equal(data.property,'sc-domain:pop-utka.app');
  assert.equal(data.google.current.clicks,2);
  assert.match(data.google.inspection,/OK$/);
  assert.equal(data.blocked,'exchange');
  assert.equal(calls.some(path=>path.startsWith('other.invalid')),false);
  assert.equal(data.revoked,true);
  console.log('workerd: подключение, обновление токена, статистика, инспекция URL, запрет перенаправления и отзыв проверены');
} finally { await mf.dispose(); }
