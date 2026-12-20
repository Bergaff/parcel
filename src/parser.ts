import type { ParsedMessage } from './types';

/**
 * Локальный парсер сообщений из чатов Telegram.
 * Распознаёт: маршрут «Город — Город», дату, вес, цену, контакт
 * и определяет, что это: «водитель везёт» (offer) или «нужно передать» (request).
 *
 * Парсер — эвристический, без внешних сервисов. Работает полностью в Worker'е.
 */

/** Канонические названия городов и распространённые варианты написания. */
const CITY_FORMS: Record<string, string> = {
  // Польша
  'варшава': 'Варшава', 'варшав': 'Варшава',
  'краков': 'Краков', 'краковов': 'Краков',
  'гданськ': 'Гданьск', 'гданск': 'Гданьск', 'гданьск': 'Гданьск', 'данциг': 'Гданьск',
  'вроцлав': 'Вроцлав', 'вроцлавов': 'Вроцлав',
  'познань': 'Познань', 'познани': 'Познань',
  'лодзь': 'Лодзь', 'лодзи': 'Лодзь',
  'катовице': 'Катовице', 'катовицы': 'Катовице', 'катовиц': 'Катовице',
  'люблин': 'Люблин',
  'белосток': 'Белосток', 'билосток': 'Белосток', 'бялысток': 'Белосток',
  'кузница': 'Кузница', 'kuznica': 'Кузница', 'kuźnica': 'Кузница',
  'брузги': 'Брузги', 'bruzgi': 'Брузги', 'августов': 'Августов', 'augustow': 'Августов',
  'щецин': 'Щецин', 'шчецин': 'Щецин',
  'быдгощ': 'Быдгощ', 'быдгощь': 'Быдгощ',
  'торунь': 'Торунь', 'торуні': 'Торунь',
  'ченстохова': 'Ченстохова', 'ченстохово': 'Ченстохова',
  'радом': 'Радом',
  'сосновец': 'Сосновец', 'сосновєц': 'Сосновец',
  'гдыня': 'Гдыня', 'гдиня': 'Гдыня',
  'ольштын': 'Ольштын',
  'жешув': 'Жешув', 'ржешув': 'Жешув',
  'зелена-гура': 'Зелёна-Гура',
  'ополе': 'Ополе',
  'бельско-бяла': 'Бельско-Бяла',
  'кельце': 'Кельце',
  'гливице': 'Гливице', 'гливицы': 'Гливице',
  'забже': 'Забже',
  'бытом': 'Бытом',
  'тыхы': 'Тыхы',
  'плоцк': 'Плоцк',
  'эльблонг': 'Эльблонг',
  'валбжих': 'Валбжих',
  'влоцлавек': 'Влоцлавек',
  'тарнув': 'Тарнув',
  'кошалин': 'Кошалин',
  'калиш': 'Калиш',
  'легинца': 'Легница', 'легница': 'Легница',
  'грудзёндз': 'Грудзёндз', 'грудзендз': 'Грудзёндз',
  'слупск': 'Слупск',
  'хожув': 'Хожув',

  // Украина
  'киев': 'Киев', 'київ': 'Киев',
  'львов': 'Львов', 'льві': 'Львов',
  'харьков': 'Харьков', 'харків': 'Харьков',
  'одесса': 'Одесса', 'одеса': 'Одесса',
  'днепр': 'Днепр', 'дніпро': 'Днепр', 'днепропетровск': 'Днепр',
  'запорожье': 'Запорожье', 'запоріжжя': 'Запорожье',
  'винница': 'Винница', 'вінниця': 'Винница',
  'полтава': 'Полтава',
  'чернигов': 'Чернигов', 'чернігів': 'Чернигов',
  'сумы': 'Сумы',
  'ивано-франковск': 'Ивано-Франковск', 'івано-франківськ': 'Ивано-Франковск',
  'луцк': 'Луцк', 'луцьк': 'Луцк',
  'ровно': 'Ровно', 'рівне': 'Ровно',
  'тернополь': 'Тернополь', 'тернопіль': 'Тернополь',
  'хмельницкий': 'Хмельницкий', 'хмельницький': 'Хмельницкий',
  'черновцы': 'Черновцы', 'чернівці': 'Черновцы',
  'ужгород': 'Ужгород',
  'мукачево': 'Мукачево', 'мукачеве': 'Мукачево',
  'николаев': 'Николаев', 'миколаїв': 'Николаев',
  'херсон': 'Херсон',
  'кривой рог': 'Кривой Рог', 'кривий ріг': 'Кривой Рог',
  'мариуполь': 'Мариуполь', 'маріуполь': 'Мариуполь',

  // Европа и СНГ
  'берлин': 'Берлин', 'берлін': 'Берлин',
  'мюнхен': 'Мюнхен',
  'гамбург': 'Гамбург',
  'франкфурт': 'Франкфурт',
  'ганновер': 'Ганновер',
  'дрезден': 'Дрезден', 'дрездн': 'Дрезден',
  'кёльн': 'Кёльн', 'кельн': 'Кёльн',
  'вена': 'Вена', 'віден': 'Вена',
  'прага': 'Прага',
  'братислава': 'Братислава',
  'будапешт': 'Будапешт',
  'амстердам': 'Амстердам',
  'брюссель': 'Брюссель',
  'париж': 'Париж',
  'лондон': 'Лондон',
  'милан': 'Милан',
  'рим': 'Рим',
  'мадрид': 'Мадрид',
  'барселона': 'Барселона',
  'вильнюс': 'Вильнюс',
  'каунас': 'Каунас',
  'клайпеда': 'Клайпеда', 'клaйпеда': 'Клайпеда',
  'рига': 'Рига',
  'таллин': 'Таллин', 'таллинн': 'Таллин',
  'минск': 'Минск', 'мінск': 'Минск',
  'брест': 'Брест', 'гродно': 'Гродно', 'гомель': 'Гомель',
  // Бяла-Подляска на линии Варшава — Брест: в чатах пишут и «Бяла», и «Белая»,
  // и латиницей. Один город — одно написание, иначе поиск и дедупликация
  // считают их разными маршрутами.
  'бяла': 'Бяла', 'бялой': 'Бяла', 'бялу': 'Бяла', 'бяла-подляска': 'Бяла',
  'белая': 'Бяла', 'белой': 'Бяла', 'белу': 'Бяла',
  'biala': 'Бяла', 'biała': 'Бяла', 'biala podlaska': 'Бяла', 'biała podlaska': 'Бяла',
  'тересполь': 'Тересполь', 'тересполя': 'Тересполь', 'тересполе': 'Тересполь', 'terespol': 'Тересполь',
  'седлеце': 'Седлеце', 'седльце': 'Седлеце', 'siedlce': 'Седлеце',
  'витебск': 'Витебск', 'могилев': 'Могилёв', 'могилёв': 'Могилёв',
  'бобруйск': 'Бобруйск', 'барановичи': 'Барановичи', 'пинск': 'Пинск',
  'житомир': 'Житомир', 'черкассы': 'Черкассы',
  'калининград': 'Калининград', 'кенигсберг': 'Калининград',
  'москва': 'Москва',
  // У Москвы и других городов на «-а» окончание меняет последнюю букву
  // (Москв-ы, Москв-у), а не добавляет её — парсер это не ловил, и
  // «из Москвы в Краков» оставалось без маршрута. Плюс частое «мск».
  'москвы': 'Москва', 'москву': 'Москва', 'москве': 'Москва', 'мск': 'Москва',
  'риги': 'Рига', 'ригу': 'Рига', 'риге': 'Рига',
  'праги': 'Прага', 'прагу': 'Прага', 'праге': 'Прага',
  'вены': 'Вена', 'вену': 'Вена', 'вене': 'Вена',
  'одессы': 'Одесса', 'одессу': 'Одесса', 'одессе': 'Одесса',
  'санкт-петербург': 'Санкт-Петербург', 'питер': 'Санкт-Петербург', 'спб': 'Санкт-Петербург',
  'петербург': 'Санкт-Петербург',

  // Часто встречающиеся неправильные/краткие формы
  'варашава': 'Варшава',
  'краковое': 'Краков',
  'вроцлавь': 'Вроцлав',
  // частые латинские опечатки/транслитерации
  'warsawa': 'Варшава', 'warshawa': 'Варшава', 'warshava': 'Варшава',
  'krakov': 'Краков', 'krakiv': 'Краков',
  'lwow': 'Львов', 'lwów': 'Львов',

  // Кириллицей на местных языках: так пишут украинцы и белорусы (а Google
  // показывает нам их запросы — «попутчики киев», «попутники львів мостиска»,
  // «попутка юа»). Каноническое имя на сайте — русское, поэтому приводим сюда.
  // Украина
  'києв': 'Киев', 'львів': 'Львов',
  'мостиська': 'Мостиска', 'рогатин': 'Рогатин', 'стрий': 'Стрый',
  'пісочна': 'Песочная',
  // Беларусь
  'менск': 'Минск', 'гродна': 'Гродно', 'брэст': 'Брест',
  'віцебск': 'Витебск', 'магілеў': 'Могилёв', 'баранавічы': 'Барановичи',
  'бабруйск': 'Бобруйск',

  // Латиницей — в чатах релокантов часто пишут локальными именами
  // Польша
  'warszawa': 'Варшава', 'warsaw': 'Варшава',
  'krakow': 'Краков', 'kraków': 'Краков',
  'wroclaw': 'Вроцлав', 'wrocław': 'Вроцлав',
  'gdansk': 'Гданьск', 'gdańsk': 'Гданьск',
  'poznan': 'Познань', 'poznań': 'Познань',
  'lodz': 'Лодзь', 'łódź': 'Лодзь',
  'katowice': 'Катовице', 'lublin': 'Люблин',
  'bialystok': 'Белосток', 'szczecin': 'Щецин',
  'bydgoszcz': 'Быдгощ', 'torun': 'Торунь', 'toruń': 'Торунь',
  'olsztyn': 'Ольштын', 'rzeszow': 'Жешув',
  'czestochowa': 'Ченстохова', 'gdynia': 'Гдыня',
  'sosnowiec': 'Сосновец', 'gliwice': 'Гливице',
  // Украина
  'kyiv': 'Киев', 'kiev': 'Киев',
  'lviv': 'Львов', 'lvov': 'Львов',
  'kharkiv': 'Харьков', 'kharkov': 'Харьков',
  'odessa': 'Одесса', 'odesa': 'Одесса',
  'dnipro': 'Днепр', 'zaporizhzhia': 'Запорожье',
  'zhytomyr': 'Житомир', 'vinnytsia': 'Винница',
  'ivano-frankivsk': 'Ивано-Франковск', 'ternopil': 'Тернополь',
  'chernivtsi': 'Черновцы', 'uzhhorod': 'Ужгород', 'uzhorod': 'Ужгород',
  'rivne': 'Ровно', 'lutsk': 'Луцк',
  'khmelnytskyi': 'Хмельницкий', 'mykolaiv': 'Николаев',
  'kherson': 'Херсон', 'poltava': 'Полтава',
  'cherkasy': 'Черкассы', 'chernihiv': 'Чернигов', 'sumy': 'Сумы',
  'mukachevo': 'Мукачево',
  // Европа
  'berlin': 'Берлин', 'munich': 'Мюнхен', 'munchen': 'Мюнхен',
  'hamburg': 'Гамбург', 'frankfurt': 'Франкфурт',
  'hannover': 'Ганновер', 'dresden': 'Дрезден',
  'koln': 'Кёльн', 'köln': 'Кёльн', 'bremen': 'Бремен',
  'stuttgart': 'Штутгарт', 'dusseldorf': 'Дюссельдорф',
  'dortmund': 'Дортмунд', 'leipzig': 'Лейпциг',
  'wien': 'Вена', 'prague': 'Прага', 'praha': 'Прага', 'brno': 'Брно',
  'bratislava': 'Братислава', 'budapest': 'Будапешт',
  'vilnius': 'Вильнюс', 'kaunas': 'Каунас', 'klaipeda': 'Клайпеда',
  'riga': 'Рига', 'tallinn': 'Таллин',
  'amsterdam': 'Амстердам', 'brussels': 'Брюссель',
  'paris': 'Париж', 'london': 'Лондон',
  'milan': 'Милан', 'milano': 'Милан', 'rome': 'Рим', 'roma': 'Рим',
  'madrid': 'Мадрид', 'barcelona': 'Барселона',
};

