/**
 * Форум-канал: «комнаты» (темы) по направлениям, куда бот публикует ссылки
 * на одобренные заявки — превью показывает карточку.
 *
 * Правила трёх видов: точная пара («Варшава → Минск»), регион («Польша ↔
 * Беларусь»), город-хаб («Дубай»); «прочее» — комната по умолчанию.
 * Статистика /комнаты показывает, какую комнату дробить, какую сливать.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Env, Listing } from '../src/types';

interface StatRow { routeKey: string; fromCity: string; toCity: string; thread: number; posts: number; lastAt: string }

const db = vi.hoisted(() => ({
  listings: new Map<string, Listing>(),
  settings: new Map<string, string>(),
  forumStats: new Map<string, StatRow>(),
  forumEvents: [] as Array<{ thread: number; routeKey: string; fromCity: string; toCity: string; posts: number }>,
  flowCounts: { arrived: 0, published: 0 },
  failGroupSends: false,
  failSettingWrites: false,
}));

vi.mock('../src/store', () => ({
  addReport: async () => ({ ok: true, autoRejected: false, count: 0 }),
  addWatcher: async () => undefined,
  bumpForumStat: async (_e: unknown, routeKey: string, fromCity: string, toCity: string, thread: number) => {
    const cur = db.forumStats.get(routeKey);
    if (cur) {
      cur.posts += 1; cur.thread = thread; cur.lastAt = '2026-10-14T09:00:00.000Z';
    } else {
      db.forumStats.set(routeKey, { routeKey, fromCity, toCity, thread, posts: 1, lastAt: '2026-10-14T09:00:00.000Z' });
    }
  },
  createListing: async () => { throw new Error('не нужен'); },
  createListingSafe: async () => { throw new Error('не нужен'); },
  findByIdPrefix: async () => null,
  findRelated: async () => [],
  getListingById: async (_e: unknown, id: string) => db.listings.get(id) ?? null,
  getSetting: async (_e: unknown, key: string) => db.settings.get(key) ?? null,
  setSetting: async (_e: unknown, key: string, value: string) => {
    if (db.failSettingWrites) throw new Error('D1 unavailable: settings write failed');
    db.settings.set(key, value);
  },
  listForMatching: async () => [],
  listForumStats: async () => [...db.forumStats.values()].sort((a, b) => b.posts - a.posts),
  listForumStatEvents: async () => db.forumEvents.map((e) => ({ ...e })),
  listingFlowCounts: async () => db.flowCounts,
  countPending: async () => 0,
  listPending: async () => [],
  listWatchers: async () => [],
  markSeen: async () => true,
  removeWatcher: async () => undefined,
  saveMatchRun: async () => undefined,
  searchByCity: async () => [],
  setSeenListing: async () => undefined,
  updateListingStatus: async () => true,
}));

import { broadcastListingToForum, forumReachStats, forumThreadFor, handleTelegramUpdate, parseForumRouteLabel } from '../src/telegram';
import { forumCityCount, forumCountryOfCity } from '../src/forum-cities';
import type { ForumBroadcast } from '../src/telegram';

const env = {
  BOT_TOKEN: 'test-token',
  ADMIN_IDS: '42',
  SITE_URL: 'https://pop-utka.app/',
  KV: { get: async () => null, put: async () => undefined, delete: async () => undefined },
} as unknown as Env;

interface Sent { method: string; text: string; chatId: number | string; threadId?: number; previewDisabled?: boolean }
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
    status: 'published',
    source: 'site',
    sourceChat: null,
    sourceChatId: null,
    sourceMessageId: null,
    byAdmin: false,
    hidden: false,
    createdAt: '2026-10-14T07:00:00.000Z',
    publishedAt: '2026-10-14T08:00:00.000Z',
    ...over,
  } as Listing;
}

function cfg(over: Partial<ForumBroadcast> = {}): ForumBroadcast {
  return { chat: '-100777', fallback: 99, pairs: {}, countries: {}, cities: {}, ...over };
}

/** Сообщение в теме форум-группы. */
async function forumMessage(text: string, fromId: number, threadId = 55) {
  await handleTelegramUpdate(env, {
    update_id: 1,
    message: {
      message_id: 9,
      date: 1789000000,
      chat: { id: -100777, type: 'supergroup', is_forum: true } as never,
      from: { id: fromId } as never,
      text,
      message_thread_id: threadId,
    },
  });
}

