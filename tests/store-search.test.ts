/**
 * Поиск по городам и тексту: регистр не важен, а SQL не должен падать
 * на длинных названиях.
 *
 * Раньше города сравнивались GLOB-шаблоном «*[Аа][Мм][Сс]…» — по классу на
 * букву. SQLite такие шаблоны отвергает («LIKE or GLOB pattern too complex»),
 * и доска отдавала 500 на Амстердаме, Санкт-Петербурге и на поиске «лекарства».
 * Теперь регистр свёрнут в колонках *_lc, а в запросе обычный LIKE.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import type { Env } from '../src/types';
import {
  autoStatusFor, countPending, ensureSearchColumns, findDuplicateCandidates, getCounts, isAdminOrigin, isHiddenRequestInput,
  isPersonOrigin, likeContains, pruneDuplicatePending,
  listAdminBoard, listListings, listSitemapItems, pruneStalePending, resetSearchColumnsCache,
  searchByCity, setListingPin, sqlLowerCyr,
} from '../src/store';

interface Call { sql: string; params: unknown[] }

/** Подделка D1: запоминает SQL и параметры, строк не возвращает. */
function fakeDb(opts: { filled?: boolean; columns?: string[] } = {}) {
  const columns = opts.columns ?? ['id', 'type', 'from_city', 'to_city', 'description', 'status'];
  const calls: Call[] = [];
  const make = (sql: string) => {
    // SQL запоминаем сразу: ALTER/CREATE/UPDATE в ensureSearchColumns идут без bind()
    const call: Call = { sql, params: [] };
    calls.push(call);
    const stmt = {
      bind(...params: unknown[]) {
        call.params = params;
        return stmt;
      },
      async all() {
        if (/PRAGMA table_info/.test(sql)) return { results: columns.map((name) => ({ name })) };
        return { results: [] };
      },
      async run() { return { meta: { changes: 1 } }; },
      async first() { return opts.filled && sql.includes("SELECT value FROM settings") ? {value:"done"} : null; },
    };
    return stmt;
  };
  const db = { prepare: make, batch: async (stmts: unknown[]) => Promise.all(stmts as never) };
  return { env: { DB: db } as unknown as Env, calls };
}

beforeEach(() => {
  resetSearchColumnsCache();
});

describe('шаблон поиска', () => {
  it('регистр сворачивается, подстрока обрамляется процентами', () => {
    expect(likeContains('Варшава')).toBe('%варшава%');
    expect(likeContains('МИНСК')).toBe('%минск%');
    expect(likeContains('  Амстердам ')).toBe('%  амстердам %');
  });

  it('спецсимволы LIKE экранируются — «100%» не превращается в «всё подряд»', () => {
    expect(likeContains('100%')).toBe('%100\\%%');
    expect(likeContains('a_b')).toBe('%a\\_b%');
    expect(likeContains('c\\d')).toBe('%c\\\\d%');
  });

  it('SQL-выражение lower() для кириллицы строится цепочкой REPLACE', () => {
    const expr = sqlLowerCyr('from_city');
    expect(expr).toContain("REPLACE(from_city, 'А', 'а')");
    expect(expr).toContain("'Ё', 'ё'");
    expect(expr).toContain("'Ґ', 'ґ'");
    expect(expr.startsWith('REPLACE(')).toBe(true);
  });
});

