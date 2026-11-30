/**
 * ╔════════════════════════════════════════════════════════════════════════════╗
 * ║  RP Phone — смартфон для ролевой игры поверх чата SillyTavern (v1.12+)      ║
 * ╚════════════════════════════════════════════════════════════════════════════╝
 *
 * Расширение живёт в одном файле и опирается ТОЛЬКО на официальный API
 * `SillyTavern.getContext()` (никаких импортов внутренностей ST — они ломаются
 * между релизами). Все обращения к SillyTavern собраны в одном месте — модуль STX.
 * Места, где под конкретную сборку может понадобиться правка, помечены «ADAPT».
 *
 * Структура файла:
 *   0. Константы и настройки по умолчанию
 *   1. Утилиты, DOM-хелпер, шина событий
 *   2. Игровое время: календарь + парсер текста RP (RU/EN)
 *   3. STX — адаптер SillyTavern (контекст, события, генерация)
 *   4. Store — настройки (extensionSettings) и данные чата (chatMetadata)
 *   5. Clock — игровые часы (пересчитываются из текста чата)
 *   6. Промпты и тихая генерация (мессенджер / звонки)
 *   7. Оболочка телефона: окно, перетаскивание, навигация, шторки
 *   8. Приложения: главный экран, мессенджер, телефон, контакты, заметки, настройки
 *   9. Интеграция с SillyTavern и запуск
 *
 * ИЗОЛЯЦИЯ: переписки и звонки хранятся ТОЛЬКО в chatMetadata[rp_phone] и никогда
 * не попадают в массив `chat`. Ответы генерируются через generateQuietPrompt /
 * generateRaw (quietToLoud = false) — сообщения в основном чате не создаются.
 */
