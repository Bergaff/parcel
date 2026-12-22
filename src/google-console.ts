import type { Env } from './types';
import { deleteSetting, getSetting, setSetting } from './store';

export const CALLBACK = 'https://pop-utka.app/api/admin/google/callback';
export const GSC_COOKIE = '__Host-gsc-verifier';
const SCOPE = 'https://www.googleapis.com/auth/webmasters.readonly';
const FLOW = 'gsc:pending';
const ATTEMPT = 'gsc:attempt';
const CONNECTION = 'gsc:connection';
const allowed = ['sc-domain:pop-utka.app', 'https://pop-utka.app/'];
const encoder = new TextEncoder();
const encode = (data: Uint8Array) => btoa(String.fromCharCode(...data));
const decode = (s:string) => Uint8Array.from(atob(s),c=>c.charCodeAt(0));
const safe = (data:Uint8Array) => encode(data).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const random = () => safe(crypto.getRandomValues(new Uint8Array(32)));
const challenge = async (value:string) => safe(new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode(value))));

type Account = { sites:string[]; property:string; encrypted:string; connectedAt:string };
async function read(env:Env):Promise<Account|null|undefined> {
  if (!env.DB) return undefined;
  const raw = await getSetting(env,CONNECTION);
  return raw ? JSON.parse(raw) as Account|null : undefined;
}

async function encryptionKey(env:Env) {
  const digest = await crypto.subtle.digest('SHA-256',encoder.encode('pop-utka/gsc/v1/'+env.GSC_CLIENT_SECRET));
  return crypto.subtle.importKey('raw',digest,'AES-GCM',false,['encrypt','decrypt']);
}
async function seal(env:Env,token:string) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const data = await crypto.subtle.encrypt({name:'AES-GCM',iv},await encryptionKey(env),encoder.encode(token));
  return encode(iv)+'.'+encode(new Uint8Array(data));
}
async function open(env:Env,value:string) {
  const [iv,data] = value.split('.');
  const plain = await crypto.subtle.decrypt({name:'AES-GCM',iv:decode(iv!)},await encryptionKey(env),decode(data!));
  return new TextDecoder().decode(plain);
}

export async function googleCredentials(env:Env) {
  const account = await read(env);
  if (account === null) return null; // отключение блокирует и прежнюю переменную окружения
  if (account) {
    if (!account.property) return null;
    return {token:await open(env,account.encrypted),property:account.property};
  }
  return env.GSC_REFRESH_TOKEN ? {token:env.GSC_REFRESH_TOKEN,property:env.GSC_PROPERTY || allowed[0]!} : null;
}

export async function googleStatus(env:Env) {
  const configured = !!(env.GSC_CLIENT_ID && env.GSC_CLIENT_SECRET);
  const a = await read(env);
  const legacy = a === undefined && !!env.GSC_REFRESH_TOKEN;
  const property = a?.property || (legacy ? env.GSC_PROPERTY || allowed[0] : '');
  const last = await getSetting(env,'gsc:last');
  const attempt = await getSetting(env,ATTEMPT);
  const pending = await getSetting(env,FLOW);
  return {configured,property,
    pending:pending ? JSON.parse(pending).expires > Date.now() : false,
    attempt:attempt ? JSON.parse(attempt) : null,
    sites:a?.sites ?? [],connectedAt:a?.connectedAt,legacy,
    last: last ? JSON.parse(last) as {at:string;property:string} : null};
}

export async function startGoogle(env:Env) {
  const verifier = random();
  const state = random();
  const code_challenge = await challenge(verifier);
  const query = new URLSearchParams({client_id:env.GSC_CLIENT_ID!.trim(),redirect_uri:CALLBACK,
    response_type:'code',scope:SCOPE,access_type:'offline',prompt:'consent select_account',
    state,code_challenge,code_challenge_method:'S256'});
  await setSetting(env,FLOW,JSON.stringify({state,code_challenge,expires:Date.now()+600000}));
  return {verifier,url:'https://accounts.google.com/o/oauth2/v2/auth?'+query};
}