describe('запросы к базе', () => {
  it('фильтр по городу — LIKE по *_lc, никакого GLOB', async () => {
    const { env, calls } = fakeDb();
    await listListings(env, { from: 'Амстердам' });
    const query = calls.find((c) => /^SELECT \* FROM listings/.test(c.sql))!;
    // v0.4.55: посадка/высадка — по цепочке маршрута (COALESCE для старых строк)
    expect(query.sql).toContain('COALESCE(from_stops_lc, from_city_lc) LIKE ?');
    expect(query.sql).not.toContain('GLOB');
    expect(query.params).toContain('%амстердам%');
  });

  it('оба города и поиск по тексту', async () => {
    const { env, calls } = fakeDb();
    await listListings(env, { from: 'Варшава', to: 'Минск', q: 'лекарства' });
    const query = calls.find((c) => /^SELECT \* FROM listings/.test(c.sql))!;
    expect(query.sql).toContain('to_city_lc LIKE ?');
    expect(query.sql).toContain('description_lc LIKE ?');
    expect(query.params).toContain('%лекарства%');
  });

  it('счётчики типов используют тот же фильтр', async () => {
    const { env, calls } = fakeDb();
    await getCounts(env, { from: 'Санкт-Петербург' });
    const query = calls.find((c) => /COUNT\(\*\)/.test(c.sql))!;
    expect(query.sql).toContain('COALESCE(from_stops_lc, from_city_lc) LIKE ?');
    expect(query.params).toContain('%санкт-петербург%');
  });

  it('поиск по городу (бот) — LIKE по обеим колонкам', async () => {
    const { env, calls } = fakeDb();
    await searchByCity(env, 'Ивано-Франковск');
    const query = calls.find((c) => /status IN \('published', 'expired'\)/.test(c.sql))!;
    expect(query.sql).toContain('from_city_lc LIKE ?');
    expect(query.sql).toContain('to_city_lc LIKE ?');
    expect(query.params.slice(0, 2)).toEqual(['%ивано-франковск%', '%ивано-франковск%']);
  });

  it('без фильтра городов *_lc не трогаем, recurring проверяем одним PRAGMA', async () => {
    const { env, calls } = fakeDb({
      columns: ['id', 'type', 'from_city', 'to_city', 'description', 'status', 'recurring'],
    });
    await listListings(env, {});
    expect(calls.some((c) => c.sql.includes('ALTER TABLE'))).toBe(false);
    expect(calls.some((c) => /ADD COLUMN \w+_lc/.test(c.sql))).toBe(false);
    expect(calls.filter((c) => /PRAGMA/.test(c.sql)).length).toBe(1);
  });
});

describe('колонки *_lc', () => {
  it('их нет — добавляем, индексируем и заполняем старые строки', async () => {
    const { env, calls } = fakeDb();
    await ensureSearchColumns(env);
    const sqls = calls.map((c) => c.sql);
    expect(sqls.some((s) => s.includes('ALTER TABLE listings ADD COLUMN from_city_lc'))).toBe(true);
    expect(sqls.some((s) => s.includes('ALTER TABLE listings ADD COLUMN to_city_lc'))).toBe(true);
    expect(sqls.some((s) => s.includes('ALTER TABLE listings ADD COLUMN description_lc'))).toBe(true);
    expect(sqls.some((s) => s.includes('CREATE INDEX IF NOT EXISTS idx_listings_from_lc'))).toBe(true);
    const fill = sqls.find((s) => /^UPDATE listings SET/.test(s))!;
    expect(fill).toContain('REPLACE(');
    expect(fill).toContain('WHERE from_city_lc IS NULL');
  });

  it('колонки уже есть — ALTER не повторяем', async () => {
    const { env, calls } = fakeDb({
      columns: ['id', 'from_city', 'to_city', 'description', 'from_city_lc', 'to_city_lc', 'description_lc',
        'stops', 'route_lc', 'from_stops_lc', 'to_stops_lc'],
    });
    await ensureSearchColumns(env);
    expect(calls.some((c) => c.sql.includes('ALTER TABLE'))).toBe(false);
  });

  it('повторный вызов в том же isolate не дёргает базу', async () => {
    const { env, calls } = fakeDb({
      columns: [
        'id', 'type', 'from_city', 'to_city', 'description', 'status', 'recurring',
        'from_city_lc', 'to_city_lc', 'description_lc',
      ],
    });
    await ensureSearchColumns(env);
    await listListings(env, {}); // закрепляет recurring и *_lc
    const first = calls.length;
    await ensureSearchColumns(env);
    await listListings(env, { from: 'Минск' });
    expect(calls.length).toBe(first + 1); // только сам SELECT
  });

  it('сбой базы не оставляет «готовность» навсегда', async () => {
    const { env, calls } = fakeDb();
    const broken = {
      DB: { prepare: () => { throw new Error('D1 down'); } },
    } as unknown as Env;
    await expect(ensureSearchColumns(broken)).rejects.toThrow('D1 down');
    await ensureSearchColumns(env);
    expect(calls.some((c) => /PRAGMA/.test(c.sql))).toBe(true);
  });
});

