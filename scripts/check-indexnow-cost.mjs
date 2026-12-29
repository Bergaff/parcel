// Проверка локальной D1. Используем тот же список адресов и ответы сервера.
import {build} from 'esbuild';
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import assert from 'node:assert/strict';
const {outputFiles}=await build({bundle:true,format:'esm',write:false,stdin:{resolveDir:process.cwd(),contents:`
import {queuePaths,flushIndexNow,listingPaths,boardPaths,ensureIndexNowTable} from './src/indexnow';
export default {async fetch(req,env){
  const paths=[...listingPaths('demo','Брест','Варшава'),...boardPaths()];
  const totals={};
  let phase='init';
  const DB=env.DB;
  const count=r=>{
    const t=totals[phase]??={queries:0,reads:0,writes:0};
    t.queries++;
    t.reads+=r.meta.rows_read;
    t.writes+=r.meta.rows_written;
    return r;
  };
  function wrap(stmt){
    return {stmt,bind:(...p)=>wrap(stmt.bind(...p)),run:async()=>count(await stmt.run()),all:async()=>count(await stmt.all())};
  }
  const test={...env,INDEXNOW_KEY:'local',DB:{prepare:q=>wrap(DB.prepare(q)),batch:async s=>(await DB.batch(s.map(x=>x.stmt))).map(count)}};
  await ensureIndexNowTable(test);
  const old=async insert=>test.DB.batch(paths.map(p=>insert?
    test.DB.prepare('INSERT OR IGNORE INTO indexnow_queue(path,queued_at) VALUES (?,?)').bind(p,'now'):
    test.DB.prepare('DELETE FROM indexnow_queue WHERE path=?').bind(p)));
  phase='cold';
  await ensureIndexNowTable({...test,DB:{...test.DB}});
  phase='old';
  await old(true);await old(false);
  phase='new';
  await queuePaths(test,paths);
  await flushIndexNow(test,undefined,async()=>({status:200}));
  phase='setup';
  await queuePaths(test,paths);
  phase='retry';
  await flushIndexNow(test,undefined,async()=>({status:429}));
  return Response.json(totals);
}};
`}});
const mf=new Miniflare(convertV4MiniflareOptions({compatibilityDate:'2026-09-06',modules:true,script:outputFiles[0].text,d1Databases:['DB'],kvNamespaces:['KV']}));
try{
 const res=await mf.dispatchFetch('https://example.test/');
 const data=await res.json();
 console.log(data);
 assert.ok(data.new.writes < data.old.writes);
 assert.equal(data.retry.writes,0);
}finally{await mf.dispose()}
