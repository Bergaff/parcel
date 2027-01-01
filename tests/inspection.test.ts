import {expect,it} from 'vitest';
import {diagnose,schedule,type Coverage} from '../src/inspection';
import {missingPath} from '../src/seo-traffic';
import {blogPaths} from '../src/blog-catalog';
it('сутки, приоритет статей и срок повтора',()=>{
  const urls=[...blogPaths,...Array.from({length:100},(_,i)=>'/r/'+i)];
  const store:Coverage={};
  const first=schedule(urls,store,'2027-01-01');
  expect(first).toHaveLength(24);
  for(const path of first) store[path]={day:'2027-01-01',state:'',verdict:path==='/blog/cena'?'PASS':'NEUTRAL'};
  expect(schedule(urls,store,'2027-01-03').some(p=>first.includes(p))).toBe(false);
  const due=schedule(urls,store,'2027-01-04');
  expect(due).toContain('/blog/posylka');
  expect(due).not.toContain('/blog/cena');
  expect(schedule(urls,store,'2027-01-08')).toContain('/blog/cena');
});
it('диагностика отделяет дату обхода и ошибку получения страницы',()=>{
  const data=diagnose('https://pop-utka.app/blog',{pageFetchState:'NOT_FOUND',lastCrawlTime:'2026-12-30T12:00:00Z',robotsTxtState:'DISALLOWED'});
  expect(data.details).toContain('NOT_FOUND');
  expect(data.details).toContain('robots.txt');
  expect(data.crawl).toContain('2026-12-30');
});
it('группирует неизвестные пути',()=>{
  expect(missingPath('/r/minsk-brest')).toBe('/r/minsk-brest');
  expect(missingPath('/unknown/private')).toBe('Прочие адреса');
});