beforeEach(() => {
  db.listings.clear();
  db.settings.clear();
  db.forumStats.clear();
  db.forumEvents.length = 0;
  db.flowCounts = { arrived: 0, published: 0 };
  db.failGroupSends = false;
  db.failSettingWrites = false;
  sent.length = 0;
  global.fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const u = String(typeof url === 'string' ? url : url instanceof URL ? url.href : url.url);
    const m = /api\.telegram\.org\/bot[^/]+\/(\w+)/.exec(u);
    if (m) {
      const b = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      if (db.failGroupSends && Number(b.chat_id) < 0) {
        // Telegram отказал в отправке в группу (Forbidden/чат не найден и т.п.)
        return new Response(JSON.stringify({ ok: false, description: 'Forbidden: bot is not a member of the group chat' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        });
      }
      sent.push({
        method: m[1] ?? '',
        text: String(b.text ?? b.description ?? ''),
        chatId: (b.chat_id ?? 0) as number | string,
        threadId: b.message_thread_id == null ? undefined : Number(b.message_thread_id),
        previewDisabled: b.disable_web_page_preview === true,
      });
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

describe('разбор аргумента /здесь', () => {
  it('пара городов, страны, одиночный город, прочее', () => {
    expect(parseForumRouteLabel('Варшава → Минск')).toEqual({ pair: 'варшава|минск' });
    expect(parseForumRouteLabel('Варшава - Минск')).toEqual({ pair: 'варшава|минск' });
    expect(parseForumRouteLabel('варшава-минск')).toEqual({ pair: 'варшава|минск' });
    expect(parseForumRouteLabel('Польша ↔ Беларусь')).toEqual({ country: 'беларусь|польша' });
    expect(parseForumRouteLabel('Германия - Беларусь')).toEqual({ country: 'беларусь|германия' });
    expect(parseForumRouteLabel('Дубай')).toEqual({ city: 'дубай' });
    expect(parseForumRouteLabel('прочее')).toEqual({ fallback: true });
    expect(parseForumRouteLabel('')).toBeNull();
    expect(parseForumRouteLabel('Польша')).toBeNull(); // страна без пары не имеет смысла
  });

  it('эмодзи-стрелка с символом-вариантом (↔️) разбирается как страны', () => {
    // телеграм-клавиатура даёт «↔️» — невидимый U+FE0F не должен ломать разбор
    expect(parseForumRouteLabel('Беларусь ↔️ Россия')).toEqual({ country: 'беларусь|россия' });
    expect(parseForumRouteLabel('Польша ↔️ Украина')).toEqual({ country: 'польша|украина' });
  });

  it('город с дефисом не режется пополам', () => {
    expect(parseForumRouteLabel('Ивано-Франковск-Киев')).toEqual({ pair: 'ивано-франковск|киев' });
  });

  it('один город с дефисом — город-хаб, а не пара половинок', () => {
    // статистика комнат за 30 дней: «Йошкар-ола → Москва» 23 и «Москва →
    // Йошкар-ола» 20, «Москва → Сан-паулу» 12 — всё в «прочее». Комнату под
    // такой город раньше было не завести: дефис резал название пополам, бот
    // отвечал «Готово», а правило «йошкар|ола» не совпадало ни с чем.
    expect(parseForumRouteLabel('Йошкар-Ола')).toEqual({ city: 'йошкар-ола' });
    expect(parseForumRouteLabel('Сан-Паулу')).toEqual({ city: 'сан-паулу' });
    expect(parseForumRouteLabel('Ростов-на-Дону')).toEqual({ city: 'ростов-на-дону' });
    expect(parseForumRouteLabel('Комсомольск-на-Амуре')).toEqual({ city: 'комсомольск-на-амуре' });
    expect(parseForumRouteLabel('Рава-Русская')).toEqual({ city: 'рава-русская' }); // пункт пропуска
    expect(parseForumRouteLabel('йошкар-ола')).toEqual({ city: 'йошкар-ола' });   // регистр не важен
    // два города через дефис — по-прежнему пара
    expect(parseForumRouteLabel('Варшава-Минск')).toEqual({ pair: 'варшава|минск' });
    expect(parseForumRouteLabel('Брест-Тересполь')).toEqual({ pair: 'брест|тересполь' });
    expect(parseForumRouteLabel('Кукуево-Тридевятое')).toEqual({ pair: 'кукуево|тридевятое' });
  });
});

describe('/здесь — настройка комнат', () => {
  it('админ в теме: пара, регион и город пишутся в настройки', async () => {
    await forumMessage('/здесь Варшава → Минск', 42, 55);
    await forumMessage('/здесь Польша ↔ Беларусь', 42, 66);
    await forumMessage('/здесь Дубай', 42, 77);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.chat).toBe('-100777');
    expect(c.pairs['варшава|минск']).toBe(55);
    expect(c.countries['беларусь|польша']).toBe(66);
    expect(c.cities['дубай']).toBe(77);
    expect(sent.some((s) => s.threadId === 66 && s.text.includes('Готово'))).toBe(true);
  });

  it('невидимые символы в команде не ломают /здесь (zero-width, BOM, узкий пробел)', async () => {
    // диагноз из прод-логов: сообщение с «/здесь …» доходило до воркера,
    // но воркер завершался за 0 мс — регэксп не совпадал из-за невидимого
    // символа, вставленного клавиатурой или буфером обмена
    const ZWSP = '​', BOM = '﻿', NBSP = ' ';
    // BOM перед слэшем + zero-width вместо пробела после команды
    await forumMessage(`${BOM}/здесь${ZWSP}Дубай`, 42, 88);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.cities['дубай']).toBe(88);
    expect(sent.some((s) => s.text.includes('Готово'))).toBe(true);
    // невидимый символ между «/» и «здесь» — тоже работает
    sent.length = 0;
    db.settings.clear();
    await forumMessage(`/${ZWSP}здесь Варшава → Минск`, 42, 55);
    const c2 = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c2.pairs['варшава|минск']).toBe(55);
    // узкий неразрывный пробел вместо обычного — тоже команда
    sent.length = 0;
    db.settings.clear();
    await forumMessage(`/здесь${NBSP}прочее`, 42, 99);
    const c3 = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c3.fallback).toBe(99);
  });

  it('автокомплит группы: /здесь@parcel_transfer_bot работает как /здесь', async () => {
    // клиент в группе дописывает к команде @юзернейм бота — раньше регэксп
    // её не узнавал и команда молча игнорировалась даже для админа
    await forumMessage('/здесь@parcel_transfer_bot Варшава → Минск', 42, 55);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.pairs['варшава|минск']).toBe(55);
    expect(sent.some((s) => s.text.includes('Готово'))).toBe(true);
  });

  it('комната города с дефисом: записалась городом и ловит заявку в обе стороны', async () => {
    await forumMessage('/здесь Йошкар-Ола', 42, 121);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.cities['йошкар-ола']).toBe(121);
    expect(c.pairs).toEqual({}); // пары «йошкар|ола» больше не появляется
    const rooms = cfg({ cities: c.cities });
    expect(forumThreadFor(rooms, 'Йошкар-Ола', 'Москва')).toBe(121);
    expect(forumThreadFor(rooms, 'Москва', 'Йошкар-ола')).toBe(121);
    expect(forumThreadFor(rooms, 'Чебоксары', 'Москва')).toBe(99); // чужой город — прочее
  });

  it('города нет в словаре: «Готово» с предупреждением, а не молчаливая пустая комната', async () => {
    await forumMessage('/здесь Кукуево', 42, 131);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.cities['кукуево']).toBe(131);
    const reply = sent.find((m) => m.threadId === 131 && m.text.includes('Готово'));
    expect(reply?.text).toContain('«Кукуево»');
    expect(reply?.text).toContain('нет в словаре');
    expect(reply?.text).toContain('прочее');
  });

  it('в паре один город неизвестен: предупреждение называет только его', async () => {
    await forumMessage('/здесь Кукуево - Минск', 42, 141);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.pairs['кукуево|минск']).toBe(141);
    const reply = sent.find((m) => m.threadId === 141 && m.text.includes('Готово'));
    expect(reply?.text).toContain('«Кукуево»');
    expect(reply?.text.includes('«Минск»')).toBe(false);
  });

  it('известные города: предупреждения нет', async () => {
    await forumMessage('/здесь Варшава → Минск', 42, 55);
    await forumMessage('/здесь Сан-Паулу', 42, 151);
    for (const thread of [55, 151]) {
      const reply = sent.find((m) => m.threadId === thread && m.text.includes('Готово'));
      expect(reply?.text.includes('нет в словаре')).toBe(false);
    }
  });

  it('/здесь в личке боту — объяснение вместо молчания', async () => {
    await handleTelegramUpdate(env, {
      update_id: 8,
      message: { message_id: 16, date: 1789000007, chat: { id: 42, type: 'private' } as never,
        from: { id: 42 } as never, text: '/здесь Варшава → Минск' },
    });
    const reply = sent.find((s) => s.method === 'sendMessage');
    expect(reply?.text).toContain('форум-группе');
  });

  it('не админ — подсказка с ID вместо молчания, настройки не трогаем', async () => {
    await forumMessage('/здесь Варшава → Минск', 111, 55);
    expect(db.settings.size).toBe(0); // ничего не записали
    const reply = sent.find((s) => s.method === 'sendMessage');
    expect(reply?.text).toContain('ADMIN_IDS');
    expect(reply?.text).toContain('Ваш Telegram ID: <b>111</b>');
  });
});

