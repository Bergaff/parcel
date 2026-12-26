import type {Env} from './types';
import {escapeHtml as esc} from './util';
import {breadcrumbsLd, SITE_NAME, type Crumb} from './seo';
import {crumbs,mastheadData,seoPageShell} from './seo-routes';
import {getCounts,listListings} from './store';
import {renderRowHtml} from './ssr';
import {posts} from './blog-catalog';
import warsaw from './posts/varshava-minsk.md';
import posylka from './posts/posylka.md';
import cena from './posts/cena.md';
import voditelyu from './posts/voditelyu.md';
import segodnya from './posts/segodnya.md';

const texts:Record<string,string>={'varshava-minsk':warsaw,posylka,cena,voditelyu,segodnya};
type Post=typeof posts[number];

// Поддерживаем только абзацы, заголовки, цитаты и ссылки. HTML в статьях отключён.
function paragraphs(md:string) {
  return md.trim().split(/\r?\n\s*\r?\n/).map(line=>{
    const tag=line.startsWith('## ')?'h2':line.startsWith('> ')?'blockquote':'p';
    const text=esc(line.replace(/^(##|>) /,'')).replace(/\[([^\]]+)\]\((\/(?!\/)[a-z0-9/-]+|https:\/\/[a-z0-9.\/-]+)\)/g,'<a href="$2">$1</a>');
    return '<'+tag+'>'+text+'</'+tag+'>';
  }).join('\n');
}

function link(p:Post) {
  return `<a class="guide-link" href="${p.path}"><strong>${esc(p.title)}</strong><span>${esc(p.intro)}</span></a>`;
}

async function live(env:Env,slug:string) {
  const f=slug==='varshava-minsk'?{from:'Варшава',to:'Минск'}:{from:'Минск',to:'Брест'};
  const label=f.from+' → '+f.to;
  const route=`<a href="/r/${slug}">Все заявки · ${label}</a>`;
  try {
    const [n,{items}]=await Promise.all([getCounts(env,f),listListings(env,{...f,type:'offer',perPage:3})]);
    return `<section><h2 class="rule-head">${label} сейчас</h2>
      <p>Предложений водителей — ${n.offer}. Просьб — ${n.request}. Учитываем и рейсы с остановкой по пути.</p>
      <div class="rows">${items.map(l=>renderRowHtml(l,{openLink:true})).join('')}</div>
      <p>${route}</p></section>`;
  } catch {return '<p>'+route+'</p>';}
}

export async function blogPage(env:Env,origin:string,slug?:string) {
  const post=posts.find(p=>p.slug===slug);
  if(slug && !post) return null;
  const trail:Crumb[]=[{name:'Доска',path:'/'},{name:'Полезное',path:post?'/blog':undefined}];
  if(post) trail.push({name:post.short});
  const canonical=origin+(post?.path || '/blog');
  const title=post?.title || 'Полезное';
  const description=post?.intro || 'Как передать посылку, найти машину и договориться о цене. Памятки для отправителей, водителей и пассажиров Попутки.';
  const image=post?origin+'/og-blog/'+post.slug+'.png':origin+'/og-cover.png';
  const jsonLd=[breadcrumbsLd(origin,trail)];
  let body=crumbs(origin,trail);
  if(post) {
    jsonLd.push({'@context':'https://schema.org','@type':'Article',headline:title,description,image,
      mainEntityOfPage:canonical,inLanguage:'ru',datePublished:post.date,dateModified:post.date,
      author:{'@type':'Organization',name:SITE_NAME,url:origin}});
    const passenger=post.slug==='segodnya';
    body+=`<article class="guide"><p class="guide-label">${post.category} · <time datetime="${post.date}">${post.date.split('-').reverse().join('.')}</time> · ${SITE_NAME}</p>
      <h1 class="page-title">${esc(title)}</h1>${paragraphs(texts[post.slug]!)}</article>
      ${post.route?await live(env,post.route):''}
      <p class="guide-actions"><a class="btn btn-ink" href="${passenger?'/segodnya':'/new'}">${passenger?'Выезды сегодня':post.slug==='voditelyu'?'Предложить поездку':'Разместить просьбу'}</a> <a href="/routes">Найти маршрут</a></p>
      <h2 class="rule-head">Читайте также</h2>${posts.filter(p=>p!==post).sort((a,b)=>Number(b.category===post.category)-Number(a.category===post.category)).slice(0,2).map(link).join('')}`;
  } else {
    body+='<h1 class="page-title">Полезное</h1><p class="lead">'+description+'</p>';
    for(const category of new Set(posts.map(p=>p.category))) {
      body+='<h2 class="rule-head">'+category+'</h2>'+posts.filter(p=>p.category===category).map(link).join('');
    }
  }
  return seoPageShell({...(await mastheadData(env)),title:title+' | '+SITE_NAME,description,canonical,origin,body,image,imageAlt:title,jsonLd});
}