type Sites = {siteEntry?: Array<{siteUrl:string;permissionLevel:string}>};
export async function finishGoogle(env:Env, query:URLSearchParams, verifier:string|null) {
  const state = query.get('state');
  if (!state || !env.GSC_CLIENT_ID || !env.GSC_CLIENT_SECRET) return 'expired';
  const raw = await getSetting(env,FLOW);
  if (!raw) return 'expired';
  const flow = JSON.parse(raw);
  if (flow.expires < Date.now() || state !== flow.state) return 'expired';
  if (!verifier) return 'cookie';
  if (flow.code_challenge !== await challenge(verifier)) return 'expired';
  const claim = await env.DB.prepare('DELETE FROM settings WHERE key = ? AND value = ?').bind(FLOW,raw).run();
  if (claim.meta.changes !== 1) return 'expired';
  // Сохраняем только безопасный идентификатор этапа и время, без ответа Google.
  const result = await exchange(env,query,verifier).catch(()=>'failed');
  await setSetting(env,ATTEMPT,JSON.stringify({result,at:new Date().toISOString()})).catch(()=>undefined);
  return result;
}

async function exchange(env:Env,query:URLSearchParams,verifier:string) {
  const code = query.get('code');
  if (!code || query.has('error')) return 'cancelled';
  // workerd поддерживает только manual и follow. Не передаём секреты по
  // перенаправлениям: response.ok ниже отсекает все 3xx.
  const response = await fetch('https://oauth2.googleapis.com/token',{
    method:'POST',redirect:'manual',signal:AbortSignal.timeout(10000),
    headers:{'Content-Type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({client_id:env.GSC_CLIENT_ID!.trim(),client_secret:env.GSC_CLIENT_SECRET!.trim(),
      grant_type:'authorization_code',code,code_verifier:verifier,redirect_uri:CALLBACK}).toString(),
  }).catch(()=>null);
  if (!response) return 'tokenNetwork';
  if (!response.ok) {
    const error = await response.json<{error?:string}>().catch(()=>null);
    if (error?.error === 'invalid_client') return 'client';
    if (error?.error === 'invalid_grant') return 'grant';
    return 'exchange';
  }
  const tokens = await response.json<{access_token?:string;refresh_token?:string}>();
  if (!tokens.access_token || !tokens.refresh_token) return 'refresh';
  const list = await fetch('https://searchconsole.googleapis.com/webmasters/v3/sites',{
    headers:{Authorization:'Bearer '+tokens.access_token},redirect:'manual',signal:AbortSignal.timeout(10000),
  }).catch(()=>null);
  if (!list) return 'sitesNetwork';
  if (!list.ok) {
    const details = await list.json<{error?:{details?:Array<{reason?:string}>}}>().catch(()=>null);
    const reason = details?.error?.details?.[0]?.reason;
    if (reason === 'SERVICE_DISABLED') return 'disabled';
    if (reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT') return 'scope';
    return 'api';
  }
  const entries = (await list.json<Sites>()).siteEntry ?? [];
  const sites = allowed.filter(site=>entries.some(e=>e.siteUrl===site &&
    ['SITE_OWNER','SITE_FULL_USER','SITE_RESTRICTED_USER','siteOwner','siteFullUser','siteRestrictedUser'].includes(e.permissionLevel)));
  if (!sites.length) return entries.some(e=>allowed.includes(e.siteUrl)) ? 'unverified' : 'missing';
  const property = sites.includes(env.GSC_PROPERTY || '') ? env.GSC_PROPERTY! : sites.length===1 ? sites[0]! : '';
  const encrypted = await seal(env,tokens.refresh_token).catch(()=>null);
  if (!encrypted) return 'encryption';
  const account:Account = {sites,property,encrypted,connectedAt:new Date().toISOString()};
  try {
    await setSetting(env,CONNECTION,JSON.stringify(account));
  } catch { return 'storage'; }
  await deleteSetting(env,'gsc:last').catch(()=>undefined);
  return property ? 'connected' : 'choose';
}

export async function selectGoogle(env:Env,property:string) {
  const a = await read(env);
  if (!a?.sites.includes(property)) return false;
  await setSetting(env,CONNECTION,JSON.stringify({...a,property}));
  await deleteSetting(env,ATTEMPT);
  return true;
}

export async function disconnectGoogle(env:Env) {
  const a = await read(env);
  await setSetting(env,CONNECTION,'null');
  await deleteSetting(env,FLOW);
  await deleteSetting(env,ATTEMPT);
  await deleteSetting(env,'gsc:last');
  await env.KV.delete('growth:boost').catch(()=>undefined);
  if (!a) return false;
  try {
    const token = await open(env,a.encrypted);
    return (await fetch('https://oauth2.googleapis.com/revoke',{
      method:'POST',body:new URLSearchParams({token}),redirect:'manual',signal:AbortSignal.timeout(8000),
    })).ok;
  } catch { return false; }
}
