-- WITHOUT ROWID для таблиц с короткими строками и частой записью (v0.4.92).
--
-- Повод — счёт Cloudflare, строка «D1 - Rows Written»: D1 считает каждую
-- вставленную, изменённую и удалённую строку, и КАЖДЫЙ затронутый индекс
-- добавляет к счёту ещё одну строку («Writing to an indexed column adds an
-- additional written row because D1 writes one row to the table itself and one
-- row to the index»).
--
-- В обычной (rowid) таблице SQLite первичный ключ хранится отдельным индексом
-- (sqlite_autoindex_…), поэтому запись в таблицу с PRIMARY KEY (day, vid) стоит
-- ДВЕ строки: саму строку и строку индекса первичного ключа. WITHOUT ROWID
-- делает первичный ключ самой таблицей — кластеризованной структурой: отдельного
-- индекса нет, и вторая строка исчезает. Вторичные индексы остаются и считаются
-- как раньше.
--
-- SQLite рекомендует WITHOUT ROWID для коротких строк (меньше ~1/20 размера
-- страницы): здесь это пары «сутки + vid», «чат + сообщение», «направление +
-- счётчики», то есть как раз тот случай — выигрыш не только в счёте, но и в
-- месте, и в чтении.
--
-- Чего НЕ коснулись и почему:
--   listings, reports, match_runs, match_pairs, ai_runs, serp_checks,
--     serp_queries — строки широкие (текст заявки, снимки JSON): там WITHOUT
--     ROWID уже не выигрыш, а местами и проигрыш;
--   stat_views, stat_bot_views, forum_stat_events — у них INTEGER PRIMARY KEY,
--     то есть ключ и есть rowid, отдельного индекса у них нет и так;
--   stats_months, stats_daily — колонки доращивает сам воркер через ALTER TABLE
--     (summary, offers, requests), пересборка на базе с другой историей колонок
--     рисковала бы потерять данные, а пишутся они несколько раз в сутки;
--   stat_item_views — ПРОВЕРЕНО ЗАМЕРОМ и оставлена rowid-таблицей:
--     кластеризованный первичный ключ (day, listing_id, vid) уводит планировщик
--     с idx_stat_item_views_day_vid на свой префикс (day=?), и два запроса
--     диагностики когорт в /mediakit замедляются в десять раз — 17 → 173 мс и
--     16 → 135 мс на 300 тыс. строк (EXPLAIN QUERY PLAN: «SEARCH iv USING
--     PRIMARY KEY (day=?)» вместо «SEARCH iv USING INDEX
--     idx_stat_item_views_day_vid (day=? AND vid=?)»). Экономия была бы одна
--     записанная строка на просмотр карточки, около 126 в сутки, — не та цена
--     за медленную страницу. Это ровно тот запрос, который чинила миграция
--     0014_stats_speed.sql.
--
-- Пересборка нужна потому, что SQLite не умеет превращать rowid-таблицу в
-- WITHOUT ROWID через ALTER: создаём новую, переносим строки, убираем старую,
-- переименовываем. Индексы исчезают вместе со старой таблицей, поэтому
-- создаются заново после переименования. До DROP старые данные не трогаются:
-- если перенос не получится, таблица останется прежней. Часть таблиц создаёт не
-- миграция, а воркер (ensureStatTables, ensureForumStatsTable,
-- ensureRouteWatchers, ensureWatchersTable, ensureIndexNowTable), поэтому перед
-- пересборкой они создаются здесь же в прежнем виде — на пустой базе
-- (npm run db:local) миграция не упадёт.
--
-- Одноразовая цена пересборки: каждая перенесённая строка пишется один раз и
-- один раз удаляется вместе со старой таблицей. По данным владельца на
-- 20.12.2026 вся база — 65,1 МБ, то есть речь о десятках тысяч строк: меньше,
-- чем проект писал за сутки до этой правки.

-- ── tg_seen: радар на каждую пересылку делает INSERT (отметка «уже обработано») и UPDATE (id заявки): было 4 записанные строки, станет 2