describe('свежая база: чтение доски гарантирует recurring само', () => {
  // Раньше колонку recurring создавали только пути записи (createListing),
  // а чтение доски ссылается на неё в buildWhere — свежая база без единого
  // объявления отдавала 500 на главной, пока бот что-нибудь не создаст.
  it('listListings без фильтров добавляет recurring до SELECT', async () => {
    const { env, calls } = fakeDb(); // колонок recurring и *_lc нет
    await listListings(env, {});
    const alter = calls.findIndex((c) => c.sql.includes('ADD COLUMN recurring'));
    const select = calls.findIndex((c) => /^SELECT \* FROM listings/.test(c.sql));
    expect(alter).toBeGreaterThanOrEqual(0);
    expect(select).toBeGreaterThan(alter);
  });

  it('бэкфилл recurring идёт после *_lc — он читает description_lc', async () => {
    const { env, calls } = fakeDb();
    await listListings(env, {});
    const lc = calls.findIndex((c) => c.sql.includes('ADD COLUMN description_lc'));
    const backfill = calls.findIndex((c) => /UPDATE listings SET\s+recurring = CASE/.test(c.sql));
    expect(lc).toBeGreaterThanOrEqual(0);
    expect(backfill).toBeGreaterThan(lc);
  });

  it('getCounts (счётчик в шапке) тоже гарантирует recurring', async () => {
    const { env, calls } = fakeDb();
    await getCounts(env, {});
    expect(calls.some((c) => c.sql.includes('ADD COLUMN recurring'))).toBe(true);
  });

  it('searchByCity (поиск бота) тоже гарантирует recurring', async () => {
    const { env, calls } = fakeDb();
    await searchByCity(env, 'Минск');
    expect(calls.some((c) => c.sql.includes('ADD COLUMN recurring'))).toBe(true);
  });
});

describe('происхождение заявки: админ или посторонний человек', () => {
  const mk = (over: Record<string, unknown>) =>
    ({ source: 'site', sourceChatId: null, byAdmin: false, ...over }) as Parameters<typeof isAdminOrigin>[1];
  const env = { ADMIN_IDS: '42, 43' } as unknown as Env;

  it('колонка by_admin говорит «админ»', () => {
    expect(isAdminOrigin(env, mk({ byAdmin: true }))).toBe(true);
    expect(isAdminOrigin(env, mk({}))).toBe(false);
  });

  it('старые строки: личное сообщение боту от админского ID — тоже админ', () => {
    expect(isAdminOrigin(env, mk({ source: 'telegram', sourceChatId: '42' }))).toBe(true);
    expect(isAdminOrigin(env, mk({ source: 'telegram', sourceChatId: '999' }))).toBe(false);
    // заявка с сайта админским ID не помечается — ключ админки шёл бы в by_admin
    expect(isAdminOrigin(env, mk({ source: 'site', sourceChatId: '42' }))).toBe(false);
  });

  it('«от другого человека»: подал сам, но не админ', () => {
    expect(isPersonOrigin(env, mk({ fromPerson: true }))).toBe(true);
    expect(isPersonOrigin(env, mk({ byAdmin: true }))).toBe(false);
    expect(isPersonOrigin(env, mk({}))).toBe(false);
    // старая заявка из лички бота от не-админа — тоже «от другого человека»
    expect(isPersonOrigin(env, mk({ source: 'telegram', sourceChat: 'Личное сообщение боту' }))).toBe(true);
    // из чата парсер взял — человек нам ничего не подавал
    expect(isPersonOrigin(env, mk({ source: 'parser', sourceChat: 'Чат PL-BY' }))).toBe(false);
  });
});