(() => {
'use strict';

if (globalThis.__RP_PHONE_LOADED__) return;
globalThis.__RP_PHONE_LOADED__ = true;

/* ═══════════════════════════ 0. КОНСТАНТЫ ═══════════════════════════ */

const MODULE = 'rp_phone';          // ключ в extensionSettings и в chatMetadata
const VERSION = '1.0.0';
const LS_PHONE = 'rp_phone:phone-pos';
const LS_FAB = 'rp_phone:fab-pos';
const LS_UI = 'rp_phone:ui';        // свёрнут ли телефон
const MAX_THREAD_MESSAGES = 400;
const MAX_CALLS = 100;

const log = (...a) => console.log('[RP Phone]', ...a);
const warn = (...a) => console.warn('[RP Phone]', ...a);

/** Настройки по умолчанию (extensionSettings[MODULE]). */
const DEFAULTS = {
    enabled: true,
    showFab: true,              // плавающая кнопка телефона, пока он свёрнут
    topButton: true,            // значок телефона в верхней панели SillyTavern
    theme: 'dark',              // dark | light
    wallpaper: 'aurora',
    customWallpaper: '',        // URL своей картинки (приоритетнее пресета)
    clock24: true,
    autoTime: true,             // подстраивать время под текст основного чата
    tickMinutes: 0,             // сколько минут добавлять за каждое сообщение чата
    fuzzyMinutes: 30,           // «через некоторое время» = N минут (0 = игнорировать)
    genMode: 'auto',            // auto | quiet | raw
    respLen: 300,               // лимит токенов ответа
    digestMessages: 6,          // сколько последних сообщений основного чата давать ИИ
    digestChars: 450,           // максимум символов на сообщение в выжимке
    historyMessages: 30,        // сколько последних реплик переписки давать ИИ
    extraInstruction: '',       // дополнительная инструкция для ИИ (например, язык)
    callGreets: true,           // собеседник отвечает первым, когда берёт трубку
    typingDelay: true,          // имитировать «печатает…» между сообщениями
    globalContacts: [],         // контакты, доступные во всех чатах
};

/** Пресеты обоев (CSS background). */
const WALLPAPERS = {
    aurora:   { name: 'Аврора', css: 'radial-gradient(120% 70% at 0% 0%, #4f7cff 0%, transparent 60%), radial-gradient(90% 60% at 100% 25%, #a45bff 0%, transparent 60%), radial-gradient(80% 60% at 30% 100%, #1fd1c1 0%, transparent 60%), #0d1030' },
    sunset:   { name: 'Закат', css: 'linear-gradient(165deg, #ff7a59 0%, #d6477e 45%, #5b2a86 100%)' },
    ocean:    { name: 'Океан', css: 'linear-gradient(180deg, #0f4c81 0%, #12849b 55%, #14b8a6 100%)' },
    forest:   { name: 'Лес', css: 'linear-gradient(170deg, #0b3d2e 0%, #1f6b4a 55%, #8fb339 130%)' },
    graphite: { name: 'Графит', css: 'linear-gradient(160deg, #1b1d24 0%, #2c3140 60%, #3b4357 100%)' },
    rose:     { name: 'Роза', css: 'linear-gradient(160deg, #ffb5c8 0%, #ff7aa2 45%, #8e4bd6 125%)' },
};

/* ═══════════════════════════ 1. УТИЛИТЫ ═══════════════════════════ */

const U = {
    uid: (p = 'id') => `${p}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
    clamp: (v, a, b) => Math.min(Math.max(v, a), b),
    pad: (n) => String(n).padStart(2, '0'),
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),

    debounce(fn, ms) {
        let t;
        return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
    },

    /** djb2 → беззнаковое 32-битное число. */
    hash(str) {
        let h = 5381;
        const s = String(str);
        for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
        return h >>> 0;
    },

    /** Безопасная работа с localStorage (приватный режим / квота). */
    lsGet(key, fallback) {
        try { const v = localStorage.getItem(key); return v == null ? fallback : JSON.parse(v); } catch { return fallback; }
    },
    lsSet(key, value) {
        try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* квота или запрет — не критично */ }
    },

    initials(name) {
        const parts = String(name || '?').trim().split(/[\s_.-]+/).filter(Boolean);
        const s = parts.length > 1 ? parts[0][0] + parts[1][0] : (parts[0] || '?').slice(0, 2);
        return s.toUpperCase();
    },

    /** Два оттенка для градиентной заглушки аватара — стабильно по имени. */
    avatarGradient(name) {
        const hue = U.hash(name || '?') % 360;
        return `linear-gradient(135deg, hsl(${hue} 62% 52%), hsl(${(hue + 38) % 360} 66% 40%))`;
    },

    digits: (s) => String(s || '').replace(/\D/g, ''),

    /** Стабильный «телефонный номер» по имени, чтобы контакт можно было набрать вручную. */
    fakePhone(seed) {
        let x = U.hash(seed) || 1;
        const d = [];
        for (let i = 0; i < 9; i++) { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; d.push((x >>> 8) % 10); }
        return `+7 9${d[0]}${d[1]} ${d[2]}${d[3]}${d[4]}-${d[5]}${d[6]}-${d[7]}${d[8]}`;
    },

    fmtDuration(sec) {
        sec = Math.max(0, Math.round(sec));
        const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
        return h ? `${h}:${U.pad(m)}:${U.pad(s)}` : `${U.pad(m)}:${U.pad(s)}`;
    },

    trunc(s, n) {
        s = String(s ?? '');
        return s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s;
    },

    /** Чистит текст сообщения для промпта: без <think>, HTML, кода, OOC; в одну строку. */
    clean(text, max = 0) {
        let s = String(text ?? '');
        s = s.replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, ' ').replace(/<think(?:ing)?>[\s\S]*$/i, ' ');
        s = s.replace(/```[\s\S]*?```/g, ' ').replace(/<[^>]{1,200}>/g, ' ');
        s = s.replace(/\(\([\s\S]*?\)\)/g, ' ').replace(/[[(]\s*(?:ooc|оос)\b[^\])]*[\])]/gi, ' ');
        s = s.replace(/\s+/g, ' ').trim();
        return max ? U.trunc(s, max) : s;
    },

    /** Подстановка {{user}} / {{char}} в текстах карточки (на случай, если макросы не раскрыты). */
    macros(text, user, char) {
        return String(text ?? '').replace(/\{\{user\}\}/gi, user || 'User').replace(/\{\{char\}\}/gi, char || 'Character');
    },
};

/**
 * Мини-хелпер для построения DOM без innerHTML (весь пользовательский текст идёт
 * через textContent → XSS невозможен).
 * h('div', { class: 'rpp-x', onClick: fn, dataset: { a: 1 } }, 'текст', child, ...)
 */
function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
        for (const [k, v] of Object.entries(props)) {
            if (v == null || v === false) continue;
            if (k === 'class') el.className = v;
            else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
            else if (k === 'dataset') Object.assign(el.dataset, v);
            else if (k.length > 2 && k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
            else if (k in el && k !== 'style') el[k] = v;
            else el.setAttribute(k, v === true ? '' : String(v));
        }
    }
    for (const kid of kids.flat(Infinity)) {
        if (kid == null || kid === false) continue;
        el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
    }
    return el;
}

/** Иконка Font Awesome (идёт в комплекте с SillyTavern). */
const ico = (name, cls = '') => h('i', { class: `fa-solid fa-${name} ${cls}`.trim(), 'aria-hidden': 'true' });

const clear = (el) => { while (el.firstChild) el.removeChild(el.firstChild); return el; };

/** Простая шина событий: 'time' | 'contacts' | 'threads' | 'calls' | 'notes' | 'settings' | 'chat' | 'busy'. */
const Bus = (() => {
    const map = new Map();
    return {
        on(ev, fn) {
            if (!map.has(ev)) map.set(ev, new Set());
            map.get(ev).add(fn);
            return () => map.get(ev)?.delete(fn);
        },
        emit(ev, data) {
            map.get(ev)?.forEach((fn) => { try { fn(data); } catch (e) { warn('обработчик', ev, e); } });
        },
    };
})();


/* ═══════════════════════════ 2. ИГРОВОЕ ВРЕМЯ ═══════════════════════════ */

const SEC = 1000, MIN = 60000, HOUR = 3600000, DAY = 86400000;
/** Насколько назад можно «поправить» время суток, не перескакивая на следующие сутки. */
const BACK_TOLERANCE = 120 * MIN;
const MONTHS_GEN = ['января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря'];
const WEEKDAYS = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];

/**
 * Игровое время — это «настенные часы» без часового пояса: хранится как миллисекунды
 * UTC, а читается через getUTC* — так нет проблем с переходом на летнее время.
 */
const GT = {
    make(y, m, d, h = 0, mi = 0, s = 0) {
        const dt = new Date(0);
        dt.setUTCFullYear(y, m, d);
        dt.setUTCHours(h, mi, s, 0);
        return dt.getTime();
    },
    parts(ms) {
        const d = new Date(ms);
        return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), wd: d.getUTCDay() };
    },
    daysIn(y, m) { const dt = new Date(0); dt.setUTCFullYear(y, m + 1, 0); return dt.getUTCDate(); },
    addMonths(ms, n) {
        const p = GT.parts(ms);
        const total = p.y * 12 + p.m + n;
        const y = Math.floor(total / 12), m = ((total % 12) + 12) % 12;
        return GT.make(y, m, Math.min(p.d, GT.daysIn(y, m)), p.h, p.mi, p.s);
    },
    /** Реальное «сейчас» по настенным часам пользователя, с точностью до минуты. */
    realNow() {
        const d = new Date();
        return GT.make(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), d.getMinutes(), 0);
    },
    time(ms, h24 = true) {
        const p = GT.parts(ms);
        if (h24) return `${U.pad(p.h)}:${U.pad(p.mi)}`;
        return `${p.h % 12 || 12}:${U.pad(p.mi)} ${p.h < 12 ? 'AM' : 'PM'}`;
    },
    dateShort(ms) { const p = GT.parts(ms); return `${p.d} ${MONTHS_GEN[p.m].slice(0, 3)}`; },
    dateLong(ms) { const p = GT.parts(ms); return `${p.d} ${MONTHS_GEN[p.m]} ${p.y}`; },
    weekday(ms) { const w = WEEKDAYS[GT.parts(ms).wd]; return w[0].toUpperCase() + w.slice(1); },
    dayKey: (ms) => Math.floor(ms / DAY),
    toInputs(ms) {
        const p = GT.parts(ms);
        return { date: `${String(p.y).padStart(4, '0')}-${U.pad(p.m + 1)}-${U.pad(p.d)}`, time: `${U.pad(p.h)}:${U.pad(p.mi)}` };
    },
    fromInputs(date, time) {
        const d = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date || '');
        const t = /^(\d{1,2}):(\d{2})/.exec(time || '');
        if (!d) return null;
        return GT.make(+d[1], +d[2] - 1, +d[3], t ? +t[1] : 0, t ? +t[2] : 0, 0);
    },
};

/**
 * Парсер времени/даты из текста ролёвки (русский и английский).
 *
 * parse(text) возвращает массив «эффектов» в порядке появления в тексте. Эффект
 * не зависит от текущего времени и применяется функцией apply(ts, effect):
 *   { add:{ms,months}, date:{y?,m?,d?}, time:{h,mi,s,amb}, part, exact, newDay, src }
 *
 * Чтобы не ловить ложные срабатывания, парсер:
 *  - читает прямую речь («…», "…", строки с тире) только при явных маркерах «сейчас/на часах/it's…»;
 *  - пропускает предложения-планы и привычки («будет в 8», «обычно вечером», «tomorrow at 5»);
 *  - пропускает дедлайны («к 8», «до 15 октября», «by 5pm»).
 */
const TimeParse = (() => {
    const R = String.raw;
    const B0 = R`(?<![\p{L}\p{N}])`;
    const B1 = R`(?![\p{L}\p{N}])`;
    const rx = (src) => new RegExp(src, 'giu');
    const rxTest = (src) => new RegExp(src, 'iu');
    const longest = (list) => [...list].sort((a, b) => b.length - a.length).join('|');

    const NUMS = {
        ноль: 0, один: 1, одна: 1, одну: 1, одной: 1, одного: 1, одним: 1, два: 2, две: 2, двух: 2, двое: 2, три: 3, трех: 3,
        четыре: 4, четырех: 4, пять: 5, пяти: 5, шесть: 6, шести: 6, семь: 7, семи: 7, восемь: 8, восьми: 8, девять: 9, девяти: 9,
        десять: 10, десяти: 10, одиннадцать: 11, одиннадцати: 11, двенадцать: 12, двенадцати: 12, тринадцать: 13, четырнадцать: 14,
        пятнадцать: 15, шестнадцать: 16, семнадцать: 17, восемнадцать: 18, девятнадцать: 19, двадцать: 20, двадцати: 20,
        тридцать: 30, тридцати: 30, сорок: 40, сорока: 40, пятьдесят: 50, пятидесяти: 50, шестьдесят: 60, шестидесяти: 60,
        семьдесят: 70, восемьдесят: 80, девяносто: 90, сто: 100,
        one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
        thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
        thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
    };
    const FUZZY = { пару: 2, пара: 2, парочку: 2, несколько: 3, нескольких: 3, couple: 2, few: 3, several: 3 };
    const FILLER = ['эти', 'эту', 'этот', 'этих', 'целых', 'целый', 'целую', 'примерно', 'около', 'почти', 'ровно', 'всего', 'только',
        'about', 'around', 'roughly', 'almost', 'nearly', 'exactly', 'only', 'just', 'another', 'these', 'those', 'of', 'a', 'an',
        'с', 'со', 'и', 'and', 'половиной', 'half', 'полтора', 'полторы'];
    const QTOK = R`\d+(?:[.,]\d+)?|` + longest([...Object.keys(NUMS), ...Object.keys(FUZZY), ...FILLER]);

    const UNIT_DEFS = [
        ['sec', R`секунд(?:а|у|ы|е|ой|ами)?|сек|seconds?|secs?`],
        ['min', R`минут(?:а|у|ы|е|ой|ами|ку|ки)?|мин|minutes?|mins?`],
        ['hour', R`час(?:а|ов|у|е|ом|ами)?|ч|hours?|hrs?`],
        ['day', R`дн(?:я|ей|ю|ем|и|ям)|день|сут(?:ки|ок|кам|ками)|days?`],
        ['week', R`недел(?:я|и|ю|е|ь|ей|ями)|weeks?`],
        ['month', R`месяц(?:а|ев|у|е|ем|ами)?|months?`],
        ['year', R`год(?:а|у|ом|е|ы)?|лет|years?|yrs?`],
    ];
    const UNITS = UNIT_DEFS.map(([k, s]) => `(?<u_${k}>${s})`).join('|');
    const UNITS_PLAIN = UNIT_DEFS.map(([, s]) => `(?:${s})`).join('|');
    /** Длительность из нескольких частей: «2 дня и 3 часа», «two hours and fifteen minutes». */
    const DUR = R`(?:(?:${QTOK})\s+){0,4}(?:${UNITS_PLAIN})`;
    const CHAIN = R`${DUR}(?:(?:\s*,\s*|\s+)${DUR})*`;
    const UNIT_MS = { sec: SEC, min: MIN, hour: HOUR, day: DAY, week: 7 * DAY };

    const LEAD = R`через|спустя|прошло|прошла|прошли|прошел|минуло|минула|минули|after`;
    const POST = R`спустя|позже|позднее|later|afterwards?|passed|went\s+by|elapsed|прошло|прошли|минуло|пролетело|пролетели`;

    const MONTH_RU = R`январ[яьюе]|феврал[яьюе]|март[аеу]?|апрел[яьюе]|ма[йяюе]|июн[яьюе]|июл[яьюе]|август[аеу]?|сентябр[яьюе]|октябр[яьюе]|ноябр[яьюе]|декабр[яьюе]|янв|фев|мар|апр|июн|июл|авг|сен|окт|ноя|дек`;
    const MONTH_EN = R`january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sept|sep|oct|nov|dec`;
    const YEAR = R`(?:1\d|2\d)\d{2}`;
    const YEAR_SFX = R`(?:\s*(?:года|году|год|г\.?)(?![\p{L}]))?`;
    const ORD_UNITS = 'первого|второго|третьего|четвертого|пятого|шестого|седьмого|восьмого|девятого';
    const ORD_DAY = R`(?:двадцать|тридцать)\s+(?:${ORD_UNITS})|двадцатого|тридцатого|десятого|одиннадцатого|двенадцатого|тринадцатого|четырнадцатого|пятнадцатого|шестнадцатого|семнадцатого|восемнадцатого|девятнадцатого|${ORD_UNITS}`;

    const HW = longest(['один', 'одиннадцать', 'двенадцать', 'два', 'три', 'четыре', 'пять', 'шесть', 'семь', 'восемь', 'девять', 'десять',
        'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve']);
    const AP = R`(?:утра|дня|вечера|ночи|am|pm|a\.m\.|p\.m\.)`;
    const PREP = R`(?:в|около|ровно|примерно|at|around|about)`;
    const HOURSFX = R`(?:часов|часа|час|ч\.?|o'clock|oclock)`;

    const RX = {
        relLead: rx(R`${B0}(?:${LEAD})${B1}\s+(?<chain>${CHAIN})${B1}(?:\s+(?:с\s+половиной|and\s+a\s+half))?`),
        relPost: rx(R`${B0}(?<chain>${CHAIN})\s+(?:${POST})${B1}`),
        item: rx(R`((?:(?:${QTOK})\s+){0,4})(?:${UNITS})${B1}`),
        relHalf: rx(R`${B0}(?:${LEAD})${B1}\s+(?<hw>полчаса|получаса|полминуты|полуминуты|полдня|полугода|полгода|полмесяца|полнедели)${B1}`),
        fuzzy: rx(R`${B0}(?:через|спустя)\s+(?:некоторое|какое-то|какое\s+то|небольшое|непродолжительное)\s+время${B1}|${B0}(?:некоторое|какое-то|какое\s+то)\s+время\s+спустя${B1}|${B0}some\s+time\s+later${B1}|${B0}(?:a\s+)?while\s+later${B1}|${B0}after\s+a\s+while${B1}`),
        next: [
            rx(R`${B0}(?:на\s+)?следующ(?:ий|ее|ую|им|ей|ая|ого)\s+(?<p>день|утро|утром|вечер|вечером|ночь|ночью|днем|сутки)${B1}`),
            rx(R`${B0}на\s+(?:другой|другое|другую)\s+(?<p>день|утро|вечер|ночь)${B1}`),
            rx(R`${B0}(?<p>наутро|назавтра)${B1}`),
            rx(R`${B0}(?:the\s+)?(?:next|following)\s+(?<p>day|morning|afternoon|evening|night)${B1}`),
            rx(R`${B0}the\s+(?<p>day|morning)\s+after(?!\s+tomorrow)${B1}`),
        ],
        isoDate: rx(R`(?<![\p{L}\p{N}-])(\d{4})-(\d{2})-(\d{2})(?![\d])`),
        numDate: rx(R`(?<![\p{L}\p{N}.\-/])(\d{1,2})([./])(\d{1,2})\2(\d{4}|\d{2})(?![\d])`),
        dayMonth: rx(R`(?<![\p{L}\p{N}.])(\d{1,2})(?:st|nd|rd|th|-?(?:го|е|ое|ого))?\s+(?:of\s+)?(${MONTH_RU}|${MONTH_EN})\.?(?![\p{L}])(?:[\s,]+(${YEAR})${YEAR_SFX})?`),
        ordMonth: rx(R`${B0}(${ORD_DAY})\s+(${MONTH_RU})(?![\p{L}])(?:[\s,]+(${YEAR})${YEAR_SFX})?`),
        monthDay: rx(R`${B0}(${MONTH_EN})\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?![\d:])(?:[\s,]+(${YEAR}))?`),
        monthYear: rx(R`${B0}(${MONTH_RU}|${MONTH_EN})\.?\s+(${YEAR})${YEAR_SFX}`),
        clock: rx(R`(?<![\d:.,])(?<h>\d{1,2}):(?<mi>[0-5]\d)(?::(?<s>[0-5]\d))?(?![\d:])(?:\s*(?<ap>${AP})(?![\p{L}]))?`),
        clockDot: rx(R`(?<=(?:^|\s)${PREP}\s+)(?<h>\d{1,2})\.(?<mi>[0-5]\d)(?![\d.])(?:\s*(?<ap>${AP})(?![\p{L}]))?`),
        hourPart: rx(R`${B0}${PREP}\s+(?<h>\d{1,2}|${HW})(?:\s*${HOURSFX})?\s*(?<ap>${AP})(?![\p{L}])`),
        hourWord: rx(R`${B0}${PREP}\s+(?<h>\d{1,2}|${HW})\s*${HOURSFX}(?![\p{L}\p{N}])`),
        oneHour: rx(R`${B0}в\s+час\s+(?<ap>дня|ночи)${B1}`),
        halfPast: rx(R`${B0}в\s+половине\s+(?<w>первого|второго|третьего|четвертого|пятого|шестого|седьмого|восьмого|девятого|десятого|одиннадцатого|двенадцатого)(?:\s+(?<ap>${AP}))?(?![\p{L}])`),
        named: rx(R`${B0}(?<w>полдень|полудня|полудню|полднем|полдне|полночь|полуночи|полночью|midday|noon|midnight)${B1}`),
    };

    /** Фразы-переходы: движение времени суток вперёд («стемнело», «наступил вечер», «at dawn»). */
    const SOFT = [
        ['dawn', R`рассвело|светало|начало\s+светать|на\s+рассвете|на\s+заре|с\s+рассветом|взошло\s+солнце|солнце\s+взошло|at\s+dawn|at\s+sunrise|dawn\s+(?:broke|came|arrived)|daybreak|the\s+sun\s+(?:rose|came\s+up)`],
        ['morning', R`наступил[оа]?\s+утро|настал[оа]?\s+утро|пришло\s+утро|утро\s+(?:наступило|настало|пришло)|к\s+утру|morning\s+(?:came|arrived|broke|dawned)|by\s+morning`],
        ['lunch', R`в\s+обед|за\s+обедом|во\s+время\s+обеда|at\s+lunch(?:time)?|lunchtime`],
        ['afternoon', R`после\s+обеда|after\s+lunch`],
        ['evening', R`наступил[оа]?\s+вечер|настал[оа]?\s+вечер|вечерело|к\s+вечеру|под\s+вечер|ближе\s+к\s+вечеру|evening\s+(?:came|fell|arrived)|toward(?:s)?\s+evening|by\s+evening`],
        ['sunset', R`на\s+закате|солнце\s+(?:село|зашло)|(?:село|зашло)\s+солнце|at\s+sunset|the\s+sun\s+(?:set|went\s+down)|sun\s+set`],
        ['dusk', R`смеркалось|стемнело|начало\s+темнеть|в\s+сумерках|сумерки\s+(?:сгустились|наступили)|at\s+dusk|at\s+twilight|it\s+(?:grew|got)\s+dark|darkness\s+fell`],
        ['lateEvening', R`поздним\s+вечером|поздно\s+вечером|late\s+in\s+the\s+evening`],
        ['night', R`наступил[оа]?\s+ночь|настал[оа]?\s+ночь|ночь\s+(?:наступила|настала|опустилась)|пришла\s+ночь|под\s+покровом\s+ночи|night\s+(?:fell|came|arrived)|nightfall`],
        ['lateNight', R`глубокой\s+ночью|посреди\s+ночи|среди\s+ночи|далеко\s+за\s+полночь|за\s+полночь|после\s+полуночи|в\s+глухую\s+ночь|поздно\s+ночью|in\s+the\s+middle\s+of\s+the\s+night|in\s+the\s+dead\s+of\s+night|after\s+midnight|small\s+hours|late\s+at\s+night|late\s+that\s+night`],
    ].map(([part, src]) => [part, rx(`${B0}(?:${src})${B1}`)]);

    /** Голые «утром/вечером/ночью» считаются переходом только в начале предложения. */
    const INITIAL_PARTS = [
        ['dawn', R`ранним\s+утром|рано\s+утром|early\s+(?:in\s+the\s+)?morning`],
        ['lateEvening', R`поздним\s+вечером|поздно\s+вечером`],
        ['lateNight', R`поздно\s+ночью|глубокой\s+ночью|late\s+at\s+night`],
        ['morning', R`утром|поутру|с\s+утра|in\s+the\s+morning`],
        ['afternoon', R`днем|in\s+the\s+afternoon|that\s+afternoon`],
        ['evening', R`вечером|в\s+тот\s+вечер|in\s+the\s+evening|that\s+evening`],
        ['night', R`ночью|в\s+ту\s+ночь|at\s+night|that\s+night|in\s+the\s+night`],
    ];
    const INITIAL = new RegExp(
        R`^[\s"«“„(\[—–-]*(?:(?:а|но|и|потом|затем|позже|позднее|только|лишь|then|later|and|but|soon|by\s+then|finally|eventually|yet)\s+)?(?:` +
        INITIAL_PARTS.map(([p, s]) => `(?<g_${p}>${s})`).join('|') + R`)${B1}`, 'iu');

    const PART_TIME = { morning: [8, 0], afternoon: [15, 0], evening: [19, 0], night: [23, 30] };
    const NEXT_PART = { день: null, днем: 'afternoon', утро: 'morning', утром: 'morning', вечер: 'evening', вечером: 'evening', ночь: 'night', ночью: 'night', сутки: null, наутро: 'morning', назавтра: null, day: null, morning: 'morning', afternoon: 'afternoon', evening: 'evening', night: 'night' };
    /** at — целевая минута суток; win — окно [с, до) в минутах, где время суток «уже наступило». */
    const PARTS = {
        dawn: { at: 330, win: [270, 420] }, morning: { at: 480, win: [360, 660] }, lunch: { at: 780, win: [690, 870] },
        afternoon: { at: 900, win: [750, 1020] }, evening: { at: 1140, win: [1020, 1260] }, sunset: { at: 1170, win: [1080, 1230] },
        dusk: { at: 1230, win: [1170, 1320] }, lateEvening: { at: 1320, win: [1260, 1380] }, night: { at: 1410, win: [1320, 270] },
        lateNight: { at: 150, win: [30, 270] },
    };
    const PART_LABEL = { dawn: 'рассвет', morning: 'утро', lunch: 'обед', afternoon: 'день', evening: 'вечер', sunset: 'закат', dusk: 'сумерки', lateEvening: 'поздний вечер', night: 'ночь', lateNight: 'глубокая ночь' };
    const HALF_WORDS = { полчаса: [30 * MIN, 0], получаса: [30 * MIN, 0], полминуты: [30 * SEC, 0], полуминуты: [30 * SEC, 0], полдня: [12 * HOUR, 0], полгода: [0, 6], полугода: [0, 6], полмесяца: [15 * DAY, 0], полнедели: [3.5 * DAY, 0] };
    const ORD_VALUE = { первого: 1, второго: 2, третьего: 3, четвертого: 4, пятого: 5, шестого: 6, седьмого: 7, восьмого: 8, девятого: 9, десятого: 10, одиннадцатого: 11, двенадцатого: 12, тринадцатого: 13, четырнадцатого: 14, пятнадцатого: 15, шестнадцатого: 16, семнадцатого: 17, восемнадцатого: 18, девятнадцатого: 19, двадцатого: 20, тридцатого: 30 };

    const PLAN_RE = new RegExp(
        R`(?<![\p{L}\p{N}])(?:буд(?:у|ем|ете|ут|ет|ешь)|будущ|собира(?:ется|юсь|ются|емся)|планир|запланир|назнач|договор(?:ились|енн)|встретимся|увидимся|обещ|должен|должна|должны|должно|нужно|надо|придет|придут|приду|приедет|приеду|вернусь|вернется|вернутся|завтра|послезавтра|вчера|позавчера|ближайш|расписани|рейс|отправлени|открыва|закрыва|всегда|обычно|каждый|каждая|каждое|каждую|часто|иногда|бывало|привык)` +
        R`|(?<![\p{L}\p{N}])(?:will|won't|shall|going\s+to|gonna|plan(?:s|ned|ning)?|schedul\p{L}*|appointment|meeting|let's|lets|promise[sd]?|deadline|usually|always|often|sometimes|every|each|used\s+to|tomorrow|yesterday)(?![\p{L}\p{N}])`, 'iu');
    const NOW_RE = new RegExp(
        R`(?<![\p{L}\p{N}])(?:сейчас|на\s+часах|часы\s+(?:показывали|показывают|пробили|били)|стрелки|время\s*[:：]|текущее\s+время|который\s+час|циферблат|дата\s*[:：]|сегодня|it's|it\s+is|now|clock|time\s*[:：]|currently|today\s+is|date\s*[:：])` + R`|[📅🗓🕒🕓🕔🕕🕖🕗🕘🕙🕚🕛🕐🕑⏰⌚]`, 'iu');
    const STRUCT_RE = new RegExp(R`[📅🗓🕒🕓🕔🕕🕖🕗🕘🕙🕚🕛🕐🕑⏰⌚]|(?:^|[\[(|•\-—\s])(?:date|time|datetime|дата|время)\s*[:：]`, 'iu');
    /** Быстрый отсев предложений, где точно нет ни одного маркера времени (чтобы не гонять все регулярки). */
    const PREFILTER = /\d|час|мин|сек|дн|ден|нед|меся|год|лет|сут|утр|вечер|ноч|полд|полн|половин|рассв|свет|зар|закат|солн|смерк|темн|сумер|обед|след|наут|назавтр|друг|врем|январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр|янв|фев|мар|апр|авг|сен|окт|ноя|дек|hour|minute|second|day|week|month|year|morning|evening|night|noon|midnight|midday|dawn|daybreak|sun|dusk|twilight|later|after|next|following|while|dark|lunch|time|clock|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec/u;
    const BLOCK = new Set(['до', 'к', 'после', 'с', 'со', 'от', 'by', 'until', 'till', 'before', 'after', 'since', 'from']);
    const BLOCK_DATE = new Set([...BLOCK, 'на']);
    const QUOTES = /«[^»]*»|“[^”]*”|„[^“”]*[“”]|"[^"\n]*"/g;
    /** Что может стоять между датой и временем, чтобы считать их одним указанием: «15 октября, в 20:00», «Date: … | Time: …». */
    const GAP_RE = /^(?:[\s,;:|•·—–\-[\]()📅🗓🕒🕓🕔🕕🕖🕗🕘🕙🕚🕛🕐🕑⏰⌚]|(?:в|во|на|at|on|и|and|time|время|date|дата))*$/u;

    /* ── разбор ── */

    const norm = (s) => s.toLowerCase().replace(/ё/g, 'е').replace(/[’‘]/g, "'");
    const isStructured = (s) => STRUCT_RE.test(s);

    function monthIndex(word) {
        const w = word.toLowerCase().replace(/ё/g, 'е');
        const ru = ['янв', 'фев', 'мар', 'апр', 'ма', 'июн', 'июл', 'авг', 'сен', 'окт', 'ноя', 'дек'];
        const en = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
        const iRu = ru.findIndex((p, i) => (p === 'ма' ? /^ма[йяюе]$/.test(w) : w.startsWith(p) && !(i === 2 && /^мая/.test(w))));
        if (iRu >= 0) return iRu;
        return en.findIndex((p) => w.startsWith(p));
    }

    function to24(h, ap) {
        const a = ap.toLowerCase().replace(/[.\s]/g, '');
        if (a === 'am') return h === 12 ? 0 : h;
        if (a === 'pm') return h < 12 ? h + 12 : h;
        if (h > 12) return h;
        if (a === 'утра') return h;
        if (a === 'дня') return h === 12 ? 12 : (h <= 6 ? h + 12 : h);
        if (a === 'вечера') return h === 12 ? 0 : h + 12;
        if (a === 'ночи') return h === 12 ? 0 : (h >= 7 ? h + 12 : h);
        return h;
    }

    /** «два с половиной», «a few», «half an hour»… → число (или null). */
    function parseQty(tokens, unitText) {
        let total = null, half = false, fuzzy = null, article = false;
        for (const t of tokens) {
            if (/^\d/.test(t)) total = (total ?? 0) + parseFloat(t.replace(',', '.'));
            else if (t in NUMS) total = (total ?? 0) + NUMS[t];
            else if (t === 'полтора' || t === 'полторы') total = (total ?? 0) + 1.5;
            else if (t in FUZZY) fuzzy = FUZZY[t];
            else if (t === 'half' || t === 'половиной') half = true;
            else if (t === 'a' || t === 'an') article = true;
        }
        if (fuzzy != null) return fuzzy;
        if (total != null) return total + (half ? 0.5 : 0);
        if (half) return 0.5;
        if (!tokens.length && /^[a-z]+s$/i.test(unitText)) return 3;   // «hours later», «minutes later»
        return article || !tokens.length || tokens.every((t) => FILLER.includes(t)) ? 1 : null;
    }

    function shiftOf(unit, qty) {
        if (unit === 'month' || unit === 'year') {
            const mo = qty * (unit === 'year' ? 12 : 1);
            const whole = Math.trunc(mo);
            return { months: whole, ms: Math.round((mo - whole) * 30 * DAY) };
        }
        return { months: 0, ms: Math.round(qty * UNIT_MS[unit]) };
    }

    const sane = (sh) => Math.abs(sh.months) < 2400 && Math.abs(sh.ms) < 200 * 365 * DAY;

    function splitSegments(text) {
        const segs = [];
        for (const line of text.split(/\n+/)) {
            if (!line.trim()) continue;
            if (/^\s*[—–]\s/.test(line)) { segs.push({ text: line, speech: true }); continue; }
            let last = 0;
            for (const m of line.matchAll(QUOTES)) {
                if (m.index > last) segs.push({ text: line.slice(last, m.index), speech: false });
                segs.push({ text: m[0], speech: true });
                last = m.index + m[0].length;
            }
            if (last < line.length) segs.push({ text: line.slice(last), speech: false });
        }
        return segs;
    }

    function prepare(raw) {
        return String(raw ?? '')
            .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, ' ').replace(/<think(?:ing)?>[\s\S]*$/i, ' ')
            .replace(/```[\s\S]*?```/g, ' ').replace(/<[^>]{1,200}>/g, ' ')
            .replace(/\(\([\s\S]*?\)\)/g, ' ').replace(/[[(]\s*(?:ooc|оос)\b[^\])]*[\])]/gi, ' ')
            .replace(/[*~`]+/g, '').replace(/[ \t ]+/g, ' ');
    }

    function parseSentence(raw, speech, opts) {
        const n = norm(raw);
        if (!PREFILTER.test(n)) return [];
        const full = !speech && !PLAN_RE.test(n);
        const struct = isStructured(raw);
        const found = [], taken = [];
        const free = (a, b) => !taken.some(([x, y]) => a < y && b > x);
        const put = (a, b, effect) => {
            if (!free(a, b)) return;
            taken.push([a, b]);
            effect.src = raw.slice(a, b).trim();
            found.push({ start: a, end: b, effect });
        };
        const explicitOk = (a, b) => full || struct || NOW_RE.test(n.slice(Math.max(0, a - 32), Math.min(n.length, b + 24)));
        const prevWord = (a) => (n.slice(0, a).match(/(\p{L}+)\s*$/u) || [])[1] || '';
        const clock = (h, mi, s, amb) => ({ time: { h, mi, s: s || 0, amb: !!amb } });
        const dateOk = (a, b) => !BLOCK_DATE.has(prevWord(a)) && explicitOk(a, b);

        /* 1. Даты */
        for (const m of n.matchAll(RX.isoDate)) {
            const y = +m[1], mo = +m[2], d = +m[3];
            if (mo < 1 || mo > 12 || d < 1 || d > GT.daysIn(y, mo - 1) || !dateOk(m.index, m.index + m[0].length)) continue;
            put(m.index, m.index + m[0].length, { date: { y, m: mo - 1, d }, newDay: true });
        }
        for (const m of n.matchAll(RX.numDate)) {
            const A = +m[1], Bn = +m[3];
            let d = A, mo = Bn;
            if (m[2] === '/' && A <= 12 && Bn > 12) { d = Bn; mo = A; }
            let y = +m[4];
            if (m[4].length === 2) y += y < 70 ? 2000 : 1900;
            if (mo < 1 || mo > 12 || d < 1 || d > GT.daysIn(y, mo - 1) || !dateOk(m.index, m.index + m[0].length)) continue;
            put(m.index, m.index + m[0].length, { date: { y, m: mo - 1, d }, newDay: true });
        }
        const addDate = (m, d, mon, yr) => {
            const mo = monthIndex(mon);
            if (mo < 0 || d < 1 || d > 31 || !dateOk(m.index, m.index + m[0].length)) return;
            const date = { m: mo, d };
            if (yr) date.y = +yr;
            put(m.index, m.index + m[0].length, { date, newDay: true });
        };
        for (const m of n.matchAll(RX.dayMonth)) addDate(m, +m[1], m[2], m[3]);
        for (const m of n.matchAll(RX.ordMonth)) {
            const parts = m[1].split(/\s+/);
            addDate(m, parts.reduce((s, w) => s + (ORD_VALUE[w] ?? 0), 0), m[2], m[3]);
        }
        for (const m of n.matchAll(RX.monthDay)) addDate(m, +m[2], m[1], m[3]);
        for (const m of n.matchAll(RX.monthYear)) {
            const mo = monthIndex(m[1]);
            if (mo < 0 || !dateOk(m.index, m.index + m[0].length)) continue;
            put(m.index, m.index + m[0].length, { date: { y: +m[2], m: mo }, newDay: true });
        }

        if (full) {
            /* 2. «На следующее утро», «the next day» */
            for (const re of RX.next) {
                for (const m of n.matchAll(re)) {
                    const part = NEXT_PART[m.groups.p];
                    const e = { add: { ms: DAY, months: 0 }, newDay: true, exact: true };
                    if (part) { const [h, mi] = PART_TIME[part]; e.time = { h, mi, s: 0, amb: false }; }
                    put(m.index, m.index + m[0].length, e);
                }
            }
            /* 3. Относительные сдвиги: «через два часа», «прошло 3 дня», «an hour later» */
            const rel = (m, half) => {
                let ms = 0, months = 0, lastUnit = null;
                for (const it of m.groups.chain.matchAll(RX.item)) {
                    const unit = UNIT_DEFS.find(([k]) => it.groups[`u_${k}`] !== undefined)?.[0];
                    if (!unit) return;
                    const qty = parseQty(it[1].trim().split(/\s+/).filter(Boolean), it.groups[`u_${unit}`]);
                    if (qty == null || !(qty > 0)) return;
                    const sh = shiftOf(unit, qty);
                    ms += sh.ms; months += sh.months; lastUnit = unit;
                }
                if (!lastUnit) return;
                if (half) { const sh = shiftOf(lastUnit, 0.5); ms += sh.ms; months += sh.months; }
                const total = { ms, months };
                if (sane(total)) put(m.index, m.index + m[0].length, { add: total });
            };
            for (const m of n.matchAll(RX.relHalf)) {
                const [ms, months] = HALF_WORDS[m.groups.hw];
                put(m.index, m.index + m[0].length, { add: { ms, months } });
            }
            for (const m of n.matchAll(RX.relLead)) rel(m, /(?:с\s+половиной|and\s+a\s+half)$/.test(m[0]));
            for (const m of n.matchAll(RX.relPost)) rel(m, false);
            /* 4. «Через некоторое время» */
            if (opts.fuzzyMinutes > 0) {
                for (const m of n.matchAll(RX.fuzzy)) put(m.index, m.index + m[0].length, { add: { ms: opts.fuzzyMinutes * MIN, months: 0 } });
            }
        }

        /* 5. Явное время суток */
        for (const m of n.matchAll(RX.clock)) {
            const { h: hs, mi: mis, s: ss, ap } = m.groups;
            let h = +hs;
            const a = m.index, b = a + m[0].length;
            if (h > 24 || (h === 24 && +mis > 0) || BLOCK.has(prevWord(a)) || !explicitOk(a, b)) continue;
            let amb = false;
            if (ap) h = to24(h, ap);
            else if (h === 24) h = 0;
            else amb = h >= 1 && h <= 12 && !/^0/.test(hs) && ss == null;
            if (h > 23) continue;
            put(a, b, clock(h, +mis, ss ? +ss : 0, amb));
        }
        for (const m of n.matchAll(RX.clockDot)) {
            const a = m.index, b = a + m[0].length;
            let h = +m.groups.h;
            if (h > 23 || !explicitOk(a, b)) continue;
            let amb = false;
            if (m.groups.ap) h = to24(h, m.groups.ap);
            else amb = h >= 1 && h <= 12;
            put(a, b, clock(h, +m.groups.mi, 0, amb));
        }
        const hourOf = (s) => (/^\d/.test(s) ? +s : NUMS[s]);
        for (const m of n.matchAll(RX.hourPart)) {
            const a = m.index, b = a + m[0].length;
            const h0 = hourOf(m.groups.h);
            if (!(h0 >= 1 && h0 <= 24) || !explicitOk(a, b)) continue;
            const h = to24(h0, m.groups.ap);
            if (h <= 23) put(a, b, clock(h, 0, 0, false));
        }
        for (const m of n.matchAll(RX.hourWord)) {
            const a = m.index, b = a + m[0].length;
            const h = hourOf(m.groups.h);
            if (!(h >= 0 && h <= 23) || !explicitOk(a, b)) continue;
            put(a, b, clock(h, 0, 0, h >= 1 && h <= 12));
        }
        for (const m of n.matchAll(RX.oneHour)) {
            if (explicitOk(m.index, m.index + m[0].length)) put(m.index, m.index + m[0].length, clock(m.groups.ap === 'дня' ? 13 : 1, 0, 0, false));
        }
        for (const m of n.matchAll(RX.halfPast)) {
            const a = m.index, b = a + m[0].length;
            if (!explicitOk(a, b)) continue;
            const k = ORD_VALUE[m.groups.w];
            let h = k === 1 ? 12 : k - 1, amb = true;
            if (m.groups.ap) { h = to24(h, m.groups.ap); amb = false; }
            put(a, b, clock(h, 30, 0, amb));
        }
        for (const m of n.matchAll(RX.named)) {
            const a = m.index, b = a + m[0].length;
            const w = m.groups.w;
            const isNoon = /^(?:полд|полуд|midday|noon)/.test(w);
            const pw = prevWord(a);
            if (['до', 'before', 'until', 'till', 'с', 'со', 'since'].includes(pw)) continue;
            if (!explicitOk(a, b)) continue;
            if (pw === 'после' || pw === 'after') { if (full) put(a, b, { part: isNoon ? 'afternoon' : 'lateNight' }); continue; }
            put(a, b, clock(isNoon ? 12 : 0, 0, 0, false));
        }

        if (full) {
            /* 6. Фразы-переходы и голые «утром/вечером» в начале предложения */
            for (const [part, re] of SOFT) for (const m of n.matchAll(re)) put(m.index, m.index + m[0].length, { part });
            const mi = INITIAL.exec(n);
            if (mi) {
                const part = Object.keys(mi.groups).find((k) => mi.groups[k] !== undefined)?.slice(2);
                const a = mi.index + mi[0].length - mi.groups[`g_${part}`].length;
                if (part) put(a, mi.index + mi[0].length, { part });
            }
        }

        /* 7. Склеиваем «на следующий день» + «в 8 утра», «15 октября» + «в 20:00» */
        found.sort((x, y) => x.start - y.start);
        const merged = [];
        for (const cur of found) {
            const prev = merged[merged.length - 1];
            if (prev && cur.start - prev.end <= 16 && GAP_RE.test(n.slice(prev.end, cur.start))) {
                const a = prev.effect, b = cur.effect;
                const dayOnly = (e) => e.newDay && !e.time;
                if (dayOnly(a) && b.time && !b.newDay) {
                    a.time = b.time; a.exact = true; a.src = `${a.src} ${b.src}`; prev.end = cur.end;
                    continue;
                }
                if (dayOnly(b) && a.time && !a.newDay) {
                    b.time = a.time; b.exact = true; b.src = `${a.src} ${b.src}`;
                    merged[merged.length - 1] = { start: prev.start, end: cur.end, effect: b };
                    continue;
                }
            }
            merged.push(cur);
        }
        return merged.map((x) => x.effect);
    }

    /**
     * «Сегодня 15 октября. … На часах 14:30.» — день и время, названные подряд в одном сообщении
     * (в любом порядке и даже в разных предложениях), — это один момент, а не два независимых события.
     */
    function joinDayAndTime(list) {
        const dayOnly = (e) => e.newDay && !e.time && !e.part;
        const timeOnly = (e) => e.time && !e.newDay && !e.date && !e.add && !e.exact;
        for (let i = 0; i + 1 < list.length; i++) {
            const a = list[i], b = list[i + 1];
            const day = dayOnly(a) && timeOnly(b) ? a : timeOnly(a) && dayOnly(b) ? b : null;
            if (!day) continue;
            const tm = day === a ? b : a;
            list.splice(i, 2, { ...day, time: tm.time, exact: true, src: `${a.src} ${b.src}` });
        }
        return list;
    }

    function parseEffects(text, opts = {}) {
        const out = [];
        for (const seg of splitSegments(prepare(text))) {
            for (const sentence of seg.text.split(/(?<=[.!?…])\s+/)) {
                if (sentence.trim()) out.push(...parseSentence(sentence, seg.speech, opts));
            }
        }
        return joinDayAndTime(out);
    }

    /* ── применение эффекта к времени ── */

    const todMs = (t) => ((t % DAY) + DAY) % DAY;

    function setClock(t, tm, exact) {
        const cur = todMs(t);
        const target = (h) => h * HOUR + tm.mi * MIN + (tm.s || 0) * SEC;
        if (exact) {
            let h = tm.h;
            if (tm.amb) h = tm.h === 12 ? 12 : (tm.h <= 6 ? tm.h + 12 : tm.h);
            return t - cur + target(h);
        }
        // Ближайшее по часам время суток: вперёд — без ограничений, назад — не больше BACK_TOLERANCE.
        const cands = tm.amb ? [tm.h % 12, (tm.h % 12) + 12] : [tm.h];
        let best = null;
        for (const h of cands) {
            let d = ((target(h) - cur) % DAY + DAY) % DAY;
            if (d >= DAY - BACK_TOLERANCE) d -= DAY;
            if (best === null || Math.abs(d) < Math.abs(best)) best = d;
        }
        return t + best;
    }

    function toPart(t, key) {
        const p = PARTS[key];
        const cur = todMs(t), min = Math.floor(cur / MIN);
        const [a, b] = p.win;
        if (a <= b ? (min >= a && min < b) : (min >= a || min < b)) return t;   // это время суток уже идёт
        return t + (((p.at * MIN - cur) % DAY) + DAY) % DAY;                    // иначе — ближайшее наступление вперёд
    }

    /**
     * Применить эффект к времени. ctx (необязательно) — состояние цепочки эффектов, его меняет сама функция:
     *   tod   — известно ли время суток. У нового чата false: оно взято с реальных часов и ничего не значит;
     *   fresh — только что назван новый день, а времени суток в нём ещё не было.
     * В обоих случаях «голое» время (на часах 14:30) ставится на текущий день, а не на ближайшее наступление вперёд.
     */
    function apply(ts, e, ctx) {
        let t = ts;
        if (e.add?.months) t = GT.addMonths(t, e.add.months);
        if (e.add?.ms) t += e.add.ms;
        if (e.date) {
            const p = GT.parts(t);
            const y = e.date.y ?? p.y, m = e.date.m ?? p.m;
            t = GT.make(y, m, Math.min(e.date.d ?? p.d, GT.daysIn(y, m)), p.h, p.mi, p.s);
        }
        const newDay = !!(e.newDay || e.date || e.add?.months || (e.add?.ms ?? 0) >= DAY);
        const exact = newDay || !!e.exact || !!(ctx && (ctx.fresh || ctx.tod === false));
        if (e.time) t = setClock(t, e.time, exact);
        else if (e.part) t = toPart(t, e.part);
        if (ctx) {
            if (e.time || e.part) { ctx.tod = true; ctx.fresh = false; }
            else if (newDay) ctx.fresh = true;
            else if (e.add?.ms) ctx.fresh = false;
        }
        return t;
    }

    function fmtShift(ms) {
        let s = Math.abs(ms);
        const d = Math.floor(s / DAY); s -= d * DAY;
        const hh = Math.floor(s / HOUR); s -= hh * HOUR;
        const mm = Math.floor(s / MIN); s -= mm * MIN;
        const sec = Math.round(s / SEC);
        const bits = [];
        if (d) bits.push(`${d} дн.`);
        if (hh) bits.push(`${hh} ч`);
        if (mm) bits.push(`${mm} мин`);
        if (!bits.length && sec) bits.push(`${sec} с`);
        return `${ms < 0 ? '−' : '+'}${bits.join(' ') || '0'}`;
    }

    function describe(e) {
        const bits = [];
        if (e.date) bits.push([e.date.d, e.date.m != null ? MONTHS_GEN[e.date.m] : '', e.date.y].filter((x) => x != null && x !== '').join(' '));
        if (e.add?.months) bits.push(`${e.add.months > 0 ? '+' : '−'}${Math.abs(e.add.months)} мес.`);
        if (e.add?.ms) bits.push(fmtShift(e.add.ms));
        if (e.time) bits.push(`${U.pad(e.time.h)}:${U.pad(e.time.mi)}${e.time.amb ? '?' : ''}`);
        if (e.part) bits.push(PART_LABEL[e.part]);
        return bits.join(' · ') || '—';
    }

    const cache = new Map();
    /** parse с кэшем: текст одного и того же сообщения разбирается один раз. */
    function parse(text, opts = {}) {
        const fm = opts.fuzzyMinutes ?? 30;
        const key = `${fm}|${text}`;
        let r = cache.get(key);
        if (!r) {
            r = parseEffects(text, { fuzzyMinutes: fm });
            if (cache.size > 800) cache.clear();
            cache.set(key, r);
        }
        return r;
    }

    return { parse, parseUncached: parseEffects, apply, describe };
})();


/* ═══════════════════════════ 3. STX — АДАПТЕР SILLYTAVERN ═══════════════════════════
 * Единственное место, которое знает, как устроен SillyTavern. Если в вашей сборке
 * что-то называется иначе (поля контекста, имена событий, сигнатуры генерации) —
 * правьте только этот модуль. Места, где нужна внимательность, помечены «ADAPT».
 */
const STX = (() => {
    let own = 0;                       // сколько наших генераций выполняется прямо сейчас
    let mainUntil = 0;                 // по событиям: до какого момента основной чат считается занятым
    let queue = Promise.resolve();     // наши генерации идут строго по одной
    let fallbackMeta = {};

    /** ADAPT: официальный способ получить API — SillyTavern.getContext() (ST ≥ 1.12). */
    const ctx = () => {
        const st = globalThis.SillyTavern;
        if (st && typeof st.getContext === 'function') return st.getContext();
        throw new Error('SillyTavern.getContext() недоступен — нужен SillyTavern 1.12 или новее.');
    };
    const safe = () => { try { return ctx(); } catch { return {}; } };
    /** ADAPT: в новых сборках — event_types, в старых — eventTypes. */
    const types = () => { const c = safe(); return c.event_types || c.eventTypes || {}; };

    /**
     * ADAPT: в старых сборках generateQuietPrompt/generateRaw принимают позиционные аргументы
     *   generateQuietPrompt(quiet_prompt, quietToLoud, skipWIAN, quietImage, quietName, responseLength, force_chid)
     *   generateRaw(prompt, api, instructOverride, quietToLoud, systemPrompt, responseLength, trimNames)
     * а в новых — один объект ({ quietPrompt, … } / { prompt, systemPrompt, … }).
     * Форму вызова определяем по числу параметров функции (у позиционных ≥ 2, у объектных 0–1).
     */
    function paramStyle(fn) {
        if (fn.length >= 2) return 'positional';
        let src = '';
        try { src = Function.prototype.toString.call(fn).slice(0, 400); } catch { /* ignore */ }
        return /quiet_prompt/.test(src) ? 'positional' : 'object';
    }

    /** ADAPT: кнопка «стоп» основного чата (#mes_stop) видна, пока ST что-то генерирует. */
    const domBusy = () => {
        const el = document.getElementById('mes_stop');
        return !!el && getComputedStyle(el).display !== 'none';
    };
    const mainBusy = () => own === 0 && (domBusy() || Date.now() < mainUntil);

    async function waitIdle(maxMs = 90000) {
        const t0 = Date.now();
        while (mainBusy() && Date.now() - t0 < maxMs) await U.sleep(350);
    }

    function withTimeout(promise, ms, onTimeout) {
        let t;
        const timeout = new Promise((_, reject) => {
            t = setTimeout(() => {
                try { onTimeout?.(); } catch { /* ignore */ }
                reject(new Error('Модель не ответила вовремя'));
            }, ms);
        });
        return Promise.race([promise, timeout]).finally(() => clearTimeout(t));
    }

    async function run(req) {
        await waitIdle();                       // не мешаем генерации в основном чате
        const c = ctx();
        own++;
        try {
            let out;
            if (req.mode === 'quiet') {
                const fn = c.generateQuietPrompt;
                out = paramStyle(fn) === 'object'
                    ? fn({ quietPrompt: req.prompt, quietToLoud: false, skipWIAN: false, responseLength: req.maxTokens })
                    : fn(req.prompt, false, false, null, null, req.maxTokens);
            } else {
                const fn = c.generateRaw;
                out = paramStyle(fn) === 'object'
                    ? fn({ prompt: req.prompt, systemPrompt: req.system, responseLength: req.maxTokens, instructOverride: false, quietToLoud: false })
                    : fn(req.prompt, null, false, false, req.system, req.maxTokens);
            }
            const text = await withTimeout(Promise.resolve(out), req.timeoutMs || 120000, () => c.stopGeneration?.());
            return typeof text === 'string' ? text : String(text ?? '');
        } finally {
            own--;
        }
    }

    return {
        ctx, safe,
        chat: () => safe().chat || [],
        /** ADAPT: chatMetadata меняется при смене чата — всегда берём заново, не кэшируем. */
        meta: () => safe().chatMetadata || fallbackMeta,
        chatId() {
            const c = safe();
            try { return c.getCurrentChatId?.() ?? c.chatId ?? null; } catch { return c.chatId ?? null; }
        },
        userName: () => safe().name1 || 'Вы',
        charName: () => safe().name2 || '',
        isGroup: () => !!safe().groupId,
        characters: () => (safe().characters || []).filter(Boolean),
        charByAvatar(av) { return STX.characters().find((ch) => ch.avatar === av) || null; },

        /** Персонаж(и) активного чата: один в обычном чате, все участники — в групповом. */
        activeChars() {
            const c = safe();
            if (c.groupId) {
                const g = (c.groups || []).find((x) => String(x.id) === String(c.groupId));
                return (g?.members || []).map((av) => STX.charByAvatar(av)).filter(Boolean);
            }
            const ch = c.characters?.[c.characterId];
            return ch ? [ch] : [];
        },

        /** ADAPT: миниатюра аватара. Если ST открыт не из корня домена, поправьте базовый путь. */
        avatarUrl(file) {
            if (!file) return '';
            const c = safe();
            try { if (typeof c.getThumbnailUrl === 'function') return c.getThumbnailUrl('avatar', file); } catch { /* fallback ниже */ }
            return `/thumbnail?type=avatar&file=${encodeURIComponent(file)}`;
        },

        /** Описание карточки (description / personality / scenario) для промпта в режиме raw. */
        cardText(ch, max = 1400) {
            if (!ch) return '';
            const user = STX.userName();
            const f = (k) => U.clean(U.macros(ch[k] ?? ch.data?.[k] ?? '', user, ch.name), 0);
            const parts = [['Description', f('description')], ['Personality', f('personality')], ['Scenario', f('scenario')]]
                .filter(([, v]) => v);
            const per = Math.floor(max / Math.max(1, parts.length));
            return parts.map(([k, v]) => `${k}: ${U.trunc(v, per)}`).join('\n');
        },

        /** ADAPT: описание текущей персоны игрока лежит в powerUserSettings.persona_description. */
        personaText() { return U.clean(safe().powerUserSettings?.persona_description || '', 600); },

        /** Выжимка последних сообщений основного чата («что сейчас происходит в сцене»). */
        digest(count, maxChars) {
            const chat = STX.chat(), out = [];
            for (let i = chat.length - 1; i >= 0 && out.length < count; i--) {
                const m = chat[i];
                if (!m || m.is_system) continue;      // скрытые (/hide) и системные не берём — как и сам ST
                const text = U.clean(m.mes, maxChars);
                if (text) out.push(`${m.name || (m.is_user ? STX.userName() : STX.charName())}: ${text}`);
            }
            return out.reverse();
        },

        /** Подписка на событие ST по короткому имени (MESSAGE_RECEIVED и т.п.). Неизвестные имена пропускаются. */
        on(name, fn) {
            const c = safe(), t = types()[name];
            if (!t || !c.eventSource?.on) return false;
            c.eventSource.on(t, fn);
            return true;
        },

        /** Следим, не занят ли основной чат: GENERATION_STARTED (кроме quiet и dry-run) … ENDED/STOPPED. */
        trackMain() {
            STX.on('GENERATION_STARTED', (type, _params, dryRun) => {
                if (type === 'quiet' || dryRun) return;
                mainUntil = Date.now() + 300000;
            });
            for (const n of ['GENERATION_ENDED', 'GENERATION_STOPPED', 'CHAT_CHANGED']) STX.on(n, () => { mainUntil = 0; });
        },

        saveSettings() { try { safe().saveSettingsDebounced?.(); } catch (e) { warn('saveSettings', e); } },
        /** ADAPT: сохранение метаданных чата. Без открытого чата сохранять нечего. */
        saveMeta() {
            if (!STX.chatId()) return;
            const c = safe();
            try { Promise.resolve((c.saveMetadata || c.saveMetadataDebounced)?.call(c)).catch((e) => warn('saveMetadata', e)); } catch (e) { warn('saveMetadata', e); }
        },
        toast(kind, msg) { try { globalThis.toastr?.[kind]?.(msg, 'RP Phone'); } catch { /* ignore */ } },

        canQuiet: () => typeof safe().generateQuietPrompt === 'function',
        canRaw: () => typeof safe().generateRaw === 'function',
        mainBusy,

        /** Генерация строго по одной; { mode: 'quiet' | 'raw', prompt, system, maxTokens }. Ничего не пишет в чат. */
        generate(req) {
            const job = queue.then(() => run(req));
            queue = job.catch(() => { /* цепочка не должна ломаться из-за одной ошибки */ });
            return job;
        },
    };
})();


/* ═══════════════════════════ 4. STORE: НАСТРОЙКИ И ДАННЫЕ ЧАТА ═══════════════════════════
 * Глобальное (extensionSettings[rp_phone]): тема, обои, параметры генерации, «общие» контакты.
 * Привязанное к чату (chatMetadata[rp_phone]): игровое время, контакты, переписки, звонки, заметки.
 * Благодаря этому у каждого сюжета свой телефон, а данные переезжают вместе с чатом
 * (экспорт, ветки, закладки). В основной массив `chat` ничего не пишется.
 */
const Store = (() => {
    let dirty = false;
    const flush = () => { if (!dirty) return; dirty = false; STX.saveMeta(); };
    const saveSoon = U.debounce(flush, 900);

    return {
        /** Настройки с подстановкой значений по умолчанию. */
        get cfg() {
            const c = STX.safe();
            const root = c.extensionSettings || (c.extensionSettings = {});
            if (!root[MODULE] || typeof root[MODULE] !== 'object') root[MODULE] = {};
            const s = root[MODULE];
            for (const [k, v] of Object.entries(DEFAULTS)) if (s[k] === undefined) s[k] = Array.isArray(v) ? [...v] : v;
            return s;
        },
        set(key, value) {
            Store.cfg[key] = value;
            STX.saveSettings();
            Bus.emit('settings', key);
        },
        /** Данные текущего чата, если они уже существуют (ничего не создаёт). */
        peek() {
            const m = STX.meta();
            return m && typeof m[MODULE] === 'object' ? m[MODULE] : null;
        },
        bucket() {
            const m = STX.meta();
            let b = m[MODULE];
            if (!b || typeof b !== 'object') b = m[MODULE] = { v: 1 };
            b.contacts ||= []; b.threads ||= {}; b.calls ||= []; b.notes ||= []; b.dismissed ||= [];
            if (!b.time || typeof b.time.base !== 'number') b.time = Clock.seed();
            return b;
        },
        save() { dirty = true; saveSoon(); },
        flush,
        touch(evt) { Store.save(); if (evt) Bus.emit(evt); },
        /** Полный сброс данных телефона в текущем чате (контакты, переписки, звонки, заметки, время). */
        reset() {
            delete STX.meta()[MODULE];
            Clock._tmp = null;
            Clock._dirty = true;
            Store.save();
            for (const evt of ['time', 'contacts', 'threads', 'calls', 'notes']) Bus.emit(evt);
        },
    };
})();

/* ── Контакты ── */
const Contacts = {
    raw() { return [...(Store.cfg.globalContacts || []), ...Store.bucket().contacts]; },

    /** Запись → готовый к показу контакт (имя и аватар карточек ST берутся «вживую»). */
    resolve(c) {
        const ch = c.kind === 'st' ? STX.charByAvatar(c.stAvatar) : null;
        const name = ch?.name || c.name || 'Без имени';
        const avatarUrl = c.avatar || (ch ? STX.avatarUrl(ch.avatar) : '');
        const active = c.kind === 'st' && STX.activeChars().some((a) => a.avatar === c.stAvatar);
        return { ...c, name, avatarUrl, ch, active, phone: c.phone || U.fakePhone(name) };
    },

    get(id) {
        const c = Contacts.raw().find((x) => x.id === id);
        return c ? Contacts.resolve(c) : null;
    },

    /** Активные персонажи чата подтягиваются в контакты автоматически (один раз). */
    syncActive() {
        const b = Store.bucket();
        let changed = false;
        for (const ch of STX.activeChars()) {
            if (b.dismissed.includes(ch.avatar)) continue;
            if (Contacts.raw().some((c) => c.kind === 'st' && c.stAvatar === ch.avatar)) continue;
            b.contacts.push({ id: `st_${U.hash(ch.avatar).toString(36)}`, kind: 'st', stAvatar: ch.avatar, name: ch.name, phone: U.fakePhone(ch.name), note: '', auto: true });
            changed = true;
        }
        if (changed) Store.save();
    },

    list() {
        Contacts.syncActive();
        return Contacts.raw().map((c) => Contacts.resolve(c))
            .sort((a, b) => (b.active - a.active) || a.name.localeCompare(b.name, 'ru'));
    },

    /** Создание и редактирование: data = { id?, kind, name, phone, username, avatar, note, stAvatar?, global } */
    save(data) {
        const cfg = Store.cfg, b = Store.bucket();
        const id = data.id || U.uid('c');
        const prev = Contacts.raw().find((x) => x.id === id) || {};
        const username = (data.username || '').trim();
        const rec = {
            ...prev, id,
            kind: data.kind || prev.kind || 'custom',
            name: (data.name || '').trim(),
            phone: (data.phone || '').trim(),
            username: username ? `@${username.replace(/^@+/, '')}` : '',
            avatar: (data.avatar || '').trim(),
            note: (data.note || '').trim(),
            global: !!data.global,
        };
        if (data.stAvatar) rec.stAvatar = data.stAvatar;
        cfg.globalContacts = (cfg.globalContacts || []).filter((x) => x.id !== id);
        b.contacts = b.contacts.filter((x) => x.id !== id);
        (rec.global ? cfg.globalContacts : b.contacts).push(rec);
        b.dismissed = b.dismissed.filter((av) => av !== rec.stAvatar);
        STX.saveSettings();
        Store.touch('contacts');
        return id;
    },

    remove(id) {
        const rec = Contacts.raw().find((x) => x.id === id);
        if (!rec) return;
        const cfg = Store.cfg, b = Store.bucket();
        cfg.globalContacts = (cfg.globalContacts || []).filter((x) => x.id !== id);
        b.contacts = b.contacts.filter((x) => x.id !== id);
        if (rec.kind === 'st' && rec.stAvatar && !b.dismissed.includes(rec.stAvatar)) b.dismissed.push(rec.stAvatar);
        delete b.threads[id];
        STX.saveSettings();
        Store.touch('contacts');
        Bus.emit('threads');
    },

    /** Персонажи из базы ST, которых ещё нет в контактах. */
    stCandidates() {
        const have = new Set(Contacts.raw().filter((c) => c.kind === 'st').map((c) => c.stAvatar));
        return STX.characters().filter((ch) => !have.has(ch.avatar));
    },

    addSt(avatar) {
        const ch = STX.charByAvatar(avatar);
        if (!ch) return null;
        return Contacts.save({ id: `st_${U.hash(avatar).toString(36)}`, kind: 'st', stAvatar: avatar, name: ch.name, phone: U.fakePhone(ch.name) });
    },

    findByPhone(input) {
        const d = U.digits(input);
        if (d.length < 5) return null;
        const tail = d.slice(-10);
        return Contacts.list().find((c) => { const cd = U.digits(c.phone); return cd && (cd === d || cd.slice(-10) === tail); }) || null;
    },
};

/* ── Переписки мессенджера ── */
const Threads = {
    viewing: null,     // id контакта, чья переписка открыта на экране
    hidden: true,      // телефон закрыт/свёрнут

    get: (id) => Store.peek()?.threads?.[id] || null,

    ensure(id) {
        const t = Store.bucket().threads;
        return t[id] || (t[id] = { messages: [], unread: 0, updated: Date.now() });
    },

    list() {
        const t = Store.peek()?.threads || {};
        return Object.entries(t).filter(([, v]) => v.messages?.length)
            .map(([id, v]) => ({ id, ...v })).sort((a, b) => b.updated - a.updated);
    },

    /** Добавляет сообщение. Входящее при закрытом телефоне/другом экране увеличивает счётчик непрочитанных. */
    push(id, { from, text, st }) {
        const th = Threads.ensure(id);
        const msg = { id: U.uid('m'), from, text, t: Clock.get(), r: Date.now(), st: st || (from === 'me' ? 'sent' : 'in') };
        th.messages.push(msg);
        if (th.messages.length > MAX_THREAD_MESSAGES) th.messages.splice(0, th.messages.length - MAX_THREAD_MESSAGES);
        th.updated = Date.now();
        const seen = !Threads.hidden && Threads.viewing === id;
        if (from === 'them') {
            if (!seen) th.unread = (th.unread || 0) + 1;
            Bus.emit('incoming', { contactId: id, text, seen });
        }
        Store.touch('threads');
        return msg;
    },

    /** Игрок открыл переписку. */
    seen(id) {
        const th = Threads.get(id);
        if (!th || !th.unread) return;
        th.unread = 0;
        Store.touch('threads');
    },

    /** Собеседник «прочитал» всё, что мы написали (две галочки). */
    readByThem(id) {
        const th = Threads.get(id);
        if (!th) return;
        let changed = false;
        for (const m of th.messages) if (m.from === 'me' && m.st !== 'read') { m.st = 'read'; changed = true; }
        if (changed) Store.touch('threads');
    },

    setStatus(id, msgId, st) {
        const m = Threads.get(id)?.messages.find((x) => x.id === msgId);
        if (m && m.st !== st) { m.st = st; Store.touch('threads'); }
    },

    clear(id) {
        const b = Store.bucket();
        if (b.threads[id]) { delete b.threads[id]; Store.touch('threads'); }
    },

    totalUnread() {
        const t = Store.peek()?.threads || {};
        return Object.values(t).reduce((s, v) => s + (v.unread || 0), 0);
    },
};

/* ── Журнал звонков ── */
const Calls = {
    list: () => Store.peek()?.calls || [],
    add(entry) {
        const b = Store.bucket();
        b.calls.unshift({ id: U.uid('call'), ...entry });
        if (b.calls.length > MAX_CALLS) b.calls.length = MAX_CALLS;
        Store.touch('calls');
    },
    clear() { Store.bucket().calls = []; Store.touch('calls'); },
};

/* ── Заметки ── */
const Notes = {
    list: () => [...(Store.peek()?.notes || [])].sort((a, b) => b.r - a.r),
    get: (id) => Store.bucket().notes.find((n) => n.id === id) || null,
    save({ id, title, text }) {
        const b = Store.bucket();
        let n = id && b.notes.find((x) => x.id === id);
        if (!n) { n = { id: U.uid('n'), t: Clock.get() }; b.notes.push(n); }
        n.title = (title || '').trim();
        n.text = text || '';
        n.r = Date.now();
        Store.touch('notes');
        return n.id;
    },
    remove(id) { const b = Store.bucket(); b.notes = b.notes.filter((n) => n.id !== id); Store.touch('notes'); },
};

/* ═══════════════════════════ 5. CLOCK: ИГРОВЫЕ ЧАСЫ ═══════════════════════════
 * Время — детерминированная свёртка: опорная точка (base, baseAt) + эффекты сообщений чата
 * начиная с индекса baseAt. Поэтому правка, свайп или удаление сообщения автоматически
 * пересчитывают часы, а относительные сдвиги («через 2 часа») никогда не применяются дважды.
 */
const Clock = {
    _dirty: true, _value: 0, _events: [], _sig: '', _tmp: null, _tmpFor: null,

    /**
     * Опорная точка нового чата: реальное «сейчас» и последние 600 сообщений истории.
     * Пока телефоном не пользовались, она живёт только в памяти — в файл чата ничего не пишется.
     * consume = true: точка переходит в данные чата (их создаёт Store.bucket()).
     */
    seed(consume = true) {
        const cid = STX.chatId();
        if (!Clock._tmp || Clock._tmpFor !== cid) {
            Clock._tmp = { base: GT.realNow(), baseAt: Math.max(0, STX.chat().length - 600) };
            Clock._tmpFor = cid;
        }
        const s = Clock._tmp;
        if (consume) Clock._tmp = null;
        return s;
    },

    /** Опорная точка этого чата (сохранённая или временная). */
    state() {
        const t = Store.peek()?.time;
        return t && typeof t.base === 'number' ? t : Clock.seed(false);
    },

    get() {
        if (Clock._dirty) Clock._recompute();
        return Clock._value;
    },
    events() { Clock.get(); return Clock._events; },
    label() { return GT.time(Clock.get(), Store.cfg.clock24); },

    /** Что-то в чате изменилось — пересчитаем (с задержкой, чтобы не считать на каждый чих). */
    mark() { Clock._dirty = true; Clock._notify(); },
    _notify: U.debounce(() => {
        const before = Clock._value, sig = Clock._sig;
        Clock._recompute();
        if (before !== Clock._value || sig !== Clock._sig) Bus.emit('time');
    }, 80),

    /** Ручная установка: сообщения, уже бывшие в чате, больше не влияют на часы. */
    setBase(ms) {
        Store.bucket();                       // создаёт данные чата и переносит в них опорную точку
        const st = Clock.state();
        st.base = ms;
        st.baseAt = STX.chat().length;
        st.manual = true;                     // время суток задано пользователем — «голое» 14:30 из чата считаем следующим по ходу сюжета
        Store.save();
        Clock._dirty = true;
        Bus.emit('time');
    },

    _recompute() {
        const st = Clock.state(), chat = STX.chat(), cfg = Store.cfg;
        if (st.baseAt > chat.length) st.baseAt = chat.length;   // чат стал короче — не теряем счёт
        let t = st.base;
        const events = [];
        if (cfg.autoTime) {
            const tick = (cfg.tickMinutes || 0) * MIN;
            const ctx = { tod: !!st.manual, fresh: false };      // время суток «известно», только если его задал пользователь
            for (let i = Math.max(0, st.baseAt); i < chat.length; i++) {
                const m = chat[i];
                if (!m || m.is_system) continue;
                t += tick;
                for (const e of TimeParse.parse(m.mes, { fuzzyMinutes: cfg.fuzzyMinutes })) {
                    const next = TimeParse.apply(t, e, ctx);
                    if (next !== t) { events.push({ i, name: m.name, label: TimeParse.describe(e), src: e.src, at: next }); t = next; }
                }
            }
        }
        Clock._value = t;
        Clock._events = events.slice(-8);
        Clock._sig = `${events.length}:${events.at(-1)?.at ?? ''}`;
        Clock._dirty = false;
    },
};


/* ═══════════════════════════ 6. ПРОМПТЫ И ТИХАЯ ГЕНЕРАЦИЯ ═══════════════════════════
 * Всё, что телефон «говорит» от лица собеседников, идёт через STX.generate:
 *   quiet → generateQuietPrompt (контекст ST: карточка, лорбук, пресет, история чата + наша инструкция)
 *   raw   → generateRaw          (только то, что соберём сами: карточка + выжимка чата + переписка)
 * Оба режима используют quietToLoud = false, то есть НЕ создают сообщений в основном чате.
 */
const Prompts = (() => {
    const when = (t) => `${GT.weekday(t)}, ${GT.dateLong(t)}, ${GT.time(t, true)}`;

    function rules(kind, name, user) {
        if (kind === 'call') {
            return [
                '[PHONE CALL — SIDE CHANNEL]',
                `Right now you are NOT continuing the main roleplay scene. You are writing as ${name} on a live voice phone call with ${user}. This call is a separate channel and is not narrated in the scene.`,
                'Rules:',
                `1. Output ONLY what ${name} says out loud next: 1–3 short spoken sentences (under 45 words).`,
                `2. Natural spoken language that fits ${name}'s personality, mood and relationship with ${user}. Brief reactions and hesitations are fine if they suit the character.`,
                '3. No narration, no *actions*, no (stage directions), no quotation marks, no speaker labels, no out-of-character notes.',
                '4. Stay consistent with the current story situation, the in-game date/time and what has already been said on this call.',
                `5. Reply in the language of the conversation. Never write ${user}'s lines.`,
            ].join('\n');
        }
        return [
            '[PHONE MESSENGER — SIDE CHANNEL]',
            `Right now you are NOT continuing the main roleplay scene. You are writing as ${name}, texting ${user} in a messenger app on a smartphone. This text chat is a separate channel and is not narrated in the scene.`,
            'Rules:',
            `1. Output ONLY ${name}'s next text message(s): 1–3 short messages, each on its own line.`,
            `2. Authentic texting style that fits ${name}'s personality, mood and relationship with ${user}. Emoji and slang only if they suit the character.`,
            '3. No narration, no *actions*, no quotation marks, no speaker labels, no timestamps, no out-of-character notes.',
            '4. Stay consistent with the current story situation, the in-game date/time and what was said earlier in this chat.',
            `5. Reply in the language of the conversation. Never write ${user}'s messages.`,
        ].join('\n');
    }

    /** Кто такой собеседник. В режиме quiet карточка активного персонажа уже есть в контексте ST. */
    function profile(c, mode, user) {
        const lines = [`About ${c.name}:`];
        if (c.unknown) {
            lines.push(`${c.name} is a person ${user} does not know (a stranger, a wrong number or a business — improvise something plausible for the setting).`);
        } else if (c.ch && mode === 'raw') {
            lines.push(STX.cardText(c.ch, 1400));
        } else if (c.ch && c.active) {
            lines.push('(Their full character card is already in your context above.)');
        }
        if (c.note) lines.push(`Notes: ${c.note}`);
        const persona = STX.personaText();
        if (persona) lines.push(`About ${user} (the player's character): ${persona}`);
        return lines.join('\n');
    }

    function story() {
        const cfg = Store.cfg;
        const d = STX.digest(cfg.digestMessages, cfg.digestChars);
        if (!d.length) return '';
        return `Story context — the latest events of the main roleplay (for awareness only; do not quote or continue them):\n${d.join('\n')}`;
    }

    function assemble(kind, c, mode, tail) {
        const cfg = Store.cfg, user = STX.userName();
        const body = [
            `In-game date and time right now: ${when(Clock.get())}.`,
            profile(c, mode, user),
            story(),
            ...tail,
            cfg.extraInstruction && `Additional instruction from the player: ${cfg.extraInstruction}`,
        ].filter(Boolean).join('\n\n');
        const r = rules(kind, c.name, user);
        // quiet: у нас единственный канал — сам промпт, поэтому правила идут в его начало; raw: правила → system.
        return mode === 'quiet' ? { prompt: `${r}\n\n${body}`, system: '' } : { prompt: body, system: r };
    }

    return {
        messenger(c, thread, mode) {
            const user = STX.userName();
            const hist = thread.messages.slice(-Store.cfg.historyMessages)
                .map((m) => `[${GT.time(m.t, true)}] ${m.from === 'me' ? user : c.name}: ${U.clean(m.text, 700)}`);
            return assemble('messenger', c, mode, [
                `Messenger conversation so far (timestamps are in-game time):\n${hist.join('\n') || '(no messages yet)'}`,
                `Now write ${c.name}'s next message(s) to ${user}.`,
            ]);
        },

        call(c, lines, mode, greet) {
            const user = STX.userName();
            const tr = lines.map((l) => `${l.from === 'me' ? user : c.name}: ${U.clean(l.text, 500)}`);
            const ask = greet
                ? `${user} has just called ${c.name}, and ${c.name} has just picked up the phone. Write ${c.name}'s first words as they answer the call.`
                : `Now write what ${c.name} says next.`;
            return assemble('call', c, mode, [
                tr.length ? `The call so far:\n${tr.join('\n')}` : '',
                ask,
            ]);
        },
    };
})();

