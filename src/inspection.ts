import {blogPaths} from './blog-catalog';
export type Entry={day:string;state:string;verdict:string;crawl?:string;details?:string;error?:string;attempt?:string};
export type Coverage=Record<string,Entry>;
export const indexKey='growth:index:v1';

export function schedule(urls:string[],store:Coverage,day:string) {
  function age(url:string) {
    const checked=store[url]?.attempt || store[url]?.day;
    return checked?(Date.parse(day)-Date.parse(checked))/86400000:Infinity;
  }
  const due=blogPaths.filter(url=>age(url)>=(store[url]?.verdict==='PASS'?7:3));
  const others=urls.filter(url=>!blogPaths.includes(url) && age(url)>=1)
    .sort((a,b)=>age(b)-age(a));
  return [...due,...others].slice(0,24);
}

type Status={verdict?:string;coverageState?:string;lastCrawlTime?:string;robotsTxtState?:string;
  indexingState?:string;pageFetchState?:string;googleCanonical?:string};
export function diagnose(url:string,r:Status) {
  const hints=[];
  if(r.robotsTxtState==='DISALLOWED') hints.push('Обход запрещён в robots.txt');
  if(r.indexingState?.startsWith('BLOCKED')) hints.push('Запрет индексации · '+r.indexingState);
  if(r.pageFetchState && !['SUCCESSFUL','PAGE_FETCH_STATE_UNSPECIFIED'].includes(r.pageFetchState))
    hints.push('Загрузка · '+r.pageFetchState);
  if(r.googleCanonical && r.googleCanonical!==url) hints.push('Google выбрал другой адрес · '+r.googleCanonical.split(/[?#]/)[0]);
  return {state:r.coverageState || 'нет сведений',verdict:r.verdict || '',crawl:r.lastCrawlTime,details:hints.join('. ')};
}
