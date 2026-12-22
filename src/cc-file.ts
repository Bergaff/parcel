/** Резервный поиск для .app в начале отсортированного индекса Common Crawl.
 * Используем только диапазоны байтов. Если домен не попал в прочитанную
 * часть или занимает несколько блоков, не выдаём неполный результат за ноль. */
export async function readCcFile(collection:string, domain:string) {
  if (!/^CC-MAIN-\d{4}-\d{2}$/.test(collection) || !/^[a-z0-9-]+\.app$/.test(domain)) throw Error('unsupported index');
  const base='https://data.commoncrawl.org/cc-index/collections/'+collection+'/indexes/';
  async function range(file:string,start:number,size:number) {
    const end=start+size-1;
    const res=await fetch(base+file,{headers:{Range:'bytes='+start+'-'+end},signal:AbortSignal.timeout(12000)});
    if (res.status!==206 || !res.headers.get('Content-Range')?.startsWith('bytes '+start+'-'+end+'/') || !res.body) {
      await res.body?.cancel();
      throw Error('range HTTP '+res.status);
    }
    return res;
  }
  const key='app,'+domain.slice(0,-4)+')/';
  const index=await (await range('cluster.idx',0,1048576)).text();
  const lines=index.split('\n');
  lines.pop();
  const i=lines.findIndex(line=>line>=key);
  const fields=lines[i-1]?.split('\t');
  const file=fields?.[1] || '', offset=Number(fields?.[2]), size=Number(fields?.[3]);
  if (i<1 || lines[i]!.startsWith(key) || !/^cdx-\d+\.gz$/.test(file) ||
      !Number.isSafeInteger(offset) || offset<0 || !Number.isSafeInteger(size) || size<1 || size>1048576) throw Error('unconfirmed index boundaries');
  const block=await range(file,offset,size);
  const text=await new Response(block.body!.pipeThrough(new DecompressionStream('gzip'))).text();
  if (!text.startsWith(fields![0]+' {') || !text.endsWith('\n')) throw Error('invalid CDX block');
  const urls=new Set<string>();
  let captures=0;
  for (const line of text.split('\n')) {
    if (!line.startsWith(key)) continue;
    const row=JSON.parse(line.slice(line.indexOf('{'))) as {url:string,status:string};
    if (String(row.status)!=='200') continue;
    if (new URL(row.url).hostname.replace(/^www\./,'')!==domain) throw Error('unexpected domain');
    urls.add(row.url);
    if (++captures===500) break;
  }
  return {collection,captures,pages:urls.size,urls:[...urls].sort()};
}
