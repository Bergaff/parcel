import {expect,it,vi} from 'vitest';
import {blogPage} from '../src/blog';
import {posts} from '../src/blog-catalog';
import type {Env} from '../src/types';
vi.mock('../src/store',()=>({getCounts:async()=>({offer:4,request:2}),listListings:async()=>({items:[]})}));
const origin='https://pop-utka.app';
const env={} as Env;
it('рубрики и ссылки на статьи работают без JS',async()=>{
  const html=await blogPage(env,origin);
  for(const p of posts) expect(html).toContain('href="'+p.path+'"');
  expect(await blogPage(env,origin,'unknown')).toBeNull();
});
it.each(posts)('$slug — самостоятельная страница',async p=>{
  const html=(await blogPage(env,origin,p.slug))!;
  expect(html).toContain(origin+p.path);
  expect(html).toContain('/og-blog/'+p.slug+'.png');
  expect(html).toContain('BreadcrumbList');
  expect(html).toContain('"Article"');
  expect(html).toContain('<article class="guide">');
  expect(html).not.toContain('](');
  expect(html).not.toContain('## ');
  if(p.route) expect(html).toContain('Предложений водителей — 4');
});
