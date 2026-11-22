/**
 * Динамические OG-картинки объявлений (1200×630, PNG).
 *
 * Растеризация — resvg-wasm. Wasm-бинарник импортируется статически
 * (в воркерах запрещена динамическая компиляция WebAssembly из байтов).
 * Шрифты читаются через биндинг ASSETS: воркер НЕ может сделать fetch()
 * на собственный домен (self-fetch запрещён), а биндинг отдаёт файлы
 * из assets-директории напрямую, без сети.
 *
 * Вся раскладка текста (кегли, троеточия, переносы) — в src/og-card.ts:
 * она чистая и покрыта тестами, потому что wasm в vitest не грузится.
 */
import wasmModule from './resvg.wasm';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import type { Env, Listing } from './types';
import { buildCardSvg, buildSvg, type OgCardSpec } from './og-card';

export type { OgCardSpec } from './og-card';

let initPromise: Promise<Uint8Array[]> | null = null;

async function lazyInit(env: Env): Promise<Uint8Array[]> {
  if (!initPromise) {
    initPromise = (async () => {
      const [fontRes, boldRes] = await Promise.all([
        env.ASSETS.fetch(new Request('https://assets/og-font.ttf')),
        env.ASSETS.fetch(new Request('https://assets/og-font-bold.ttf')),
      ]);
      if (!fontRes.ok || !boldRes.ok) {
        throw new Error(`og fonts unavailable: ${fontRes.status}/${boldRes.status}`);
      }
      await initWasm(wasmModule);
      return [
        new Uint8Array(await fontRes.arrayBuffer()),
        new Uint8Array(await boldRes.arrayBuffer()),
      ];
    })();
    // при ошибке даём повторить на следующем запросе
    initPromise.catch(() => { initPromise = null; });
  }
  return initPromise;
}

export async function renderOgImage(listing: Listing, env: Env): Promise<Uint8Array> {
  const fontBuffers = await lazyInit(env);
  const resvg = new Resvg(buildSvg(listing), {
    font: {
      fontBuffers,
      loadSystemFonts: false,
      defaultFontFamily: 'DejaVu Serif',
      serifFamily: 'DejaVu Serif',
    },
    fitTo: { mode: 'original' },
  });
  return resvg.render().asPng();
}

/** OG-картинка страницы маршрута или города. */
export async function renderRouteOg(spec: OgCardSpec, env: Env): Promise<Uint8Array> {
  const fontBuffers = await lazyInit(env);
  const resvg = new Resvg(buildCardSvg(spec), {
    font: {
      fontBuffers,
      loadSystemFonts: false,
      defaultFontFamily: 'DejaVu Serif',
      serifFamily: 'DejaVu Serif',
    },
    fitTo: { mode: 'original' },
  });
  return resvg.render().asPng();
}