const CITY_KEYS = Object.keys(CITY_FORMS).sort((a, b) => b.length - a.length);

/**
 * Признаки намерения — двумя уровнями.
 *
 * Сильные (вес 2) говорят, КТО действует: автор едет и берёт посылку
 * («возьму», «везу», «есть место») либо автор ищет, кто передаст
 * («нужно передать», «кто-то занимается», «подскажите»).
 *
 * Слабые (вес 1) — просто тема перевозки: «перевоз», «доставка», «груз», «рейс»,
 * «попутка». Они встречаются и у водителей, и в просьбах, поэтому решение
 * по ним одним не принимается. Раньше «перевоз» перевешивал и просьба
 * «кто-то занимается перевозом посылок до 20 кг? варшава-брест?» получала
 * штамп «водитель везёт» — теперь такие сообщения уходят в «нужно передать».
 */
const OFFER_STRONG = [
  /возьму/i, /могу взять/i, /взять посылк/i, /могу передать/i, /могу забрать/i,
  /везу/i, /везём/i, /везем/i, /перевезу/i, /доставлю/i, /заберу/i, /отвезу/i, /повезу/i, /отвожу/i,
  /попутчик/i, /есть\s+мест\w*/i, /место есть/i, /мест\w*\s+свободн/i, /свободн\w* мест\w*/i,
  /погрузк/i, /загруж\w+\s*(?:сам|машину)/i, /выезжаю/i, /отправляю(?:сь|ю)\s+рейс/i,
  /еду/i, /поеду/i, /беру/i,
];