/* Комнаты стран: данные владельца 19.09.2026 — топ «прочего» во вкладке
   «канал» почти целиком внутренние направления России (Москва ↔ Чебоксары 155
   и 64, Йошкар-Ола ↔ Москва 96 и 39, Владивосток ↔ Уссурийск 38 и 38), дальше
   Калининград ↔ Берлин (74 и 63) и Бишкек → Каракол (57). Числа в скобках —
   публикации из того же отчёта. */
describe('комната страны: внутренние направления и варианты написания', () => {
  it('«Россия ↔ Россия» забирает из «прочего» внутренние направления', async () => {
    await forumMessage('/здесь Россия ↔ Россия', 42, 77);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.countries['россия|россия']).toBe(77);
    const rooms = cfg({ countries: c.countries });
    expect(forumThreadFor(rooms, 'Москва', 'Чебоксары')).toBe(77);      // 155
    expect(forumThreadFor(rooms, 'Чебоксары', 'Москва')).toBe(77);      // 64
    expect(forumThreadFor(rooms, 'Йошкар-ола', 'Москва')).toBe(77);     // 96
    expect(forumThreadFor(rooms, 'Москва', 'Йошкар-ола')).toBe(77);     // 39
    expect(forumThreadFor(rooms, 'Владивосток', 'Уссурийск')).toBe(77); // 38
    expect(forumThreadFor(rooms, 'Уссурийск', 'Владивосток')).toBe(77); // 38
    // Яльчиков в словаре комнат не было — направление уходило в «прочее» (43)
    expect(forumThreadFor(rooms, 'Чебоксары', 'Яльчики')).toBe(77);
    expect(forumThreadFor(rooms, 'Яльчики', 'Чебоксары')).toBe(77);
    // чужие страны эта комната не забирает
    expect(forumThreadFor(rooms, 'Калининград', 'Берлин')).toBe(99);
    expect(forumThreadFor(rooms, 'Бишкек', 'Каракол')).toBe(99);
  });

  it('«Кыргызстан» приводится к словарной «Киргизии» и ловит Бишкек → Каракол', async () => {
    await forumMessage('/здесь Кыргызстан ↔ Кыргызстан', 42, 88);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.countries['киргизия|киргизия']).toBe(88);
    // мёртвой комнаты из двух «городов» не появилось
    expect(c.pairs).toEqual({});
    const rooms = cfg({ countries: c.countries });
    expect(forumThreadFor(rooms, 'Бишкек', 'Каракол')).toBe(88);        // 57
    expect(forumThreadFor(rooms, 'Каракол', 'Бишкек')).toBe(88);
    // словарное написание по-прежнему работает
    expect(parseForumRouteLabel('Киргизия ↔ Киргизия')).toEqual({ country: 'киргизия|киргизия' });
  });

  it('«Белоруссия ↔ Польша» даёт тот же ключ, что «Беларусь ↔ Польша»', async () => {
    await forumMessage('/здесь Белоруссия ↔ Польша', 42, 91);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.countries['беларусь|польша']).toBe(91);
    expect(forumThreadFor(cfg({ countries: c.countries }), 'Минск', 'Варшава')).toBe(91);
    expect(forumThreadFor(cfg({ countries: c.countries }), 'Гомель', 'Белосток')).toBe(91);
  });

  it('одну страну бот не запоминает и подсказывает пару стран', async () => {
    await forumMessage('/здесь Россия', 42, 77);
    expect(db.settings.get('forum_broadcast')).toBeUndefined(); // комната не появилась
    const reply = sent.find((m) => m.threadId === 77);
    expect(reply?.text).toContain('Россия ↔ Россия');
    expect(reply?.text).toContain('Польша ↔ Беларусь');
    expect(reply?.text).toContain('прочее');
  });
});

describe('выбор темы: точная пара → страны → город → прочее', () => {
  it('приоритеты правил', () => {
    const c = cfg({
      pairs: { 'варшава|минск': 11 },
      countries: { 'беларусь|польша': 22 },
      cities: { 'варшава': 33 },
    });
    expect(forumThreadFor(c, 'Варшава', 'Минск')).toBe(11); // пара главнее всего
    expect(forumThreadFor(c, 'Гданьск', 'Гродно')).toBe(22); // страны накрывают остальную Польшу↔Беларусь
    expect(forumThreadFor(c, 'Варшава', 'Берлин')).toBe(33); // город ловит, страны не совпали
    expect(forumThreadFor(c, 'Прага', 'Будапешт')).toBe(99); // ничего — прочее
  });

  it('страны работают в обе стороны (сортированный ключ)', () => {
    const c = cfg({ countries: { 'беларусь|польша': 22 } });
    expect(forumThreadFor(c, 'Минск', 'Варшава')).toBe(22);
    expect(forumThreadFor(c, 'Белосток', 'Брест')).toBe(22);
    // погранцифр тоже знает свои страны: Брест ↔ Тересполь/Бяла — это Польша ↔ Беларусь
    expect(forumThreadFor(c, 'Брест', 'Тересполь')).toBe(22);
    expect(forumThreadFor(c, 'Бяла', 'Брест')).toBe(22);
    expect(forumThreadFor(c, 'Гомель', 'Познань')).toBe(22);
    // Литва: Вильнюс/Каунас/Клайпеда ↔ белорусские города
    const lt = cfg({ countries: { 'беларусь|литва': 33 } });
    expect(forumThreadFor(lt, 'Минск', 'Вильнюс')).toBe(33);
    expect(forumThreadFor(lt, 'Клайпеда', 'Минск')).toBe(33);
  });
});