/** Чистка ответов модели: без <think>, подписей, звёздочек и дописанных за игрока реплик. */
const Sanitize = (() => {
    const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const ACTION_ONLY = /^\s*[*_][^*_\n]+[*_]\s*$/;

    function lines(text, name, user) {
        let s = String(text ?? '')
            .replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '').replace(/<think(?:ing)?>[\s\S]*$/i, '')
            .replace(/\r/g, '').trim();
        const userRe = new RegExp(`^\\s*(?:\\[[^\\]]*\\]\\s*)?${esc(user)}\\s*[:：]`, 'i');
        const nameRe = new RegExp(`^\\s*(?:\\[[^\\]]*\\]\\s*)?(?:${esc(name)}|\\{\\{char\\}\\})\\s*[:：]\\s*`, 'i');
        const out = [];
        for (const raw of s.split('\n')) {
            if (userRe.test(raw)) break;                 // модель начала писать за игрока — отрезаем
            const line = raw.replace(nameRe, '').trim();
            if (line) out.push(line);
        }
        return out;
    }

    const unwrap = (s) => s.replace(/^["«“„]\s*([\s\S]*?)\s*["»”“]$/, '$1').trim();

    return {
        /** Мессенджер → массив коротких сообщений-пузырей. */
        messenger(text, name, user) {
            let ls = lines(text, name, user);
            const spoken = ls.filter((l) => !ACTION_ONLY.test(l));
            if (spoken.length) ls = spoken;
            return ls
                .map((l) => unwrap(l.replace(/\*[^*\n]{1,80}\*/g, '').trim()) || unwrap(l.replace(/[*_]/g, '')))
                .filter(Boolean).slice(0, 5).map((l) => U.trunc(l, 900));
        },
        /** Звонок → одна устная реплика для субтитров. */
        speech(text, name, user) {
            const s = lines(text, name, user).join(' ')
                .replace(/\*[^*\n]{1,120}\*/g, ' ').replace(/\[[^\]\n]{1,120}\]/g, ' ').replace(/\s+/g, ' ').trim();
            return U.trunc(unwrap(s), 700);
        },
    };
})();