const OFFER_WEAK = [
  /везёт/i, /везет/i, /отвез/i, /попутк/i, /попутно/i, /доставк/i,
  /перевозк/i, /перевоз/i, /перевезти/i, /груз/i, /рейс/i, /маршрут/i,
  /бронь/i, /бронир/i, /выезд\w*/i, /заряд/i, /отвоз/i,
];

const REQUEST_STRONG = [
  /нужно передать/i, /надо передать/i, /нужн\w* (?:передать|отправить|забрать)/i,
  /необходим\w*\s*(?:передать|отправить|забрать)/i, /осталось передать/i,
  /ищу/i, /ищ[уе] (?:водителя|курьера|попутку)/i, /нужн\w* (?:водитель|курьер)/i,
  /кто[\s-]*(?:то|нибудь|либо)/i, /есть\s+кто/i, /может\s+кто/i, /кто-нибудь/i,
  /кто\s+(?:может|сможет|возьм[её]т|перевез[её]т|привез[её]т|едет|поедет|летит|вез[её]т|возит|занимает|помож[её]т|помогает|переда[её]т|отвез|подвез|довез|забер|доставит|отправит|приедет)/i,
  /(?:занимает|возит|возмёт|берет|берёт|доставляет|помогает)\s+(?:ли\s+)?кто/i,
  // «занимаетесь доставкой?» — вопрос чату (1-е лицо «занимаюсь перевозкой» — водитель)
  /занимает(?:есь|ся)\s+(?:ли\s+)?(?:перевоз\w*|доставк\w*|посылк\w*|передач\w*|груз\w*)/i,
  /(?:кто|куда|где)\s+(?:обратиться|писать|кидать)/i,
  /помогите/i, /помощь с передачей/i, /подскаж/i, /не\s+подскаж/i, /посоветуй/i,
  /передайте/i, /прошу/i, /хочу (?:передать|отправить|переслать)/i,
  /нужно (?:доставить|отправить|переслать)/i, /надо (?:доставить|отправить|переслать)/i,
];

const REQUEST_WEAK = [
  /передать посылк/i, /посылк\w* (?:передать|доставить)/i, /привезти/i,
  /подвезти/i, /переслать/i, /помож[её]т/i, /кто передаёт/i, /кто передает/i,
  /перевоз\w*\s+посылок/i, /доставк\w*\s+посылок/i,
];

/** Вес признака: сильный — 2, слабый (тематический) — 1. */
const STRONG_WEIGHT = 2;
const WEAK_WEIGHT = 1;

function scoreHints(text: string, strong: RegExp[], weak: RegExp[]): number {
  let score = 0;
  for (const re of strong) if (re.test(text)) score += STRONG_WEIGHT;
  for (const re of weak) if (re.test(text)) score += WEAK_WEIGHT;
  return score;
}

const WEEKDAYS: Record<string, number> = {
  'понедельник': 1, 'вторник': 2, 'среда': 3, 'среду': 3, 'четверг': 4,
  'пятница': 5, 'пятницу': 5, 'суббота': 6, 'субботу': 6, 'воскресенье': 0, 'воскресенья': 0,
};

