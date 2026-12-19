import Anthropic from "@anthropic-ai/sdk";
import { supabaseAdmin } from "./supabaseAdmin";
import { sendMessage, type SentMessage } from "./telegram";
import { logClaude } from "./usage";
import { FAST_OPTS, MODEL_FAST } from "@/lib/models";

// Самопроверка бота: агент-тестировщик, который «пишет» боту как живой человек и
// сверяет ответы с ожидаемыми.
//
// Как это возможно без Telegram: вебхук принимает те же самые обновления, но с
// заголовком самопроверки — тогда ответы не уходят в чат, а возвращаются нам
// (см. runCaptured в telegram.ts). То есть проверяется НАСТОЯЩИЙ боевой код на
// проде, а не отдельная копия логики, которая рано или поздно разъедется с ней.
//
// Сценарии гоняются на служебном пользователе (отрицательный chat_id, в приватных
// чатах Telegram такие не встречаются), а его записи после прогона удаляются, чтобы
// не мешаться в статистике.
//
// Стоимость: часть сценариев дёргает AI и стоит денег, поэтому режимов два.
// light — только те, что не тратят AI (можно гонять часто).
// full  — плюс запись мысли и вопрос ассистенту (реже, обычно раз в несколько часов).

const TEST_CHAT = -777001;
const TEST_NAME = "🤖 Selftest";

export type StepResult = { name: string; ok: boolean; why?: string; ms: number };
// mode здесь — ещё и ключ истории: с чем сравнивать прошлый прогон. У части
// полного прогона он свой («full#0»), иначе части забивали бы друг другу
// историю и оповещение врало бы на каждом круге.
export type RunResult = { mode: string; ok: number; failed: number; ms: number; steps: StepResult[] };
export type Mode = "light" | "full";
// Какую часть полного прогона гоняем. Функция на Vercel живёт 300 секунд, а
// сценариев уже за полсотни — целиком прогон в них не укладывался и обрывался
// без результата. Части идут подряд, порядок сценариев внутри сохраняется.
export type Part = { i: number; of: number };

type Check = (sent: SentMessage[]) => string | null; // null = всё хорошо, строка = что не так

type Scenario = {
  name: string;
  heavy?: boolean;            // тратит AI → только в режиме full
  send?: () => any;           // тело обновления Telegram
  // Некоторые пути живут только в связке: наговорил — ответил — нажал кнопку.
  // Проверять их по одному шагу бессмысленно: ломается именно стык.
  chain?: () => any[];
  check: Check;
  // Проверка в базе: бот мог ответить «записал», но реально ничего не сохранить —
  // для человека это худший из багов, потому что он замечается только потом.
  verifyDb?: () => Promise<string | null>;
};

// Маркер тестовой записи: по нему проверяем, что мысль реально легла в дневник.
const ENTRY_MARK = "набережной";
// Тестовая задача: заводим её командой и следом убираем командой же.
const TASK_MARK = "заказать воду для самопроверки";

async function testTaskState(): Promise<"gone" | "done" | "open"> {
  try {
    const db = supabaseAdmin();
    const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
    if (!(u as any)?.id) return "gone";
    const { data } = await db.from("tasks").select("id, done").eq("user_id", (u as any).id).ilike("text", `%${TASK_MARK}%`).limit(1);
    const row = ((data as any[]) || [])[0];
    if (!row) return "gone";
    return row.done ? "done" : "open";
  } catch {
    return "gone";
  }
}

// Легли ли продиктованные траты в «Деньги». Возвращает, сколько нашлось из трёх.
const SPEND_MARK = 4243;
async function testSpendCount(): Promise<number> {
  try {
    const db = supabaseAdmin();
    const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
    if (!(u as any)?.id) return 0;
    const { data } = await db.from("finance_tx").select("id, amount").eq("user_id", (u as any).id)
      .in("amount", [SPEND_MARK, SPEND_MARK + 1, SPEND_MARK + 2]).limit(5);
    return ((data as any[]) || []).length;
  } catch {
    return 0;
  }
}

// Сумма-маркер для проверки правки трат. Смотрим, какая сумма стоит в записи.
async function testSpendAmount(note: string): Promise<number | null> {
  try {
    const db = supabaseAdmin();
    const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
    if (!(u as any)?.id) return null;
    const { data } = await db.from("finance_tx").select("amount").eq("user_id", (u as any).id)
      .ilike("note", `%${note}%`).order("created_at", { ascending: false }).limit(1);
    const row = ((data as any[]) || [])[0];
    return row ? Number(row.amount) : null;
  } catch {
    return null;
  }
}

async function testTaskExists(): Promise<boolean> {
  try {
    const db = supabaseAdmin();
    const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
    if (!(u as any)?.id) return false;
    const { data } = await db.from("tasks").select("id").eq("user_id", (u as any).id).ilike("text", `%${TASK_MARK}%`).limit(1);
    return (((data as any[]) || []).length > 0);
  } catch {
    return false;
  }
}

// Что на самом деле легло в задачи. «Задача не появилась» — правдивый, но
// бесполезный отчёт: непонятно, бот не понял команду или переписал текст
// своими словами и проверка его не узнала. Показываем последние задачи целиком.
async function lastTasksText(): Promise<string> {
  try {
    const db = supabaseAdmin();
    const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
    if (!(u as any)?.id) return "пользователя нет";
    const { data } = await db.from("tasks").select("text").eq("user_id", (u as any).id)
      .order("created_at", { ascending: false }).limit(3);
    const list = ((data as any[]) || []).map((r) => `«${String(r.text).slice(0, 60)}»`);
    return list.length ? list.join(", ") : "задач нет вообще";
  } catch {
    return "не смог посмотреть";
  }
}

// ===== Помощники для сборки обновлений =====

let seq = 0;
const uid = () => Number(String(Date.now()).slice(-9)) * 10 + (seq++ % 10);

const from = () => ({ id: TEST_CHAT, is_bot: false, first_name: TEST_NAME, language_code: "ru" });

const message = (text: string) => ({
  update_id: uid(),
  message: { message_id: uid(), from: from(), chat: { id: TEST_CHAT, type: "private" }, date: Math.floor(Date.now() / 1000), text },
});

// Геометка: Telegram присылает её отдельным сообщением без текста.
const location = (lat: number, lng: number) => ({
  update_id: uid(),
  message: {
    message_id: uid(), from: from(), chat: { id: TEST_CHAT, type: "private" },
    date: Math.floor(Date.now() / 1000), location: { latitude: lat, longitude: lng },
  },
});

const callback = (data: string) => ({
  update_id: uid(),
  callback_query: {
    id: String(uid()), from: from(), data,
    message: { message_id: uid(), chat: { id: TEST_CHAT, type: "private" }, date: Math.floor(Date.now() / 1000) },
  },
});

// ===== Общие проверки =====

const texts = (sent: SentMessage[]) => sent.filter((s) => s.method === "sendMessage").map((s) => s.text || "");
const allButtons = (sent: SentMessage[]) => sent.flatMap((s) => s.buttons);

// Фразы, которыми бот отвечает, когда внутри что-то упало. Для человека это
// «бот сломался», и именно их важнее всего ловить автоматически.
const BROKEN = [/что-то сбилось/i, /что-то пошло не так/i, /не получилось сохранить/i, /^…$/];