const Gen = (() => {
    let epoch = 0;                         // растёт при смене чата: «опоздавшие» ответы выбрасываются
    const running = new Set();
    const followUp = new Set();
    Bus.on('chat', () => { epoch++; });

    /** Выбор режима: auto → quiet для активного персонажа обычного чата, raw для остальных. */
    function pickMode(c) {
        let want = Store.cfg.genMode;
        if (want === 'auto') want = (!STX.isGroup() && c.active) ? 'quiet' : 'raw';
        if (want === 'quiet' && !STX.canQuiet()) want = 'raw';
        if (want === 'raw' && !STX.canRaw()) want = 'quiet';
        if (want === 'quiet' ? !STX.canQuiet() : !STX.canRaw()) {
            throw new Error('В этой сборке SillyTavern нет generateQuietPrompt / generateRaw.');
        }
        return want;
    }

    async function deliver(contactId, parts, myEpoch) {
        for (let i = 0; i < parts.length; i++) {
            if (i > 0 && Store.cfg.typingDelay) await U.sleep(U.clamp(350 + parts[i].length * 22, 500, 2200));
            if (myEpoch !== epoch) return;
            if (i === 0) Threads.readByThem(contactId);
            Threads.push(contactId, { from: 'them', text: parts[i] });
        }
    }

    return {
        isTyping: (id) => running.has(id),

        /** Ответ собеседника в мессенджере. Повторные вызовы во время генерации схлопываются в один дозапрос. */
        async reply(contactId) {
            if (running.has(contactId)) { followUp.add(contactId); return; }
            running.add(contactId);
            Bus.emit('typing', contactId);
            const myEpoch = epoch;
            try {
                do {
                    followUp.delete(contactId);
                    const contact = Contacts.get(contactId), thread = Threads.get(contactId);
                    if (!contact || !thread) break;
                    const mode = pickMode(contact);
                    const { prompt, system } = Prompts.messenger(contact, thread, mode);
                    const raw = await STX.generate({ mode, prompt, system, maxTokens: Store.cfg.respLen });
                    if (myEpoch !== epoch) return;
                    const parts = Sanitize.messenger(raw, contact.name, STX.userName());
                    if (!parts.length) throw new Error('Модель вернула пустой ответ');
                    await deliver(contactId, parts, myEpoch);
                } while (followUp.has(contactId) && myEpoch === epoch);
            } catch (e) {
                warn('ошибка ответа в мессенджере', e);
                if (myEpoch === epoch) {
                    const last = [...(Threads.get(contactId)?.messages || [])].reverse().find((m) => m.from === 'me');
                    if (last) Threads.setStatus(contactId, last.id, 'error');
                    STX.toast('error', `Не удалось получить ответ: ${e.message || e}`);
                }
            } finally {
                running.delete(contactId);
                Bus.emit('typing', contactId);
            }
        },

        /** Реплика собеседника в звонке. contact может быть «неизвестным» ({ unknown: true, name }). */
        async callLine(contact, lines, greet) {
            const myEpoch = epoch;
            const mode = pickMode(contact);
            const { prompt, system } = Prompts.call(contact, lines, mode, greet);
            const raw = await STX.generate({ mode, prompt, system, maxTokens: Math.min(Store.cfg.respLen, 220) });
            if (myEpoch !== epoch) return null;
            const text = Sanitize.speech(raw, contact.name, STX.userName());
            if (!text) throw new Error('Пустая реплика');
            return text;
        },
    };
})();


