import {it,expect,vi,afterEach} from 'vitest';
import {runAiVisibilityCheck} from '../src/seo-watch';
import type {Env} from '../src/types';
const save = vi.hoisted(()=>vi.fn());
vi.mock('../src/store',()=>({saveAiRun:save,getSetting:async()=> 'CC-MAIN-2026-47',setSetting:async()=>{}}));
const env={SITE_URL:'https://pop-utka.app'} as Env;
afterEach(()=>{vi.unstubAllGlobals();save.mockClear()});
it('521 не мешает Wayback и не создаёт нулей',async()=>{
  vi.stubGlobal('fetch',async(url:string)=>url.includes('archive.org')?Response.json([['20261201000000',env.SITE_URL]]):new Response('',{status:521}));
  const r=await runAiVisibilityCheck(env);
  expect(r.wayback?.pages).toBe(1);
  expect(r.cc).toEqual([]);
  expect(save).toHaveBeenCalledTimes(1);
  expect(r.warnings.join(' ')).toContain('521');
});
it('после 521 проверяет сохранённый индекс независимо от Wayback',async()=>{
  vi.stubGlobal('fetch',async(url:string)=>url.includes('2026-47-index')?Response.json({url:env.SITE_URL}):new Response('',{status:521}));
  const r=await runAiVisibilityCheck(env);
  expect(r.cc[0]?.pages).toBe(1);
  expect(r.wayback).toBeNull();
});
it('читает блок CDX при 521 и различает снимок главной и полный архив',async()=>{
  const first='app,aaa)/ 20261201000000';
  const lines=first+' {}\napp,pop-utka)/ 20261201000000 {"url":"https://pop-utka.app/","status":"200"}\n';
  const zip=await new Response(new Response(lines).body!.pipeThrough(new CompressionStream('gzip'))).arrayBuffer();
  vi.stubGlobal('fetch',async(url:string,opts:RequestInit)=>{
    if(url.includes('web.archive.org')) return new Response('',{status:400});
    if(url.includes('archive.org/wayback')) return Response.json({archived_snapshots:{}});
    if(!url.includes('data.commoncrawl.org')) return new Response('',{status:521});
    const range=new Headers(opts.headers).get('Range')!;
    const index=first+'\tcdx-00001.gz\t123\t'+zip.byteLength+'\t1\napp,zzz)/ 20261201000000\tcdx-00001.gz\t456\t100\t2\n';
    return new Response(url.endsWith('.idx')?index:zip,{status:206,headers:{'Content-Range':range.replace('=',' ')+'/112569965'}});
  });
  const result=await runAiVisibilityCheck(env);
  expect(result.cc[0]?.urls).toEqual(['https://pop-utka.app/']);
  expect(result.warnings.join(' ')).toContain('только главная');
  expect(result.wayback).toBeNull();
  expect(save).toHaveBeenCalledTimes(1);
});
it('не записывает ноль, если сервер проигнорировал Range',async()=>{
  vi.stubGlobal('fetch',async(url:string)=>new Response('',{status:url.includes('data.commoncrawl.org')?200:521}));
  expect((await runAiVisibilityCheck(env)).cc).toEqual([]);
  expect(save).not.toHaveBeenCalled();
});