CREATE TABLE IF NOT EXISTS tg_seen_wr (
  chat_id TEXT NOT NULL,
  message_id INTEGER NOT NULL,
  listing_id TEXT,
  seen_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, message_id)
) WITHOUT ROWID;
INSERT OR IGNORE INTO tg_seen_wr (chat_id, message_id, listing_id, seen_at) SELECT chat_id, message_id, listing_id, seen_at FROM tg_seen;
DROP TABLE tg_seen;
ALTER TABLE tg_seen_wr RENAME TO tg_seen;

-- ── indexnow_queue: адрес вставляют в очередь при каждой публикации и удаляют при сливе: было 4 записанные строки на адрес, станет 2

-- таблицу создаёт воркер, а не миграции: на пустой базе её может не быть
CREATE TABLE IF NOT EXISTS indexnow_queue (
  path TEXT PRIMARY KEY,
  queued_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS indexnow_queue_wr (
  path TEXT PRIMARY KEY,
  queued_at TEXT NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO indexnow_queue_wr (path, queued_at) SELECT path, queued_at FROM indexnow_queue;
DROP TABLE indexnow_queue;
ALTER TABLE indexnow_queue_wr RENAME TO indexnow_queue;

-- ── forum_stats: счётчик направления обновляется на каждую публикацию в форум: было 2 записанные строки, станет 1

-- таблицу создаёт воркер, а не миграции: на пустой базе её может не быть
CREATE TABLE IF NOT EXISTS forum_stats (
  route_key TEXT PRIMARY KEY,
  from_city TEXT NOT NULL,
  to_city TEXT NOT NULL,
  thread INTEGER NOT NULL,
  posts INTEGER NOT NULL DEFAULT 0,
  last_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS forum_stats_wr (
  route_key TEXT PRIMARY KEY,
  from_city TEXT NOT NULL,
  to_city TEXT NOT NULL,
  thread INTEGER NOT NULL,
  posts INTEGER NOT NULL DEFAULT 0,
  last_at TEXT NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO forum_stats_wr (route_key, from_city, to_city, thread, posts, last_at) SELECT route_key, from_city, to_city, thread, posts, last_at FROM forum_stats;
DROP TABLE forum_stats;
ALTER TABLE forum_stats_wr RENAME TO forum_stats;

-- ── stat_actions: действие на карточке стоило 3 записанные строки (таблица, первичный ключ, индекс по виду), станет 2

-- таблицу создаёт воркер, а не миграции: на пустой базе её может не быть
CREATE TABLE IF NOT EXISTS stat_actions (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  listing_id TEXT NOT NULL DEFAULT '',
  vid TEXT NOT NULL,
  bot INTEGER NOT NULL DEFAULT 0,
  own INTEGER NOT NULL DEFAULT 0,
  ts TEXT NOT NULL,
  PRIMARY KEY (day, kind, listing_id, vid)
);
CREATE INDEX IF NOT EXISTS idx_stat_actions_kind ON stat_actions(kind, day);
CREATE TABLE IF NOT EXISTS stat_actions_wr (
  day TEXT NOT NULL,
  kind TEXT NOT NULL,
  listing_id TEXT NOT NULL DEFAULT '',
  vid TEXT NOT NULL,
  bot INTEGER NOT NULL DEFAULT 0,
  own INTEGER NOT NULL DEFAULT 0,
  ts TEXT NOT NULL,
  PRIMARY KEY (day, kind, listing_id, vid)
) WITHOUT ROWID;
INSERT OR IGNORE INTO stat_actions_wr (day, kind, listing_id, vid, bot, own, ts) SELECT day, kind, listing_id, vid, bot, own, ts FROM stat_actions;
DROP TABLE stat_actions;
ALTER TABLE stat_actions_wr RENAME TO stat_actions;
CREATE INDEX IF NOT EXISTS idx_stat_actions_kind ON stat_actions(kind, day);

-- ── stat_js: метка маячка пишется на каждого посетителя в сутки: было 2 записанные строки, станет 1

CREATE TABLE IF NOT EXISTS stat_js_wr (
  day TEXT NOT NULL,
  vid TEXT NOT NULL,
  PRIMARY KEY (day, vid)
) WITHOUT ROWID;
INSERT OR IGNORE INTO stat_js_wr (day, vid) SELECT day, vid FROM stat_js;
DROP TABLE stat_js;
ALTER TABLE stat_js_wr RENAME TO stat_js;

-- ── stat_js_ym: показание прибора Яндекс.Метрики: было 2 записанные строки, станет 1

CREATE TABLE IF NOT EXISTS stat_js_ym_wr (
  day TEXT NOT NULL,
  vid TEXT NOT NULL,
  ok INTEGER NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, vid)
) WITHOUT ROWID;
INSERT OR IGNORE INTO stat_js_ym_wr (day, vid, ok, updated_at) SELECT day, vid, ok, updated_at FROM stat_js_ym;
DROP TABLE stat_js_ym;
ALTER TABLE stat_js_ym_wr RENAME TO stat_js_ym;

-- ── stat_js_flags: оценка браузерного автомата: было 2 записанные строки, станет 1

-- таблицу создаёт воркер, а не миграции: на пустой базе её может не быть
CREATE TABLE IF NOT EXISTS stat_js_flags (
  day TEXT NOT NULL,
  vid TEXT NOT NULL,
  score INTEGER NOT NULL DEFAULT 0,
  flags TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, vid)
);
CREATE TABLE IF NOT EXISTS stat_js_flags_wr (
  day TEXT NOT NULL,
  vid TEXT NOT NULL,
  score INTEGER NOT NULL DEFAULT 0,
  flags TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL,
  PRIMARY KEY (day, vid)
) WITHOUT ROWID;
INSERT OR IGNORE INTO stat_js_flags_wr (day, vid, score, flags, updated_at) SELECT day, vid, score, flags, updated_at FROM stat_js_flags;
DROP TABLE stat_js_flags;
ALTER TABLE stat_js_flags_wr RENAME TO stat_js_flags;

-- ── stat_bot_chats: список чатов бота обновляется на каждое сообщение в личке: было 2 записанные строки, станет 1

CREATE TABLE IF NOT EXISTS stat_bot_chats_wr (
  chat_id TEXT PRIMARY KEY,
  last_seen TEXT NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO stat_bot_chats_wr (chat_id, last_seen) SELECT chat_id, last_seen FROM stat_bot_chats;
DROP TABLE stat_bot_chats;
ALTER TABLE stat_bot_chats_wr RENAME TO stat_bot_chats;

-- ── stat_own: пометка «своих» посетителей — заодно, строки такие же короткие

-- таблицу создаёт воркер, а не миграции: на пустой базе её может не быть
CREATE TABLE IF NOT EXISTS stat_own (
  vid TEXT PRIMARY KEY,
  added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stat_own_wr (
  vid TEXT PRIMARY KEY,
  added_at TEXT NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO stat_own_wr (vid, added_at) SELECT vid, added_at FROM stat_own;
DROP TABLE stat_own;
ALTER TABLE stat_own_wr RENAME TO stat_own;

-- ── settings: настройки сайта — заодно, строки такие же короткие

CREATE TABLE IF NOT EXISTS settings_wr (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
) WITHOUT ROWID;
INSERT OR IGNORE INTO settings_wr (key, value) SELECT key, value FROM settings;
DROP TABLE settings;
ALTER TABLE settings_wr RENAME TO settings;

-- ── route_watchers: подписка на направление: было 2 записанные строки, станет 1

-- таблицу создаёт воркер, а не миграции: на пустой базе её может не быть
CREATE TABLE IF NOT EXISTS route_watchers (
  chat_id TEXT NOT NULL,
  from_lc TEXT NOT NULL,
  to_lc TEXT NOT NULL,
  from_city TEXT NOT NULL,
  to_city TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, from_lc, to_lc)
);
CREATE TABLE IF NOT EXISTS route_watchers_wr (
  chat_id TEXT NOT NULL,
  from_lc TEXT NOT NULL,
  to_lc TEXT NOT NULL,
  from_city TEXT NOT NULL,
  to_city TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (chat_id, from_lc, to_lc)
) WITHOUT ROWID;
INSERT OR IGNORE INTO route_watchers_wr (chat_id, from_lc, to_lc, from_city, to_city, created_at) SELECT chat_id, from_lc, to_lc, from_city, to_city, created_at FROM route_watchers;
DROP TABLE route_watchers;
ALTER TABLE route_watchers_wr RENAME TO route_watchers;

-- ── route_digest_sends: строка еженедельного дайджеста обновляется при доставке: было 2, станет 1

-- таблицу создаёт воркер, а не миграции: на пустой базе её может не быть
CREATE TABLE IF NOT EXISTS route_digest_sends (
  day TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  routes INTEGER NOT NULL DEFAULT 0,
  items INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  ts TEXT NOT NULL,
  PRIMARY KEY (day, chat_id)
);
CREATE TABLE IF NOT EXISTS route_digest_sends_wr (
  day TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  routes INTEGER NOT NULL DEFAULT 0,
  items INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  ts TEXT NOT NULL,
  PRIMARY KEY (day, chat_id)
) WITHOUT ROWID;
INSERT OR IGNORE INTO route_digest_sends_wr (day, chat_id, routes, items, ok, ts) SELECT day, chat_id, routes, items, ok, ts FROM route_digest_sends;
DROP TABLE route_digest_sends;
ALTER TABLE route_digest_sends_wr RENAME TO route_digest_sends;

-- ── listing_watchers: «сообщить о публикации»: было 2 записанные строки, станет 1

-- таблицу создаёт воркер, а не миграции: на пустой базе её может не быть
CREATE TABLE IF NOT EXISTS listing_watchers (
  listing_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (listing_id, chat_id)
);
CREATE TABLE IF NOT EXISTS listing_watchers_wr (
  listing_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (listing_id, chat_id)
) WITHOUT ROWID;
INSERT OR IGNORE INTO listing_watchers_wr (listing_id, chat_id, created_at) SELECT listing_id, chat_id, created_at FROM listing_watchers;
DROP TABLE listing_watchers;
ALTER TABLE listing_watchers_wr RENAME TO listing_watchers;

-- ── chat_links: публичные ссылки на чаты — заодно, строки такие же короткие

CREATE TABLE IF NOT EXISTS chat_links_wr (
  chat_id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now'))
) WITHOUT ROWID;
INSERT OR IGNORE INTO chat_links_wr (chat_id, url, updated_at) SELECT chat_id, url, updated_at FROM chat_links;
DROP TABLE chat_links;
ALTER TABLE chat_links_wr RENAME TO chat_links;

-- ── auto_pub_days: счётчики автопубликации дня обновляются по несколько раз в сутки: было 2 записанные строки, станет 1

CREATE TABLE IF NOT EXISTS auto_pub_days_wr (
  day TEXT PRIMARY KEY,
  admin_arrived INTEGER NOT NULL DEFAULT 0,
  auto_published INTEGER NOT NULL DEFAULT 0,
  held INTEGER NOT NULL DEFAULT 0,
  dup_skipped INTEGER NOT NULL DEFAULT 0,
  rejected_no_contact INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
INSERT OR IGNORE INTO auto_pub_days_wr (day, admin_arrived, auto_published, held, dup_skipped, rejected_no_contact) SELECT day, admin_arrived, auto_published, held, dup_skipped, rejected_no_contact FROM auto_pub_days;
DROP TABLE auto_pub_days;
ALTER TABLE auto_pub_days_wr RENAME TO auto_pub_days;

-- ── auto_pub_reasons: причины задержки заявки: было 2 записанные строки, станет 1

CREATE TABLE IF NOT EXISTS auto_pub_reasons_wr (
  day TEXT NOT NULL,
  code TEXT NOT NULL,
  n INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, code)
) WITHOUT ROWID;
INSERT OR IGNORE INTO auto_pub_reasons_wr (day, code, n) SELECT day, code, n FROM auto_pub_reasons;
DROP TABLE auto_pub_reasons;
ALTER TABLE auto_pub_reasons_wr RENAME TO auto_pub_reasons;