/* ═══════════════════════════ 7. ОБОЛОЧКА ТЕЛЕФОНА ═══════════════════════════ */

/** Реестр экранов: name → (params, v) => HTMLElement. Заполняется приложениями ниже. */
const VIEWS = {};

/* ── Общие элементы интерфейса ── */
const UI = {
    avatar(c, size = 40) {
        const el = h('div', {
            class: 'rpp-ava',
            style: { width: `${size}px`, height: `${size}px`, fontSize: `${Math.round(size * 0.38)}px`, background: U.avatarGradient(c.name) },
        }, U.initials(c.name));
        if (c.avatarUrl) {
            const img = h('img', { class: 'rpp-ava-img', src: c.avatarUrl, alt: '', loading: 'lazy', draggable: false });
            img.addEventListener('error', () => img.remove());
            el.append(img);
        }
        return el;
    },

    iconBtn(icon, label, onClick, extra = '') {
        return h('button', { class: `rpp-icon-btn ${extra}`.trim(), type: 'button', title: label, 'aria-label': label, onClick }, ico(icon));
    },

    btn(label, { icon, kind = 'primary', onClick, full = false } = {}) {
        return h('button', { class: `rpp-btn rpp-btn-${kind}${full ? ' rpp-btn-full' : ''}`, type: 'button', onClick }, icon ? ico(icon) : null, label);
    },

    appBar({ title, sub, back = true, right = [], center }) {
        return h('header', { class: 'rpp-appbar' },
            back
                ? h('button', { class: 'rpp-back', type: 'button', 'aria-label': 'Назад', onClick: () => Phone.nav.pop() }, ico('chevron-left'), h('span', {}, 'Назад'))
                : h('span', { class: 'rpp-appbar-spacer' }),
            center || h('div', { class: 'rpp-appbar-title' }, h('b', {}, title), sub ? h('small', {}, sub) : null),
            h('div', { class: 'rpp-appbar-right' }, right));
    },

    empty(icon, text, sub) {
        return h('div', { class: 'rpp-empty' }, ico(icon), h('p', {}, text), sub ? h('small', {}, sub) : null);
    },

    search(placeholder, onInput) {
        const input = h('input', { class: 'rpp-search-input', type: 'search', placeholder, autocomplete: 'off', onInput: (e) => onInput(e.target.value) });
        return h('div', { class: 'rpp-search' }, ico('magnifying-glass'), input);
    },

    field(label, input, hint) {
        return h('label', { class: 'rpp-field' }, h('span', { class: 'rpp-field-label' }, label), input, hint ? h('small', { class: 'rpp-field-hint' }, hint) : null);
    },

    input({ value = '', placeholder = '', type = 'text', maxLength = 200 } = {}) {
        return h('input', { class: 'rpp-input', type, value, placeholder, maxLength, autocomplete: 'off', spellcheck: false });
    },

    textarea({ value = '', placeholder = '', rows = 3, maxLength = 4000 } = {}) {
        return h('textarea', { class: 'rpp-input rpp-textarea', value, placeholder, rows, maxLength });
    },

    select(options, value, onChange) {
        const sel = h('select', { class: 'rpp-input', onChange: (e) => onChange(e.target.value) },
            options.map(([val, label]) => h('option', { value: val, selected: val === value }, label)));
        return sel;
    },

    /** Строка с переключателем. */
    toggle(label, checked, onChange, hint) {
        const cb = h('input', { type: 'checkbox', class: 'rpp-switch-cb', checked: !!checked, onChange: (e) => onChange(e.target.checked) });
        return h('label', { class: 'rpp-row rpp-row-switch' },
            h('span', { class: 'rpp-row-text' }, h('span', {}, label), hint ? h('small', {}, hint) : null),
            cb, h('span', { class: 'rpp-switch', 'aria-hidden': 'true' }));
    },

    /** Сегментированный переключатель. */
    segmented(options, value, onChange) {
        const wrap = h('div', { class: 'rpp-seg', role: 'group' });
        for (const [val, label] of options) {
            wrap.append(h('button', {
                type: 'button', class: `rpp-seg-btn${val === value ? ' rpp-on' : ''}`,
                onClick: () => { wrap.querySelectorAll('.rpp-seg-btn').forEach((b) => b.classList.remove('rpp-on')); wrap.querySelector(`[data-v="${val}"]`).classList.add('rpp-on'); onChange(val); },
                dataset: { v: val },
            }, label));
        }
        return wrap;
    },
};

/* ── Шторки (bottom sheets) внутри экрана телефона ── */
const Sheets = (() => {
    const stack = [];
    let layer = null;

    function open({ title = '', content, footer, tall = false, onClose }) {
        const entry = { closed: false };
        const backdrop = h('div', { class: 'rpp-backdrop', onClick: () => entry.close() });
        const body = h('div', { class: 'rpp-sheet-body' }, content);
        const sheet = h('div', { class: `rpp-sheet${tall ? ' rpp-sheet-tall' : ''}`, role: 'dialog', 'aria-label': title },
            h('div', { class: 'rpp-grab' }),
            h('div', { class: 'rpp-sheet-head' },
                h('div', { class: 'rpp-sheet-title' }, title),
                UI.iconBtn('xmark', 'Закрыть', () => entry.close())),
            body,
            footer ? h('div', { class: 'rpp-sheet-foot' }, footer) : null);
        layer.append(backdrop, sheet);
        requestAnimationFrame(() => requestAnimationFrame(() => { backdrop.classList.add('rpp-on'); sheet.classList.add('rpp-on'); }));
        entry.body = body;
        entry.close = () => {
            if (entry.closed) return;
            entry.closed = true;
            const i = stack.indexOf(entry);
            if (i >= 0) stack.splice(i, 1);
            backdrop.classList.remove('rpp-on');
            sheet.classList.remove('rpp-on');
            setTimeout(() => { backdrop.remove(); sheet.remove(); }, 220);
            try { onClose?.(); } catch (e) { warn(e); }
        };
        stack.push(entry);
        return entry;
    }

    function confirm({ title = 'Подтвердите', text = '', ok = 'Да', cancel = 'Отмена', danger = false }) {
        return new Promise((resolve) => {
            let done = false;
            const finish = (v) => { if (done) return; done = true; sh.close(); resolve(v); };
            const sh = open({
                title,
                content: h('p', { class: 'rpp-confirm-text' }, text),
                footer: [UI.btn(cancel, { kind: 'ghost', onClick: () => finish(false) }), UI.btn(ok, { kind: danger ? 'danger' : 'primary', onClick: () => finish(true) })],
                onClose: () => finish(false),
            });
        });
    }

    return {
        attach(el) { layer = el; },
        open, confirm,
        closeTop() { stack.at(-1)?.close(); return stack.length > 0; },
        closeAll() { [...stack].forEach((s) => s.close()); },
        count: () => stack.length,
    };
})();

/* ── Окно телефона ── */
const Phone = (() => {
    let root, phone, fab, wall, statusTime, viewport, bannerBox, toastBox, fabBadge, homeSection;
    let isOpen = false;
    const stack = [];

    /* позиционирование и перетаскивание */

    function placeAt(el, x, y) {
        const maxX = Math.max(0, innerWidth - el.offsetWidth), maxY = Math.max(0, innerHeight - el.offsetHeight);
        el.style.left = `${U.clamp(Math.round(x), 0, maxX)}px`;
        el.style.top = `${U.clamp(Math.round(y), 0, maxY)}px`;
    }

    function restorePos(el, key, fallback) {
        const p = U.lsGet(key, null);
        const pos = p && Number.isFinite(p.x) && Number.isFinite(p.y) ? p : fallback();
        placeAt(el, pos.x, pos.y);
    }

    /** Перетаскивание мышью и касанием за «ручку»; короткое касание без движения считается тапом. */
    function makeDraggable(handle, target, { key, onTap, ignore }) {
        let drag = null;
        handle.addEventListener('pointerdown', (e) => {
            if (e.pointerType === 'mouse' && e.button !== 0) return;
            if (ignore && e.target.closest(ignore)) return;
            const r = target.getBoundingClientRect();
            drag = { id: e.pointerId, x: e.clientX, y: e.clientY, left: r.left, top: r.top, moved: false };
            try { handle.setPointerCapture(e.pointerId); } catch { /* ignore */ }
        });
        handle.addEventListener('pointermove', (e) => {
            if (!drag || e.pointerId !== drag.id) return;
            const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
            if (!drag.moved && Math.hypot(dx, dy) < 5) return;
            drag.moved = true;
            target.classList.add('rpp-dragging');
            placeAt(target, drag.left + dx, drag.top + dy);
            e.preventDefault();
        });
        const end = (e) => {
            if (!drag || e.pointerId !== drag.id) return;
            const { moved } = drag;
            drag = null;
            try { handle.releasePointerCapture(e.pointerId); } catch { /* ignore */ }
            target.classList.remove('rpp-dragging');
            if (moved) { const r = target.getBoundingClientRect(); U.lsSet(key, { x: Math.round(r.left), y: Math.round(r.top) }); }
            else if (e.type === 'pointerup') onTap?.(e);
        };
        handle.addEventListener('pointerup', end);
        handle.addEventListener('pointercancel', end);
    }

    /* внешний вид */

    function applyTheme() {
        const c = Store.cfg;
        root.classList.toggle('rpp-theme-light', c.theme === 'light');
        root.classList.toggle('rpp-theme-dark', c.theme !== 'light');
        wall.removeAttribute('style');
        const url = (c.customWallpaper || '').trim();
        if (url) {
            wall.style.backgroundImage = `url("${url.replace(/["\\\n]/g, encodeURIComponent)}")`;
            wall.style.backgroundSize = 'cover';
            wall.style.backgroundPosition = 'center';
        } else {
            wall.style.background = (WALLPAPERS[c.wallpaper] || WALLPAPERS.aurora).css;
        }
    }

    const updateStatus = () => { if (statusTime) statusTime.textContent = Clock.label(); };

    function updateBadges() {
        const n = Threads.totalUnread();
        fabBadge.textContent = n > 99 ? '99+' : String(n);
        fabBadge.hidden = !n;
    }

    const fabDefault = () => ({ x: innerWidth - fab.offsetWidth - 18, y: innerHeight - fab.offsetHeight - 120 });

    function refreshFab() {
        const c = Store.cfg, wasHidden = fab.hidden;
        fab.hidden = isOpen || !c.enabled || !c.showFab;
        if (wasHidden && !fab.hidden) restorePos(fab, LS_FAB, fabDefault);     // кнопка появилась — ставим на сохранённое место
    }

    /* навигация */

    const chrome = () => { root.dataset.screen = stack.length ? stack.at(-1).name : 'home'; };

    const nav = {
        push(name, params = {}) {
            const factory = VIEWS[name];
            if (!factory) return null;
            if (!isOpen) open();
            const top = stack.at(-1);
            if (top && top.name === name && JSON.stringify(top.params) === JSON.stringify(params)) return top;
            const disposers = [];
            let entry = null;
            const v = {
                params, nav,
                on: (evt, fn) => { disposers.push(Bus.on(evt, fn)); },
                onDestroy: (fn) => { disposers.push(fn); },
                /** Закрыть именно этот экран, даже если поверх него уже открыт другой. */
                close: () => { if (entry) nav.remove(entry); },
            };
            let content;
            try { content = factory(params, v); } catch (e) {
                warn(`ошибка при открытии экрана «${name}»`, e);
                disposers.forEach((d) => { try { d(); } catch { /* ignore */ } });
                toast('Не удалось открыть экран');
                return null;
            }
            const section = h('section', { class: 'rpp-view rpp-enter', dataset: { view: name } }, content);
            viewport.append(section);
            entry = { name, params, section, disposers };
            stack.push(entry);
            requestAnimationFrame(() => requestAnimationFrame(() => section.classList.remove('rpp-enter')));
            chrome();
            return entry;
        },
        /** Убрать конкретный экран из стека (не обязательно верхний). */
        remove(entry) {
            const i = stack.indexOf(entry);
            if (i < 0) return false;
            stack.splice(i, 1);
            if (i === stack.length) Sheets.closeAll();       // убрали верхний экран — его шторки больше не нужны
            for (const d of entry.disposers) { try { d(); } catch (err) { warn(err); } }
            entry.section.classList.add('rpp-leave');
            setTimeout(() => entry.section.remove(), 230);
            chrome();
            return true;
        },
        pop() {
            const e = stack.at(-1);
            return e ? nav.remove(e) : false;
        },
        home() { Sheets.closeAll(); while (stack.length) nav.pop(); },
        depth: () => stack.length,
        top: () => stack.at(-1) || null,
        list: () => stack.map((e) => ({ name: e.name, params: e.params })),
    };

    /* уведомления внутри телефона */

    function toast(text) {
        if (!isOpen) { STX.toast('info', text); return; }
        const el = h('div', { class: 'rpp-toast' }, text);
        toastBox.append(el);
        setTimeout(() => el.classList.add('rpp-toast-out'), 2200);
        setTimeout(() => el.remove(), 2500);
    }

    function banner({ title, text, contact, onClick }) {
        while (bannerBox.children.length >= 2) bannerBox.firstChild.remove();
        const el = h('button', { class: 'rpp-notif', type: 'button' },
            UI.avatar(contact || { name: title }, 34),
            h('div', { class: 'rpp-notif-text' }, h('b', {}, title), h('span', {}, U.trunc(text, 90))));
        el.addEventListener('click', () => { el.remove(); onClick?.(); });
        bannerBox.append(el);
        setTimeout(() => el.classList.add('rpp-notif-out'), 4300);
        setTimeout(() => el.remove(), 4600);
    }

    /* открыть / свернуть */

    function open() {
        if (!Store.cfg.enabled) return;
        isOpen = true;
        Threads.hidden = false;
        if (Threads.viewing) Threads.seen(Threads.viewing);   // переписка уже открыта на экране — пришедшее в свёрнутом телефоне прочитано
        phone.hidden = false;
        restorePos(phone, LS_PHONE, () => ({ x: innerWidth - phone.offsetWidth - 16, y: innerHeight - phone.offsetHeight - 16 }));
        phone.classList.remove('rpp-pop');
        void phone.offsetWidth;                        // перезапуск анимации появления
        phone.classList.add('rpp-pop');
        Contacts.syncActive();
        updateStatus();
        refreshFab();
        U.lsSet(LS_UI, { open: true });
        Bus.emit('phone', true);
    }

    function minimize() {
        isOpen = false;
        Threads.hidden = true;
        Sheets.closeAll();
        phone.hidden = true;
        refreshFab();
        U.lsSet(LS_UI, { open: false });
        Bus.emit('phone', false);
    }

    function resetPosition() {
        try { localStorage.removeItem(LS_PHONE); localStorage.removeItem(LS_FAB); } catch { /* ignore */ }
        if (isOpen) placeAt(phone, innerWidth - phone.offsetWidth - 16, innerHeight - phone.offsetHeight - 16);
        if (!fab.hidden) { const p = fabDefault(); placeAt(fab, p.x, p.y); }
    }

    /* сборка DOM */

    function build() {
        wall = h('div', { class: 'rpp-wall' });
        statusTime = h('span', { class: 'rpp-sb-time' }, '--:--');
        const statusbar = h('div', { class: 'rpp-statusbar', title: 'Потяните, чтобы переместить телефон' },
            statusTime,
            h('span', { class: 'rpp-sb-notch' }),
            h('span', { class: 'rpp-sb-right' },
                ico('signal'), ico('wifi'), ico('battery-three-quarters'),
                h('button', { class: 'rpp-sb-btn', type: 'button', title: 'Свернуть', 'aria-label': 'Свернуть', onClick: minimize }, ico('minus'))));
        viewport = h('div', { class: 'rpp-viewport' });
        bannerBox = h('div', { class: 'rpp-banners' });
        toastBox = h('div', { class: 'rpp-toasts' });
        const sheetLayer = h('div', { class: 'rpp-sheetlayer' });
        Sheets.attach(sheetLayer);
        const homebar = h('button', {
            class: 'rpp-homebar', type: 'button', 'aria-label': 'На главный экран',
            onClick: () => { if (Sheets.count()) Sheets.closeAll(); else nav.home(); },
        }, h('span', {}));

        phone = h('div', { class: 'rpp-phone', role: 'dialog', 'aria-label': 'RP Phone', hidden: true },
            h('div', { class: 'rpp-screen' }, wall, viewport, statusbar, bannerBox, toastBox, sheetLayer, homebar));

        fabBadge = h('span', { class: 'rpp-fab-badge', hidden: true });
        fab = h('button', { class: 'rpp-fab', type: 'button', title: 'Открыть телефон', 'aria-label': 'Открыть телефон', hidden: true },
            ico('mobile-screen'), fabBadge);
        fab.addEventListener('click', (e) => { if (e.detail === 0) open(); });    // с клавиатуры (Enter/Space)

        root = h('div', { id: 'rpp-root', class: 'rpp-root rpp-theme-dark', dataset: { screen: 'home' } }, phone, fab);
        // Клавиши внутри телефона не должны срабатывать как горячие клавиши SillyTavern.
        root.addEventListener('keydown', (e) => { if (e.key === 'Escape' && Sheets.closeTop()) e.preventDefault(); });
        for (const ev of ['keydown', 'keyup', 'keypress']) root.addEventListener(ev, (e) => e.stopPropagation());
        document.body.append(root);

        makeDraggable(statusbar, phone, { key: LS_PHONE, ignore: '.rpp-sb-btn' });
        makeDraggable(fab, fab, { key: LS_FAB, onTap: open });

        homeSection = h('section', { class: 'rpp-view rpp-home-view', dataset: { view: 'home' } });
        viewport.append(homeSection);
        homeSection.append(VIEWS.home({}, { params: {}, nav, on: (e, fn) => Bus.on(e, fn), onDestroy() { /* главный экран живёт всегда */ }, close() { /* и не закрывается */ } }));
    }

    function onResize() {
        if (!phone.hidden) placeAt(phone, phone.offsetLeft, phone.offsetTop);
        if (!fab.hidden) placeAt(fab, fab.offsetLeft, fab.offsetTop);
    }

    function init() {
        build();
        applyTheme();
        Bus.on('time', updateStatus);
        Bus.on('threads', updateBadges);
        Bus.on('settings', () => { applyTheme(); updateStatus(); refreshFab(); if (!Store.cfg.enabled && isOpen) minimize(); });
        Bus.on('chat', () => { nav.home(); updateStatus(); updateBadges(); });
        Bus.on('incoming', ({ contactId, text, seen }) => {
            if (seen) return;
            const contact = Contacts.get(contactId);
            if (!contact) return;
            if (isOpen) {
                banner({ title: contact.name, text, contact, onClick: () => { nav.home(); nav.push('chats'); nav.push('chat', { contactId }); } });
            } else {
                fab.classList.remove('rpp-fab-ping');
                void fab.offsetWidth;
                fab.classList.add('rpp-fab-ping');
            }
        });
        addEventListener('resize', U.debounce(onResize, 120));
        updateBadges();
        refreshFab();
        if (U.lsGet(LS_UI, {}).open && Store.cfg.enabled) open();
    }

    return {
        init, open, minimize, nav, toast, banner, applyTheme, resetPosition, updateStatus, updateBadges, refreshFab,
        toggle() { if (isOpen) minimize(); else open(); },
        isOpen: () => isOpen,
    };
})();