/* Словарь стран для комнат (v0.4.45). Реальная выгрузка заявок за 30 дней
   (20.10.2026): из 3450 опубликованных 940 ушли в «прочее», и 282 из них —
   только потому, что города не было в словаре витрины, где на всю Беларусь
   9 городов. Числа в комментариях — заявки за месяц из той же выгрузки. */
describe('словарь стран для комнат', () => {
  const by = cfg({ countries: { 'беларусь|беларусь': 11 } });
  const pl = cfg({ countries: { 'беларусь|польша': 12 } });
  const lt = cfg({ countries: { 'беларусь|литва': 13 } });

  it('комната «Беларусь ↔ Беларусь» собирает райцентры', () => {
    expect(forumThreadFor(by, 'Брест', 'Минск')).toBe(11); // 49
    expect(forumThreadFor(by, 'Минск', 'Пинск')).toBe(11); // 13
    expect(forumThreadFor(by, 'Гродно', 'Минск')).toBe(11); // 13
    expect(forumThreadFor(by, 'Гомель', 'Минск')).toBe(11); // 12
    expect(forumThreadFor(by, 'Брест', 'Пинск')).toBe(11); // 10
    expect(forumThreadFor(by, 'Брест', 'Иваново')).toBe(11); // 10 — Иваново Брестской области
    expect(forumThreadFor(by, 'Витебск', 'Минск')).toBe(11); // 9
    expect(forumThreadFor(by, 'Минск', 'Могилёв')).toBe(11); // 7
    expect(forumThreadFor(by, 'Барановичи', 'Минск')).toBe(11); // 6
    expect(forumThreadFor(by, 'Брузги', 'Минск')).toBe(11); // 5
    expect(forumThreadFor(by, 'Волковыск', 'Лида')).toBe(11);
    expect(forumThreadFor(by, 'Кобрин', 'Ошмяны')).toBe(11);
    expect(forumThreadFor(by, 'Слоним', 'Молодечно')).toBe(11);
  });

  it('«Беларусь ↔ Польша»: пограничные города и пункты пропуска', () => {
    expect(forumThreadFor(pl, 'Белосток', 'Волковыск')).toBe(12); // 8
    expect(forumThreadFor(pl, 'Волковыск', 'Белосток')).toBe(12); // 6 — порядок не важен
    expect(forumThreadFor(pl, 'Гродно', 'Кузница')).toBe(12); // 7 — пункт пропуска вместо города
    expect(forumThreadFor(pl, 'Белосток', 'Лида')).toBe(12); // 4
    expect(forumThreadFor(pl, 'Лида', 'Белосток')).toBe(12); // 4
    expect(forumThreadFor(pl, 'Седлеце', 'Брест')).toBe(12); // 4
    expect(forumThreadFor(pl, 'Седлице', 'Брест')).toBe(12); // 2 — другое написание
    expect(forumThreadFor(pl, 'Кобрин', 'Варшава')).toBe(12); // 3
    expect(forumThreadFor(pl, 'Вышкув', 'Гродно')).toBe(12);
    expect(forumThreadFor(pl, 'Бобровники', 'Берестовица')).toBe(12);
    expect(forumThreadFor(pl, 'Славатыче', 'Домачево')).toBe(12);
    expect(forumThreadFor(pl, 'Половце', 'Песчатка')).toBe(12);
    // Литва — не Польша
    expect(forumThreadFor(pl, 'Вильнюс', 'Ошмяны')).toBe(99);
  });

  it('«Беларусь ↔ Литва»: не только Вильнюс и Каунас', () => {
    expect(forumThreadFor(lt, 'Вильнюс', 'Ошмяны')).toBe(13); // 6
    expect(forumThreadFor(lt, 'Ошмяны', 'Вильнюс')).toBe(13); // 3
    expect(forumThreadFor(lt, 'Шяуляй', 'Гомель')).toBe(13); // 5
    expect(forumThreadFor(lt, 'Гомель', 'Шяуляй')).toBe(13); // 4
    expect(forumThreadFor(lt, 'Минск', 'Утена')).toBe(13); // 4
    expect(forumThreadFor(lt, 'Шауляй', 'Минск')).toBe(13); // другое написание
    expect(forumThreadFor(lt, 'Паневежис', 'Витебск')).toBe(13);
    expect(forumThreadFor(lt, 'Мядининкай', 'Каменный Лог')).toBe(13); // пункт пропуска
  });

  it('страна опознана — комнату под неё можно создать в любой момент', () => {
    expect(forumThreadFor(cfg({ countries: { 'россия|турция': 30 } }), 'Стамбул', 'Москва')).toBe(30); // 61/мес
    expect(forumThreadFor(cfg({ countries: { 'россия|турция': 30 } }), 'Москва', 'Анталья')).toBe(30);
    expect(forumThreadFor(cfg({ countries: { 'россия|турция': 30 } }), 'Москва', 'Анталия')).toBe(30); // другое написание
    expect(forumThreadFor(cfg({ countries: { 'китай|россия': 31 } }), 'Гуанчжоу', 'Москва')).toBe(31); // 38/мес
    expect(forumThreadFor(cfg({ countries: { 'россия|сербия': 32 } }), 'Белград', 'Москва')).toBe(32); // 24/мес
    expect(forumThreadFor(cfg({ countries: { 'беларусь|германия': 33 } }), 'Минск', 'Ганновер')).toBe(33); // 34/мес
    expect(forumThreadFor(cfg({ countries: { 'грузия|россия': 34 } }), 'Тбилиси', 'Москва')).toBe(34); // 28/мес
  });

  it('города из заявок, которых не хватало: Картахена, Рыбинск, Флорипа', () => {
    // выгрузка заявок 15.09–23.10.2026 (4526 строк): не опознано 46 написаний
    // городов на 172 заявки, и почти всё — страны вместо городов («Россия» 30,
    // «Беларусь» 17 — вход для них закрыт v0.4.43) и мусор («Дьюти-фри»,
    // «Паджеро»). Настоящих городов не хватало единицы — вот они.
    const co = cfg({ countries: { 'колумбия|чехия': 41 } });
    expect(forumThreadFor(co, 'Картахена', 'Прага')).toBe(41); // «Также Богота и Меделин»
    expect(forumThreadFor(co, 'Прага', 'Картахена')).toBe(41);
    const ru = cfg({ countries: { 'беларусь|россия': 42 } });
    expect(forumThreadFor(ru, 'Рыбинск', 'Гродно')).toBe(42);
    const br = cfg({ countries: { 'бразилия|россия': 43 } });
    expect(forumThreadFor(br, 'Москва', 'Флорианаполис')).toBe(43); // так написано в заявке
    expect(forumThreadFor(br, 'Москва', 'Флорипа')).toBe(43);       // разговорное
    const brIn = cfg({ countries: { 'бразилия|бразилия': 44 } });
    expect(forumThreadFor(brIn, 'Итажаи', 'Сан-Паулу')).toBe(44); // внутри Бразилии
    expect(forumThreadFor(brIn, 'Флорианополис', 'Флорипа')).toBe(44);
    expect(forumThreadFor(br, 'Балнеариу-Камбориу', 'Москва')).toBe(43);
  });

  it('города из выгрузки доски 30.11.2026: Сибирь, Приморье, Германия, Иссык-Куль', () => {
    // свежая доска (1198 заявок, 07.10–30.11.2026): 480 ушли бы в «прочее»,
    // и 59 из них — только потому, что город не опознан. Числа в комментариях —
    // сколько раз направление встретилось в той выгрузке.
    const ru = cfg({ countries: { 'россия|россия': 51 } });
    expect(forumThreadFor(ru, 'Красноярск', 'Кызыл')).toBe(51);      // 5
    expect(forumThreadFor(ru, 'Минусинск', 'Красноярск')).toBe(51);  // 3
    expect(forumThreadFor(ru, 'Аскино', 'Уфа')).toBe(51);            // 2
    expect(forumThreadFor(ru, 'Москва', 'Канаш')).toBe(51);
    expect(forumThreadFor(ru, 'Москва', 'Шемурша')).toBe(51);
    expect(forumThreadFor(ru, 'Находка', 'Славянка')).toBe(51);
    expect(forumThreadFor(ru, 'Владивосток', 'Кавалерово')).toBe(51);
    expect(forumThreadFor(ru, 'Кировский', 'Сибирцево')).toBe(51);
    expect(forumThreadFor(ru, 'Новопавловка', 'Иркутск')).toBe(51);
    const deRu = cfg({ countries: { 'германия|россия': 52 } });
    expect(forumThreadFor(deRu, 'Калининград', 'Хайльбронн')).toBe(52); // 2 — удвоенное «н»
    expect(forumThreadFor(deRu, 'Швайнфурт', 'Калининград')).toBe(52);
    const dePl = cfg({ countries: { 'германия|польша': 60 } });
    expect(forumThreadFor(dePl, 'Хоэнхамельн', 'Тересполь')).toBe(60);  // 2
    const by = cfg({ countries: { 'беларусь|беларусь': 53 } });
    expect(forumThreadFor(by, 'Минск', 'Осиповичи')).toBe(53);
    expect(forumThreadFor(by, 'Нарочь', 'Минск')).toBe(53);
    expect(forumThreadFor(by, 'Логойск', 'Мядель')).toBe(53);
    const kzIn = cfg({ countries: { 'казахстан|казахстан': 55 } });
    expect(forumThreadFor(kzIn, 'Щучинск', 'Алматы')).toBe(55);
    const kzRu = cfg({ countries: { 'казахстан|россия': 54 } });
    expect(forumThreadFor(kzRu, 'Москва', 'Алма-аты')).toBe(54);   // другое написание Алматы
    const kg = cfg({ countries: { 'киргизия|киргизия': 56 } });
    expect(forumThreadFor(kg, 'Бостери', 'Бишкек')).toBe(56);      // 2
    const br = cfg({ countries: { 'бразилия|россия': 57 } });
    expect(forumThreadFor(br, 'Флориполис', 'Москва')).toBe(57);   // 3 — третье написание города
    expect(forumThreadFor(br, 'Сантос', 'Москва')).toBe(57);
    expect(forumThreadFor(br, 'Фос-ду-Игуасу', 'Москва')).toBe(57);
    const plBy = cfg({ countries: { 'беларусь|польша': 58 } });
    expect(forumThreadFor(plBy, 'Труймясто', 'Минск')).toBe(58);   // агломерация Гданьск—Сопот—Гдыня
    const fi = cfg({ countries: { 'россия|финляндия': 59 } });
    expect(forumThreadFor(fi, 'Мурманск', 'Йенсуу')).toBe(59);     // «Йоэнсуу» без «о»
  });

  it('политика и мусор остаются в «прочее» — решение владельца от 30.11.2026', () => {
    const ru = cfg({ countries: { 'россия|россия': 51 } });
    expect(forumThreadFor(ru, 'Бахчисарай', 'Краснодар')).toBe(99); // Крым не добавлен
    expect(forumThreadFor(ru, 'Симферополь', 'Грозный')).toBe(99);
    const any = cfg({ countries: { 'украина|чехия': 61, 'грузия|россия': 62, 'монголия|россия': 63 } });
    expect(forumThreadFor(any, 'Донецк', 'Прага')).toBe(99);   // Донецк/Луганск не добавлены
    expect(forumThreadFor(any, 'Сочи', 'Гудаута')).toBe(99);   // Абхазия не добавлена
    expect(forumThreadFor(any, 'Улан-батор', 'Улан-Удэ')).toBe(99); // экзотика с одной заявкой
    expect(forumThreadFor(any, 'Подмосковье', 'Минск')).toBe(99);   // регион вместо города
    expect(forumThreadFor(any, 'Аллегро', 'Минск')).toBe(99);       // мусор («Аллегро» — поезд)
  });

  it('приоритеты правил не поехали', () => {
    // Дубай теперь знает страну (ОАЭ), но город-хаб важнее, пока комнаты
    // «ОАЭ ↔ Россия» нет
    expect(forumThreadFor(cfg({ cities: { 'дубай': 20 } }), 'Москва', 'Дубай')).toBe(20);
    expect(forumThreadFor(cfg({ cities: { 'дубай': 20 }, countries: { 'оаэ|россия': 40 } }), 'Москва', 'Дубай')).toBe(40);
    expect(forumThreadFor(cfg({ cities: { 'прага': 21 } }), 'Прага', 'Москва')).toBe(21);
    // точная пара главнее стран
    expect(forumThreadFor(cfg({ pairs: { 'минск|пинск': 50 }, countries: { 'беларусь|беларусь': 11 } }), 'Минск', 'Пинск')).toBe(50);
  });

  it('неизвестный город по-прежнему уходит в «прочее»', () => {
    expect(forumThreadFor(by, 'Минск', 'Тимбукту')).toBe(99);
    // Картахена есть и в Испании, и в Колумбии — не угадываем
    expect(forumThreadFor(by, 'Минск', 'Картахена')).toBe(99);
  });

  it('/здесь принимает страны, которых нет в словаре витрины', () => {
    expect(parseForumRouteLabel('Россия ↔ Турция')).toEqual({ country: 'россия|турция' });
    expect(parseForumRouteLabel('Беларусь ↔ Беларусь')).toEqual({ country: 'беларусь|беларусь' });
    expect(parseForumRouteLabel('Китай ↔ Россия')).toEqual({ country: 'китай|россия' });
    expect(parseForumRouteLabel('Москва')).toEqual({ city: 'москва' }); // город-хаб как и раньше
    expect(parseForumRouteLabel('Турция')).toBeNull(); // страна без пары смысла не имеет
  });

  it('словарь покрывает города из настоящей выгрузки', () => {
    // все названия, которые за 30 дней встретились больше одного раза
    const real = [
      'Варшава', 'Брест', 'Минск', 'Гродно', 'Москва', 'Белосток', 'Тересполь', 'Вильнюс', 'Бяла',
      'Дубай', 'Санкт-Петербург', 'Гомель', 'Познань', 'Стамбул', 'Барановичи', 'Белград', 'Пинск',
      'Тбилиси', 'Прага', 'Могилёв', 'Каунас', 'Гуанчжоу', 'Витебск', 'Пхукет', 'Гданьск', 'Вроцлав',
      'Волковыск', 'Люблин', 'Калининград', 'Лида', 'Анталья', 'Брузги', 'Баку', 'Краков', 'Иваново',
      'Берлин', 'Батуми', 'Ереван', 'Бобруйск', 'Ганновер', 'Кобрин', 'Таллин', 'Шяуляй', 'Кузница',
      'Лодзь', 'Сеул', 'Дели', 'Ошмяны', 'Бангкок', 'Токио', 'Казань', 'Киев', 'Сочи', 'Бали', 'Милан',
      'Нюрнберг', 'Нячанг', 'Тиват', 'Краснодар', 'Седлеце', 'Дрезден', 'Шанхай', 'Майами', 'Утена',
      'Полоцк', 'Вышкув', 'Мюнхен', 'Мозырь', 'Орша', 'Ташкент', 'Новосибирск', 'Алматы', 'Слоним',
      'Астана', 'Бишкек', 'Кишинев', 'Столин', 'Поставы', 'Новополоцк', 'Гродзиск-мазовецкий',
      'Лунинец', 'Борисов', 'Калинковичи', 'Новолукомль', 'Слуцк', 'Речица', 'Светлогорск',
      'Солигорск', 'Горки', 'Россоны', 'Туров', 'Давид-городок', 'Коломбо', 'Медина', 'Сингапур',
      'Куала-лумпур', 'Чеджу', 'Гонконг', 'Пусан', 'Осака', 'Йокогама', 'Фукуок', 'Камрань', 'Далат',
      'Дананг', 'Гоа', 'Злынка', 'Минводы', 'Кисловодск', 'Сургут', 'Шахты', 'Мурманск', 'Псков',
      'Нижний Новгород', 'Иркутск', 'Владивосток', 'Красноярск', 'Екатеринбург', 'Пермь', 'Воронеж',
      'Уфа', 'Обухов', 'Рига', 'Нарва', 'Хельсинки', 'Подгорица', 'Бар', 'Будва', 'Нови-сад',
      'Нови Сад', 'София', 'Бухарест', 'Афины', 'Ларнака', 'Хургада', 'Каир', 'Шарм-эль-шейх',
      'Тель-авив', 'Холон', 'Бразилиа', 'Ресифи', 'Куритиба', 'Флорианополис', 'Жуан-песоа', 'Натал',
      'Буэнос-айрес', 'Байрес', 'Богота', 'Торонто', 'Сидней', 'Тенерифе', 'Аликанте', 'Валенсия',
      'Барселона', 'Мадрид', 'Бильбао', 'Ницца', 'Лиссабон', 'Венеция', 'Турин', 'Падуя', 'Падова',
      'Бари', 'Базель', 'Будапешт', 'Амстердам', 'Лейпциг', 'Регенсбург', 'Штутгарт', 'Бремен',
      'Дюссельдорф', 'Сан-паулу', 'Рио-де-жанейро', 'Рио', 'Нью-йорк', 'Лос-анджелес', 'Сиэтл',
      'Орландо', 'Роли', 'Беверли-хиллз', 'Чжанцзяцзе', 'Баодин', 'Циндао', 'Чунцин', 'Шэньчжэнь',
      'Пекин', 'Аланья', 'Кемер', 'Бодрум', 'Мармарис', 'Даламан', 'Паттайя', 'Друскининкай',
    ];
    expect(real.filter((c) => forumCountryOfCity(c) == null)).toEqual([]);
    // словарь большой: если его случайно порежут, тест это заметит
    expect(forumCityCount()).toBeGreaterThan(1200);
  });
});