/* ------------------------------------------------------------------ */
/* Регулярные рейсы: «каждый четверг», «по вторникам», «ежедневно»     */
/* ------------------------------------------------------------------ */

/** Канонические подписи дней: что показывать в карточке и на доске.
 *  Сокращения (пн, вт, чт…) — с явными границами: \b в JS не работает
 *  с кириллицей (см. WEEKDAYS выше). Текст приходит уже в нижнем регистре, ё→е. */
const WEEKDAY_LABELS: Array<[RegExp, string, number]> = [
  [/понедельни|(?:^|[^а-я\d])пн(?![а-я\d])/, 'понедельникам', 1],
  [/вторник|вторникам|(?:^|[^а-я\d])вт(?![а-я\d])/, 'вторникам', 2],
  [/сред[ауы]|средам|(?:^|[^а-я\d])ср(?![а-я\d])/, 'средам', 3],
  [/четверг|четвергам|(?:^|[^а-я\d])чт(?![а-я\d])/, 'четвергам', 4],
  [/пятниц|пятницам|(?:^|[^а-я\d])пт(?![а-я\d])/, 'пятницам', 5],
  [/суббот|субботам|(?:^|[^а-я\d])сб(?![а-я\d])/, 'субботам', 6],
  [/воскресень|(?:^|[^а-я\d])вс(?![а-я\d])/, 'воскресеньям', 0],
];

/** «каждый четверг» / «каждую пятницу» — согласуем «каждый» с днём. */
const WEEKDAY_EVERY: string[] = [
  'каждое воскресенье', 'каждый понедельник', 'каждый вторник',
  'каждую среду', 'каждый четверг', 'каждую пятницу', 'каждую субботу',
];

/**
 * Расписание регулярного рейса из текста сообщения: «каждый четверг»,
 * «по вторникам и пятницам», «ежедневно», «по будням», «раз в неделю».
 * Разовый рейс — null. Возвращает короткую каноническую подпись,
 * которую видно и в карточке Telegram, и на доске: сразу ясно,
 * что заявка не «на один раз», а возит постоянно.
 */
export function parseRecurring(text: string): string | null {
  const lower = text.toLowerCase().replace(/ё/g, 'е');
  // Пускаем дальше только тексты про повторяемость: «кажд…», «ежедн…»,
  // «по будням», «раз в неделю», «по пн/вт/чт…», «пн-пт», «сб-вс».
  // Остальное — разовый рейс.
  if (!/(кажд|ежедн|еженедел|по будням|раз в недел|по\s+(пн|вт|ср|чт|пт|сб|вс|понедел|вторник|сред|четверг|пятниц|суббот|воскрес)|(?:^|\s)(пн|вт|ср|чт|пт|сб|вс)\s*[-–—])/.test(lower)) {
    return null;
  }

  // Порядок важен: «пн-пт» — это будни, а не «понедельник и пятница»
  if (/ежедн|кажд[а-я]*\s*день(?![а-я])/.test(lower)) return 'ежедневно';
  if (/по будням|пн\s*[-–—]\s*пт/.test(lower)) return 'по будням';

  // «каждый четверг», «каждую пятницу», «по вторникам», «вт и чт», «сб-вс»
  const days: number[] = [];
  for (const [re, , weekday] of WEEKDAY_LABELS) {
    if (re.test(lower)) days.push(weekday);
  }
  if (days.length > 0) {
    days.sort((a, b) => a - b);
    if (days.length === 1) return WEEKDAY_EVERY[days[0]!]!;
    const labels = days.map((d) => WEEKDAY_LABELS.find(([, , w]) => w === d)![1]!);
    return `по ${labels.slice(0, -1).join(', ')} и ${labels[labels.length - 1]}`;
  }

  if (/кажд[а-я]*\s*недел|раз в недел|еженедел/.test(lower)) return 'раз в неделю';
  return null;
}

function utcIso(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

/**
 * Ближайшая будущая дата регулярного рейса: cron каждый день катит
 * departure_date вперёд, чтобы водитель «каждый четверг» не падал
 * в архив в пятницу утром. after — дата, СТРОГО после которой ищем.
 */
export function nextRecurringDate(recurring: string, after: string): string | null {
  const m = /^(20\d\d)-(\d\d)-(\d\d)$/.exec(after);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return null;
  const label = recurring.toLowerCase().replace(/ё/g, 'е');

  if (label === 'ежедневно') {
    d.setUTCDate(d.getUTCDate() + 1);
    return utcIso(d);
  }
  if (label === 'по будням') {
    for (let i = 1; i <= 7; i++) {
      const day = new Date(d);
      day.setUTCDate(day.getUTCDate() + i);
      const wd = day.getUTCDay();
      if (wd >= 1 && wd <= 5) return utcIso(day);
    }
    return null;
  }

  // Конкретные дни: «каждый четверг», «по вторникам и пятницам»
  const days: number[] = [];
  for (const [re, , weekday] of WEEKDAY_LABELS) {
    if (re.test(label)) days.push(weekday);
  }
  if (days.length > 0) {
    for (let i = 1; i <= 7; i++) {
      const day = new Date(d);
      day.setUTCDate(day.getUTCDate() + i);
      if (days.includes(day.getUTCDay())) return utcIso(day);
    }
    return null;
  }

  // «раз в неделю» и нераспознанное расписание — катим на неделю вперёд:
  // лучше живая регулярная заявка, чем упавшая в архив раньше времени
  d.setUTCDate(d.getUTCDate() + 7);
  return utcIso(d);
}

/** Названия месяцев (рус./укр.) по префиксу: «15 сентября», «5 жовтня». */
const MONTHS: Array<[string, number]> = [
  ['январ', 1], ['феврал', 2], ['март', 3], ['апрел', 4], ['ма[йея]', 5],
  ['июн', 6], ['июл', 7], ['август', 8], ['сентябр', 9], ['октябр', 10],
  ['ноябр', 11], ['декабр', 12],
  ['січен', 1], ['лют', 2], ['березн', 3], ['квітн', 4], ['травн', 5],
  ['черв', 6], ['лип', 7], ['серп', 8], ['вересн', 9], ['жовтн', 10],
  ['листопад', 11], ['грудн', 12],
];

function normalize(s: string): string {
  return s.toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9\- ]/gi, ' ').replace(/\s+/g, ' ').trim();
}