/* ═══════════════════════════ 8. ПРИЛОЖЕНИЯ ═══════════════════════════ */

const APPS = [
    { id: 'messenger', name: 'Мессенджер', icon: 'paper-plane', bg: 'linear-gradient(135deg,#3fb6ec,#1f8fd0)', view: 'chats', badge: () => Threads.totalUnread() },
    { id: 'phone', name: 'Телефон', icon: 'phone', bg: 'linear-gradient(135deg,#5ddc6f,#2fae45)', view: 'dialer' },
    { id: 'contacts', name: 'Контакты', icon: 'address-book', bg: 'linear-gradient(135deg,#ffb454,#ff8a1f)', view: 'contacts' },
    { id: 'notes', name: 'Заметки', icon: 'note-sticky', bg: 'linear-gradient(135deg,#ffe36a,#f3bf00)', view: 'notes' },
    { id: 'settings', name: 'Настройки', icon: 'gear', bg: 'linear-gradient(135deg,#a3a9b5,#6c7482)', view: 'settings' },
];

/** Время реплики/сообщения: сегодня — часы, раньше — дата. */
function stampLabel(t) {
    return GT.dayKey(t) === GT.dayKey(Clock.get()) ? GT.time(t, Store.cfg.clock24) : GT.dateShort(t);
}

/** Открыть переписку; если пришли в профиль из неё же — просто вернуться назад. */
function openChat(contactId) {
    const l = Phone.nav.list(), n = l.length;
    if (n >= 2 && l[n - 1].name === 'contact' && l[n - 2].name === 'chat' && l[n - 2].params.contactId === contactId) { Phone.nav.pop(); return; }
    Phone.nav.push('chat', { contactId });
}

/** Шторка выбора контакта (новый чат, звонок и т.д.). */
function pickContact(onPick, { title = 'Выберите контакт' } = {}) {
    let q = '';
    const list = h('div', { class: 'rpp-list' });
    const render = () => {
        clear(list);
        const rows = Contacts.list().filter((c) => !q || c.name.toLowerCase().includes(q) || U.digits(c.phone).includes(U.digits(q) || '\u0000'));
        if (!rows.length) {
            list.append(UI.empty('address-book', q ? 'Ничего не найдено' : 'Контактов пока нет', q ? '' : 'Добавьте контакт в приложении «Контакты»'));
            return;
        }
        for (const c of rows) {
            list.append(h('button', { class: 'rpp-contact-row', type: 'button', onClick: () => { sh.close(); onPick(c); } },
                UI.avatar(c, 40),
                h('div', { class: 'rpp-contact-main' }, h('b', {}, c.name), h('small', {}, c.phone))));
        }
    };
    const sh = Sheets.open({ title, tall: true, content: [UI.search('Поиск контактов', (val) => { q = val.trim().toLowerCase(); render(); }), list] });
    render();
}

/* ── Главный экран ── */
VIEWS.home = (params, v) => {
    const wTime = h('div', { class: 'rpp-widget-time' });
    const wDay = h('div', { class: 'rpp-widget-day' });
    const wDate = h('div', { class: 'rpp-widget-date' });
    const widget = h('button', { class: 'rpp-widget', type: 'button', title: 'Настроить игровое время и дату', onClick: openTimeSheet },
        wTime, wDay, wDate, h('span', { class: 'rpp-widget-edit' }, ico('pen'), 'игровое время'));

    const badges = new Map();
    const grid = h('div', { class: 'rpp-grid' });
    for (const app of APPS) {
        const badge = h('span', { class: 'rpp-app-badge', hidden: true });
        badges.set(app.id, badge);
        grid.append(h('button', { class: 'rpp-appicon', type: 'button', onClick: () => Phone.nav.push(app.view) },
            h('span', { class: 'rpp-appicon-ico', style: { background: app.bg } }, ico(app.icon), badge),
            h('span', { class: 'rpp-appicon-name' }, app.name)));
    }

    const refresh = () => {
        const t = Clock.get();
        wTime.textContent = GT.time(t, Store.cfg.clock24);
        wDay.textContent = GT.weekday(t);
        wDate.textContent = GT.dateLong(t);
        for (const app of APPS) {
            if (!app.badge) continue;
            const n = app.badge(), b = badges.get(app.id);
            b.textContent = n > 99 ? '99+' : String(n);
            b.hidden = !n;
        }
    };
    for (const ev of ['time', 'threads', 'settings', 'chat', 'phone']) v.on(ev, refresh);
    refresh();
    return h('div', { class: 'rpp-page rpp-home' }, widget, grid);
};

/* ── Шторка «Игровое время» (клик по виджету часов) ── */
function openTimeSheet() {
    const cur = GT.toInputs(Clock.get());
    const dateIn = h('input', { class: 'rpp-input', type: 'date', value: cur.date });
    const timeIn = h('input', { class: 'rpp-input', type: 'time', value: cur.time, step: 60 });
    const log = h('div', { class: 'rpp-events' });

    const fillLog = () => {
        clear(log);
        const ev = Clock.events().slice(-5).reverse();
        if (!ev.length) {
            log.append(h('p', { class: 'rpp-hint' }, Store.cfg.autoTime
                ? 'Пока в тексте чата не найдено указаний на время — часы стоят на опорной точке.'
                : 'Автоподстройка выключена.'));
            return;
        }
        for (const e of ev) {
            log.append(h('div', { class: 'rpp-event' },
                h('div', { class: 'rpp-event-top' }, h('b', {}, e.label), h('span', {}, `${GT.dateShort(e.at)}, ${GT.time(e.at, Store.cfg.clock24)}`)),
                h('small', {}, `#${e.i + 1} ${e.name || ''}: «${U.trunc(e.src, 60)}»`)));
        }
    };

    const apply = () => {
        const ms = GT.fromInputs(dateIn.value, timeIn.value);
        if (ms == null) { Phone.toast('Укажите дату'); return; }
        Clock.setBase(ms);
        sh.close();
        Phone.toast('Игровое время обновлено');
    };
    const useReal = () => {
        const i = GT.toInputs(GT.realNow());
        dateIn.value = i.date;
        timeIn.value = i.time;
    };

    const sh = Sheets.open({
        title: 'Игровое время',
        tall: true,
        content: [
            h('p', { class: 'rpp-hint' }, 'Время и дата подстраиваются под текст чата («в 8 утра», «через два часа», «15 октября»). Задайте стартовое значение или поправьте вручную: сообщения, уже написанные в чате, после этого на часы не влияют.'),
            h('div', { class: 'rpp-row2' }, UI.field('Дата', dateIn), UI.field('Время', timeIn)),
            UI.toggle('Подстраивать под текст чата', Store.cfg.autoTime, (on) => { Store.set('autoTime', on); Clock.mark(); setTimeout(fillLog, 120); }),
            h('div', { class: 'rpp-sec-title' }, 'Последние найденные в чате изменения'),
            log,
        ],
        footer: [UI.btn('Реальное время', { kind: 'ghost', icon: 'clock', onClick: useReal }), UI.btn('Применить', { icon: 'check', onClick: apply })],
    });
    fillLog();
}


/* ── Мессенджер (в стиле Telegram): список чатов ── */
VIEWS.chats = (params, v) => {
    let q = '';
    const list = h('div', { class: 'rpp-list' });

    const render = () => {
        clear(list);
        const rows = Threads.list()
            .map((t) => ({ t, c: Contacts.get(t.id) }))
            .filter(({ t, c }) => c && (!q || c.name.toLowerCase().includes(q) || (t.messages.at(-1)?.text || '').toLowerCase().includes(q)));
        if (!rows.length) {
            list.append(UI.empty('paper-plane', q ? 'Ничего не найдено' : 'Пока нет переписок', q ? '' : 'Нажмите «новый чат» вверху, чтобы написать кому-нибудь'));
            return;
        }
        for (const { t, c } of rows) {
            const last = t.messages.at(-1);
            list.append(h('button', { class: 'rpp-chat-row', type: 'button', onClick: () => openChat(c.id) },
                UI.avatar(c, 48),
                h('div', { class: 'rpp-chat-main' },
                    h('div', { class: 'rpp-chat-top' }, h('b', {}, c.name), h('time', {}, stampLabel(last.t))),
                    h('div', { class: 'rpp-chat-bottom' },
                        Gen.isTyping(c.id)
                            ? h('span', { class: 'rpp-chat-preview rpp-typing' }, 'печатает…')
                            : h('span', { class: 'rpp-chat-preview' }, `${last.from === 'me' ? 'Вы: ' : ''}${last.text}`),
                        t.unread ? h('span', { class: 'rpp-unread' }, t.unread > 99 ? '99+' : t.unread) : null))));
        }
    };
    for (const ev of ['threads', 'contacts', 'typing', 'time', 'settings']) v.on(ev, render);
    render();

    return h('div', { class: 'rpp-page' },
        UI.appBar({ title: 'Чаты', right: [UI.iconBtn('pen-to-square', 'Новый чат', () => pickContact((c) => openChat(c.id), { title: 'Новый чат' }))] }),
        UI.search('Поиск по чатам', (val) => { q = val.trim().toLowerCase(); render(); }),
        list);
};