describe('заявки «ищу попутчика» без контакта — скрытые с доски', () => {
  const mk = (over: Record<string, unknown>) => ({
    type: 'request', telegram: null, phone: null, source: 'site', fromPerson: true, ...over,
  });

  it('скрытой становится «ищу передачу» без контакта — только с сайта', () => {
    expect(isHiddenRequestInput(mk({}) as never)).toBe(true);
    // водитель — нет: ему будут писать пассажиры
    expect(isHiddenRequestInput(mk({ type: 'offer' }) as never)).toBe(false);
    // с контактом — обычная модерация
    expect(isHiddenRequestInput(mk({ telegram: '@x' }) as never)).toBe(false);
    // от админа из формы (с ключом) — тоже скрытая: источник всё тот же сайт,
    // «ищу передачу» без контакта не должно висеть на рассмотрении
    expect(isHiddenRequestInput(mk({ fromPerson: false }) as never)).toBe(true);
    // из бота, пересылок и чатов — НЕ скрытая: дойти до автора там нечем,
    // такую просьбу autoStatusFor отклоняет (решение владельца 2026-09-19)
    expect(isHiddenRequestInput(mk({ source: 'telegram' }) as never)).toBe(false);
    expect(isHiddenRequestInput(mk({ source: 'parser' }) as never)).toBe(false);
  });

  it('autoStatusFor: совсем без контакта — отклоняем; «ищу передачу» с сайта публикуем скрытой', () => {
    const none = { telegram: null, phone: null };
    // оффер без контакта ни в полях, ни в описании — отклоняем сразу,
    // в очереди модерации ему не место
    expect(autoStatusFor({ type: 'offer', description: 'везу из Гродно в Белосток' }, none))
      .toEqual({ status: 'rejected', hidden: false });
    // контакт прямо в описании спасает заявку: модератор перенесёт в поле
    expect(autoStatusFor({ type: 'offer', description: 'везу, телефон +375291234567' }, none)).toBeNull();
    expect(autoStatusFor({ type: 'offer', description: 'пишите @driver' }, none)).toBeNull();
    // контакт в поле — обычный путь (модерация, AUTO_APPROVE, автопубликация)
    expect(autoStatusFor({ type: 'offer', description: 'везу' }, { telegram: '@x', phone: null })).toBeNull();
    // «ищу передачу» без контакта С САЙТА — опубликована и скрыта: человек
    // получил ответ «подбираем попутчика», отклонить молча значило бы соврать
    expect(autoStatusFor({ type: 'request', description: 'нужно передать конверт', source: 'site' }, none))
      .toEqual({ status: 'published', hidden: true });
    // та же просьба из бота или из чата — отклонена: написать автору некуда,
    // а подбор такая заявка только засоряет
    expect(autoStatusFor({ type: 'request', description: 'нужно передать конверт', source: 'telegram' }, none))
      .toEqual({ status: 'rejected', hidden: false });
    expect(autoStatusFor({ type: 'request', description: 'нужно передать конверт', source: 'parser' }, none))
      .toEqual({ status: 'rejected', hidden: false });
    // источник не назван — считаем, что это не сайт, и отклоняем
    expect(autoStatusFor({ type: 'request', description: 'нужно передать конверт' }, none))
      .toEqual({ status: 'rejected', hidden: false });
    // ссылка на исходное сообщение в тексте — способ связаться (радар
    // оставляет её в копиях из защищённых чатов): такую не отклоняем
    expect(autoStatusFor({ type: 'request', description: 'нужно передать, t.me/granica_chat/123', source: 'telegram' }, none))
      .toBeNull();
    expect(autoStatusFor({ type: 'request', description: 'нужно передать' }, { telegram: null, phone: '+48 579 264 254' })).toBeNull();
  });

  it('публичная доска и счётчики не показывают скрытые', async () => {
    const board = fakeDb({ columns: ['id', 'type', 'status', 'recurring'] });
    await listListings(board.env, {});
    const query = board.calls.find((c) => /^SELECT \* FROM listings/.test(c.sql))!;
    expect(query.sql).toContain('(hidden IS NULL OR hidden != 1)');
    const counts = fakeDb({ columns: ['id', 'type', 'status', 'recurring'] });
    await getCounts(counts.env, {});
    expect(counts.calls.some((c) => /hidden IS NULL/.test(c.sql))).toBe(true);
  });

  it('поиск по городу и карта сайта тоже без скрытых', async () => {
    const city = fakeDb({ columns: ['id', 'type', 'status', 'recurring'] });
    await searchByCity(city.env, 'Минск');
    expect(city.calls.some((c) => /hidden IS NULL/.test(c.sql))).toBe(true);
    const sitemap = fakeDb({ columns: ['id', 'type', 'status', 'recurring'] });
    await listSitemapItems(sitemap.env, 10);
    expect(sitemap.calls.some((c) => /hidden IS NULL/.test(c.sql))).toBe(true);
    // v0.4.66: в карту сайта — только заявки с доски «прямо сейчас».
    // Просроченные давали тысячи короткоживущих URL: архив → noindex,
    // удаление → 404 (в GSC: 590 noindex, 138 «не найдено»), а кликов
    // из поиска на /item/* не было вовсе (0 за 3 месяца).
    const sm = sitemap.calls.find((c) => /SELECT id, COALESCE\(published_at/.test(c.sql))!;
    expect(sm.sql).toContain("status = 'published'");
    expect(sm.sql).not.toContain('expired');
  });
});

describe('очередь модерации: просроченные заявки', () => {
  it('pending с прошедшей датой выезда удаляется, регулярные — нет', async () => {
    const { env, calls } = fakeDb();
    const n = await pruneStalePending(env);
    expect(n).toBe(1); // fakeDb: run() всегда рапортует об одном изменении
    const del = calls.find((c) => /^DELETE FROM listings/.test(c.sql))!;
    expect(del.sql).toContain("status = 'pending'");
    expect(del.sql).toContain('recurring IS NULL');
    expect(del.sql).toContain("departure_date < date('now', '+3 hours')");
    // DELETE ссылается на recurring — колонку запрос гарантирует сам (PRAGMA раньше)
    expect(calls.findIndex((c) => /PRAGMA/.test(c.sql))).toBeLessThan(calls.indexOf(del));
  });
});

describe('счётчик очереди модерации', () => {
  it('окно кандидатов дедупликации — самые свежие заявки, а не «сначала все опубликованные»', async () => {
    // раньше сортировка «published вперёд» при большом объёме доски вытесняла
    // из лимита свежие pending-копии: повтор не видел предыдущую копию и
    // создавался заново — чат с автоперепостом заводил десяток карточек
    const { env, calls } = fakeDb();
    await findDuplicateCandidates(env, { type: 'offer', fromCity: 'Бяла', toCity: 'Брест', description: 'еду' } as never);
    const q = calls.find((c) => c.sql.includes("status IN ('pending', 'published', 'expired')"));
    expect(q).toBeTruthy();
    expect(q!.sql).toContain('ORDER BY COALESCE(published_at, created_at) DESC');
    expect(q!.sql).not.toContain("(status = 'published') DESC");
  });

  it('countPending — настоящее число очереди (COUNT), без лимита выборки', async () => {
    // раньше число брали из длины загруженного списка — и при 80 ждущих
    // счётчик застревал на лимите выборки (50)
    let asked = '';
    const stmt = {
      bind: (..._params: unknown[]) => stmt,
      first: async () => ({ n: 137 }),
    };
    const db = {
      prepare: (sql: string) => { asked = sql; return stmt; },
    };
    expect(await countPending({ DB: db } as unknown as Env)).toBe(137);
    expect(asked).toContain('COUNT(*)');
    expect(asked).toContain("status = 'pending'");
    expect(asked).not.toContain('LIMIT');
  });
});

describe('очередь модерации: автоочистка явных повторов', () => {
  /** Строка базы под копию объявления «Бяла → Брест» от @TMihalina. */
  function dupRow(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id, type: 'offer', from_city: 'Бяла', to_city: 'Брест', departure_date: null, recurring: null,
      weight_kg: null, price: null,
      description: 'Еду Бяла-Тересполь-Брест, через 1-1,5ч выезд. Возьму попутчиков, без предоплаты.',
      phone: null, telegram: '@TMihalina', status: 'pending', source: 'telegram',
      source_chat: 'Переслано от Татьяна Михайловская', source_chat_id: 'fwd:111', source_message_id: null,
      by_admin: 1, hidden: 0, created_at: '2026-09-29 07:15:00', published_at: null,
      from_city_lc: 'бяла', to_city_lc: 'брест', description_lc: 'еду бяла',
      ...over,
    };
  }

  /** Память вместо D1: очередь и кандидатов возвращаем по SQL-шаблону. */
  function pruneDb(pendingRows: Array<Record<string, unknown>>, candidateRows: Array<Record<string, unknown>>) {
    const updates: Array<{ sql: string; params: unknown[] }> = [];
    const make = (sql: string) => {
      const params: unknown[] = [];
      const stmt = {
        bind(...p: unknown[]) { params.push(...p); return stmt; },
        async all() {
          if (/WHERE status = \? ORDER BY created_at/i.test(sql)) return { results: pendingRows };
          if (/status IN \('pending', 'published', 'expired'\)/i.test(sql)) return { results: candidateRows };
          return { results: [] };
        },
        async run() { updates.push({ sql, params }); return { meta: { changes: 1 } }; },
        async first() { return null; },
      };
      return stmt;
    };
    return { env: { DB: { prepare: make }, ADMIN_IDS: '42' } as unknown as Env, updates };
  }

  it('копии объявления, уже опубликованного на доске, отклоняются все', async () => {
    const pending = [dupRow('p1'), dupRow('p2'), dupRow('p3')];
    const board = [dupRow('board', { status: 'published', published_at: '2026-09-29 07:40:00' })];
    // кандидаты — как вернёт база: доска + сами копии из очереди
    const { env, updates } = pruneDb(pending, [...board, ...pending]);
    expect(await pruneDuplicatePending(env)).toBe(3);
    const rejected = updates.filter((u) => /UPDATE listings SET status/i.test(u.sql));
    expect(rejected).toHaveLength(3);
    expect(rejected.every((u) => u.params.includes('rejected'))).toBe(true);
  });

  it('пачка одинаковых в очереди без доски: остаётся первая, повторные отклоняются', async () => {
    const pending = [
      dupRow('p1', { created_at: '2026-09-29 05:00:00' }),
      dupRow('p2', { created_at: '2026-09-29 06:00:00' }),
      dupRow('p3', { created_at: '2026-09-29 07:00:00' }),
    ];
    const { env, updates } = pruneDb(pending, pending);
    expect(await pruneDuplicatePending(env)).toBe(2);
    // повторы отклоняются с причиной: reject_reason = 'duplicate', id — params[3]
    const rejectedIds = updates
      .filter((u) => /UPDATE listings SET status/i.test(u.sql) && /reject_reason/i.test(u.sql))
      .map((u) => u.params[3]);
    expect(rejectedIds).toContain('p2');
    expect(rejectedIds).toContain('p3');
    expect(rejectedIds).not.toContain('p1');
  });

  it('заявку, поданную самим человеком, автоочистка не трогает', async () => {
    // владелец подал сам, а копию уже принесли из чата — «заменить старую»
    // решает модератор, не автоочистка
    const pending = [dupRow('mine', { by_admin: 2, source: 'site', source_chat: null, source_chat_id: null })];
    const board = [dupRow('board', { status: 'published' })];
    const { env, updates } = pruneDb(pending, [...board, ...pending]);
    expect(await pruneDuplicatePending(env)).toBe(0);
    expect(updates.filter((u) => /UPDATE listings SET status/i.test(u.sql))).toHaveLength(0);
  });
});

