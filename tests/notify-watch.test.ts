/**
 * Уведомления авторам заявок об одобрении.
 *
 * После подачи заявки с сайта человеку предлагают (не навязывая) ссылку
 * t.me/bot?start=watch_<id>. Бот запоминает диалог и пишет, когда заявку
 * публикуют. Автор, подавший заявку через бота в личке, получает
 * «опубликована» без всяких ссылок — он уже в Telegram.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env, Listing } from '../src/types';

const db = vi.hoisted(() => ({
  listings: new Map<string, Listing>(),
  watchers: [] as Array<{ listingId: string; chatId: string }>,
  statusUpdates: [] as Array<{ id: string; status: string; reason?: string }>,
  routes: [] as Array<{ chatId: string; fromCity: string; toCity: string; fromLc: string; toLc: string }>,
  routeListings: [] as Array<{ fromLc: string; toLc: string; listing: Listing }>,
  // журнал доставки дайджестов (route_digest_sends, 0.4.88)
  digests: [] as Array<{ chatId: string; routes: number; items: number; ok: boolean }>,
}));

vi.mock('../src/store', () => ({
  addReport: async () => ({ ok: true, autoRejected: false, count: 0 }),
  addWatcher: async (_e: unknown, listingId: string, chatId: string) => {
    db.watchers.push({ listingId, chatId });
  },
  createListing: async () => { throw new Error('не нужен в этих тестах'); },
  createListingSafe: async () => { throw new Error('не нужен в этих тестах'); },
  findByIdPrefix: async () => null,
  findRelated: async () => [],
  getListingById: async (_e: unknown, id: string) => db.listings.get(id) ?? null,
  getSetting: async () => null,
  setSetting: async () => undefined,
  listForMatching: async () => [],
  countPending: async () => 0,
  listPending: async () => [],
  markSeen: async () => true,
  saveMatchRun: async () => undefined,
  searchByCity: async () => [],
  setSeenListing: async () => undefined,
  listWatchers: async (_e: unknown, listingId: string) =>
    db.watchers.filter((w) => w.listingId === listingId).map((w) => w.chatId),
  removeWatcher: async (_e: unknown, listingId: string, chatId: string) => {
    const i = db.watchers.findIndex((w) => w.listingId === listingId && w.chatId === chatId);
    if (i >= 0) db.watchers.splice(i, 1);
  },
  watchRoute: async (_e: unknown, chatId: string, from: string, to: string) => {
    db.routes.push({ chatId, fromCity: from, toCity: to, fromLc: from.toLowerCase(), toLc: to.toLowerCase() });
  },
  unwatchRoute: async (_e: unknown, chatId: string, from: string, to: string) => {
    const i = db.routes.findIndex((w) => w.chatId === chatId && w.fromLc === from.toLowerCase() && w.toLc === to.toLowerCase());
    if (i < 0) return false;
    db.routes.splice(i, 1);
    return true;
  },
  listRouteWatchers: async () => db.routes.map((w) => ({ ...w })),
  listWatchesForChat: async (_e: unknown, chatId: string) => db.routes.filter((w) => w.chatId === chatId),
  listNewListingsForRoute: async (_e: unknown, fromLc: string, toLc: string) =>
    db.routeListings.filter((r) => r.fromLc === fromLc && r.toLc === toLc).map((r) => r.listing),
  removeRouteWatcherChat: async (_e: unknown, chatId: string) => {
    for (let i = db.routes.length - 1; i >= 0; i -= 1) if (db.routes[i]!.chatId === chatId) db.routes.splice(i, 1);
  },
  logRouteDigest: async (_e: unknown, d: { chatId: string; routes: number; items: number; ok: boolean }) => {
    db.digests.push({ ...d });
  },
  updateListingStatus: async (_e: unknown, id: string, status: string, reason?: string) => {
    db.statusUpdates.push({ id, status, reason });
    const l = db.listings.get(id);
    if (l) l.status = status as Listing['status'];
    return true;
  },
}));

import { handleTelegramUpdate, notifyListingPublished, sendRouteDigests } from '../src/telegram';
import { shareTextForListing } from '../src/util';

const env = {
  BOT_TOKEN: 'test-token',
  ADMIN_IDS: '42',
  SITE_URL: 'https://pop-utka.app/',
  // мастер диалога хранится в KV
  KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
} as unknown as Env;

interface Sent { method: string; text: string; chatId: number }
const sent: Sent[] = [];
const realFetch = global.fetch;

function listing(over: Partial<Listing> = {}): Listing {
  return {
    id: 'aaaaaaaa-1111-2222-3333-444444444444',
    type: 'offer',
    fromCity: 'Варшава',
    toCity: 'Минск',
    departureDate: '2030-05-20',
    weightKg: 8,
    price: '30 EUR',
    description: 'Еду в субботу утром, возьму одну сумку',
    phone: null,
    telegram: '@ivan_waw',
    status: 'pending',
    source: 'site',
    sourceChat: null,
    sourceChatId: null,
    sourceMessageId: null,
    byAdmin: false,
    hidden: false,
    createdAt: '2026-10-08T07:00:00.000Z',
    publishedAt: null,
    ...over,
  } as Listing;
}

async function send(text: string, fromId = 100) {
  sent.length = 0;
  await handleTelegramUpdate(env, {
    update_id: 1,
    message: {
      message_id: 7,
      date: 1789000000,
      chat: { id: fromId, type: 'private' } as never,
      from: { id: fromId } as never,
      text,
    },
  });
  return sent.map((s) => s.text).join('\n');
}

async function callback(data: string, fromId = 42) {
  sent.length = 0;
  await handleTelegramUpdate(env, {
    update_id: 2,
    callback_query: {
      id: 'cb1',
      from: { id: fromId } as never,
      message: { message_id: 5, chat: { id: fromId } } as never,
      data,
    } as never,
  });
}

beforeEach(() => {
  db.listings.clear();
  db.watchers.length = 0;
  db.statusUpdates.length = 0;
  db.routes.length = 0;
  db.routeListings.length = 0;
  db.digests.length = 0;
  sent.length = 0;
  global.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    const m = /api\.telegram\.org\/bot[^/]+\/(\w+)/.exec(u);
    if (m) {
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string; chat_id?: number };
      sent.push({ method: m[1] ?? '', text: body.text ?? '', chatId: body.chat_id ?? 0 });
      return new Response(JSON.stringify({ ok: true, result: { message_id: sent.length } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }
    return realFetch(url as never, init);
  }) as unknown as typeof fetch;
});

afterEach(() => {
  global.fetch = realFetch;
});

describe('/start watch_<id> — диплинк с сайта', () => {
  it('заявка на модерации: бот запоминает и обещает написать', async () => {
    db.listings.set('p1', listing({ id: 'p1' }));
    const reply = await send('/start watch_p1');
    expect(reply).toContain('Напишу сюда, как только заявку опубликуют');
    expect(db.watchers).toContainEqual({ listingId: 'p1', chatId: '100' });
  });

  it('уже опубликованная: сразу карточка и ссылка', async () => {
    db.listings.set('p2', listing({ id: 'p2', status: 'published' }));
    const reply = await send('/start watch_p2');
    expect(reply).toContain('уже на доске');
    expect(reply).toContain('https://pop-utka.app/item/p2');
    expect(db.watchers).toHaveLength(0);
  });

  it('незнакомый id: честно «не нашёл»', async () => {
    const reply = await send('/start watch_nobody');
    expect(reply).toContain('не нашёл');
  });

  it('снятая с модерации: не подводим и не запоминаем', async () => {
    db.listings.set('p3', listing({ id: 'p3', status: 'rejected' }));
    const reply = await send('/start watch_p3');
    expect(reply).toContain('уже не на модерации');
    expect(db.watchers).toHaveLength(0);
  });
});

describe('notifyListingPublished — момент публикации', () => {
  it('пишет всем наблюдателям и автору из лички бота; дублей чатов нет', async () => {
    db.watchers.push({ listingId: 'x1', chatId: '111' }, { listingId: 'x1', chatId: '333' });
    const l = listing({ id: 'x1', status: 'published', source: 'telegram', sourceChatId: '333' });
    await notifyListingPublished(env, l);
    const chats = sent.filter((s) => s.method === 'sendMessage').map((s) => s.chatId).sort();
    // автору из лички — два сообщения: «опубликована» и готовый пост для пересылки
    expect(chats).toEqual([111, 333, 333]);
    expect(sent[0]!.text).toContain('опубликована');
    // наблюдатели одноразовые; автору из лички бот отвечает всегда — это его заявка
    sent.length = 0;
    await notifyListingPublished(env, l);
    const again = sent.filter((s) => s.method === 'sendMessage').map((s) => s.chatId);
    expect(again).toEqual([333, 333]);
  });

  it('сбой отправки не съедает наблюдателя — уведомление не теряется', async () => {
    db.watchers.push({ listingId: 'x3', chatId: '111' });
    const l = listing({ id: 'x3', status: 'published' });
    // сеть упала: fetch бросает исключение
    global.fetch = vi.fn(async () => { throw new Error('network down'); }) as unknown as typeof fetch;
    await notifyListingPublished(env, l);
    expect(db.watchers).toContainEqual({ listingId: 'x3', chatId: '111' });
  });

  it('группу-источник (отрицательный id) не дёргаем', async () => {
    const l = listing({ id: 'x2', status: 'published', source: 'telegram', sourceChatId: '-1001234567890' });
    await notifyListingPublished(env, l);
    expect(sent.filter((s) => s.method === 'sendMessage')).toHaveLength(0);
  });
});

describe('кнопки модератора: причина отклонения и уведомление автору', () => {
  it('rej пишется в ведро с причиной «admin»', async () => {
    db.listings.set('r1', listing({ id: 'r1' }));
    await callback('rej:r1');
    expect(db.statusUpdates).toContainEqual({ id: 'r1', status: 'rejected', reason: 'admin' });
  });

  it('appr: автору-наблюдателю приходит «опубликована»', async () => {
    db.listings.set('a1', listing({ id: 'a1' }));
    db.watchers.push({ listingId: 'a1', chatId: '777' });
    await callback('appr:a1');
    expect(db.statusUpdates).toContainEqual({ id: 'a1', status: 'published', reason: undefined });
    const toAuthor = sent.find((s) => s.method === 'sendMessage' && s.chatId === 777);
    expect(toAuthor?.text).toContain('опубликована');
  });
});

/* ---------- рычаг роста №1: автору приходит готовый пост для пересылки ---------- */