describe('публикация и статистика', () => {
  it('ссылка в нужную тему + счётчик направления растёт', async () => {
    db.settings.set('forum_broadcast', JSON.stringify(cfg({ countries: { 'беларусь|польша': 55 } })));
    await broadcastListingToForum(env, listing());
    const post = sent.find((s) => s.method === 'sendMessage');
    expect(post?.chatId).toBe(-100777);
    expect(post?.threadId).toBe(55);
    expect(post?.text).toBe('https://pop-utka.app/item/aaaaaaaa-1111-2222-3333-444444444444');
    expect(post?.previewDisabled).toBe(false);
    const stat = db.forumStats.get('варшава|минск');
    expect(stat).toMatchObject({ fromCity: 'Варшава', toCity: 'Минск', thread: 55, posts: 1 });

    sent.length = 0;
    await broadcastListingToForum(env, listing());
    expect(db.forumStats.get('варшава|минск')?.posts).toBe(2); // +1
  });

  it('форум не настроен — тишина', async () => {
    await broadcastListingToForum(env, listing());
    expect(sent).toHaveLength(0);
    expect(db.forumStats.size).toBe(0);
  });

  it('/комнаты показывает темы и топ направлений', async () => {
    db.settings.set('forum_broadcast', JSON.stringify(cfg({ countries: { 'беларусь|польша': 55 } })));
    await broadcastListingToForum(env, listing()); // варшава → минск ×1
    await broadcastListingToForum(env, listing({ fromCity: 'Гданьск', toCity: 'Гродно' })); // тема 55 ×1
    await broadcastListingToForum(env, listing({ fromCity: 'Прага', toCity: 'Будапешт' })); // прочее ×1
    sent.length = 0;

    await handleTelegramUpdate(env, {
      update_id: 2,
      message: {
        message_id: 10, date: 1789000001,
        chat: { id: 42, type: 'private' } as never,
        from: { id: 42 } as never,
        text: '/комнаты',
      },
    });
    const reply = sent.find((s) => s.method === 'sendMessage');
    expect(reply?.text).toContain('Тема 55 — 2 публикации');
    expect(reply?.text).toContain('Варшава → Минск: 1');
    expect(reply?.text).toContain('Тема 99 (прочее) — 1 публикация');
    expect(reply?.text).toContain('кандидаты на новые комнаты');
  });
});
describe('статистика попадания в канал (админка)', () => {
  it('проценты от заявок, комнаты с именами, топ «прочего»', async () => {
    db.settings.set('forum_broadcast', JSON.stringify(cfg({
      countries: { 'беларусь|польша': 55 },
      cities: { 'дубай': 77 },
    })));
    db.flowCounts = { arrived: 100, published: 40 };
    db.forumEvents = [
      { thread: 55, routeKey: 'варшава|минск', fromCity: 'Варшава', toCity: 'Минск', posts: 20 },
      { thread: 55, routeKey: 'гданьск|гродно', fromCity: 'Гданьск', toCity: 'Гродно', posts: 5 },
      { thread: 77, routeKey: 'дубай|москва', fromCity: 'Дубай', toCity: 'Москва', posts: 5 },
      { thread: 99, routeKey: 'минск|москва', fromCity: 'Минск', toCity: 'Москва', posts: 6 },
      { thread: 99, routeKey: 'прага|будапешт', fromCity: 'Прага', toCity: 'Будапешт', posts: 4 },
    ];

    const r = await forumReachStats(env, 30);
    expect(r.configured).toBe(true);
    expect(r.arrived).toBe(100);
    expect(r.published).toBe(40);
    expect(r.posted).toBe(40);            // 20+5+5+6+4
    expect(r.inRooms).toBe(30);           // 55-я и 77-я темы
    expect(r.inFallback).toBe(10);        // «прочее» 99
    // комнаты названы по настройкам, отсортированы по публикациям
    expect(r.rooms[0]).toMatchObject({ thread: 55, label: 'Беларусь ↔ Польша', kind: 'регион', posts: 25 });
    expect(r.rooms).toContainEqual(expect.objectContaining({ thread: 77, label: 'Дубай', kind: 'город', posts: 5 }));
    expect(r.rooms).toContainEqual(expect.objectContaining({ thread: 99, label: 'прочее', kind: 'прочее', posts: 10 }));
    // топ «прочего» — кандидат на новую комнату
    expect(r.fallbackTop[0]).toMatchObject({ from: 'Минск', to: 'Москва', posts: 6 });
  });

  it('канал не настроен или пусто — аккуратные нули', async () => {
    db.flowCounts = { arrived: 10, published: 0 };
    const empty = await forumReachStats(env, 30);
    expect(empty.configured).toBe(false);
    expect(empty.posted).toBe(0);
    expect(empty.rooms).toEqual([]);
    expect(empty.fallbackTop).toEqual([]);
  });
});

