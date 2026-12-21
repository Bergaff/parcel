/** Точка входа для Cloudflare Worker — переменные окружения и биндинги. */
export interface Env {
  DB: D1Database;
  KV: KVNamespace;
  /** Доступ к статическим файлам из public/ без сетевого запроса (для OG-шрифтов). */
  ASSETS: Fetcher;
  BOT_TOKEN?: string;
  BOT_SECRET?: string;
  ADMIN_IDS?: string;
  AUTO_APPROVE?: string;
  /** "0" — выключить автопубликацию заявок от админских аккаунтов (по умолчанию
   *  она включена: такие заявки публикуются сразу, если разбор не сомневается —
   *  см. src/auto-publish.ts). Применяется без деплоя. */
  AUTO_PUBLISH_ADMIN?: string;
  /** Рекламные слоты по бокам (src/ads.ts). Сниппет сети вставляется в
   *  страницу как есть, поэтому переменную задаёт только владелец: AD_LEFT и
   *  AD_RIGHT — код левого и правого блока, пусто — блока нет вовсе.
   *  AD_ENABLED="0" — снять рекламу без деплоя. ADS_TXT — содержимое
   *  /ads.txt (издательский ID сети). */
  AD_ENABLED?: string;
  AD_LEFT?: string;
  AD_RIGHT?: string;
  ADS_TXT?: string;
  SITE_URL?: string;
  BOT_USERNAME?: string;
  /** Ники аккаунтов-ретрансляторов (радара), через запятую: не считаются авторами заявок. */
  RADAR_USERNAMES?: string;
  ADMIN_API_TOKEN?: string;
  /** "1" — бот отвечает в группах после распознавания объявления (по умолчанию молчит). */
  REPLY_IN_GROUPS?: string;
  /** Ключ DeepSeek API: включает ИИ-оформление «трудных» объявлений (вторая ступень после правил). */
  AI_API_KEY?: string;
  /** Модель DeepSeek (по умолчанию deepseek-chat). */
  AI_MODEL?: string;
  /** Базовый URL API — для локальных тестов. */
  AI_BASE_URL?: string;
  /** Ключ serpapi.com — включает трекер позиций (бесплатный тариф: 100 поисков/мес). */
  SERPAPI_KEY?: string;
  GSC_CLIENT_ID?: string;
  GSC_CLIENT_SECRET?: string;
  GSC_REFRESH_TOKEN?: string;
  GSC_PROPERTY?: string;
  YANDEX_WEBMASTER_TOKEN?: string;
  YANDEX_HOST_ID?: string;
  SEO_CHAT_ID?: string;
  /** Логин и пароль страницы /mediakit (статистика для рекламных бирж). */
  MEDIA_LOGIN?: string;
  MEDIA_PASSWORD?: string;
  /** Контакты для рекламы на странице /mediakit (текст, например «@user в Telegram»). */
  MEDIA_CONTACT?: string;
  /** Ключ IndexNow. Не задавайте руками: воркер создаст его сам и положит в KV. */
  INDEXNOW_KEY?: string;
}

export type ListingType = 'offer' | 'request';
export type ListingStatus = 'pending' | 'published' | 'rejected' | 'expired';
export type ListingSource = 'site' | 'telegram' | 'parser';

export interface ListingInput {
  type: ListingType;
  fromCity: string;
  toCity: string;
  /** Цепочка городов маршрута по порядку, включая конечные (первый = fromCity,
   *  последний = toCity). Два города или пусто — обычный точечный маршрут.
   *  Промежуточные города участвуют в поиске (любая пара по порядку) и
   *  показываются при наведении на «…» между городами. В базе — колонка stops. */
  stops?: string[] | null;
  departureDate?: string | null;
  /** «каждый четверг», «по будням», «ежедневно» — рейс повторяется, а не разовый.
   *  Дата выезда при этом показывает ближайший заезд (cron катит её вперёд). */
  recurring?: string | null;
  weightKg?: number | null;
  price?: string | null;
  description: string;
  phone?: string | null;
  telegram?: string | null;
  status: ListingStatus;
  source: ListingSource;
  sourceChat?: string | null;
  sourceChatId?: string | null;
  sourceMessageId?: number | null;
  /** Публичный username чата-источника: даёт ссылку на сообщение для всех,
   *  а не только для участников (t.me/<username>/…). null — чат приватный. */
  sourceChatUsername?: string | null;
  /** Тема форума (message_thread_id), где лежало сообщение. */
  sourceThreadId?: number | null;
  /** Заявку подал администратор (свой Telegram ID боту или форма с ключом
   *  админки) — а не посторонний человек с сайта. Определяет поведение
   *  дедупликации и метку в очереди модерации. */
  byAdmin?: boolean;
  /** Заявку подал посторонний человек сам: написал боту в личку или отправил
   *  форму на сайте из браузера без ключа админки. Не относится к заявкам,
   *  которые парсер взял из чатов. В базе живёт как by_admin = 2. */
  fromPerson?: boolean;
  /** Скрыта с публичной доски: заявка «ищу попутчика» с сайта без контакта —
   *  публикуется автоматически, но видна только в подборе (и админке).
   *  В базе — колонка hidden. */
  hidden?: boolean;
}

export interface Listing extends ListingInput {
  id: string;
  createdAt: string;
  publishedAt: string | null;
  views: number;
  fromPerson: boolean;
  /** До какой даты заявка закреплена вверху доски (ISO). Закрепляет админ,
   *  живёт месяц, снять можно раньше. В базе — колонка pinned_until. */
  pinnedUntil?: string | null;
}

export interface ListFilters {
  type?: ListingType;
  /** true — архив: заявки с прошедшей датой (статус expired или published с прошлой датой). */
  archive?: boolean;
  from?: string;
  to?: string;
  date?: string;
  q?: string;
  page?: number;
  perPage?: number;
  status?: ListingStatus;
}

export interface ParsedMessage {
  intent: 'offer' | 'request' | null;
  fromCity: string | null;
  toCity: string | null;
  /** Полная цепочка городов маршрута включая конечные («Минск-Брест-Белосток-
   *  Варшава» → все четыре) или null, когда маршрута нет / городов два. */
  stops: string[] | null;
  departureDate: string | null;
  /** Расписание регулярного рейса («каждый четверг») или null у разового. */
  recurring: string | null;
  weightKg: number | null;
  price: string | null;
  telegram: string | null;
  phone: string | null;
  confidence: number;
}