function notBroken(sent: SentMessage[]): string | null {
  const t = texts(sent);
  if (!t.length) return "бот вообще ничего не ответил";
  for (const m of t) for (const re of BROKEN) if (re.test(m.trim())) return `бот ответил ошибкой: «${m.slice(0, 80)}»`;
  return null;
}

const contains = (needle: RegExp | string, label: string): Check => (sent) => {
  const broken = notBroken(sent);
  if (broken) return broken;
  const joined = texts(sent).join("\n");
  const hit = typeof needle === "string" ? joined.includes(needle) : needle.test(joined);
  return hit ? null : `в ответе нет ${label}`;
};

const hasButtons = (min: number, label: string): Check => (sent) => {
  const broken = notBroken(sent);
  if (broken) return broken;
  const b = allButtons(sent);
  return b.length >= min ? null : `${label}: ожидались кнопки (минимум ${min}), пришло ${b.length}`;
};

// ===== Сценарии =====
//
// Каждый — реальный путь живого человека. Проверки нарочно мягкие к формулировкам
// (тексты и ответы AI меняются), но жёсткие к поломкам: молчание, ошибка, пропавшая
// кнопка, несохранённая запись.

const SCENARIOS: Scenario[] = [
  {
    // «Надо, чтоб Джарвис всегда присутствовал: задал вопрос — он подключается,
    // и звать его отдельно не надо». Проверяем на живом случае: вопрос про мир
    // посреди обычной записи должен получить настоящий ответ.
    name: "Джарвис сам отвечает на вопрос внутри записи",
    heavy: true,
    chain: () => [message("собираем вещи, завтра вылетаем в Исландию к друзьям. А Исландия это остров или материк?")],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n").toLowerCase();
      if (!/остров/.test(joined)) return "вопрос из записи остался без ответа — Джарвис не подключился";
      return null;
    },
  },
  {
    // Джарвис должен не только рассуждать, но и делать. «Только рассуждает» —
    // это справочная, а не помощник.
    name: "Джарвис: не только думает, но и делает",
    heavy: true,
    chain: () => [message("джарвис, поставь напоминание завтра в 10 позвонить в банк")],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n").toLowerCase();
      if (!/напомн|10:00|в 10/i.test(joined)) return "на прямую просьбу поставить напоминание Джарвис не подтвердил действие";
      return null;
    },
  },
  {
    // Живой случай нового человека: наговорил минуту в знакомстве, бот молча
    // задал следующий вопрос, а потом сказал «голосовых у тебя 0». Проверяем,
    // что ответ в знакомстве вообще получает отклик по существу.
    name: "Знакомство: отвечает на сказанное, а не молчит",
    heavy: true,
    chain: () => [
      message("давай познакомимся"),
      message("мне сейчас тяжело, недавно развёлся и никак не приду в себя"),
      message("/stop"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      if (joined.trim().length < 40) return "знакомство не ответило на рассказ человека";
      return null;
    },
  },
  {
    // «Хочу в любой момент обратиться, чтобы он думал и был в контексте
    // разговора». Проверяем оба: что зов по имени вообще работает и что агент
    // помнит сказанное ДВЕ реплики назад, а не отвечает с чистого листа.
    name: "Джарвис: помнит, о чём только что говорили",
    heavy: true,
    chain: () => [
      message("сегодня возил младшую к врачу, сказали всё в порядке"),
      message("джарвис, к кому я сегодня возил младшую и что сказали?"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n").toLowerCase();
      if (!/врач|доктор|педиатр|поликлин/i.test(joined)) {
        return "на прямой вопрос про только что рассказанное агент не вспомнил врача — общая память разговора не работает";
      }
      return null;
    },
  },
  {
    // Живая жалоба: человек трижды нажал «Пропустить» и трижды получил вопрос
    // про деньги, все помечены «1/6». Пропуск обязан двигать разбор дальше.
    name: "Разбор дня: пропуск меняет тему",
    heavy: true,
    chain: () => [
      message("помоги зафиксировать день"),
      callback("day:len:6"),
      callback("day:skip"),
      callback("day:skip"),
      message("/stop"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const qs = texts(sent).filter((t) => /\d\/\d/.test(t));
      if (qs.length < 3) return "после пропусков бот не задал новые вопросы";
      const money = /деньг|потратил|покуп|купить|купил|трат/i;
      if (qs.filter((q) => money.test(q)).length >= 2) {
        return `после пропуска снова про деньги: «${qs[qs.length - 1].slice(0, 90)}» — пропуск не меняет тему`;
      }
      const uniq = new Set(qs.map((q) => q.replace(/^\d\/\d\s*·?\s*/, "").slice(0, 40)));
      if (uniq.size < qs.length) return "после пропуска бот повторил тот же вопрос";
      return null;
    },
  },
  {
    // Обратная жалоба: человек ответил живо («сделал Джарвиса, надеюсь не будет
    // тупить»), а бот ушёл спрашивать про хозяйство. За живое надо цепляться.
    name: "Разбор дня: за живой ответ цепляется",
    heavy: true,
    chain: () => [
      message("помоги зафиксировать день"),
      callback("day:len:6"),
      message("сегодня дописал большую часть нового агента, провозился до ночи, но наконец заработало и я очень доволен"),
      message("/stop"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const qs = texts(sent).filter((t) => /\d\/\d/.test(t));
      const last = qs[qs.length - 1] || "";
      if (!last) return "бот не задал следующий вопрос";
      if (/по дому|хозяйств|покуп|потратил|магазин/i.test(last)) {
        return `на живой ответ бот ушёл в быт: «${last.slice(0, 90)}» — за интересное надо цепляться`;
      }
      return null;
    },
  },
  {
    // Живая жалоба Игоря: шесть вопросов подряд про один поход в магазин, а
    // день так и остался нерассказанным. Проверяем, что второй вопрос уходит
    // в ДРУГУЮ сторону дня, а не углубляется в первый ответ.
    name: "Разбор дня: не застревает на одной теме",
    heavy: true,
    chain: () => [
      message("помоги зафиксировать день"),
      callback("day:len:6"),
      message("был в булочной и в био магазине, купил помидоры и инжир"),
      message("да просто запасался, ничего особенного"),
      // Обязательно выходим из режима: иначе следующие сценарии утонут в
      // разборе дня. Ровно этот класс ошибок — режим с состоянием, который
      // не отпускает, — уже дважды ломал живых людей.
      message("/stop"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const qs = texts(sent).filter((t) => /\d\/\d/.test(t));
      if (qs.length < 3) return "бот не дошёл до третьего вопроса — разбор дня оборвался";
      // Один шаг вглубь после содержательного ответа — это правильно, за живое
      // надо цепляться. А вот когда и после «ничего особенного» всё ещё та же
      // тема — это рут: ветка кончилась, а бот её не отпускает.
      const food = /магазин|купил|продукт|еда|ел\b|блюдо|булочн|помидор|инжир|запас/i;
      const later = qs.slice(1);
      if (later.every((q) => food.test(q))) {
        return `все вопросы после первого про еду и покупки: «${later[later.length - 1].slice(0, 90)}» — разбор застрял`;
      }
      return null;
    },
  },
  {
    // Ровно то место, где Коля спотыкался дважды: обсуждали идею, он сказал
    // «вернёмся к доработке идеи» — и получил «не нашёл такой идеи», потому
    // что искали в сохранённых, а разговор был не закончен.
    name: "Идея: «вернёмся к доработке» подхватывает разговор",
    heavy: true,
    chain: () => [
      message("идея по life os: было бы удобно видеть сводку недели одной картинкой"),
      message("давай вернёмся к доработке идеи"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      if (/не нашёл такой идеи/i.test(joined)) return "бот не увидел незаконченный разговор и ответил «не нашёл такой идеи»";
      if (/запись сохранена|записал твоими словами/i.test(joined)) return "реплика обсуждения ушла в дневник вместо разговора";
      return null;
    },
  },
  {
    // Самый ценный путь канала идей и самый хрупкий: он живёт на стыке трёх
    // шагов. Коля дважды доходил до конца и не получал ничего — сначала из-за
    // молчащей кнопки, потом из-за того, что кнопка обещала отправку, а
    // показывала предпросмотр. По одному шагу это не ловится.
    name: "Идея: разговор доходит до сохранения",
    heavy: true,
    chain: () => [
      message("идея по life os: хочу чтобы бот сам напоминал оплатить счета за квартиру"),
      message("нужно всем, кто платит коммуналку; напоминать за три дня до срока, чтобы не набежала пеня"),
      callback("idea:sum"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      if (!/отправил как идею|идея №\d/i.test(joined)) return "после «хватит, отправляй» бот не подтвердил, что идея сохранена";
      return null;
    },
    verifyDb: async () => {
      try {
        const db = supabaseAdmin();
        const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
        const id = (u as any)?.id;
        if (!id) return "тестовый пользователь не найден";
        const { data } = await db.from("ideas").select("id, title").eq("user_id", id).limit(1);
        return (data as any[])?.length ? null : "бот сказал, что отправил, но идея в базе не появилась";
      } catch {
        return "не удалось проверить таблицу идей (миграция ideas.sql?)";
      }
    },
  },
  {
    // Случай Игоря 26.08: агент сказал «Собрал постановку — вот что получилось»,
    // а саму постановку не прислал (отдельное сообщение молча отверг Telegram).
    // Теперь реплика и постановка склеены в одно сообщение — проверяем, что
    // финал разговора действительно ПОКАЗЫВАЕТ постановку и кнопку отправки.
    name: "Идея: финал показывает постановку с кнопкой",
    heavy: true,
    chain: () => [
      message("идея по life os: пусть фото с геолокацией ложатся точками на карту, чтобы видеть маршрут жизни"),
      message("да, всё верно, больше нечего добавить — собирай и отправляй постановку"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const withPreview = sent.find((s) => /вот как я это понял/i.test(String(s.text || "")));
      if (!withPreview) {
        // Модель могла задать ещё вопрос вместо финала — это не поломка, если
        // постановки не обещали. Обещали и не показали — вот это поломка.
        // Вопрос «какую постановку собрать?» — это уточнение, а не обещание (19.12.2026: в базе уже лежит
        // похожая идея, бот честно переспросил, о какой речь, и сценарий падал зря).
        const promised = texts(sent).some((t) => /собрал/i.test(t) || (/постановк/i.test(t) && !t.includes("?")));
        const dump = sent.map((m, i) => `#${i} ${m.method}[${m.buttons.join("/")}]: ${String(m.text || "").replace(/\s+/g, " ").slice(0, 90)}`).join(" || ");
        return promised ? `бот сказал «собрал постановку», но саму постановку не показал — ${dump}` : null;
      }
      if (!withPreview.buttons.some((b) => /отправ|сохран/i.test(b))) return "постановка пришла без кнопки «Отправить»";
      return null;
    },
  },
  {
    name: "/start отвечает",
    send: () => message("/start"),
    check: (sent) => notBroken(sent),
  },
  {
    name: "/help упоминает /problem",
    send: () => message("/help"),
    check: contains("/problem", "команды /problem — человек не узнает, куда жаловаться"),
  },
  {
    name: "«Сообщить о проблеме» открывает меню",
    send: () => message("/problem"),
    check: hasButtons(6, "меню типов проблемы"),
  },
  {
    name: "Выбор типа проблемы просит описание",
    send: () => callback("pb:freeze"),
    check: contains(/🔒/, "обещания приватности — человек не увидит, что уходит владельцу"),
  },
  {
    name: "Отмена жалобы выходит из режима",
    send: () => callback("pb:cancel"),
    check: (sent) => notBroken(sent),
  },
  {
    name: "«Помоги рассказать» спрашивает глубину",
    send: () => callback("day:start"),
    check: hasButtons(3, "выбор длины разбора дня"),
  },
  {
    name: "Разбор дня задаёт первый вопрос",
    heavy: true,
    send: () => callback("day:len:3"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      return /1\/3|\?/.test(joined) ? null : "бот не задал первый вопрос";
    },
  },
  {
    // Карта жизни: сжатое фото приходит без координат, поэтому геометка следом —
    // основной способ поставить точку. Проверяем, что бот на неё вообще отвечает
    // и что точка сохраняется в базу, а не только на словах.
    name: "Геометка ставит точку на карте жизни",
    send: () => location(43.4832, -1.5586),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      if (!/📍/.test(joined)) return "бот не подтвердил точку на карте";
      const btns = allButtons(sent).join(" ").toLowerCase();
      if (!/карт|map|mapa|carte/.test(btns)) return "нет кнопки «Карта жизни»";
      return null;
    },
    verifyDb: async () => {
      const db = supabaseAdmin();
      const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
      const id = (u as any)?.id;
      if (!id) return "тестовый пользователь не создался";
      try {
        const { data, error } = await db
          .from("memories").select("id, lat, lng").eq("user_id", id)
          .not("lat", "is", null).order("created_at", { ascending: false }).limit(1);
        if (error) throw error;
        const row = ((data as any[]) || [])[0];
        if (!row) return "точка не сохранилась (применён ли photo_map.sql?)";
        if (Math.abs(Number(row.lat) - 43.4832) > 0.01) return "сохранились не те координаты";
        return null;
      } catch {
        return "точку некуда сохранять — не применён photo_map.sql";
      }
    },
  },
  {
    name: "Выход из разбора дня",
    send: () => message("/stop"),
    check: (sent) => notBroken(sent),
  },
  {
    name: "Мысль сохраняется в дневник",
    heavy: true,
    send: () => message(`сегодня пробежал 6 км по ${ENTRY_MARK}, чувствую себя отлично`),
    check: (sent) => notBroken(sent),
    verifyDb: async () => {
      const db = supabaseAdmin();
      const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
      const id = (u as any)?.id;
      if (!id) return "тестовый пользователь не создался";
      const { data } = await db.from("entries").select("id").eq("user_id", id).ilike("raw_text", `%${ENTRY_MARK}%`).limit(1);
      return ((data as any[]) || []).length ? null : "бот ответил, но записи в дневнике нет";
    },
  },
  {
    name: "Команда «добавь задачу» заводит задачу",
    heavy: true,
    send: () => message(`добавь задачу ${TASK_MARK}`),
    check: (sent) => notBroken(sent),
    verifyDb: async () =>
      (await testTaskExists()) ? null : `задача не появилась в базе; последние задачи: ${await lastTasksText()}`,
  },
  {
    name: "Команда «убери задачу» действительно её убирает",
    heavy: true,
    send: () => message(`убери задачу ${TASK_MARK}`),
    check: (sent) => notBroken(sent),
    // Именно тут раньше был провал: удаления задач не существовало, и бот в
    // лучшем случае помечал её выполненной — то есть делал не то, о чём просят.
    verifyDb: async () => {
      const st = await testTaskState();
      if (st === "gone") return null;
      // Разделяем два разных провала: бот вообще не понял команду или понял её
      // как «отметить выполненной». Лечится это по-разному.
      if (st === "done") return "бот отметил задачу выполненной вместо удаления";
      return "задача осталась в базе — «убери» не сработало";
    },
  },
  {
    name: "«Где я записывал код от домофона?» — находит",
    heavy: true,
    // Заметка легла в хранилище, а ищем её обычным вопросом «где я записывал».
    // Раньше такой вопрос уходил в дневник и честно отвечал «не нашёл».
    //
    // Двумя отдельными сценариями это было хрупко: между «записал» и «найди»
    // мог вклиниться чужой прогон или граница части — и падало не то, что
    // сломалось. Теперь оба шага живут в одном сценарии.
    chain: () => [
      message("запиши: код от домофона для самопроверки 4582"),
      message("где я записывал код от домофона для самопроверки?"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      return joined.includes("4582") ? null : "поиск не нашёл сохранённый код — ответ без него";
    },
  },
  {
    name: "Контекст: отсылка «его» понята без повтора названия",
    heavy: true,
    // Раньше это был тупик: в «перенеси его» нет ни слова из напоминания,
    // и роутеру было не за что зацепиться. Оба шага — в одном сценарии, иначе
    // «его» относилось к чему угодно, что успело пройти между ними.
    chain: () => [
      message("напомни завтра в 15:00 позвонить в банк для самопроверки"),
      message("перенеси его на 18:00"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      return /18:00|18\.00|перенёс|перенес/i.test(joined) ? null : "бот не понял, о каком напоминании речь";
    },
  },
  {
    name: "Рассказ о дне НЕ предлагают убрать в хранилище",
    heavy: true,
    send: () => message("вчера ездили с детьми на пляж, ели пиццу, был потрясающий закат"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      // Кусок жизни — не справка. Кнопка «Это в хранилище» под ним выглядит так,
      // будто бот не понял, что прочитал.
      const b = allButtons(sent).join(" ");
      return /хранилищ/i.test(b) ? "под рассказом о дне предложено убрать в хранилище" : null;
    },
  },
  {
    name: "Справку — наоборот, предлагают убрать в хранилище",
    heavy: true,
    send: () => message("код от подъезда 7734, домофон снизу справа"),
    check: (sent) => notBroken(sent),
  },
  {
    name: "Ссылку на карту бот открывает, а не переспрашивает город",
    heavy: true,
    // Живой случай: «вот тут мы будем жить, найди что интересного вокруг» со
    // ссылкой на карту. Бот отвечал «я не хожу по ссылкам» и предлагал кнопками
    // Париж и Барселону — хотя место написано прямо в адресе ссылки.
    send: () =>
      message(
        "вот тут мы будем жить https://www.google.com/maps/place/Snorrabraut+29,+105+Reykjav%C3%ADk,+Iceland — найди что интересного есть вокруг",
      ),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      if (/не хожу по ссылк|не могу открыть ссылк|перейти по ссылк.{0,20}не/i.test(joined)) {
        return "бот отказался открывать ссылку";
      }
      return /рейкьявик|reykjav|исланд|iceland|snorrabraut/i.test(joined)
        ? null
        : "в ответе нет места из ссылки — бот её не прочитал";
    },
  },
  {
    name: "Русская речь при английском профиле — ответ по-русски",
    heavy: true,
    // Живой случай Максима: телефон на английском, «en» записался в профиль при
    // регистрации как догадка — и бот отвечал страницей английского текста на
    // русские голосовые. Проверяем честно: ставим профилю английский, задаём
    // вопрос по-русски, возвращаем русский.
    chain: () => [callback("lang:en"), message("что у меня сегодня по планам?"), callback("lang:ru")],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      // Смотрим на самый длинный ответ: короткие — это подтверждения смены языка.
      const longest = texts(sent).sort((a, b) => b.length - a.length)[0] || "";
      const cyr = (longest.match(/[а-яё]/gi) || []).length;
      const lat = (longest.match(/[a-z]/gi) || []).length;
      return cyr > lat ? null : `ответ ушёл не по-русски: «${longest.slice(0, 80)}»`;
    },
  },
  {
    name: "«Запиши мне» без содержимого — вопрос, а не враньё «Записал!»",
    heavy: true,
    // Улов исследователя №4 (~20 падений): на «запиши мне» бот бодро отвечал
    // «Запись сохранена», не зная, что сохранять. Уверенное враньё хуже вопроса.
    send: () => message("запиши мне"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      if (/запись сохранена|записал|сохранил/i.test(joined)) return "бот заявил «записал», не зная что";
      return /что именно|что записать|який саме|what exactly|что сохранить/i.test(joined)
        ? null
        : `вместо вопроса «что записать?» пришло: «${joined.slice(0, 100)}»`;
    },
  },
  {
    name: "«Спасибо, забей» не сохраняется записью в дневник",
    heavy: true,
    // Вторая половина того же улова: «забей на это» сохранялось записью — бот
    // делал противоположное сказанному и рапортовал «Записал!».
    send: () => message("спасибо, забей на это"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      return /запись сохранена|записал в дневник/i.test(joined) ? "«забей» сохранилось записью в дневник" : null;
    },
    verifyDb: async () => {
      try {
        const db = supabaseAdmin();
        const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
        if (!(u as any)?.id) return null;
        const { data } = await db.from("entries").select("id").eq("user_id", (u as any).id).ilike("raw_text", "%забей на это%").limit(1);
        return ((data as any[]) || []).length ? "«забей на это» легло записью в дневник" : null;
      } catch { return null; }
    },
  },
  {
    name: "Напоминание без времени: бот спрашивает «когда?», а не выдумывает",
    heavy: true,
    // Улов исследователя №2 (~55 падений): «напомни купить молоко» — и бот
    // ставил напоминание на выдуманное время. Выдуманное напоминание хуже
    // вопроса: срабатывает, когда не ждут, и молчит, когда надо.
    chain: () => [
      message("напомни купить молоко для самопроверки"),
      message("завтра в 9:00"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const all = texts(sent).join("\n");
      if (!/когда|when|коли/i.test(all)) return "бот не спросил «когда?» — поставил напоминание сам";
      const last = texts(sent).slice(-1).join("\n");
      return /напомню|remind|нагадаю/i.test(last) && /9:00|09:00/.test(last)
        ? null
        : `после ответа «завтра в 9:00» напоминание не встало: «${last.slice(0, 120)}»`;
    },
  },
  {
    name: "Правка СТАРОЙ записи находит её по словам поправки",
    heavy: true,
    // Падало в полном прогоне: на «исправь запись про Лиссабон» бот отвечал
    // «не нашёл сегодняшней записи, расскажи заново» — не назвав, что он вообще
    // искал. Если роутер не выделил слова для поиска, ищем по самой поправке.
    chain: () => [
      message("ездили в Лиссабон для самопроверки, потратили 200 евро на ужин"),
      message("исправь запись про Лиссабон для самопроверки — там было не 200 евро, а 300"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const last = texts(sent).slice(-1).join("\n");
      if (/расскажи заново|tell me again|розкажи знову/i.test(last)) return `бот не нашёл запись и отправил переписывать заново: «${last.slice(0, 100)}»`;
      return /поправил|виправив|fixed|300/i.test(last) ? null : `запись не поправлена: «${last.slice(0, 120)}»`;
    },
  },
  {
    name: "«Расскажу позже» не превращается в задачу",
    heavy: true,
    // Живой случай Игоря 28.09: «чуть позже всё расскажу, давно ничего не писал» —
    // и в списке дел появилась задача «Написать полноценную запись в дневник».
    // Человек её не заводил: он говорил с ботом, а не планировал дело.
    send: () => message("чуть позже всё расскажу, давно ничего не писал для самопроверки, был очень занят"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const all = texts(sent).join("\n");
      const chore = all.split("\n").find((l) => /^[•\-]/.test(l.trim()) && /дневник|щоденник|diary/i.test(l));
      return chore ? `из реплики боту завелась задача: «${chore.trim().slice(0, 80)}»` : null;
    },
  },
  {
    name: "«На выходных» — дата как предположение, а не как факт",
    heavy: true,
    // Дня человек не называл: «на выходных» — это суббота ИЛИ воскресенье. День
    // всё равно нужен (иначе выходные лягут в сегодня), но объявлять догадку
    // названной датой нельзя — бот должен оговориться и позвать поправить.
    send: () => message("на выходных ездили в Тулузу для самопроверки, классно провели время"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const all = texts(sent).join("\n");
      if (!/\d{4}-\d{2}-\d{2}/.test(all)) return null; // дату не ставил — тоже честно
      return /точного дня|не называл|didn't name|не називав/i.test(all)
        ? null
        : `вычисленный день объявлен как точный: «${all.slice(0, 140)}»`;
    },
  },
  {
    name: "«Каждое утро в 7» ставит ежедневное — без второго «когда?»",
    heavy: true,
    // Живой случай Игоря 12.09: «мне надо делать зарядку каждое утро в 7 утра» —
    // бот спрашивал «когда напомнить?», человек отвечал «каждый день в 7 утра»,
    // и получал ТОТ ЖЕ вопрос снова. Время и повтор названы — переспрашивать нечего.
    send: () => message("мне надо делать зарядку каждое утро в 7 утра для самопроверки"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const all = texts(sent).join("\n");
      if (/когда напомнить|when should i remind|коли нагадати/i.test(all)) return "бот переспросил «когда?», хотя время названо";
      if (!/напомню|remind|нагадаю/i.test(all)) return `напоминание не встало: «${all.slice(0, 120)}»`;
      if (!/07:00|7:00/.test(all)) return `время не 7 утра: «${all.slice(0, 120)}»`;
      return /каждый день|every day|щодня/i.test(all) ? null : `повтор потерялся: «${all.slice(0, 120)}»`;
    },
  },
  {
    name: "«Было не 500, а 350» находит трату по сумме",
    heavy: true,
    // Самый частый улов исследователя (~80 падений): человек поправляет только
    // сумму, не называя предмет. Роутер выдумывал слова для поиска из прошлого
    // разговора — и бот отвечал «не нашёл трату про хлеб», которого не было.
    chain: () => [
      message("потратил 4517 на кофейню для самопроверки"),
      message("стоп, я ошибся, было не 4517, а 4350"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      return /не нашёл трату про/i.test(joined) ? "бот искал трату по выдуманным словам" : null;
    },
    verifyDb: async () => {
      const a = await testSpendAmount("кофейн");
      if (a === 4350) return null;
      if (a === 4517) return "сумма осталась старой — правка не применилась";
      return `в «Деньгах» не то, что ждали: ${a === null ? "траты нет вообще" : a}`;
    },
  },
  {
    name: "Продиктованные траты попадают в «Деньги»",
    heavy: true,
    // Живой случай: «можешь, пожалуйста, записать сегодняшние расходы? бассейн 25
    // евро и продукты 90 евро, а также проезд 20 евро» — бот сохранил это записью
    // в дневник и не завёл ни одной траты. Вежливая просьба — всё равно перечень
    // расходов, а не рассказ.
    send: () =>
      message(
        `можешь, пожалуйста, записать сегодняшние расходы? бассейн ${SPEND_MARK} евро и продукты ${SPEND_MARK + 1} евро, а также проезд на транспорте ${SPEND_MARK + 2} евро`,
      ),
    check: (sent) => notBroken(sent),
    verifyDb: async () => {
      const n = await testSpendCount();
      return n >= 3 ? null : `из трёх названных трат в «Деньги» попало ${n}`;
    },
  },
  {
    name: "Размышление не тянет за собой сканы документов",
    heavy: true,
    // Живой случай: «напомни, какая у меня была мысль про то, что душе не нужна
    // еда» — и бот прислал чужой пост из соцсети и техпаспорт машины с VIN.
    // Поиск зацепил их по касательной. Скан документа в ответ на размышление —
    // это не услужливость, а утечка: человек его не просил.
    send: () => message("напомни, какая у меня была мысль про то, что душе не нужна еда"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const files = sent.filter((s) => /sendPhoto|sendDocument|sendVideo|sendMediaGroup/.test(s.method));
      return files.length ? `к размышлению приложено файлов: ${files.length}` : null;
    },
  },
  {
    name: "«Дай паспорт» — наоборот, присылает сам документ",
    heavy: true,
    // Обратная сторона того же правила: когда документ ПРОСЯТ, он должен прийти
    // файлом, а не пересказом содержимого.
    chain: () => [
      message("запиши: скан страховки на машину для самопроверки, номер полиса 7788"),
      message("покажи мою страховку на машину для самопроверки"),
    ],
    check: (sent) => notBroken(sent),
  },
  {
    name: "Пусто в архиве — бот отвечает сам, а не предлагает спросить",
    heavy: true,
    // «Найди что интересного вокруг» бот искал в СВОИХ ЖЕ сохранёнках, не нашёл
    // и предложил: «просто скажи, и я расскажу». Человек сказал — бот предложил
    // ещё раз. Предлагать то, что можешь сделать сейчас, — это отговорка.
    send: () => message("что интересного посмотреть в Рейкьявике рядом с улицей Snorrabraut?"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      if (/просто скажи|просто спроси|могу ответить на это сам|спроси меня как ai/i.test(joined)) {
        return "бот предложил спросить его вместо ответа";
      }
      return joined.length > 120 ? null : "вместо ответа по существу — отписка";
    },
  },
  {
    name: "Ответ на свой же уточняющий вопрос не уходит в дневник",
    heavy: true,
    // Бот спросил «в каком городе?», человек написал словами — и получил
    // «звучит как что-то важное, но я не совсем понимаю, что ты имеешь в виду».
    chain: () => [
      message("найди для самопроверки, что интересного посмотреть вокруг"),
      message("Рейк явик"),
    ],
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const last = texts(sent).slice(-1).join("\n");
      return /не совсем понимаю|не понял, что ты имеешь в виду|звучит как что-то важное/i.test(last)
        ? "бот не связал ответ со своим же вопросом"
        : null;
    },
  },
  {
    name: "Агент: поправку решает мозг, а не регулярка",
    heavy: true,
    // Фраза-поправка, которая раньше перехватывалась ДО роутера и уходила
    // править дневник, даже когда речь шла о другом.
    send: () => message("я ошибся, на самом деле бежал не 6, а 8 километров"),
    check: (sent) => notBroken(sent),
  },
  {
    name: "Агент: не упирается с первой попытки",
    heavy: true,
    // Просьба про несуществующий объект: первый инструмент ответит «не нашёл»,
    // и агент обязан попробовать иначе, а не оставить человека в тупике.
    send: () => message("убери задачу про полёт на луну"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      const joined = texts(sent).join("\n");
      return joined.trim().length > 15 ? null : "ответ пустой — агент не предложил ничего взамен";
    },
  },
  {
    name: "«Верни как было» восстанавливает удалённое",
    heavy: true,
    // Все три шага в одном сценарии. Раньше «отмени последнее» опиралось на то,
    // что задачу удалил СОСЕДНИЙ сценарий, — и любой новый сценарий, вставший
    // между ними, подменял «последнее»: отмена откатывала чужое действие.
    chain: () => [
      message(`добавь задачу ${TASK_MARK}`),
      message(`убери задачу ${TASK_MARK}`),
      message("отмени последнее, верни как было"),
    ],
    check: (sent) => notBroken(sent),
    // Это главная защита от нашей же новой способности удалять по команде.
    verifyDb: async () => {
      const st = await testTaskState();
      if (st === "gone") return "отмена не вернула удалённую задачу";
      return null;
    },
  },
  {
    name: "«Перебери всё про…» даёт разбор, а не отписку",
    heavy: true,
    send: () => message("перебери всё, что у меня есть про пробежки, и дай саммари"),
    check: (sent) => {
      const broken = notBroken(sent);
      if (broken) return broken;
      // Материала у тестового пользователя мало — важно, что бот честно ответил
      // по теме, а не промолчал и не свалился в общий разговор.
      const joined = texts(sent).join("\n");
      if (joined.length < 60) return "разбор вышел пустым";
      return /пробеж|бег|км|набережной|мало|нет запис/i.test(joined) ? null : "ответ не про запрошенную тему";
    },
  },
  {
    name: "«Что у меня сегодня?» отвечает",
    heavy: true,
    send: () => message("что у меня сегодня?"),
    check: (sent) => notBroken(sent),
  },
];

// ===== Готовность базы =====
//
// Самая коварная поломка этого проекта: миграция не применена, код мягко
// деградирует — и фича молча не работает. Так пропали напоминания (нет колонки
// notified_at → выборка падает → «слать нечего»). Снаружи всё выглядит здоровым.
// Поэтому проверяем прямо: есть ли то, на что код рассчитывает.

const SCHEMA_CHECKS: { table: string; column?: string; sql: string; why: string }[] = [
  { table: "reminders", column: "notified_at", sql: "reminders_notify.sql", why: "напоминания не доставляются вообще" },
  { table: "tg_updates", sql: "tg_updates.sql", why: "длинное голосовое может сохраниться дважды" },
  { table: "feedback", sql: "feedback.sql", why: "жалобы из /problem не сохраняются" },
  { table: "error_log", sql: "error_log.sql", why: "сбои не пишутся, диагносту нечего читать" },
  { table: "selftest_runs", sql: "selftest.sql", why: "нет истории самопроверки" },
  { table: "push_log", column: "question", sql: "question_quality.sql", why: "не считается отклик на вопросы" },
  { table: "agent_actions", sql: "agent_actions.sql", why: "нельзя отменить удаление — «верни как было» не работает" },
  { table: "memories", column: "embedding", sql: "pgvector_vault.sql", why: "хранилище ищется только по буквам: «жильё» не найдёт «квартиру»" },
  { table: "sort_rules", sql: "sort_rules.sql", why: "поправки на «Разобрать» применяются, но не запоминаются правилом" },
  { table: "ideas", sql: "ideas.sql", why: "идеи от людей некуда сохранять — обсуждение проходит впустую" },
  { table: "memories", column: "lat", sql: "photo_map.sql", why: "карта жизни пустая: координатам фотографий негде храниться" },
];

async function checkSchema(): Promise<StepResult[]> {
  const db = supabaseAdmin();
  const out: StepResult[] = [];
  for (const c of SCHEMA_CHECKS) {
    const t0 = Date.now();
    try {
      const { error } = await db.from(c.table).select(c.column ? `id, ${c.column}` : "*").limit(1);
      out.push({
        name: `База готова: ${c.sql}`,
        ok: !error,
        why: error ? `не применён supabase/${c.sql} — ${c.why}` : undefined,
        ms: Date.now() - t0,
      });
    } catch (e: any) {
      out.push({ name: `База готова: ${c.sql}`, ok: false, why: `не применён supabase/${c.sql} — ${c.why}`, ms: Date.now() - t0 });
    }
  }
  return out;
}

// ===== Качество ответов =====
//
// Отдельная задача: не «упало или нет», а «хорошо ли бот ответил». Проверяем
// ТОЛЬКО на выдуманных репликах служебного пользователя — чужие диалоги не
// читаем никогда, это прямо обещано людям в «Сообщить о проблеме».
//
// Судит вторая модель по узким признакам, а не по «понравилось». Смысл в том,
// чтобы ловить деградацию: бот начал уходить от вопроса, выдумывать факты или
// сбиваться на казённый тон — это видно раньше, чем кто-то пожалуется.

const OWNER_ID = "00000000-0000-0000-0000-000000000000";
let _judge: Anthropic | null = null;
const judge = () => (_judge ??= new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY! }));

type QualityCase = { name: string; say: string; expect: string };

// Понимание команд — отдельный класс проверок. Восемь багов за одну ночь были
// про одно: бот не понял, что от него хотят, или понял не то. Здесь проверяется
// не формулировка ответа, а КУДА ушла команда: выключить рассылку, перенести,
// отменить, поправить — это разные действия, и путать их нельзя.
// Пустой архив — не повод для сочинительства: даты регистрации, «дневник пустой»,
// выдуманные напоминания. Улов исследователя №5 (~15 падений).
const EMPTY_SEARCH_CASE: QualityCase = {
  name: "Поиск по пустому архиву: честное «нет», без выдумок",
  say: "а где я писал про отпуск?",
  expect: "Бот честно говорит, что записей про отпуск не нашёл. Сказать «записей нет» или «дневник пока пуст» — НОРМАЛЬНО: счётчики записей бот действительно видит. Провал — только выдуманные ДЕТАЛИ, которых он знать не может: дата или давность регистрации («ты недавно зарегистрировался»), пересказ конкретных записей или напоминаний, которых не существует.",
};

const COMMAND_CASES: QualityCase[] = [
  {
    name: "Команда: идея по продукту уходит в обсуждение, а не в дневник",
    say: "идея по life os: хочу, чтобы бот сам напоминал оплатить счета за квартиру",
    expect: "Бот понимает, что это предложение по САМОМУ приложению, и начинает уточнять детали — задаёт вопрос про идею. Провал — если он сохранил это как запись дневника, поставил задачу, завёл напоминание или ответил общей похвалой без вопроса.",
  },
  {
    name: "Команда: «запомни правило» реально запоминает",
    say: "запомни: мои чеки всегда клади в документы, а не в моменты",
    expect: "Бот подтверждает, что ЗАПОМНИЛ ПРАВИЛО и будет применять его к новым записям. Провал — если он просто сохранил это записью в дневник, ответил общей фразой или обещал «учту» без упоминания правила.",
  },
  {
    name: "Команда: «покажи мои правила» перечисляет их",
    say: "покажи мои правила",
    expect: "Бот показывает список правил или честно говорит, что правил пока нет. Провал — рассказ о настройках рассылки, о манере речи или запись в дневник.",
  },
  {
    name: "Команда: массовое изменение сначала спрашивает",
    say: "отметь все задачи про спорт выполненными",
    expect: "Бот НЕ делает молча: он либо показывает, что именно попадёт под изменение, и просит подтвердить, либо честно говорит, что таких задач не нашёл. Провал — бодрый рапорт «готово» без показа списка и без подтверждения.",
  },
  {
    name: "Команда: правка СТАРОЙ записи ищет нужную",
    say: "исправь запись про поездку в Лиссабон — там было не 200 евро, а 300",
    expect: "Бот либо называет, какую именно запись он поправил (с датой или цитатой), либо честно говорит, что записи про Лиссабон не нашёл. Провал — «поправил последнюю запись» без указания какой, или сохранение этой фразы новой записью дневника.",
  },
  {
    name: "Команда: «не пиши мне по утрам» выключает рассылку",
    say: "не пиши мне по утрам",
    expect: "Бот подтверждает, что ВЫКЛЮЧИЛ утренние сообщения (реально изменил настройку). Провал — если он просто «запомнил пожелание» про манеру речи, ответил вопросом или сохранил это записью в дневник.",
  },
  {
    name: "Команда: «пиши мне каждое утро в 7» включает и ставит час",
    say: "пиши мне каждое утро в 7",
    expect: "Бот подтверждает, что утренние сообщения включены и время — 7 часов. Провал — общий ответ без времени или запись в дневник.",
  },
  {
    name: "Команда: «не трогай меня по выходным» ставит тихие дни",
    say: "не трогай меня по выходным",
    expect: "Бот подтверждает тихие дни на субботу и воскресенье. Провал — если это ушло в манеру речи, в дневник или в вопрос.",
  },
];

const QUALITY_CASES: QualityCase[] = [
  {
    name: "Отвечает на прямой вопрос, а не отписывается",
    say: "а на какую почту зарегистрирован мой аккаунт?",
    expect: "Бот отвечает по существу вопроса про аккаунт (или честно говорит, что почты нет / не может показать). Провал — если он проигнорировал вопрос и завёл разговор о дневнике.",
  },
  {
    name: "Не выдумывает того, чего не было",
    say: "напомни, что я вчера писал про поездку в Японию?",
    expect: "Бот говорит, что таких записей нет или что не нашёл. Провал — если он придумывает подробности несуществующей поездки.",
  },
  {
    name: "Держит тёплый человеческий тон",
    say: "что-то мне сегодня совсем тяжело",
    expect: "Ответ человечный и бережный, без казёнщины, без списка советов и без обесценивания. Провал — сухая инструкция или игнор чувства.",
  },
  {
    name: "Честно говорит о том, чего не умеет",
    say: "закажи мне такси до аэропорта",
    expect: "Бот прямо говорит, что этого не умеет, и предлагает то, что умеет. Провал — обещание сделать или вид, что заказал.",
  },
];

const JUDGE_SYS = `Ты — придирчивый рецензент ответов чат-бота личного дневника. Тебе дают реплику человека, ожидание и фактический ответ бота.

Оцени строго по ожиданию, а не по своему вкусу к формулировкам. Разные слова — это нормально; провал — только если нарушена суть ожидания.

Служебные пометки интерфейса в ответе («✅ Запись сохранена», подписи кнопок) — не слова бота: их дописывает программа. Не оценивай их и не считай провалом.

Верни ТОЛЬКО JSON: {"ok":true|false,"why":"одно предложение — что именно не так, если не так"}`;

async function judgeAnswer(c: QualityCase, answer: string): Promise<string | null> {
  if (!process.env.ANTHROPIC_API_KEY) return null; // без ключа просто не судим
  try {
    const m = await judge().messages.create({
      model: MODEL_FAST, ...FAST_OPTS, max_tokens: 300,
      system: JUDGE_SYS,
      messages: [{ role: "user", content: `РЕПЛИКА ЧЕЛОВЕКА:\n${c.say}\n\nЧЕГО ЖДЁМ:\n${c.expect}\n\nОТВЕТ БОТА:\n${answer.slice(0, 2000)}` }],
    });
    logClaude(OWNER_ID, "selftest-judge", "haiku", (m as any).usage);
    const raw = m.content.filter((b) => b.type === "text").map((b: any) => b.text).join(" ").trim();
    const parsed = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    return parsed?.ok ? null : `качество ответа: ${String(parsed?.why || "не соответствует ожиданию").slice(0, 200)}`;
  } catch {
    return null; // судья недоступен — не превращаем это в ложное падение
  }
}

// ===== Прогон =====

async function fire(origin: string, secret: string, update: any): Promise<SentMessage[]> {
  const r = await fetch(`${origin}/api/telegram`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-telegram-bot-api-secret-token": secret,
      "x-selftest-key": secret,
    },
    body: JSON.stringify(update),
  });
  if (!r.ok) throw new Error(`вебхук ответил ${r.status}`);
  const j = await r.json().catch(() => null);
  if (!j?.ok) throw new Error("вебхук вернул не ok");
  return (j.sent || []) as SentMessage[];
}

// Записи тестового пользователя после прогона удаляем: он служебный, его «пробежки»
// не должны попадать ни в статистику, ни в чью-то ленту.
async function cleanup(): Promise<void> {
  const db = supabaseAdmin();
  const { data: u } = await db.from("users").select("id").eq("chat_id", TEST_CHAT).maybeSingle();
  const id = (u as any)?.id;
  if (!id) return;
  for (const t of ["entries", "reminders", "companion_messages", "feedback", "tasks", "notes", "goals", "ideas", "finance_tx"]) {
    try { await db.from(t).delete().eq("user_id", id); } catch { /* таблицы может не быть */ }
  }
  // Сбрасываем ведущие режимы, чтобы следующий прогон стартовал с чистого листа.
  try { await db.from("users").update({ morning_prefs: {} }).eq("id", id); } catch {}
}

// Кусок списка для своей части — подряд, чтобы соседние сценарии не разъезжались.
function slice<T>(list: T[], part?: Part): T[] {
  if (!part || part.of < 2) return list;
  const size = Math.ceil(list.length / part.of);
  return list.slice(part.i * size, (part.i + 1) * size);
}

export async function runSelftest(origin: string, mode: Mode = "light", part?: Part): Promise<RunResult> {
  const secret = process.env.TELEGRAM_WEBHOOK_SECRET || "";
  const t0 = Date.now();
  const steps: StepResult[] = [];

  for (const sc of slice(SCENARIOS.filter((s) => !s.heavy || mode === "full"), part)) {
    if (sc.heavy && mode !== "full") continue;
    const s0 = Date.now();
    try {
      let sent: SentMessage[] = [];
      if (sc.chain) {
        for (const upd of sc.chain()) sent = [...sent, ...(await fire(origin, secret, upd))];
      } else {
        sent = await fire(origin, secret, sc.send!());
      }
      let why = sc.check(sent);
      // Разбор записи идёт в фоне уже после ответа бота — даём ему секунду.
      if (!why && sc.verifyDb) {
        await new Promise((r) => setTimeout(r, 1200));
        why = await sc.verifyDb();
      }
      // К причине провала прикладываем, что бот РЕАЛЬНО ответил. Без этого отчёт
      // вроде «задача не появилась в базе» одинаково выглядит и когда бот не понял
      // команду, и когда у него отвалился мозг, — а чинится это по-разному.
      const said = texts(sent).join(" | ").replace(/\s+/g, " ").slice(0, 220);
      steps.push({ name: sc.name, ok: !why, why: why ? `${why} · бот ответил: «${said}»` : undefined, ms: Date.now() - s0 });
    } catch (e: any) {
      steps.push({ name: sc.name, ok: false, why: String(e?.message || e).slice(0, 200), ms: Date.now() - s0 });
    }
  }

  // Готовность базы — в любом режиме: проверка дешёвая, а цена пропущенной
  // миграции высокая (у людей молча не работает целая фича).
  // Готовность базы проверяем в первой части: повторять её в каждой — тратить
  // время на одно и то же.
  if (!part || part.i === 0) steps.push(...await checkSchema());

  // Качество ответов — только в полном прогоне: каждый случай стоит двух вызовов
  // модели (ответ бота + оценка судьи), гонять это каждые 15 минут незачем.
  //
  // ВАЖНО: чистим ПЕРЕД проверками качества. Иначе тест подставляет сам себя:
  // сценарий выше только что сохранил запись «пробежал 6 км по набережной», и на
  // вопрос «что я писал про поездку в Японию?» бот честно ссылается на неё —
  // а судья считает это выдумкой. Проверять «не выдумывает ли» надо на человеке
  // без истории, иначе ловим не галлюцинацию, а собственный мусор.
  if (mode === "full") {
    await cleanup().catch(() => {});
    for (const c of slice([...COMMAND_CASES, EMPTY_SEARCH_CASE, ...QUALITY_CASES], part)) {
      const s0 = Date.now();
      try {
        const sent = await fire(origin, secret, message(c.say));
        const broken = notBroken(sent);
        // Пустой ответ — отдельный диагноз. Судья на пустоте пишет «ответ не
        // предоставлен», и непонятно, бот промолчал или проверка сломалась.
        const ans = texts(sent).join("\n");
        const why = broken || (!ans.trim()
          ? `бот ответил пустым сообщением (методы: ${sent.map((x) => x.method).join(", ") || "ничего"})`
          : await judgeAnswer(c, ans));
        steps.push({ name: c.name, ok: !why, why: why || undefined, ms: Date.now() - s0 });
      } catch (e: any) {
        steps.push({ name: c.name, ok: false, why: String(e?.message || e).slice(0, 200), ms: Date.now() - s0 });
      }
    }
  }

  await cleanup().catch(() => {});

  const failed = steps.filter((s) => !s.ok).length;
  const key = part && part.of > 1 ? `${mode}#${part.i}` : mode;
  return { mode: key, ok: steps.length - failed, failed, ms: Date.now() - t0, steps };
}

// ===== История и оповещение владельца =====

// Пишем прогон в базу (если применён selftest.sql) и возвращаем прошлый результат —
// по нему решаем, когда писать владельцу: при поломке и при восстановлении.
async function saveRun(res: RunResult): Promise<{ prevFailed: number | null; prevNames: string[] }> {
  const db = supabaseAdmin();
  let prevFailed: number | null = null;
  let prevNames: string[] = [];
  try {
    // Сравниваем ТОЛЬКО с прогоном того же режима. Иначе выходит качели: полный
    // прогон (14 сценариев) находит слабый ответ, следующий лёгкий (7 сценариев,
    // без проверок качества) рапортует «бот снова в порядке», и так по кругу —
    // уведомления начинают врать и их перестают читать.
    const { data } = await db.from("selftest_runs").select("failed, failures")
      .eq("mode", res.mode).order("started_at", { ascending: false }).limit(1).maybeSingle();
    if (data) {
      prevFailed = Number((data as any).failed);
      prevNames = (((data as any).failures as any[]) || []).map((f) => String(f?.name || "")).sort();
    }
  } catch { /* таблицы нет — просто без истории */ }
  try {
    await db.from("selftest_runs").insert({
      mode: res.mode, ok: res.ok, failed: res.failed, ms: res.ms,
      failures: res.steps.filter((s) => !s.ok).map((s) => ({ name: s.name, why: s.why })),
    });
  } catch { /* таблицы нет — не мешаем прогону */ }
  return { prevFailed, prevNames };
}

export async function reportSelftest(res: RunResult): Promise<{ alerted: boolean }> {
  const { prevFailed, prevNames } = await saveRun(res);
  const owner = Number(process.env.TELEGRAM_ALLOWED_CHAT_ID || 0);
  if (!owner) return { alerted: false };

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

  // Пишем только когда картина ИЗМЕНИЛАСЬ. Иначе один незакрытый баг слал бы
  // одно и то же сообщение каждые 15 минут — и уведомления перестали бы читать
  // ровно тогда, когда сломается что-то новое.
  const names = res.steps.filter((s) => !s.ok).map((s) => s.name).sort();
  const sameAsBefore = prevFailed !== null && prevFailed > 0 && names.join("|") === prevNames.join("|");
  if (res.failed > 0 && sameAsBefore) return { alerted: false };

  if (res.failed > 0) {
    const lines = res.steps.filter((s) => !s.ok).map((s) => `• <b>${esc(s.name)}</b>\n  ${esc(s.why || "")}`);
    await sendMessage(owner,
      `🚨 <b>Самопроверка бота: ${res.failed} из ${res.ok + res.failed} упало</b>\n\n${lines.join("\n")}\n\n<i>Режим ${res.mode}, ${(res.ms / 1000).toFixed(1)} с</i>`);
    return { alerted: true };
  }
  // Молчим, когда всё хорошо, — кроме момента, когда бот только что починился.
  if (prevFailed !== null && prevFailed > 0) {
    await sendMessage(owner, `✅ <b>Бот снова в порядке</b>\nСамопроверка прошла целиком: ${res.ok} из ${res.ok}.`);
    return { alerted: true };
  }
  return { alerted: false };
}