describe('/описание — задать описание чата/канала через бота', () => {
  it('админ в группе: бот ставит описание этого чата', async () => {
    await forumMessage('/описание Попутки и передача посылок — доска pop-utka.app', 42);
    const call = sent.find((s) => s.method === 'setChatDescription');
    expect(call).toBeTruthy();
    expect(call?.chatId).toBe(-100777);
    expect(call?.text).toContain('pop-utka.app');
    expect(sent.some((s) => s.method === 'sendMessage' && s.text.includes('Готово'))).toBe(true);
  });

  it('не админ — тишина, описание не трогаем', async () => {
    sent.length = 0;
    await forumMessage('/описание не должно сработать', 111);
    expect(sent.filter((s) => s.method === 'setChatDescription')).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });

  it('в личке админа: /описание @канал <текст> ставит описание каналу', async () => {
    sent.length = 0;
    await handleTelegramUpdate(env, {
      update_id: 3,
      message: {
        message_id: 11, date: 1789000002,
        chat: { id: 42, type: 'private' } as never,
        from: { id: 42 } as never,
        text: '/описание @parcel_info Попутки и попутный транспорт: Беларусь — Польша — Россия. Доска pop-utka.app',
      },
    });
    const call = sent.find((s) => s.method === 'setChatDescription');
    expect(call).toBeTruthy();
    expect(call?.chatId).toBe('@parcel_info');
    expect(call?.text).toContain('pop-utka.app');
  });

  it('в личке без канала — подсказка, ничего не меняем', async () => {
    sent.length = 0;
    await handleTelegramUpdate(env, {
      update_id: 4,
      message: {
        message_id: 12, date: 1789000003,
        chat: { id: 42, type: 'private' } as never,
        from: { id: 42 } as never,
        text: '/описание просто текст без канала',
      },
    });
    expect(sent.filter((s) => s.method === 'setChatDescription')).toHaveLength(0);
    expect(sent.some((s) => s.method === 'sendMessage' && s.text.includes('какому чату'))).toBe(true);
  });
});

