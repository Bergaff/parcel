import type {Env} from './types';
import {posts} from './blog-catalog';
import {classifyUserAgent,ensureStatTables,excludedCountries,excludedCountrySql,lastDays,LIVE_JOIN} from './visit-stats';

const ready=new WeakSet<D1Database>();
async function init(env:Env) {
  if(ready.has(env.DB)) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS seo_missing(
    day TEXT NOT NULL,path TEXT NOT NULL,hits INTEGER NOT NULL,bots INTEGER NOT NULL,
    internal INTEGER NOT NULL, PRIMARY KEY(day,path)) WITHOUT ROWID`).run();
  ready.add(env.DB);
}

// Не сохраняем IP, параметры, реферер и произвольные токены из неизвестных путей.
export function missingPath(path:string) {
  if (/^\/(r|gorod|blog|country|peredat|itogi)\/[a-z0-9-]{1,90}$/.test(path) ||
      /^\/item\/[a-f0-9-]{36}$/i.test(path)) return path;
  return /^\/(item|og|og-route|og-blog|og-carry)\//.test(path)?'/'+path.split('/')[1]+'/*':'Прочие адреса';
}
export async function recordMissing(env:Env,req:Request) {
  const url=new URL(req.url);
  if(/^\/(api|admin|mediakit)(\/|$)/.test(url.pathname)) return;
  const internal=req.headers.get('referer')?.startsWith(url.origin+'/');
  const bot=classifyUserAgent(req.headers.get('user-agent') || '').bot;
  await init(env);
  await env.DB.prepare(`INSERT INTO seo_missing VALUES(date('now'),?,1,?,?)
    ON CONFLICT(day,path) DO UPDATE SET hits=hits+1,bots=bots+excluded.bots,internal=internal+excluded.internal`)
    .bind(missingPath(url.pathname),Number(bot),internal?1:0).run();
}
export async function pruneMissing(env:Env) {
  await init(env);
  await env.DB.prepare("DELETE FROM seo_missing WHERE day<date('now','-27 days')").run();
}
export async function missingStats(env:Env) {
  await init(env);
  return (await env.DB.prepare(`SELECT path,SUM(hits) AS hits,SUM(bots) AS bots,SUM(internal) AS internal
    FROM seo_missing WHERE day>=date('now','-6 days') GROUP BY path ORDER BY hits DESC LIMIT 30`).all()).results;
}
export async function postStats(env:Env) {
  await ensureStatTables(env);
  const cut=excludedCountrySql(await excludedCountries(env));
  const rows=await env.DB.prepare(`SELECT v.kind,COUNT(*) AS views,COUNT(DISTINCT v.day||'|'||v.vid) AS visitors
    FROM stat_views v ${LIVE_JOIN} ${cut}
    WHERE v.day>=? AND v.bot=0 AND v.kind LIKE '/blog/%' AND v.vid NOT IN (SELECT vid FROM stat_own)
    GROUP BY v.kind`).bind(lastDays(28)[0]).all<{kind:string;views:number;visitors:number}>();
  return posts.map(({path,title})=>{
    const row=rows.results.find(r=>r.kind===path);
    return {path,title,views:row?.views??0,visitors:row?.visitors??0};
  });
}