/* ── Экран переписки ── */
VIEWS.chat = ({ contactId }, v) => {
    if (!Contacts.get(contactId)) throw new Error('Контакт не найден');
    Threads.viewing = contactId;
    v.onDestroy(() => { if (Threads.viewing === contactId) Threads.viewing = null; });
    Threads.seen(contactId);

    const nameEl = h('b'), statusEl = h('small'), avaSlot = h('span', { class: 'rpp-chat-ava' });
    const list = h('div', { class: 'rpp-msgs' });
    const typingBubble = h('div', { class: 'rpp-msg rpp-in rpp-tail' }, h('div', { class: 'rpp-bubble rpp-typing-bubble' }, h('i'), h('i'), h('i')));

    const head = h('header', { class: 'rpp-appbar rpp-chat-head' },
        h('button', { class: 'rpp-back rpp-back-ico', type: 'button', 'aria-label': 'Назад', onClick: () => Phone.nav.pop() }, ico('chevron-left')),
        h('button', { class: 'rpp-chat-who', type: 'button', title: 'Профиль', onClick: () => Phone.nav.push('contact', { contactId }) },
            avaSlot, h('span', { class: 'rpp-chat-name' }, nameEl, statusEl)),
        h('div', { class: 'rpp-appbar-right' },
            UI.iconBtn('phone', 'Позвонить', () => Phone.nav.push('call', { contactId })),
            UI.iconBtn('circle-info', 'Профиль контакта', () => Phone.nav.push('contact', { contactId }))));

    const renderHead = () => {
        const c = Contacts.get(contactId);
        if (!c) { v.close(); return; }                 // контакт удалили — закрываем именно этот экран
        const typing = Gen.isTyping(contactId);
        nameEl.textContent = c.name;
        statusEl.textContent = typing ? 'печатает…' : 'в сети';
        statusEl.classList.toggle('rpp-typing', typing);
        clear(avaSlot).append(UI.avatar(c, 36));
    };

    const retry = (m) => { Threads.setStatus(contactId, m.id, 'sent'); Gen.reply(contactId); };

    /** tail: последнее сообщение в серии от одного отправителя — только у него рисуется «хвостик». */
    const bubble = (m, tail) => {
        const mine = m.from === 'me';
        const tick = mine ? ico(m.st === 'read' ? 'check-double' : m.st === 'error' ? 'circle-exclamation' : 'check', `rpp-tick rpp-tick-${m.st}`) : null;
        const el = h('div', { class: `rpp-msg ${mine ? 'rpp-out' : 'rpp-in'}${tail ? ' rpp-tail' : ''}${m.st === 'error' ? ' rpp-err' : ''}` },
            h('div', { class: 'rpp-bubble' },
                h('span', { class: 'rpp-text' }, m.text),
                h('span', { class: 'rpp-meta' }, GT.time(m.t, Store.cfg.clock24), tick)));
        if (mine && m.st === 'error') {
            el.append(h('button', { class: 'rpp-retry', type: 'button', onClick: () => retry(m) }, ico('rotate-right'), 'Не отправлено — повторить'));
        }
        return el;
    };

    let first = true;
    const renderMsgs = () => {
        const stick = first || list.scrollHeight - list.scrollTop - list.clientHeight < 70;
        clear(list);
        let lastDay = null;
        const msgs = Threads.get(contactId)?.messages || [];
        msgs.forEach((m, i) => {
            const day = GT.dayKey(m.t), next = msgs[i + 1];
            if (day !== lastDay) { list.append(h('div', { class: 'rpp-daysep' }, h('span', {}, GT.dateLong(m.t)))); lastDay = day; }
            list.append(bubble(m, !next || next.from !== m.from || GT.dayKey(next.t) !== day));
        });
        if (Gen.isTyping(contactId)) list.append(typingBubble);
        if (!list.children.length) list.append(UI.empty('comments', 'Напишите первое сообщение', 'Ответ придёт от лица персонажа с учётом текущей сцены'));
        if (stick) {
            list.scrollTop = list.scrollHeight;
            if (first) requestAnimationFrame(() => { list.scrollTop = list.scrollHeight; });
        }
        first = false;
    };

    const input = h('textarea', { class: 'rpp-composer-input', rows: 1, placeholder: 'Сообщение', maxLength: 2000 });
    const autosize = () => { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, 96)}px`; };
    const send = () => {
        const text = input.value.trim();
        if (!text) return;
        input.value = '';
        autosize();
        Threads.push(contactId, { from: 'me', text });   // только в хранилище телефона — не в основной чат
        Gen.reply(contactId);
    };
    input.addEventListener('input', autosize);
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(); } });

    v.on('threads', renderMsgs);
    v.on('settings', renderMsgs);
    v.on('typing', (id) => { if (id === contactId) { renderHead(); renderMsgs(); } });
    v.on('contacts', renderHead);
    v.on('phone', (open) => { if (open) Threads.seen(contactId); });

    renderHead();
    renderMsgs();
    return h('div', { class: 'rpp-page rpp-page-chat' },
        head, list,
        h('div', { class: 'rpp-composer' }, input, h('button', { class: 'rpp-send', type: 'button', 'aria-label': 'Отправить', onClick: send }, ico('paper-plane'))));
};


/* ── Приложение «Телефон»: контакты / недавние / клавиатура ── */
let dialerTab = 'recents';

/** Набрать номер: известный номер → звонок контакту, иначе — «неизвестный абонент». */
function dial(number) {
    const n = String(number || '').trim();
    if (U.digits(n).length < 3) { Phone.toast('Введите номер'); return; }
    const c = Contacts.findByPhone(n);
    Phone.nav.push('call', c ? { contactId: c.id } : { number: n });
}

/** Запись журнала: время, длительность и вся лента субтитров. */
function openCallDetails(e) {
    const c = Contacts.get(e.contactId);
    const lines = (e.lines || []).map((l) => h('div', { class: `rpp-sub rpp-sub-${l.from}` },
        h('small', {}, l.from === 'me' ? STX.userName() : e.name), h('span', {}, l.text)));
    const footer = [UI.btn('Позвонить', { icon: 'phone', onClick: () => { sh.close(); if (c) Phone.nav.push('call', { contactId: c.id }); else dial(e.number); } })];
    if (!c && e.number) footer.unshift(UI.btn('В контакты', { kind: 'ghost', icon: 'user-plus', onClick: () => { sh.close(); openContactEditor({ phone: e.number }); } }));
    const sh = Sheets.open({
        title: e.name,
        tall: true,
        content: [
            h('p', { class: 'rpp-hint' }, `${GT.dateLong(e.t)}, ${GT.time(e.t, Store.cfg.clock24)} · ${e.answered ? `разговор ${U.fmtDuration(e.dur)}` : 'не отвечен'}`),
            lines.length ? h('div', { class: 'rpp-transcript' }, lines) : h('p', { class: 'rpp-hint' }, 'Разговора не было.'),
        ],
        footer,
    });
}

VIEWS.dialer = (params, v) => {
    const body = h('div', { class: 'rpp-dialer-body' });
    let number = '', q = '';
    const TABS = [['contacts', 'Контакты', 'user'], ['recents', 'Недавние', 'clock-rotate-left'], ['keypad', 'Клавиатура', 'keyboard']];
    const tabBar = h('nav', { class: 'rpp-tabs' }, TABS.map(([id, label, icon]) =>
        h('button', { class: 'rpp-tab', type: 'button', dataset: { tab: id }, onClick: () => { dialerTab = id; render(); } }, ico(icon), h('span', {}, label))));

    const renderContacts = () => {
        const list = h('div', { class: 'rpp-list' });
        const fill = () => {
            clear(list);
            const rows = Contacts.list().filter((c) => !q || c.name.toLowerCase().includes(q) || U.digits(c.phone).includes(U.digits(q) || '\u0000'));
            if (!rows.length) { list.append(UI.empty('address-book', q ? 'Ничего не найдено' : 'Контактов пока нет', q ? '' : 'Добавьте контакт в приложении «Контакты»')); return; }
            for (const c of rows) {
                list.append(h('div', { class: 'rpp-contact-row' },
                    h('button', { class: 'rpp-contact-hit', type: 'button', onClick: () => Phone.nav.push('contact', { contactId: c.id }) },
                        UI.avatar(c, 40), h('span', { class: 'rpp-contact-main' }, h('b', {}, c.name), h('small', {}, c.phone))),
                    UI.iconBtn('phone', `Позвонить: ${c.name}`, () => Phone.nav.push('call', { contactId: c.id }), 'rpp-call-btn')));
            }
        };
        const search = UI.search('Поиск контактов', (val) => { q = val.trim().toLowerCase(); fill(); });   // обновляем только список, поле остаётся в фокусе
        search.querySelector('input').value = q;
        body.append(search, list);
        fill();
    };

    const renderRecents = () => {
        const calls = Calls.list();
        if (!calls.length) { body.append(UI.empty('clock-rotate-left', 'Звонков пока не было', 'Наберите номер или выберите контакт')); return; }
        const list = h('div', { class: 'rpp-list' });
        for (const e of calls) {
            list.append(h('button', { class: `rpp-call-row${e.answered ? '' : ' rpp-missed'}`, type: 'button', onClick: () => openCallDetails(e) },
                UI.avatar({ name: e.name, avatarUrl: Contacts.get(e.contactId)?.avatarUrl || '' }, 40),
                h('span', { class: 'rpp-contact-main' }, h('b', {}, e.name),
                    h('small', {}, e.answered ? `↗ Исходящий · ${U.fmtDuration(e.dur)}` : '↗ Не отвечен')),
                h('time', {}, stampLabel(e.t))));
        }
        body.append(list, h('div', { class: 'rpp-list-foot' }, UI.btn('Очистить журнал', {
            kind: 'ghost', icon: 'trash',
            onClick: async () => { if (await Sheets.confirm({ title: 'Очистить журнал?', text: 'Все записи звонков и их субтитры будут удалены.', ok: 'Очистить', danger: true })) Calls.clear(); },
        })));
    };

    const renderKeypad = () => {
        const display = h('div', { class: 'rpp-dial-display' });
        const who = h('div', { class: 'rpp-dial-who' });
        const upd = () => {
            display.textContent = number || ' ';
            who.textContent = (number && Contacts.findByPhone(number)?.name) || ' ';
        };
        const press = (k) => { if (number.length < 20) number += k; upd(); };
        const key = (k, extra = '') => h('button', { class: `rpp-key ${extra}`.trim(), type: 'button', onClick: () => press(k) }, k);
        body.append(h('div', { class: 'rpp-keypad' },
            display, who,
            h('div', { class: 'rpp-keys' }, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'].map((k) => key(k))),
            h('div', { class: 'rpp-keys rpp-keys-act' },
                h('button', { class: 'rpp-key rpp-key-aux', type: 'button', 'aria-label': 'Плюс', onClick: () => { if (!number) press('+'); } }, '+'),
                h('button', { class: 'rpp-key rpp-key-call', type: 'button', 'aria-label': 'Позвонить', onClick: () => dial(number) }, ico('phone')),
                h('button', { class: 'rpp-key rpp-key-aux', type: 'button', 'aria-label': 'Стереть', onClick: () => { number = number.slice(0, -1); upd(); } }, ico('delete-left')))));
        upd();
    };

    const render = () => {
        clear(body);
        for (const b of tabBar.children) b.classList.toggle('rpp-on', b.dataset.tab === dialerTab);
        ({ contacts: renderContacts, recents: renderRecents, keypad: renderKeypad })[dialerTab]();
    };
    v.on('calls', () => { if (dialerTab === 'recents') render(); });
    v.on('contacts', () => { if (dialerTab === 'contacts') render(); });
    render();

    return h('div', { class: 'rpp-page rpp-page-dialer' }, UI.appBar({ title: 'Телефон' }), body, tabBar);
};

/* ── Экран активного вызова ──
 * Звонок идёт только внутри телефона: реплики собеседника генерируются тихим запросом,
 * показываются как субтитры и сохраняются в журнал «Недавние». В основной чат — ничего.
 */
VIEWS.call = (params, v) => {
    const known = params.contactId ? Contacts.get(params.contactId) : null;
    const callee = known || { id: null, name: params.number || 'Неизвестный номер', phone: params.number || '', avatarUrl: '', unknown: true, ch: null, active: false, note: '' };
    const lines = [];
    const startGame = Clock.get();
    let phase = 'ringing', connectedAt = 0, ticker = null, ringTimer = null;
    let finished = false, muted = false, speaker = false, waiting = false;

    const statusEl = h('div', { class: 'rpp-call-status' }, 'Вызов…');
    const subs = h('div', { class: 'rpp-subs' });
    const input = h('input', { class: 'rpp-call-input', type: 'text', maxLength: 400, autocomplete: 'off', placeholder: 'Что вы скажете?' });
    const sayBtn = h('button', { class: 'rpp-say', type: 'button', onClick: () => say() }, ico('microphone'), 'Сказать');
    const ctrl = (icon, label, onClick, cls = '') => h('button', { class: `rpp-ctrl ${cls}`.trim(), type: 'button', onClick },
        h('span', { class: 'rpp-ctrl-ico' }, ico(icon)), h('small', {}, label));
    const micBtn = ctrl('microphone', 'Микрофон', () => { muted = !muted; refresh(); });
    const spkBtn = ctrl('volume-high', 'Динамик', () => { speaker = !speaker; refresh(); Phone.toast(speaker ? 'Громкая связь включена' : 'Громкая связь выключена'); });
    const endBtn = ctrl('phone-slash', 'Завершить', () => finish(true), 'rpp-ctrl-end');
    const page = h('div', { class: 'rpp-page rpp-call rpp-ringing' });

    const renderSubs = () => {
        clear(subs);
        for (const l of lines.slice(-8)) {
            subs.append(h('div', { class: `rpp-sub rpp-sub-${l.from}` }, h('small', {}, l.from === 'me' ? STX.userName() : callee.name), h('span', {}, l.text)));
        }
        if (waiting) subs.append(h('div', { class: 'rpp-sub rpp-sub-them' }, h('small', {}, callee.name), h('span', { class: 'rpp-dots' }, h('i'), h('i'), h('i'))));
        subs.scrollTop = subs.scrollHeight;
    };

    function refresh() {
        const live = phase === 'connected';
        page.classList.toggle('rpp-ringing', phase === 'ringing');
        page.classList.toggle('rpp-connected', live);
        page.classList.toggle('rpp-ended', phase === 'ended');
        micBtn.classList.toggle('rpp-on', muted);
        micBtn.querySelector('i').className = `fa-solid fa-microphone${muted ? '-slash' : ''}`;
        spkBtn.classList.toggle('rpp-on', speaker);
        input.disabled = !live || muted || waiting;
        sayBtn.disabled = input.disabled;
        input.placeholder = muted ? 'Микрофон выключен' : waiting ? 'Собеседник отвечает…' : 'Что вы скажете?';
        renderSubs();
    }

    async function converse(greet) {
        waiting = true;
        refresh();
        try {
            const text = await Gen.callLine(callee, lines, greet);
            if (finished) return;
            if (text) lines.push({ from: 'them', text });
        } catch (e) {
            if (finished) return;
            warn('звонок: ошибка генерации', e);
            STX.toast('error', `Собеседник не ответил: ${e.message || e}`);
        } finally {
            waiting = false;
            if (!finished) { refresh(); input.focus(); }
        }
    }

    function say() {
        const text = input.value.trim();
        if (!text || phase !== 'connected' || waiting || muted) return;
        input.value = '';
        lines.push({ from: 'me', text });
        converse(false);
    }

    function connect() {
        if (finished) return;
        phase = 'connected';
        connectedAt = Date.now();
        const tick = () => { statusEl.textContent = U.fmtDuration((Date.now() - connectedAt) / 1000); };
        ticker = setInterval(tick, 1000);
        tick();
        refresh();
        if (Store.cfg.callGreets) converse(true); else input.focus();
    }

    function finish(hangup) {
        if (finished) return;
        finished = true;
        clearTimeout(ringTimer);
        clearInterval(ticker);
        const answered = phase === 'connected';
        const dur = answered ? Math.round((Date.now() - connectedAt) / 1000) : 0;
        Calls.add({ contactId: callee.id, name: callee.name, number: callee.phone, dir: 'out', t: startGame, answered, dur, lines: lines.slice(-60) });
        phase = 'ended';
        statusEl.textContent = answered ? `Вызов завершён · ${U.fmtDuration(dur)}` : 'Вызов отменён';
        refresh();
        if (hangup) setTimeout(() => v.close(), 900);      // закрываем именно экран звонка, даже если игрок успел уйти
    }
    v.onDestroy(() => finish(false));          // уход на главный экран завершает звонок и пишет его в журнал

    input.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); say(); } });
    page.append(
        h('div', { class: 'rpp-call-top' },
            h('div', { class: 'rpp-call-ava' }, UI.avatar(callee, 92)),
            h('div', { class: 'rpp-call-name' }, callee.name),
            h('div', { class: 'rpp-call-num' }, callee.phone || ' '),
            statusEl),
        subs,
        h('div', { class: 'rpp-say-row' }, input, sayBtn),
        h('div', { class: 'rpp-ctrls' }, micBtn, spkBtn, endBtn));
    refresh();
    ringTimer = setTimeout(connect, 1600 + Math.random() * 1800);
    return page;
};


/* ── Контакты ── */

/** Для аватаров и обоев разрешены только http(s), data:image и пути от корня сайта (никаких javascript:). */
function safeUrl(url) {
    const u = String(url || '').trim();
    return /^(?:https?:\/\/|data:image\/|\/(?!\/))/i.test(u) ? u : '';
}

const contactSub = (c) => [c.phone, c.username].filter(Boolean).join(' · ');
const chip = (text, on = false) => h('span', { class: `rpp-chip${on ? ' rpp-chip-on' : ''}` }, text);
const matchContact = (c, q) => !q || c.name.toLowerCase().includes(q) || (c.username || '').toLowerCase().includes(q)
    || U.digits(c.phone).includes(U.digits(q) || '\u0000');

VIEWS.contacts = (params, v) => {
    let q = '';
    const list = h('div', { class: 'rpp-list' });

    const fill = () => {
        clear(list);
        const rows = Contacts.list().filter((c) => matchContact(c, q));
        if (!rows.length) {
            list.append(UI.empty('address-book', q ? 'Ничего не найдено' : 'Контактов пока нет',
                q ? '' : 'Добавьте контакт кнопкой «+» или выберите персонажа SillyTavern'));
            return;
        }
        for (const c of rows) {
            list.append(h('div', { class: 'rpp-contact-row' },
                h('button', { class: 'rpp-contact-hit', type: 'button', onClick: () => Phone.nav.push('contact', { contactId: c.id }) },
                    UI.avatar(c, 42),
                    h('span', { class: 'rpp-contact-main' },
                        h('b', {}, c.name),
                        h('small', {}, c.active ? chip('в сцене', true) : null, h('span', { class: 'rpp-ellipsis' }, contactSub(c))))),
                UI.iconBtn('message', `Написать: ${c.name}`, () => openChat(c.id), 'rpp-msg-btn'),
                UI.iconBtn('phone', `Позвонить: ${c.name}`, () => Phone.nav.push('call', { contactId: c.id }), 'rpp-call-btn')));
        }
    };
    v.on('contacts', fill);
    fill();

    return h('div', { class: 'rpp-page' },
        UI.appBar({
            title: 'Контакты',
            right: [
                UI.iconBtn('users', 'Персонажи SillyTavern', openStPicker),
                UI.iconBtn('user-plus', 'Новый контакт', () => openContactEditor()),
            ],
        }),
        UI.search('Поиск по контактам', (val) => { q = val.trim().toLowerCase(); fill(); }),
        list);
};

/* ── Профиль контакта ── */
VIEWS.contact = ({ contactId }, v) => {
    if (!Contacts.get(contactId)) throw new Error('Контакт не найден');
    const body = h('div', { class: 'rpp-scroll rpp-profile' });

    const act = (icon, label, onClick) => h('button', { class: 'rpp-act', type: 'button', onClick },
        h('span', { class: 'rpp-act-ico' }, ico(icon)), h('small', {}, label));
    const kv = (label, value, cls = '') => h('div', { class: `rpp-kv ${cls}`.trim() }, h('small', {}, label), h('span', {}, value));

    const render = () => {
        const c = Contacts.get(contactId);
        if (!c) { v.close(); return; }
        const desc = c.ch ? U.clean(U.macros(c.ch.description ?? c.ch.data?.description ?? '', STX.userName(), c.name), 500) : '';
        const hasThread = !!Threads.get(contactId)?.messages?.length;

        clear(body).append(
            h('div', { class: 'rpp-profile-head' },
                UI.avatar(c, 92),
                h('h2', { class: 'rpp-profile-name' }, c.name),
                h('div', { class: 'rpp-chips' },
                    chip(c.kind === 'st' ? 'Персонаж SillyTavern' : 'Свой контакт'),
                    c.active ? chip('в сцене', true) : null,
                    c.global ? chip('во всех чатах') : null)),
            h('div', { class: 'rpp-actions' },
                act('message', 'Написать', () => openChat(c.id)),
                act('phone', 'Позвонить', () => Phone.nav.push('call', { contactId: c.id })),
                act('pen', 'Изменить', () => openContactEditor(c))),
            h('div', { class: 'rpp-card' },
                kv('Номер', c.phone),
                c.username ? kv('Имя пользователя', c.username) : null,
                desc ? kv('Описание', desc, 'rpp-kv-long') : null,
                c.note
                    ? kv('Заметка для ИИ', c.note, 'rpp-kv-long')
                    : kv('Заметка для ИИ', 'Пока пусто. Добавьте пару строк — кто это и как общается, — и ответы станут точнее.', 'rpp-kv-long rpp-kv-dim')),
            h('div', { class: 'rpp-stack' },
                hasThread ? UI.btn('Очистить переписку', {
                    kind: 'ghost', icon: 'broom', full: true,
                    onClick: async () => {
                        if (await Sheets.confirm({ title: 'Очистить переписку?', text: `Все сообщения с «${c.name}» будут удалены.`, ok: 'Очистить', danger: true })) {
                            Threads.clear(contactId);
                            Phone.toast('Переписка очищена');
                        }
                    },
                }) : null,
                UI.btn('Удалить контакт', {
                    kind: 'danger', icon: 'trash', full: true,
                    onClick: async () => {
                        const extra = c.kind === 'st' ? ' Сам персонаж в SillyTavern останется нетронутым — его можно снова добавить в контакты.' : '';
                        if (await Sheets.confirm({ title: 'Удалить контакт?', text: `«${c.name}» и вся переписка с этим контактом будут удалены.${extra}`, ok: 'Удалить', danger: true })) {
                            Contacts.remove(contactId);          // экран закроется сам по событию «contacts»
                            Phone.toast('Контакт удалён');
                        }
                    },
                })));
    };
    v.on('contacts', render);
    v.on('threads', render);
    render();

    return h('div', { class: 'rpp-page' }, UI.appBar({ title: 'Контакт' }), body);
};

/* ── Шторка: добавить персонажа SillyTavern в контакты ── */
function openStPicker() {
    let q = '';
    const list = h('div', { class: 'rpp-list' });
    const LIMIT = 60;

    const fill = () => {
        clear(list);
        const all = Contacts.stCandidates();
        const rows = all.filter((ch) => !q || String(ch.name || '').toLowerCase().includes(q));
        if (!rows.length) {
            list.append(UI.empty('users', all.length ? 'Ничего не найдено' : 'Все персонажи уже в контактах', all.length ? '' : 'Других персонажей в SillyTavern нет'));
            return;
        }
        for (const ch of rows.slice(0, LIMIT)) {
            const info = U.trunc(U.clean(U.macros(ch.description ?? ch.data?.description ?? '', STX.userName(), ch.name)), 70);
            list.append(h('div', { class: 'rpp-contact-row' },
                h('div', { class: 'rpp-contact-hit' },
                    UI.avatar({ name: ch.name, avatarUrl: STX.avatarUrl(ch.avatar) }, 40),
                    h('span', { class: 'rpp-contact-main' }, h('b', {}, ch.name), h('small', {}, info || ' '))),
                UI.iconBtn('plus', `Добавить: ${ch.name}`, () => {
                    Contacts.addSt(ch.avatar);
                    Phone.toast(`«${ch.name}» добавлен в контакты`);
                    fill();
                }, 'rpp-add-btn')));
        }
        if (rows.length > LIMIT) list.append(h('p', { class: 'rpp-hint rpp-center' }, `Показаны первые ${LIMIT} из ${rows.length} — уточните поиск.`));
    };

    Sheets.open({
        title: 'Персонажи SillyTavern',
        tall: true,
        content: [UI.search('Поиск персонажа', (val) => { q = val.trim().toLowerCase(); fill(); }), list],
    });
    fill();
}

/* ── Шторка: создать / изменить контакт ──
 * init — готовый контакт (редактирование) или заготовка вроде { phone } (новый).
 * У персонажа SillyTavern имя берётся из карточки и здесь не меняется.
 */
function openContactEditor(init = {}, { onSaved } = {}) {
    const editing = !!init.id;
    const isSt = init.kind === 'st';
    let isGlobal = !!init.global;

    const name = UI.input({ value: init.name || '', placeholder: 'Например, Алиса', maxLength: 60 });
    const phone = UI.input({ value: init.phone || '', placeholder: 'Пусто — номер создастся сам', type: 'tel', maxLength: 24 });
    const uname = UI.input({ value: String(init.username || '').replace(/^@+/, ''), placeholder: 'username (без @)', maxLength: 32 });
    const avatar = UI.input({ value: init.avatar || '', placeholder: 'https://…', type: 'url', maxLength: 600 });
    const note = UI.textarea({ value: init.note || '', placeholder: 'Кто это, характер, манера писать, как относится к вам…', rows: 4, maxLength: 1500 });
    if (isSt) name.disabled = true;

    const save = () => {
        const nm = isSt ? init.name : name.value.trim();
        if (!nm) { Phone.toast('Укажите имя'); name.focus(); return; }
        const av = avatar.value.trim();
        if (av && !safeUrl(av)) { Phone.toast('Аватар: нужна ссылка http(s):// или data:image'); avatar.focus(); return; }
        const id = Contacts.save({
            id: init.id, kind: init.kind || 'custom', stAvatar: init.stAvatar,
            name: nm, phone: phone.value, username: uname.value, avatar: av, note: note.value, global: isGlobal,
        });
        sh.close();
        Phone.toast(editing ? 'Контакт обновлён' : 'Контакт добавлен');
        onSaved?.(id);
    };
    for (const el of [name, phone, uname, avatar]) {
        el.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); save(); } });
    }

    const sh = Sheets.open({
        title: editing ? 'Изменить контакт' : 'Новый контакт',
        tall: true,
        content: [
            UI.field('Имя', name, isSt ? 'Имя берётся из карточки персонажа SillyTavern' : ''),
            UI.field('Номер телефона', phone),
            UI.field('Имя пользователя', uname, 'Показывается как @username'),
            UI.field(isSt ? 'Свой аватар (URL)' : 'Аватар (URL)', avatar, isSt ? 'Пусто — аватар карточки' : 'Пусто — будут инициалы'),
            UI.field('Заметка для ИИ', note, 'Эти сведения получает модель, когда пишет за этого человека'),
            UI.toggle('Доступен во всех чатах', isGlobal, (on) => { isGlobal = on; }, 'Иначе — только в этом чате'),
        ],
        footer: [UI.btn('Отмена', { kind: 'ghost', onClick: () => sh.close() }), UI.btn('Сохранить', { icon: 'check', onClick: save })],
    });
    if (!isSt && !editing) setTimeout(() => name.focus(), 280);
    return sh;
}


/* ── Заметки (лежат в данных чата, как и всё остальное) ── */

const noteLines = (n) => String(n.text || '').split('\n').map((l) => l.trim()).filter(Boolean);
const noteTitle = (n) => (n.title || '').trim() || U.trunc(noteLines(n)[0] || '', 40) || 'Без названия';
const notePreview = (n) => U.trunc((n.title ? noteLines(n)[0] : noteLines(n)[1]) || '', 70);

VIEWS.notes = (params, v) => {
    let q = '';
    const list = h('div', { class: 'rpp-list' });

    const fill = () => {
        clear(list);
        const rows = Notes.list().filter((n) => !q || `${n.title} ${n.text}`.toLowerCase().includes(q));
        if (!rows.length) {
            list.append(UI.empty('note-sticky', q ? 'Ничего не найдено' : 'Заметок пока нет', q ? '' : 'Нажмите «+», чтобы записать мысль, адрес или улику'));
            return;
        }
        for (const n of rows) {
            list.append(h('button', { class: 'rpp-note-row', type: 'button', onClick: () => Phone.nav.push('note', { noteId: n.id }) },
                h('b', {}, noteTitle(n)),
                h('span', { class: 'rpp-note-meta' }, h('time', {}, stampLabel(n.t)), h('span', { class: 'rpp-ellipsis' }, notePreview(n)))));
        }
    };
    v.on('notes', fill);
    fill();

    return h('div', { class: 'rpp-page' },
        UI.appBar({ title: 'Заметки', right: [UI.iconBtn('plus', 'Новая заметка', () => Phone.nav.push('note', { noteId: Notes.save({ title: '', text: '' }) }))] }),
        UI.search('Поиск по заметкам', (val) => { q = val.trim().toLowerCase(); fill(); }),
        list);
};

VIEWS.note = ({ noteId }, v) => {
    const note = Notes.get(noteId);
    if (!note) throw new Error('Заметка не найдена');

    const title = h('input', { class: 'rpp-note-title', type: 'text', placeholder: 'Заголовок', maxLength: 120, value: note.title || '', autocomplete: 'off' });
    const text = h('textarea', { class: 'rpp-note-text', placeholder: 'Текст заметки…', value: note.text || '' });

    // Автосохранение: правки уходят в хранилище через 0,45 с после последнего ввода и при закрытии заметки.
    let pending = false;
    const commit = () => {
        if (!pending || !Notes.get(noteId)) return;
        pending = false;
        Notes.save({ id: noteId, title: title.value, text: text.value });
    };
    const soon = U.debounce(commit, 450);
    const touch = () => { pending = true; soon(); };
    title.addEventListener('input', touch);
    text.addEventListener('input', touch);
    v.onDestroy(() => {
        commit();
        const n = Notes.get(noteId);
        if (n && !n.title.trim() && !n.text.trim()) Notes.remove(noteId);      // пустые заметки не копим
    });

    const remove = async () => {
        if (!await Sheets.confirm({ title: 'Удалить заметку?', text: 'Заметка будет удалена без возможности восстановления.', ok: 'Удалить', danger: true })) return;
        pending = false;
        Notes.remove(noteId);
        v.close();
    };

    if (!note.title && !note.text) setTimeout(() => title.focus(), 300);
    return h('div', { class: 'rpp-page' },
        UI.appBar({ title: 'Заметка', right: [UI.iconBtn('trash', 'Удалить заметку', remove)] }),
        h('div', { class: 'rpp-note-editor' },
            h('div', { class: 'rpp-note-info' }, `${GT.dateLong(note.t)}, ${GT.time(note.t, Store.cfg.clock24)}`),
            title, text));
};

/* ── Настройки ── */
VIEWS.settings = (params, v) => {
    const cfg = Store.cfg;
    const set = (key, val) => Store.set(key, val);
    const group = (title, ...kids) => h('section', { class: 'rpp-group' },
        h('h3', { class: 'rpp-group-title' }, title),
        h('div', { class: 'rpp-group-body' }, kids));

    /** Числовое поле: значение зажимается в [min, max] и сразу сохраняется. */
    const numField = (label, key, { min, max, step = 1, hint, after } = {}) => {
        const input = UI.input({ value: String(cfg[key]), type: 'number' });
        Object.assign(input, { min, max, step });
        input.addEventListener('change', () => {
            const n = Math.round(Number(input.value));
            const val = Number.isFinite(n) ? U.clamp(n, min, max) : DEFAULTS[key];
            input.value = String(val);
            set(key, val);
            after?.();
        });
        return UI.field(label, input, hint);
    };

    const wipe = (label, icon, title, text, action) => UI.btn(label, {
        kind: 'danger', icon, full: true,
        onClick: async () => {
            if (!await Sheets.confirm({ title, text, ok: 'Удалить', danger: true })) return;
            action();
            Phone.toast('Готово');
        },
    });

    /* внешний вид */
    const customWp = UI.input({ value: cfg.customWallpaper || '', placeholder: 'https://… (необязательно)', type: 'url', maxLength: 600 });
    const wpGrid = h('div', { class: 'rpp-wp-grid' });
    const paintWp = () => {
        clear(wpGrid);
        for (const [id, wp] of Object.entries(WALLPAPERS)) {
            const on = !Store.cfg.customWallpaper && Store.cfg.wallpaper === id;
            wpGrid.append(h('button', {
                class: `rpp-wp${on ? ' rpp-on' : ''}`, type: 'button', title: wp.name, 'aria-label': `Обои «${wp.name}»`,
                style: { background: wp.css },
                onClick: () => { Store.cfg.customWallpaper = ''; customWp.value = ''; set('wallpaper', id); paintWp(); },
            }, h('span', {}, wp.name)));
        }
    };
    customWp.addEventListener('change', () => {
        const raw = customWp.value.trim(), url = safeUrl(raw);
        if (raw && !url) { Phone.toast('Нужна ссылка http(s):// или data:image'); customWp.value = Store.cfg.customWallpaper || ''; return; }
        set('customWallpaper', url);
        paintWp();
    });
    paintWp();

    const extra = UI.textarea({ value: cfg.extraInstruction || '', placeholder: 'Например: отвечай по-русски, коротко и без эмодзи', rows: 3, maxLength: 600 });
    extra.addEventListener('change', () => set('extraInstruction', extra.value.trim()));

    const resetSettings = () => {
        const c = Store.cfg;
        for (const [k, val] of Object.entries(DEFAULTS)) if (k !== 'globalContacts') c[k] = val;
        STX.saveSettings();
        Bus.emit('settings');
        Clock.mark();
        v.close();
        Phone.nav.push('settings');              // перерисовать экран с исходными значениями
    };

    return h('div', { class: 'rpp-page' },
        UI.appBar({ title: 'Настройки' }),
        h('div', { class: 'rpp-scroll rpp-settings' },
            group('Внешний вид',
                UI.field('Тема', UI.segmented([['dark', 'Тёмная'], ['light', 'Светлая']], cfg.theme, (val) => set('theme', val))),
                UI.field('Обои', wpGrid),
                UI.field('Своя картинка для обоев', customWp, 'Ссылка на изображение. Пусто — выбранный пресет.'),
                UI.toggle('24-часовой формат времени', cfg.clock24, (on) => set('clock24', on))),

            group('Игровое время',
                UI.toggle('Подстраивать под текст чата', cfg.autoTime, (on) => { set('autoTime', on); Clock.mark(); },
                    'Понимает «в 8 утра», «через два часа», «15 октября»'),
                numField('Минут за каждое сообщение чата', 'tickMinutes', {
                    min: 0, max: 240, after: () => Clock.mark(),
                    hint: '0 — время идёт только по тексту. Например, 2: каждое сообщение добавляет 2 минуты.',
                }),
                numField('«Через некоторое время» = минут', 'fuzzyMinutes', {
                    min: 0, max: 1440, after: () => Clock.mark(),
                    hint: '0 — такие расплывчатые фразы игнорируются.',
                }),
                UI.btn('Задать время вручную…', { kind: 'ghost', icon: 'clock', full: true, onClick: openTimeSheet })),

            group('Ответы ИИ',
                UI.field('Режим генерации', UI.select([
                    ['auto', 'Авто (рекомендуется)'],
                    ['quiet', 'Quiet — с полным контекстом чата SillyTavern'],
                    ['raw', 'Raw — только карточка контакта и выжимка чата'],
                ], cfg.genMode, (val) => set('genMode', val)),
                'Авто: для персонажа текущего чата — Quiet, для остальных контактов — Raw.'),
                numField('Максимум токенов в ответе', 'respLen', { min: 50, max: 2000, step: 10 }),
                numField('Сообщений основного чата в выжимке', 'digestMessages', { min: 0, max: 30, hint: 'Так ИИ знает, что сейчас происходит в сцене.' }),
                numField('Реплик переписки в контексте', 'historyMessages', { min: 4, max: 100 }),
                UI.toggle('Собеседник отвечает первым при звонке', cfg.callGreets, (on) => set('callGreets', on)),
                UI.toggle('Показывать «печатает…» между сообщениями', cfg.typingDelay, (on) => set('typingDelay', on)),
                UI.field('Дополнительная инструкция для ИИ', extra, 'Добавляется к каждому запросу телефона.')),

            group('Окно',
                UI.toggle('Плавающая кнопка, когда телефон свёрнут', cfg.showFab, (on) => set('showFab', on)),
                UI.toggle('Значок телефона в верхней панели', cfg.topButton, (on) => set('topButton', on)),
                UI.btn('Вернуть окно на экран', { kind: 'ghost', icon: 'arrows-to-dot', full: true, onClick: () => { Phone.resetPosition(); Phone.toast('Окно возвращено'); } })),

            group('Данные этого чата',
                wipe('Очистить переписки', 'comment-slash', 'Очистить все переписки?', 'Все сообщения мессенджера в этом чате будут удалены. Контакты останутся.', () => { Store.bucket().threads = {}; Store.touch('threads'); }),
                wipe('Очистить журнал звонков', 'phone-slash', 'Очистить журнал звонков?', 'Записи звонков и их субтитры будут удалены.', () => Calls.clear()),
                wipe('Очистить заметки', 'note-sticky', 'Удалить все заметки?', 'Все заметки в этом чате будут удалены.', () => { Store.bucket().notes = []; Store.touch('notes'); }),
                wipe('Сбросить телефон в этом чате', 'rotate-left', 'Сбросить телефон?', 'Контакты, переписки, звонки, заметки и игровое время этого чата будут удалены.', () => { Store.reset(); Phone.nav.home(); })),

            group('Сброс',
                UI.btn('Вернуть настройки по умолчанию', { kind: 'ghost', icon: 'rotate-left', full: true, onClick: resetSettings })),

            h('p', { class: 'rpp-about' },
                `RP Phone ${VERSION}. Переписки и звонки хранятся только в данных чата (метаданные) и никогда не попадают в основной чат SillyTavern. Команда: /phone`)));
};


/* ═══════════════════════════ 9. ИНТЕГРАЦИЯ С SILLYTAVERN И ЗАПУСК ═══════════════════════════ */

/**
 * ADAPT: события, после которых текст чата мог измениться и игровое время надо пересчитать.
 * Неизвестные в вашей сборке имена просто пропускаются (STX.on вернёт false).
 */
const CLOCK_EVENTS = [
    'MESSAGE_RECEIVED', 'MESSAGE_SENT', 'MESSAGE_EDITED', 'MESSAGE_UPDATED', 'MESSAGE_DELETED',
    'MESSAGE_SWIPED', 'MESSAGE_SWIPE_DELETED', 'CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED', 'GENERATION_ENDED',
];

function hookEvents() {
    for (const name of CLOCK_EVENTS) STX.on(name, () => Clock.mark());

    STX.on('CHAT_CHANGED', () => {
        Clock.mark();
        Bus.emit('chat');                                   // телефон возвращается на главный экран, ответы «в пути» отбрасываются
        if (Phone.isOpen()) Contacts.syncActive();          // в закрытом телефоне чат не трогаем — ничего не пишем в данные чата
    });

    const refresh = () => Bus.emit('contacts');             // правка карточки персонажа → обновить имя и аватар
    STX.on('CHARACTER_EDITED', refresh);
    STX.on('CHARACTER_PAGE_LOADED', refresh);
}

/* ── Включение/выключение и открытие из интерфейса ST ── */

function openPhone() {
    if (!Store.cfg.enabled) { STX.toast('warning', 'RP Phone выключен в настройках расширения.'); return; }
    Phone.open();
}
function togglePhone() {
    if (!Store.cfg.enabled) { STX.toast('warning', 'RP Phone выключен в настройках расширения.'); return; }
    Phone.toggle();
}

/** Панель в «Расширениях» (разметка inline-drawer — как у остальных расширений ST). */
function mountPanel() {
    // ADAPT: #extensions_settings2 — правая колонка списка расширений, #extensions_settings — левая.
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return false;
    if (document.getElementById('rpp-settings')) return true;

    const cb = (label, key) => h('label', { class: 'checkbox_label' },
        h('input', { type: 'checkbox', checked: !!Store.cfg[key], onChange: (e) => Store.set(key, e.target.checked) }),
        h('span', {}, label));
    const btn = (icon, label, onClick) => h('div', { class: 'menu_button menu_button_icon interactable', role: 'button', tabindex: 0, onClick },
        h('i', { class: `fa-solid fa-${icon}` }), h('span', {}, label));

    host.append(h('div', { id: 'rpp-settings', class: 'inline-drawer' },
        h('div', { class: 'inline-drawer-toggle inline-drawer-header' },
            h('b', {}, 'RP Phone — смартфон для ролёвки'),
            h('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
        h('div', { class: 'inline-drawer-content' },
            cb('Включить RP Phone', 'enabled'),
            cb('Плавающая кнопка, когда телефон свёрнут', 'showFab'),
            cb('Значок телефона в верхней панели', 'topButton'),
            h('div', { class: 'flex-container' },
                btn('mobile-screen', 'Открыть телефон', openPhone),
                btn('arrows-to-dot', 'Вернуть окно на экран', () => Phone.resetPosition())),
            h('small', {}, 'Переписки и звонки хранятся только внутри телефона (в данных чата) и не попадают в основной чат. Команда: /phone'))));
    return true;
}

/** Пункт в меню «волшебной палочки» (#extensionsMenu). */
function mountMenuItem() {
    // ADAPT: разметка пунктов меню расширений — list-group-item flex-container flexGap5 + иконка extensionsMenuExtensionButton.
    const menu = document.getElementById('extensionsMenu');
    if (!menu) return false;
    if (document.getElementById('rpp-menu-item')) return true;
    const item = h('div', { id: 'rpp-menu-item', class: 'list-group-item flex-container flexGap5', title: 'Открыть или свернуть RP Phone', tabindex: 0 },
        h('div', { class: 'fa-solid fa-mobile-screen extensionsMenuExtensionButton' }), 'RP Phone');
    item.addEventListener('click', () => { togglePhone(); menu.style.display = 'none'; });
    menu.append(item);
    return true;
}

/** Значок в верхней панели ST. Если у вас другая вёрстка панели — отключите его в настройках или удалите эту функцию. */
function mountTopButton() {
    // ADAPT: #top-settings-holder — контейнер значков верхней панели (API, настройки, расширения, персонажи…).
    const holder = document.getElementById('top-settings-holder');
    if (!holder) return false;
    if (document.getElementById('rpp-topbtn')) return true;
    const icon = h('div', { class: 'drawer-icon fa-solid fa-mobile-screen-button closedIcon interactable', title: 'RP Phone', tabindex: 0, role: 'button', 'aria-label': 'RP Phone' });
    const toggle = h('div', { class: 'drawer-toggle' }, icon);
    // Клик не должен доходить до обработчика «drawer-toggle» самого ST — он ждёт рядом выдвижную панель.
    toggle.addEventListener('click', (e) => { e.stopPropagation(); e.preventDefault(); togglePhone(); });
    holder.append(h('div', { id: 'rpp-topbtn', class: 'drawer' }, toggle));
    syncTopButton();
    return true;
}

function syncTopButton() {
    const el = document.getElementById('rpp-topbtn');
    if (el) el.style.display = Store.cfg.enabled && Store.cfg.topButton ? '' : 'none';
}

/** Элементы интерфейса ST могут появиться чуть позже загрузки скрипта — пробуем несколько раз. */
function mountWhenReady(fn, tries = 40, delay = 500) {
    let ok = false;
    try { ok = fn(); } catch (e) { warn('интеграция с интерфейсом ST:', e); return; }
    if (!ok && tries > 0) setTimeout(() => mountWhenReady(fn, tries - 1, delay), delay);
}

/** Слэш-команда /phone [open | close | toggle]. */
function registerSlash() {
    const run = (args, value) => {
        const arg = String(value || '').trim().toLowerCase();
        if (['close', 'hide', 'min', 'закрыть', 'свернуть'].includes(arg)) Phone.minimize();
        else if (arg === 'toggle') togglePhone();
        else openPhone();
        return '';                                          // в чат ничего не отправляем
    };
    const help = 'Открыть или свернуть RP Phone. Использование: /phone [open | close | toggle]';
    const c = STX.safe();
    try {
        // ADAPT: современный API слэш-команд (ST 1.12+); ниже — запасной вариант для старых сборок.
        if (c.SlashCommandParser?.addCommandObject && c.SlashCommand?.fromProps) {
            c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({
                name: 'phone',
                aliases: ['rpphone'],
                callback: run,
                helpString: help,
                returns: 'пустая строка',
                unnamedArgumentList: c.SlashCommandArgument?.fromProps
                    ? [c.SlashCommandArgument.fromProps({ description: 'open | close | toggle', typeList: ['string'], isRequired: false })]
                    : [],
            }));
        } else if (typeof c.registerSlashCommand === 'function') {
            c.registerSlashCommand('phone', run, ['rpphone'], help, true, true);
        }
    } catch (e) {
        warn('не удалось зарегистрировать команду /phone:', e);
    }
}

/** Отладочный интерфейс: RPPhone.open(), RPPhone.getTime(), RPPhone.parseTime('в 8 утра') … */
function exposeApi() {
    globalThis.RPPhone = {
        version: VERSION,
        open: openPhone,
        close: () => Phone.minimize(),
        toggle: togglePhone,
        getTime: () => Clock.get(),
        /** Число (мс) или строка «ГГГГ-ММ-ДД ЧЧ:ММ». */
        setTime(input) {
            let ms = null;
            if (typeof input === 'number') ms = input;
            else {
                const m = /^(\d{4}-\d{2}-\d{2})(?:[T\s](\d{1,2}:\d{2}))?/.exec(String(input || '').trim());
                if (m) ms = GT.fromInputs(m[1], m[2] || '00:00');
            }
            if (!Number.isFinite(ms)) throw new Error('RPPhone.setTime: ожидается число (мс) или строка «ГГГГ-ММ-ДД ЧЧ:ММ»');
            Clock.setBase(ms);
            return ms;
        },
        parseTime: (text) => TimeParse.parse(String(text ?? ''), { fuzzyMinutes: Store.cfg.fuzzyMinutes }),
    };
}

function boot() {
    try { STX.ctx(); } catch (e) { warn(e.message); STX.toast('error', e.message); return; }

    STX.trackMain();
    hookEvents();
    Phone.init();

    Bus.on('settings', syncTopButton);
    Bus.on('phone', (open) => {
        const icon = document.querySelector('#rpp-topbtn .drawer-icon');
        if (icon) { icon.classList.toggle('openIcon', !!open); icon.classList.toggle('closedIcon', !open); }
    });
    mountWhenReady(mountPanel);
    mountWhenReady(mountMenuItem);
    mountWhenReady(mountTopButton);
    registerSlash();
    exposeApi();

    // Несохранённые изменения (debounce 0,9 с) не должны пропасть при закрытии вкладки.
    addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') Store.flush(); });
    addEventListener('pagehide', () => Store.flush());

    log(`v${VERSION} запущен`);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot, { once: true });
else boot();

})();