describe('/id — Telegram ID аккаунта', () => {
  it('админ: ID и подтверждение', async () => {
    sent.length = 0;
    await handleTelegramUpdate(env, {
      update_id: 5,
      message: { message_id: 13, date: 1789000004, chat: { id: 42, type: 'private' } as never,
        from: { id: 42 } as never, text: '/id' },
    });
    const reply = sent.find((s) => s.method === 'sendMessage');
    expect(reply?.text).toContain('Ваш Telegram ID: <b>42</b>');
    expect(reply?.text).toContain('администратор');
  });

  it('не админ: ID и подсказка про ADMIN_IDS', async () => {
    sent.length = 0;
    await handleTelegramUpdate(env, {
      update_id: 6,
      message: { message_id: 14, date: 1789000005, chat: { id: 111, type: 'private' } as never,
        from: { id: 111 } as never, text: '/id' },
    });
    const reply = sent.find((s) => s.method === 'sendMessage');
    expect(reply?.text).toContain('Ваш Telegram ID: <b>111</b>');
    expect(reply?.text).toContain('ADMIN_IDS');
  });
});

describe('/форум — диагностика форум-канала', () => {
  it('админу: настройки, комнаты и тестовое сообщение в «прочее»', async () => {
    db.settings.set('forum_broadcast', JSON.stringify(cfg({
      countries: { 'беларусь|польша': 66 },
      cities: { 'дубай': 77 },
    })));
    sent.length = 0;
    await forumMessage('/форум', 42, 55);
    const reply = sent.map((s) => s.text).join('\n');
    expect(reply).toContain('Диагностика форум-канала');
    expect(reply).toContain('-100777');   // группа из настроек
    expect(reply).toContain('эта группа'); // команда написана именно в ней
    expect(reply).toContain('регион беларусь ↔ польша → тема 66');
    expect(reply).toContain('город дубай → тема 77');
    // тестовое сообщение ушло в тему «прочее» (99) настроенной группы
    const test = sent.find((s) => s.text.includes('Проверка форум-канала'));
    expect(test?.chatId).toBe('-100777'); // chat в настройках хранится строкой
    expect(test?.threadId).toBe(99);
    expect(sent.some((s) => s.text.includes('✅ Тестовое сообщение отправлено'))).toBe(true);
  });

  it('написано в другой группе — предупреждение о несоответствии', async () => {
    db.settings.set('forum_broadcast', JSON.stringify(cfg()));
    sent.length = 0;
    await handleTelegramUpdate(env, {
      update_id: 7,
      message: {
        message_id: 15, date: 1789000006,
        chat: { id: -100999, type: 'supergroup', is_forum: true } as never,
        from: { id: 42 } as never,
        text: '/форум', message_thread_id: 5,
      },
    });
    const reply = sent.map((s) => s.text).join('\n');
    expect(reply).toContain('⚠️ Команда написана в другой группе');
  });

  it('/форум в личке — подсказка, что /здесь пишут в самой группе', async () => {
    db.settings.set('forum_broadcast', JSON.stringify(cfg()));
    sent.length = 0;
    await handleTelegramUpdate(env, {
      update_id: 9,
      message: { message_id: 17, date: 1789000008, chat: { id: 42, type: 'private' } as never,
        from: { id: 42 } as never, text: '/форум' },
    });
    const reply = sent.map((s) => s.text).join('\n');
    expect(reply).toContain('Вы пишете в личке');
    expect(reply).toContain('/здесь Дубай');
    expect(reply).not.toContain('⚠️'); // личка — не «другая группа», предупреждение ни к чему
  });

  it('не админу — та же подсказка, что и /здесь', async () => {
    sent.length = 0;
    await forumMessage('/форум', 111, 55);
    const reply = sent.find((s) => s.method === 'sendMessage');
    expect(reply?.text).toContain('ADMIN_IDS');
    expect(reply?.text).toContain('Ваш Telegram ID: <b>111</b>');
  });
});