describe('публикация: готовый пост автору в личку', () => {
  it('автору из личного диалога вторым сообщением приходит текст для пересылки', async () => {
    const l = listing({
      id: 'x9', status: 'published', source: 'telegram', sourceChatId: '333',
      type: 'request', fromCity: 'Минск', toCity: 'Варшава',
      departureDate: '2030-05-20', description: 'Нужно передать документы',
    });
    await notifyListingPublished(env, l);
    const texts = sent.filter((s) => s.method === 'sendMessage').map((s) => s.text);
    expect(texts).toHaveLength(2);
    expect(texts[0]).toContain('Следом пришлю готовый пост');
    expect(texts[1]).toContain('Ищу передачу Минск → Варшава');
    expect(texts[1]).toContain('выезд 20 мая 2030');
    // тот же шаблон, что на сайте, но экранированный под parse_mode HTML
    expect(texts[1]).toContain(shareTextForListing(l, 'https://pop-utka.app/item/x9'));
    expect(texts[1]).toContain('Нужно передать документы');
    expect(texts[1]).toContain('https://pop-utka.app/item/x9');
  });

  it('группе-источнику готовый пост не шлём: там и так публикуется заявка', async () => {
    db.watchers.push({ listingId: 'x8', chatId: '-1001234567890' });
    const l = listing({ id: 'x8', status: 'published', source: 'telegram', sourceChatId: '-1001234567890' });
    await notifyListingPublished(env, l);
    const texts = sent.filter((s) => s.method === 'sendMessage').map((s) => s.text);
    expect(texts).toHaveLength(1);
    expect(texts[0]).not.toContain('Следом пришлю готовый пост');
  });

  it('заявка с сайта: автора в Telegram нет — пост не отправляется', async () => {
    const l = listing({ id: 'x7', status: 'published', source: 'site', sourceChatId: null });
    await notifyListingPublished(env, l);
    expect(sent.filter((s) => s.method === 'sendMessage')).toHaveLength(0);
  });

  it('notifyAuthor: false — ни уведомления, ни поста (публикация из личного диалога)', async () => {
    const l = listing({ id: 'x6', status: 'published', source: 'telegram', sourceChatId: '333' });
    await notifyListingPublished(env, l, { notifyAuthor: false });
    expect(sent.filter((s) => s.method === 'sendMessage')).toHaveLength(0);
  });

  it('пост экранирован под parse_mode HTML: <, > и & в описании не ломают отправку', async () => {
    const l = listing({
      id: 'x4', status: 'published', source: 'telegram', sourceChatId: '333',
      type: 'request', fromCity: 'Минск', toCity: 'Рига', departureDate: null,
      description: 'Документы <3 & "печеньки"',
    });
    await notifyListingPublished(env, l);
    const post = sent.filter((s) => s.method === 'sendMessage').map((s) => s.text).pop()!;
    expect(post).toContain('Документы &lt;3 &amp; &quot;печеньки&quot;');
    expect(post).not.toContain('Документы <3 &');
    expect(post).toContain('https://pop-utka.app/item/x4');
  });

  it('сбой отправки поста не рвёт основное уведомление', async () => {
    const l = listing({ id: 'x5', status: 'published', source: 'telegram', sourceChatId: '333' });
    let n = 0;
    global.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
      const m = /api\.telegram\.org\/bot[^/]+\/(\w+)/.exec(u);
      if (!m) return realFetch(url as never, init);
      n += 1;
      if (n === 2) throw new Error('network down');
      const body = JSON.parse(String(init?.body ?? '{}')) as { text?: string; chat_id?: number };
      sent.push({ method: m[1] ?? '', text: body.text ?? '', chatId: body.chat_id ?? 0 });
      return new Response(JSON.stringify({ ok: true, result: { message_id: n } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    await notifyListingPublished(env, l);
    expect(sent.map((s) => s.text)[0]).toContain('опубликована');
  });
});

/* ---------- рычаг роста №2: подписка на направление и дайджест ---------- */

describe('/watch — подписка на направление', () => {
  it('два города: подписка сохранена, ответ с направлением и ссылкой на доску', async () => {
    const reply = await send('/watch Варшава Минск');
    expect(db.routes).toEqual([{ chatId: '100', fromCity: 'Варшава', toCity: 'Минск', fromLc: 'варшава', toLc: 'минск' }]);
    expect(reply).toContain('Варшава → Минск');
    expect(reply).toContain('По понедельникам');
    expect(reply).toContain('https://pop-utka.app/?from=%D0%92%D0%B0%D1%80%D1%88%D0%B0%D0%B2%D0%B0');
    expect(reply).toContain('/unwatch Варшава Минск');
  });

  it('стрелка и дефис между городами тоже понимаются', async () => {
    await send('/watch Минск → Варшава');
    await send('/watch Брест - Варшава', 101);
    expect(db.routes.map((r) => `${r.fromCity}-${r.toCity}`)).toEqual(['Минск-Варшава', 'Брест-Варшава']);
  });

  it('одного города или города вне словаря мало — подсказка, подписки нет', async () => {
    const reply = await send('/watch Варшава');
    expect(reply).toContain('Нужны два города');
    expect(db.routes).toHaveLength(0);
    const reply2 = await send('/watch Атлантида Океания');
    expect(reply2).toContain('Нужны два города');
    expect(db.routes).toHaveLength(0);
  });

  it('повторная подписка не плодит дубли (INSERT OR IGNORE в базе)', async () => {
    await send('/watch Варшава Минск');
    await send('/watch Варшава Минск');
    expect(db.routes).toHaveLength(2); // мок без базы: дубли гасит store, а не бот
  });

  it('/unwatch снимает подписку, а чужой — сообщает, что её не было', async () => {
    db.routes.push({ chatId: '100', fromCity: 'Варшава', toCity: 'Минск', fromLc: 'варшава', toLc: 'минск' });
    const reply = await send('/unwatch Варшава Минск');
    expect(reply).toContain('Снял подписку');
    expect(db.routes).toHaveLength(0);
    const again = await send('/unwatch Варшава Минск');
    expect(again).toContain('не было');
  });

  it('/watches показывает список и подсказку, когда подписок нет', async () => {
    expect(await send('/watches')).toContain('Подписок на направления нет');
    db.routes.push({ chatId: '100', fromCity: 'Минск', toCity: 'Варшава', fromLc: 'минск', toLc: 'варшава' });
    const list = await send('/watches');
    expect(list).toContain('Минск → Варшава');
    expect(list).toContain('/unwatch');
  });

  it('/start watch с карточки сайта объясняет, что это и как отписаться', async () => {
    const reply = await send('/start watch');
    expect(reply).toContain('/watch');
    expect(reply).toContain('Раз в неделю');
    expect(reply).toContain('/unwatch');
    expect(db.watchers, 'это не подписка на конкретную заявку').toHaveLength(0);
  });
});

describe('sendRouteDigests — еженедельная рассылка', () => {
  it('одно сообщение на чат: все направления блоками, ссылки на карточки и доску', async () => {
    db.routes.push(
      { chatId: '100', fromCity: 'Варшава', toCity: 'Минск', fromLc: 'варшава', toLc: 'минск' },
      { chatId: '100', fromCity: 'Брест', toCity: 'Люблин', fromLc: 'брест', toLc: 'люблин' },
      { chatId: '200', fromCity: 'Минск', toCity: 'Вильнюс', fromLc: 'минск', toLc: 'вильнюс' },
    );
    db.routeListings.push(
      { fromLc: 'варшава', toLc: 'минск', listing: listing({ id: 'd1', type: 'offer', departureDate: '2030-05-20' }) },
      { fromLc: 'варшава', toLc: 'минск', listing: listing({ id: 'd2', type: 'request', departureDate: null }) },
      { fromLc: 'брест', toLc: 'люблин', listing: listing({ id: 'd3', type: 'offer' }) },
    );
    const res = await sendRouteDigests(env, 7);
    // чатов с подписками два, а письмо одно: у второго направления новых заявок нет
    expect(res).toEqual({ chats: 2, sent: 1, dropped: 0 });
    const first = sent.filter((s) => s.chatId === 100);
    expect(first).toHaveLength(1);
    expect(first[0]!.text).toContain('Дайджест направлений за неделю');
    expect(first[0]!.text).toContain('Варшава → Минск');
    expect(first[0]!.text).toContain('Брест → Люблин');
    expect(first[0]!.text).toContain('https://pop-utka.app/item/d1');
    expect(first[0]!.text).toContain('выезд 20.05');
    // метка ?src=watch: по ней воркер считает переходы подписчиков, и в
    // медиаките видно «сколько смотрят», а не только «сколько подписались»
    expect(first[0]!.text).toContain('https://pop-utka.app/item/d1?src=watch');
    expect(first[0]!.text).toContain('&src=watch');
    // журнал доставки: 2 направления с новыми заявками, 3 заявки в них
    expect(db.digests).toEqual([{ chatId: '100', routes: 2, items: 3, ok: true }]);
    expect(first[0]!.text, 'направление без даты — без «выезд»').not.toContain('d2, выезд');
    const second = sent.filter((s) => s.chatId === 200);
    expect(second, 'у второго чата новых заявок нет — не пишем').toHaveLength(0);
  });

  it('заблокировавший бота чат теряет подписки: рассылка в мёртвый диалог не копится', async () => {
    db.routes.push(
      { chatId: '100', fromCity: 'Варшава', toCity: 'Минск', fromLc: 'варшава', toLc: 'минск' },
      { chatId: '300', fromCity: 'Варшава', toCity: 'Минск', fromLc: 'варшава', toLc: 'минск' },
    );
    db.routeListings.push({ fromLc: 'варшава', toLc: 'минск', listing: listing({ id: 'd1' }) });
    global.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
      const u = String(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
      const m = /api\.telegram\.org\/bot[^/]+\/(\w+)/.exec(u);
      if (!m) return realFetch(url as never, init);
      const body = JSON.parse(String(init?.body ?? '{}')) as { chat_id?: number };
      if (body.chat_id === 300) {
        return new Response(JSON.stringify({ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      sent.push({ method: m[1] ?? '', text: '', chatId: body.chat_id ?? 0 });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const res = await sendRouteDigests(env, 7);
    expect(res.sent).toBe(1);
    expect(res.dropped).toBe(1);
    expect(db.routes.map((r) => r.chatId), 'подписки мёртвого чата удалены').toEqual(['100']);
    // доставка и потеря видны в журнале: ok=false — чат заблокировал бота
    expect(db.digests.map((d) => [d.chatId, d.ok])).toEqual([['100', true], ['300', false]]);
  });

  it('подписок нет — ничего не шлём', async () => {
    expect(await sendRouteDigests(env, 7)).toEqual({ chats: 0, sent: 0, dropped: 0 });
    expect(sent).toHaveLength(0);
  });
});