describe('закрепления и поиск по контактам (админка)', () => {
  /** Память вместо D1: помним SQL и параметры; PRAGMA говорит, что все колонки есть. */
  function dbFake() {
    const calls: Array<{ sql: string; params: unknown[] }> = [];
    const make = (sql: string) => {
      const call = { sql, params: [] as unknown[] };
      calls.push(call);
      const stmt = {
        bind(...params: unknown[]) { call.params = params; return stmt; },
        async all() {
          if (/PRAGMA table_info/i.test(sql)) {
            return { results: ['id', 'recurring', 'pinned_until', 'reject_reason', 'hidden'].map((name) => ({ name })) };
          }
          return { results: [] };
        },
        async run() { return { meta: { changes: 1 } }; },
        async first() { return null; },
      };
      return stmt;
    };
    return {
      env: { DB: { prepare: make, batch: async (s: unknown[]) => Promise.all(s as never) } } as unknown as Env,
      calls,
    };
  }

  it('закрепление пишет дату +30 дней, снятие — null', async () => {
    const { env, calls } = dbFake();
    const until = await setListingPin(env, 'p1', true);
    const on = calls.find((c) => c.sql.includes('UPDATE listings SET pinned_until'));
    expect(on).toBeTruthy();
    expect(on!.params[0]).toBe(until);
    expect(Date.parse(String(until))).toBeGreaterThan(Date.now() + 29 * 86400e3);

    await setListingPin(env, 'p1', false);
    const off = [...calls].reverse().find((c) => c.sql.includes('UPDATE listings SET pinned_until'));
    expect(off!.params[0]).toBeNull();
  });

  it('доска сортирует закреплённые вверху', async () => {
    const { env, calls } = dbFake();
    await listListings(env, {});
    const select = calls.find((c) => c.sql.startsWith('SELECT * FROM listings'));
    expect(select?.sql).toContain('CASE WHEN pinned_until IS NOT NULL AND pinned_until > datetime');
  });

  it('админская доска ищет по контакту: телефон и @username, включая голые цифры', async () => {
    const { env, calls } = dbFake();
    await listAdminBoard(env, 200, '@Ivan');
    const withQ = calls.find((c) => c.sql.includes('LIKE'));
    expect(withQ?.sql).toContain('LOWER(telegram) LIKE');
    expect(withQ?.params[0]).toBe('%@ivan%');

    await listAdminBoard(env, 200, '48 601 234 567');
    const byDigits = [...calls].reverse().find((c) => c.sql.includes('LIKE'));
    expect(byDigits?.sql).toContain("REPLACE(REPLACE(REPLACE(phone, ' ', ''), '-', ''), '+', '')");
    expect(byDigits!.params).toContain('%48601234567%');
  });

  it('без запроса — никакого LIKE, просто доска', async () => {
    const { env, calls } = dbFake();
    await listAdminBoard(env, 200);
    expect(calls.some((c) => c.sql.includes('LIKE'))).toBe(false);
  });
});

it('после заполнения поисковых полей холодный старт не сканирует listings',async()=>{
  const {env,calls}=fakeDb({filled:true,columns:['from_city_lc','to_city_lc','description_lc','stops','route_lc','from_stops_lc','to_stops_lc']});
  await ensureSearchColumns(env);
  expect(calls.some(c=>c.sql.includes('SELECT value FROM settings'))).toBe(true);
  expect(calls.some(c=>c.sql.includes('UPDATE listings'))).toBe(false);
});