describe('сбой отправки в группу — админ узнаёт в личке', () => {
  it('комната записана, но ответ в группу не дошёл: ⚠️ с текстом ошибки в личку', async () => {
    db.failGroupSends = true;
    await forumMessage('/здесь Дубай', 42, 78);
    // настройка сохранилась: setSetting идёт до ответа
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.cities['дубай']).toBe(78);
    // админу в личку — точная причина сбоя
    const warn = sent.find((s) => s.chatId === 42 && s.text.includes('Не смог ответить'));
    expect(warn).toBeTruthy();
    expect(warn?.text).toContain('Forbidden');
    expect(warn?.text).toContain('-100777');
    // и копия результата — комната настроена, несмотря на сбой ответа
    expect(sent.some((s) => s.chatId === 42 && s.text.includes('Комната настроена'))).toBe(true);
    db.failGroupSends = false;
  });
});

describe('внутренний сбой команды — бот всё равно отвечает', () => {
  it('ошибка записи настроек: /здесь отвечает в группу текстом ошибки, не молчит', async () => {
    // необработанное исключение (сбой D1 и т.п.) раньше убивало ответ целиком —
    // для админа команда «просто молчала». Теперь ошибка видна прямо в теме
    db.failSettingWrites = true;
    await forumMessage('/здесь Дубай', 42, 78);
    expect(db.settings.size).toBe(0); // запись не удалась…
    const reply = sent.find((s) => s.chatId === -100777 && s.text.includes('ошибк'));
    expect(reply?.threadId).toBe(78); // …но бот ответил в ту же тему
    expect(reply?.text).toContain('D1 unavailable');
    expect(sent.some((s) => s.text.includes('Готово'))).toBe(false);
    db.failSettingWrites = false;
  });

  it('ошибка записи + группа не отвечает: предупреждение уходит админу в личку', async () => {
    db.failSettingWrites = true;
    db.failGroupSends = true;
    await forumMessage('/здесь Дубай', 42, 78);
    const warn = sent.find((s) => s.chatId === 42 && s.text.includes('ошибк'));
    expect(warn).toBeTruthy();
    expect(warn?.text).toContain('D1 unavailable');
    expect(warn?.text).toContain('-100777');
    db.failSettingWrites = false;
    db.failGroupSends = false;
  });
});

describe('команда от бота-аккаунта — видимый ответ вместо молчания', () => {
  // диагноз из прод-логов: «tg cmd» печатался, но запрос завершался за
  // 2 мс без обращения к D1 — команда приходила с from.is_bot = true
  // (релей/автопост/отправка через Bot API) и молча съедалась фильтром
  async function botMessage(text: string, fromId: number, threadId: number) {
    await handleTelegramUpdate(env, {
      update_id: 31,
      message: {
        message_id: 31, date: 1789000031,
        chat: { id: -100777, type: 'supergroup', is_forum: true } as never,
        from: { id: fromId, is_bot: true, username: 'relay_bot' } as never,
        text, message_thread_id: threadId,
      },
    });
  }

  it('бот без ADMIN_IDS: /здесь отвечает подсказкой с его ID, настройки не трогаем', async () => {
    await botMessage('/здесь Дубай', 555, 44);
    expect(db.settings.size).toBe(0); // ничего не записали
    const reply = sent.find((s) => s.method === 'sendMessage');
    expect(reply?.text).toContain('ADMIN_IDS');
    expect(reply?.text).toContain('Ваш Telegram ID: <b>555</b>');
  });

  it('бот из ADMIN_IDS (релей админа): комната настраивается полноценно', async () => {
    await botMessage('/здесь Дубай', 42, 45);
    const c = JSON.parse(db.settings.get('forum_broadcast') ?? '{}');
    expect(c.cities['дубай']).toBe(45);
    expect(sent.some((s) => s.text.includes('Готово'))).toBe(true);
  });

  it('объявления и посторонние команды от ботов по-прежнему не разбираются', async () => {
    await botMessage('Еду завтра Варшава → Минск, возьму две посылки, +48601234567', 555, 44);
    await botMessage('/поиск Минск', 555, 44);
    expect(sent).toHaveLength(0);
    expect(db.settings.size).toBe(0);
  });
});