/** Ищет упоминания всех известных городов, возвращает позиции. */
const CYRILLIC = 'а-яёa-z';

/**
 * Ищет города с учётом русских окончаний («в Варшаве», «до Кракова»).
 * После ключа допускается ровно одна буква-окончание.
 */
/** Найти в тексте знакомые города (в любом падеже), по порядку появления.
 *  Наружу нужна, например, команде /подбор: «Варшава Минск» → два города. */
export function findCities(text: string): Array<{ city: string; index: number; end: number }> {
  const found: Array<{ city: string; index: number; end: number }> = [];
  const lower = text.toLowerCase().replace(/ё/g, 'е');
  for (const key of CITY_KEYS) {
    const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![${CYRILLIC}0-9])${escaped}[${CYRILLIC}]?(?![${CYRILLIC}0-9])`, 'g');
    let m: RegExpExecArray | null;
    while ((m = re.exec(lower)) !== null) {
      // end — конец найденного слова вместе с окончанием («Бреста», «Варшавы»):
      // тогда между городами остаётся только разделитель («из Бреста в Варшаву»)
      found.push({ city: CITY_FORMS[key]!, index: m.index, end: m.index + m[0].length });
    }
  }
  return found.sort((a, b) => a.index - b.index);
}

const SEPARATORS = /^(?:\s*(?:->|=>|>>|→|⇒|↔\uFE0F?|—|–|−|-|,|;|до|в|на|из|с|от|через)\s*(?:[а-яёa-z]{0,12}\s*)?)$/;

/**
 * Каноническое имя города по любому написанию:
 * «warsawa», «Warsaw», «Варшаве» → «Варшава».
 * Используется в мастере /post и в форме сайта, чтобы одинаковые города
 * в базе всегда были записаны одинаково (и поиск их находил).
 * Неизвестный город возвращается очищенным, как ввели.
 */
export function normalizeCity(raw: string): string {
  const clean = raw
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\- ]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return raw.trim();

  const direct = CITY_FORMS[clean];
  if (direct) return direct;

  // «варшаве», «до кракова»: findCities допускает одну букву-окончание
  const found = findCities(clean);
  if (found.length > 0) return found[0]!.city;

  // Неизвестный город: вернём с заглавной буквы, в разумных пределах
  const capped = clean
    .split(' ')
    .map((w) => (w.length > 0 ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(' ');
  return capped.slice(0, 60);
}

type CityHit = { city: string; index: number; end: number };

/** Соседние ли города в цепочке: между ними только разделитель. */
function chained(text: string, a: CityHit, b: CityHit): boolean {
  if (b.index < a.end) return false; // наложение форм одного и того же слова
  const between = text.slice(a.end, b.index).replace(/\uFE0F/g, '');
  if (between.length > 40) return false;
  const clean = between.trim();
  return clean === '' || SEPARATORS.test(clean);
}

/**
 * Извлекает маршрут из текста. Водители пишут цепочками:
 * «Белосток-Кузница-Гродно», «Катовице, Варшава, Брест, Минск»,
 * «Минск Брузги Варшава». Маршрут — от первого города к последнему:
 * Кузница, Брест и Брузги по пути, но едет человек из Белостока в Гродно.
 * Раньше брали первую подходящую пару, и «Белосток-Кузница-Гродно»
 * превращался в «Белосток → Кузница».
 *
 * Вся цепочка возвращается в stops (v0.4.55): промежуточные города больше
 * не теряются — заявка «Минск-Брест-Белосток-Варшава» находится в поиске
 * по любой паре городов по порядку (Минск→Брест, Брест→Варшава, …) и
 * показывается как «Минск … Варшава» с городами при наведении.
 */
function extractRoute(text: string): { from: string; to: string; stops: string[] } | null {
  // Один и тот же город ловится дважды (ключи «варшава» и «варшав»+окончание
  // совпадают в одной точке) — оставляем первое совпадение, иначе дубль рвёт цепочку
  const cities: CityHit[] = [];
  for (const c of findCities(text)) {
    const last = cities[cities.length - 1];
    if (last && c.index < last.end) continue;
    cities.push(c);
  }
  // Самая длинная цепочка подряд идущих разделённых городов
  let best: CityHit[] = [];
  let run: CityHit[] = [];
  for (const cur of cities) {
    if (run.length === 0 || chained(text, run[run.length - 1]!, cur)) {
      run.push(cur);
    } else {
      if (run.length > best.length) best = run;
      run = [cur];
    }
  }
  if (run.length > best.length) best = run;

  if (best.length >= 2) {
    const from = best[0]!;
    const to = best[best.length - 1]!;
    // Кольцо «Минск - Варшава - Минск»: конец тот же город — берём первую
    // пару, направление всё равно уточнят в переписке
    if (from.city === to.city) return { from: from.city, to: best[1]!.city, stops: [from.city, best[1]!.city] };
    // цепочка без идущих подряд дублей («Минск-Минск-Варшава» — опечатки)
    const stops: string[] = [];
    for (const c of best) if (stops[stops.length - 1] !== c.city) stops.push(c.city);
    return { from: stops[0]!, to: stops[stops.length - 1]!, stops };
  }
  return null;
}

/** Преобразует «завтра», день недели или «15.09» в YYYY-MM-DD. */
function hasWord(text: string, word: string): boolean {
  return new RegExp(`(^|[^${CYRILLIC}0-9])${word}([^${CYRILLIC}0-9]|$)`).test(text);
}

/**
 * «Актуально до 30 октября», «не позднее 5.11» — это срок годности заявки,
 * а не дата выезда. Смотрим, что написано перед найденной датой: если там
 * «до», дату не берём (иначе «нужно привезти до 30 октября» превращалось в
 * выезд 30 октября).
 */
function isDeadlineContext(lower: string, index: number): boolean {
  const before = lower.slice(Math.max(0, index - 20), index);
  return /(?:до|не\s+позднее|не\s+позже|позднее|позже|крайний\s+срок)\s*$/.test(before);
}

/** «аптека около 300 г по 1.4$ за штуку»: после цифр идёт валюта — это цена,
 *  а не 1 апреля. */
function isPriceContext(lower: string, index: number, length: number): boolean {
  const after = lower.slice(index + length, index + length + 8);
  return /^\s*(?:\$|€|₽|zł|зл|руб|долл|eur|usd|pln|byn|грн|евро)/.test(after);
}

/** Дата без года, уехавшая дальше 120 дней, — почти всегда не дата выезда, а
 *  приклеившиеся цифры: «по 1.4$» → 1 апреля, а поскольку в этом году 1 апреля
 *  уже прошло, старое правило «переносим на следующий год» давало +163 дня. */
const MAX_FAR_DAYS = 120;

function tooFar(candidate: Date, now: Date): boolean {
  return candidate.getTime() - startOfDay(now).getTime() > MAX_FAR_DAYS * 86_400_000;
}

/** «255/40r21», «Brzeska 1.4»: цифры, приклеенные к буквам или другим цифрам,
 *  датой не являются — иначе размер шины становился поездкой 55 апреля. */
function isGluedToWord(lower: string, index: number, length: number): boolean {
  const before = index > 0 ? lower[index - 1]! : ' ';
  const after = lower[index + length] ?? ' ';
  return /[\dа-яёa-z]/.test(before) || /[\dа-яёa-z]/.test(after);
}

export function parseDate(text: string, now: Date = new Date()): string | null {
  const lower = text.toLowerCase().replace(/ё/g, 'е');
  if (hasWord(lower, 'послезавтра') || hasWord(lower, 'післязавтра')) return toIso(addDays(now, 2));
  if (hasWord(lower, 'завтра')) return toIso(addDays(now, 1));
  if (hasWord(lower, 'сегодня') || hasWord(lower, 'сьогодні')) return toIso(now);

  /* «Через 1час еду Каунас-Вильнюс», «в течении 1-2 часов еду Варшава-Брест»,
     «через 3 дня», «через неделю» — срок относительный, но однозначный:
     считаем от сегодняшнего дня. «В ближайшие дни» сюда сознательно не
     попадает: угадывать дату нельзя, лучше честно оставить заявку без неё. */
  // «через час», «через полчаса» — выезжает сегодня
  if (/через\s+(час|полчаса|минут)/.test(lower)) return toIso(now);
  // словесные сроки без числа: «через неделю», «через пару дней», «через месяц»
  if (/через\s+пару\s+дн/.test(lower)) return toIso(addDays(now, 2));
  if (/через\s+(две|2)\s+недел/.test(lower)) return toIso(addDays(now, 14));
  if (/через\s+недел/.test(lower)) return toIso(addDays(now, 7));
  if (/через\s+месяц/.test(lower)) return toIso(addDays(now, 30));
  const rel = lower.match(
    /(?:через|в\s*течени[еи]\w*|на\s*протяжении)\s*(\d{1,3})(?:\s*[-–—]\s*\d{1,3})?\s*(час\w*|мин\w*|дн\w*|недел\w*|сут\w*)/,
  );
  if (rel) {
    const n = parseInt(rel[1]!, 10);
    const unit = rel[2]!;
    if (unit.startsWith('недел')) return toIso(addDays(now, n * 7));
    if (unit.startsWith('дн') || unit.startsWith('сут')) return toIso(addDays(now, n));
    return toIso(now); // часы и минуты — сегодня
  }
  // «на выходных», «в выходные» — ближайшая суббота (если сегодня не суббота)
  if (/(?:на|в)\s*выходны[ех]|на\s*этих\s*выходных/.test(lower)) {
    const d = new Date(now);
    d.setDate(d.getDate() + (((6 - d.getDay()) + 7) % 7 || 7));
    return toIso(d);
  }

  for (const [name, weekday] of Object.entries(WEEKDAYS)) {
    // \b в JS не работает с кириллицей — используем явные границы
    const re = new RegExp(`(^|[^${CYRILLIC}0-9])${name}([^${CYRILLIC}0-9]|$)`);
    if (re.test(lower)) {
      const d = new Date(now);
      const diff = (weekday! - d.getDay() + 7) % 7 || 7; // следующий такой день
      d.setDate(d.getDate() + diff);
      return toIso(d);
    }
  }

  const m = lower.match(/(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?/);
  const at = m?.index ?? 0;
  if (m && !isGluedToWord(lower, at, m[0].length) && !isDeadlineContext(lower, at)
    && !isPriceContext(lower, at, m[0].length)) {
    const day = parseInt(m[1]!, 10);
    const month = parseInt(m[2]!, 10);
    if (day >= 1 && day <= 31 && month >= 1 && month <= 12) {
      let year = m[3] ? parseInt(m[3]!, 10) : now.getFullYear();
      if (year < 100) year += 2000;
      const candidate = new Date(year, month - 1, day);
      if (candidate.getDate() === day && candidate.getMonth() === month - 1) {
        // Если дата без года уже прошла — предполагаем следующий год (актуально для анонсов).
        if (!m[3] && candidate < startOfDay(now)) candidate.setFullYear(candidate.getFullYear() + 1);
        // но уехавшую слишком далеко дату без года не отдаём: скорее всего это
        // не дата, а цена, размер или номер («по 1.4$», «255/40r21»)
        if (!m[3] && tooFar(candidate, now)) return null;
        return toIso(candidate);
      }
    }
  }

  // «15 сентября», «5 жовтня» — число + название месяца
  for (const [prefix, month] of MONTHS) {
    // порядковое окончание между числом и месяцем: «21-го октября», «3-е ноября»
    const re = new RegExp(`(\\d{1,2})(?:\\s*-?\\s*(?:го|е|ое|ый|й|ая|числа))?[^\\dа-яё]{0,3}${prefix}`);
    const mm = lower.match(re);
    if (mm && !isDeadlineContext(lower, mm.index ?? 0)) {
      const day = parseInt(mm[1]!, 10);
      if (day >= 1 && day <= 31) {
        const candidate = new Date(now.getFullYear(), month - 1, day);
        if (candidate.getDate() === day) {
          if (candidate < startOfDay(now)) candidate.setFullYear(candidate.getFullYear() + 1);
          if (tooFar(candidate, now)) continue; // «15 мая» в декабре — не дата выезда
          return toIso(candidate);
        }
      }
    }
  }
  return null;
}

function addDays(d: Date, days: number): Date {
  const r = new Date(d);
  r.setDate(r.getDate() + days);
  return r;
}
function startOfDay(d: Date): Date {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
function toIso(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function extractWeight(text: string): number | null {
  const m = text.match(/(?:до\s*)?(\d{1,3}(?:[.,]\d{1,2})?)\s*(?:кг|kg|кило|килограмм)/i);
  if (!m) return null;
  const value = parseFloat(m[1]!.replace(',', '.'));
  if (!Number.isFinite(value) || value <= 0 || value > 1000) return null;
  return Math.round(value * 100) / 100;
}

function extractPrice(text: string): string | null {
  const m = text.match(/(\d{1,3}(?:\s?\d{3})*(?:[.,]\d{1,2})?)\s*(зл|злот|zl|zł|pln|евро|eur|€|\$|грн|грив|uah|руб|₽|р\.)/i);
  if (!m) return null;
  const number = m[1]!.trim();
  const currency = m[2]!.trim().toUpperCase();
  const label =
    currency === 'ЗЛ' || currency === 'ZŁ' || currency === 'ZL' || currency === 'PLN' ? 'zł'
    : currency === 'ЕВРО' || currency === 'EUR' || currency === '€' ? '€'
    : currency === '$' ? '$'
    : currency === 'ГРН' || currency === 'ГРИВ' || currency === 'UAH' ? 'грн'
    : currency === 'РУБ' || currency === 'RUB' || currency === '₽' || currency === 'Р.' ? '₽'
    : '';
  return `${number} ${label}`.trim();
}

function extractPhone(text: string): string | null {
  const m = text.match(/\+?[\d][\d\s\-()]{8,17}[\d]/);
  if (!m) return null;
  const digits = m[0].replace(/[^\d+]/g, '');
  if (digits.replace(/\D/g, '').length < 9 || digits.replace(/\D/g, '').length > 16) return null;
  return m[0].trim();
}

function extractTelegram(text: string): string | null {
  // Ссылка с путём (t.me/чат/12345, t.me/чат/123/456) — это ссылка на сообщение
  // в чате, а не контакт: такие оставляет радар в копиях из защищённых чатов.
  // Взяв из неё ник чата, мы делали «автором» заявки сам чат (топ юзернеймов).
  // Голая ссылка t.me/человек — по-прежнему контакт. (?![a-zA-Z0-9_]) не даёт
  // урезу ника обойти проверку, (?!\/\d) отсекает ссылки на сообщения.
  const m = text.match(/(?:t\.me\/|https?:\/\/t\.me\/|@)([a-zA-Z0-9_]{4,32})(?![a-zA-Z0-9_])(?!\/\d)/);
  return m ? `@${m[1]!}` : null;
}

export interface IntentScore {
  offer: number;
  request: number;
  /** Сколько баллов дали сильные признаки (первое лицо / явная просьба). */
  offerStrong: number;
  requestStrong: number;
}

/** Баллы намерения: сильные признаки весят вдвое больше тематических слов. */
export function scoreIntent(text: string): IntentScore {
  const offerStrong = scoreHints(text, OFFER_STRONG, []);
  const requestStrong = scoreHints(text, REQUEST_STRONG, []);
  return {
    offerStrong,
    requestStrong,
    offer: offerStrong + scoreHints(text, [], OFFER_WEAK),
    request: requestStrong + scoreHints(text, [], REQUEST_WEAK),
  };
}

function pickIntent(scores: IntentScore, text: string): 'offer' | 'request' | null {
  const { offer, request } = scores;
  if (offer === request) {
    if (offer === 0) return null;
    // Ничья: вопрос («кто везёт в Минск?», «занимаетесь перевозом?») — скорее просьба
    if (/\?/.test(text)) return 'request';
    return /передать/i.test(text) ? 'request' : 'offer';
  }
  return offer > request ? 'offer' : 'request';
}

export function detectIntent(text: string): 'offer' | 'request' | null {
  return pickIntent(scoreIntent(text), text);
}

/**
 * Правила уверены в типе заявки? Неуверенность — когда признаки обеих сторон
 * набрали баллы и разница меньше одного сильного признака: такие сообщения
 * (confidence < 0.7) каскад отдаёт ИИ, а не штампует наугад.
 */
export function isIntentConfident(textOrScores: string | IntentScore): boolean {
  const s = typeof textOrScores === 'string' ? scoreIntent(textOrScores) : textOrScores;
  if (s.offer === 0 && s.request === 0) return true; // признаков нет — спорить нечему
  if (s.offer === s.request) return false;
  // Победитель назван сильным признаком, а у второй стороны сильных нет вовсе:
  // «занимаетесь доставкой посылок?» — просьба, хотя «доставка» тема нейтральная.
  const winner = s.offer > s.request ? 'offer' : 'request';
  if (winner === 'offer' && s.offerStrong > 0 && s.requestStrong === 0) return true;
  if (winner === 'request' && s.requestStrong > 0 && s.offerStrong === 0) return true;
  return Math.abs(s.offer - s.request) >= STRONG_WEIGHT;
}

/** Главная точка входа: разбор текста сообщения из чата. now передаётся в тестах. */
/** Несколько направлений/дат в одном сообщении (туда-обратно, два рейса) —
 *  работа для ИИ: правила оформят только первое. Слова «обратно» или два и
 *  более фрагмента «день[-день][.месяц]» (диапазоны веса «5-10 кг» не в счёт). */
export function isMultiRoute(text: string): boolean {
  if (/обратно|туда[-\u2013 ]?обратно/i.test(text)) return true;
  // (?<!\d) и (?!\d) не дают откатиться внутрь числа (иначе «5-10 кг» матчится как «5-1»)
  const dateish = text.match(/(?<!\d)\d{1,2}[-\u2013.]\d{1,2}(?:\.\d{1,2})?(?!\d)(?!\s*(?:кг|kg|тонн))/gi) ?? [];
  return dateish.length >= 2;
}

export function parseTelegramMessage(text: string, now: Date = new Date()): ParsedMessage {
  const route = extractRoute(text);
  const scores = scoreIntent(text);
  const intent = pickIntent(scores, text) ?? (route ? 'offer' : null);
  // Признаки есть, но спорят («перевоз» + «кто-то занимается») — правила не уверены,
  // такое сообщение каскад отправит ИИ вместо угадывания типа заявки.
  const disputed = !isIntentConfident(scores);
  return {
    intent,
    fromCity: route?.from ?? null,
    toCity: route?.to ?? null,
    // полная цепочка городов маршрута (включая конечные) или null
    stops: route?.stops ?? null,
    departureDate: parseDate(text, now),
    // «каждый четверг» — заявка не разовая; дата при этом = ближайший заезд
    recurring: parseRecurring(text),
    weightKg: extractWeight(text),
    price: extractPrice(text),
    telegram: extractTelegram(text),
    phone: extractPhone(text),
    confidence: route && intent ? (disputed ? 0.6 : 0.9) : route ? 0.7 : intent ? 0.5 : 0,
  };
}

/** Пассажирские попутки доска не публикует: «попутка.» — про посылки и вещи.
 *  Правило: есть явный пассажирский признак и ни одного посылочного слова. */
const PASSENGER_HINTS = [
  /пассажир/i,
  /(?:довез|подвез|подброс|доехать|проехать)/i,
  /ищ[уе]\s+попутк/i,
  // «Ищу 1 место, рюкзак», «Ищу 3 места Минск-Варшава (аэропорт Модлин)» —
  // это поиск места в машине, а не передача посылки. У водителя «есть места»
  // паттерн не матчится (нужно «ищу/ищем»).
  /ищ[уем]\s*(?:\d+\s*)?мест/i,
];
const PARCEL_HINTS = /посылк|бандерол|переда|груз|вещи|коробк|документ|печат|лекарств|медикамент|запечат/i;

/** Похоже ли сообщение на пассажирскую попутку (а не на передачу посылки). */
export function isPassengerOnly(text: string): boolean {
  if (!PASSENGER_HINTS.some((re) => re.test(text))) return false;
  return !PARCEL_HINTS.test(text);
}

/** Есть ли слова-признаки объявления (везу, нужно передать, ищу…). */
export function hasIntent(text: string): boolean {
  return detectIntent(text) !== null;
}

/** «Человеческие» формулировки, которые правила не ловят, а ИИ оформит:
 *  «есть кто из Бреста в Варшаву», «надо коробку передать»… */
const AI_TRIGGERS = /(?:\bкто\b|ищ[уи]|надо|нужн|можно|переда[йът]|отвез|забер|привез|подвез|довез|мест[ао]?\b)/i;

/**
 * Стоит ли отправлять сообщение в ИИ, если правила не справились:
 * есть известный город, посылочное слово, слова-признаки объявления
 * или явная «живая» формулировка запроса. Остальное (привет, спасибо,
 * мемы) ИИ не беспокоит — дневной лимит и деньги не тратим.
 */
export function worthAiCheck(text: string): boolean {
  if (detectIntent(text) !== null) return true;
  if (PARCEL_HINTS.test(text)) return true;
  if (findCities(text).length > 0) return true;
  return AI_TRIGGERS.test(text);
}

/** Должен ли бот вообще реагировать на сообщение (нет маршрута и нет явных подсказок — игнор). */
export function looksLikeListing(text: string, now: Date = new Date()): boolean {
  const p = parseTelegramMessage(text, now);
  return p.intent !== null && (p.fromCity !== null || p.toCity !== null);
}

export { extractRoute };

/** Пара городов из текста команды: «Варшава Минск», «Варшава → Минск»,
 *  «Варшава - Минск». Возвращает нормализованные названия или null. */
export function watchPair(text: string): [string, string] | null {
  const cleaned = text.replace(/→|->|—|-/g, ' ').replace(/\s+/g, ' ').trim();
  const cities = findCities(cleaned).map((c) => c.city);
  const uniq = cities.filter((c, i) => cities.indexOf(c) === i);
  if (uniq.length < 2) return null;
  return [uniq[0]!, uniq[1]!];
}
