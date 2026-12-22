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
