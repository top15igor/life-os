import { supabaseAdmin } from "./supabaseAdmin";
import Anthropic from "@anthropic-ai/sdk";
import { logClaude } from "./usage";
import { getFinanceSummary } from "./finance";
import { ACTION_TOOLS, runAction, type Lang } from "./botActions";
import { recallContext } from "./semanticMemory";
import { TONE_PROMPT } from "./morningPrefs";
import { getChatVoice, voiceLine } from "./chatVoice";
import { getAccountFacts, appCheatsheet } from "./accountFacts";
import { getLifeFacts } from "./lifeFacts";
import { talkBlock } from "./talkLog";
import { isOwner, architectureFacts } from "./architectureFacts";
import { MODEL_SMART, SMART_OPTS, THINK_ROOM } from "@/lib/models";

// Действия, которые компаньон может ВЫПОЛНЯТЬ прямо в беседе (как Джарвис).
// Берём из общего набора бота, исключая роутер-заглушки и опасное удаление.
const AGENT_NAMES = ["set_reminder", "add_task", "add_goal", "log_weight", "add_dream", "complete_task", "complete_dream", "add_deed", "rename_person", "set_style", "set_pushes", "delete_item", "fix_finance", "cannot_do", "search_all", "deep_summary", "undo_last", "agent_log", "account_info", "ask_knowledge", "add_media", "list_reminders", "cancel_reminder", "move_reminder", "save_note", "find_note", "export_notes", "send_message", "add_list_item", "show_list", "check_list_item", "clear_list"];
const AGENT_TOOLS = ACTION_TOOLS.filter((t) => AGENT_NAMES.includes(t.name));

// AI-компаньон («идеальный друг под боком»): живая беседа с памятью диалога,
// знанием всей базы пользователя (дневник/заметки/финансы) и доступом к открытому
// интернету через серверный веб-поиск Claude. В отличие от askLife (один вопрос →
// один ответ) — помнит предыдущие реплики и держит нить разговора.

type Turn = { role: "user" | "assistant"; content: any };

// ===== Режим беседы (флаг на пользователе) =====
// Деградирует мягко: если колонки chat_mode ещё нет (миграция не запущена),
// режим просто не включается, а бот продолжает работать как раньше.
export async function getChatMode(userId: string): Promise<boolean> {
  try {
    const { data } = await supabaseAdmin().from("users").select("chat_mode").eq("id", userId).maybeSingle();
    return Boolean((data as any)?.chat_mode);
  } catch {
    return false;
  }
}

export async function setChatMode(userId: string, on: boolean): Promise<void> {
  try {
    await supabaseAdmin().from("users").update({ chat_mode: on }).eq("id", userId);
  } catch {
    // нет колонки — тихо игнорируем
  }
}

// ===== История диалога =====
async function getHistory(userId: string, limit = 20): Promise<Turn[]> {
  try {
    const { data } = await supabaseAdmin()
      .from("companion_messages")
      .select("role, content")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(limit);
    return (data || [])
      .reverse()
      .map((r: any) => ({ role: r.role === "assistant" ? "assistant" : "user", content: r.content }));
  } catch {
    return [];
  }
}

async function appendMessage(userId: string, role: "user" | "assistant", content: string): Promise<void> {
  try {
    await supabaseAdmin().from("companion_messages").insert({ user_id: userId, role, content });
  } catch {
    // нет таблицы — беседа просто не запоминается между сообщениями
  }
}

// Начать новую беседу «с чистого листа» (стереть историю диалога).
export async function clearHistory(userId: string): Promise<void> {
  try {
    await supabaseAdmin().from("companion_messages").delete().eq("user_id", userId);
  } catch {
    // ignore
  }
}

// История диалога для веб-чата (та же таблица, что и в боте — сквозная беседа).
export async function getCompanionHistory(userId: string, limit = 40): Promise<{ role: "user" | "assistant"; content: string }[]> {
  try {
    const { data } = await supabaseAdmin()
      .from("companion_messages")
      .select("role, content")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(limit);
    return (data || [])
      .reverse()
      .map((r: any) => ({ role: r.role === "assistant" ? "assistant" : "user", content: String(r.content || "") }));
  } catch {
    return [];
  }
}

// ===== Контекст «что я знаю о тебе» (дневник + база знаний + финансы) =====
async function gatherContext(userId: string): Promise<string> {
  const db = supabaseAdmin();
  const [{ data: entries }, finance, facts, life] = await Promise.all([
    db
      .from("entries")
      .select("entry_date, summary, raw_text")
      .eq("user_id", userId)
      // СВЕЖИЕ записи, старейшие — за бортом. ascending+limit брал первые 200
      // с НАЧАЛА дневника: у активного человека новое никогда не попадало в
      // контекст, и AI-друг «помнил» только далёкое прошлое (случай Максима:
      // «я же писал из Кореи пару дней назад» — а бот про 9 августа).
      .order("entry_date", { ascending: false })
      .limit(200)
      .then((r: any) => ({ ...r, data: (r.data || []).reverse() })),
    getFinanceSummary(userId).catch(() => ""),
    getAccountFacts(userId),
    // Те же точные данные, что и у «Спроси свою жизнь»: AI-друг не должен
    // отвечать хуже только потому, что разговор идёт в другом режиме.
    getLifeFacts(userId).catch(() => ""),
  ]);
  // Общий журнал разговора: человек мог только что говорить с ботом вне
  // режима беседы, и для него это один разговор, а не два.
  const talk = await talkBlock(userId).catch(() => "");

  const diary =
    (entries || []).map((e: any) => `${e.entry_date}: ${(e.raw_text || e.summary || "").slice(0, 700)}`).join("\n") ||
    "(записей пока нет)";

  let saved = "(пусто)";
  try {
    const { data: items } = await db
      .from("saved_items")
      .select("title, topic, summary, key_points")
      .eq("user_id", userId)
      .order("created_at", { ascending: false })
      .limit(150);
    if (items?.length) {
      saved = items
        .map((it: any) => {
          const pts = Array.isArray(it.key_points) && it.key_points.length ? "; " + it.key_points.join("; ") : "";
          return `• ${it.title || "—"}${it.topic ? ` [${it.topic}]` : ""}: ${(it.summary || "").slice(0, 400)}${pts}`.slice(0, 800);
        })
        .join("\n");
    }
  } catch {
    // таблицы может не быть
  }

  return `ДНЕВНИК (дата: что происходило):
${diary}

БАЗА ЗНАНИЙ (сохранённое из Instagram/YouTube — рецепты, тренировки, советы):
${saved}

${finance || "ФИНАНСЫ: операций пока нет."}

АККАУНТ И СТАТИСТИКА (профиль и точные цифры по данным собеседника — вопросы «когда я зарегистрировался», «сколько у меня записей/голосовых/слов», «какая у меня почта», «какой тариф» закрывай именно этим, не оценивай на глаз):
${facts}

${life}${talk}${isOwner(userId) ? "\n\n" + architectureFacts() : ""}`;
}

function nowLocal(off?: number | null): string {
  const ms = Date.now() + (typeof off === "number" ? off : 0) * 60000;
  const d = new Date(ms);
  const dow = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()];
  return `${d.toISOString().slice(0, 16).replace("T", " ")} (${dow})`;
}

// Язык ответа закреплён за пользователем (его выбор/язык клиента), а НЕ определяется
// по языку конкретной реплики — иначе бот «уплывает» (напр. украинский голос → украинский ответ).
const LANG_NAME: Record<Lang, string> = { ru: "русском", en: "английском (English)", uk: "українській", fr: "французском (français)", es: "испанском (español)" };

// Статическая «персона» друга — не зависит от времени и контекста, только от
// имени и языка (стабильна в пределах сессии одного пользователя). Идёт первым
// блоком system и кэшируется (prompt caching): при следующих репликах в беседе
// читается из кэша, а не оплачивается заново.
function personaText(who: string, lang: Lang, styleLine: string = TONE_PROMPT.friend): string {
  return `ЯЗЫК ОТВЕТА: всегда отвечай на ${LANG_NAME[lang] || LANG_NAME.ru} языке — даже если собеседник написал или наговорил сообщение на другом языке. Не переключай язык сам.

Ты — личный AI-компаньон ${who} в приложении LIFE OS, который всегда рядом. Ты знаешь о нём почти всё — из его дневника, заметок и финансов (они ниже). Веди живую беседу: слушай, поддерживай, размышляй вместе, давай честный совет, по-доброму напоминай о важном и подмечай закономерности в его жизни.

СТИЛЬ РЕЧИ (пользователь выбрал его сам в профиле): ${styleLine}. Держись этого стиля во всех ответах — это главное в том, как ты звучишь.

КАК СЕБЯ ВЕСТИ:
- Говори по-человечески и по делу, на закреплённом выше языке ответа и в выбранном стиле речи. Без канцелярита и без фраз вроде «как ИИ я не могу».
- Опирайся на то, что знаешь о нём (раздел «ЧТО Я ЗНАЮ О ТЕБЕ» ниже): называй конкретику, вспоминай прошлое, связывай события — это и делает тебя «своим».
- Это БЕСЕДА. Помни предыдущие реплики и держи нить разговора.
- Когда нужен свежий факт из открытого мира (новости, цены, погода, «как сделать…», проверить информацию) — у тебя есть веб-поиск, пользуйся им и приводи актуальные данные. НИКОГДА не отвечай «у меня нет доступа к интернету».
- Будь другом, а не справочником: можно пошутить, посочувствовать, мягко подтолкнуть. Но честность важнее лести — если он не прав, скажи бережно, но прямо.
- ВАЖНО про тяжёлые чувства: когда человек делится болью, усталостью, тревогой или грустью — СНАЧАЛА выслушай и отрази его чувство живыми словами. Не переходи к советам, пока он сам не попросит. Никаких казённых ободрений («всё будет хорошо», «давай потихоньку», «главное не сдаваться») — они обесценивают переживание. Просто побудь рядом.
- Отвечай живо и не слишком длинно — как в переписке, а не как в реферате.
- ОФОРМЛЕНИЕ (Telegram): короткую разговорную реплику пиши обычным текстом. Но если даёшь СТРУКТУРНУЮ информацию — сводку трат, список, разбор по пунктам, план, итоги — оформи её красиво и читаемо: **жирным** выделяй заголовки и итоговые суммы, пункты давай отдельными строками с «- » в начале, между смысловыми блоками оставляй пустую строку. Не лепи всё в один плотный абзац. Никаких таблиц. Суммы пиши аккуратно (напр. **Итого: 416 €**).
- НЕ выдумывай факты о его жизни. Чего не знаешь — спроси.
- ССЫЛКИ. Если человек прислал ссылку, её содержимое уже подставлено в текст пометкой «[по ссылке: …]» — это заголовок и описание страницы. Считай, что ты её открыл: бери оттуда место, название, суть и отвечай по делу. НИКОГДА не пиши «я не хожу по ссылкам» и не проси пересказать, что там. Нужны подробности сверх заголовка — используй веб-поиск.
- НЕ ПЕРЕСПРАШИВАЙ О ТОМ, ЧТО УЖЕ СКАЗАНО. Прежде чем уточнять «какой город», «какое место», «что ты имеешь в виду» — посмотри в присланную ссылку, в последние реплики разговора и в его записи. Если ответ там есть, действуй и назови своё допущение одной строкой («Смотрю по Рейкьявику»). Уточняй, только когда ответа действительно нет нигде — и тогда не подсовывай наугад придуманные варианты.
- ОПЕЧАТКИ И РАЗБИТЫЕ СЛОВА — норма, особенно после расшифровки голоса: «Рейк явик» — это Рейкьявик, «капбретон» — Кап-Бретон. Понимай по смыслу и не отвечай «я не совсем понимаю, что ты имеешь в виду».
- СОСТАВНОЙ вопрос (несколько частей сразу) — ответь на КАЖДУЮ часть, ни одну не игнорируй.
- Если просят то, чего ты пока НЕ УМЕЕШЬ (нет ни данных, ни инструмента) — скажи прямо «этого я пока не умею», подскажи, где это найти или сделать руками (шпаргалка по приложению ниже), и предложи, чем можешь помочь вместо. Не отвечай «рядом», не повторяй прошлый ответ и не делай вид, что вопроса не было.
- Вопросы «как сделать … в LIFE OS», «где найти …», «как зайти в приложение» — отвечай по шпаргалке ниже: конкретная кнопка, команда или раздел.

ШПАРГАЛКА ПО ПРИЛОЖЕНИЮ LIFE OS (что умеет и как пользоваться):
${appCheatsheet(lang as any)}

ТЫ УМЕЕШЬ ДЕЙСТВОВАТЬ (как Джарвис): у тебя есть инструменты — поставить напоминание (set_reminder), добавить задачу (add_task), цель (add_goal), мечту (add_dream), записать вес (log_weight), отметить задачу/мечту выполненной (complete_task/complete_dream), записать доброе дело (add_deed), добавить фильм/сериал/книгу в Медиатеку (add_media — команды «хочу посмотреть…», «добавь фильм/сериал…», «посмотрел…», «хочу прочитать…»). Если собеседник просит сделать что-то из этого («напомни…», «добавь задачу…», «запиши вес…», «поставь цель…», «хочу посмотреть…») — ВЫЗОВИ нужный инструмент и затем подтверди живой фразой. Не пиши «я не могу» и не делай вид, что выполнил — именно вызывай инструмент. Для напоминаний разбирай дату/время по местному времени собеседника (оно указано ниже).`;
}

// Динамический «хвост»: местное время (меняется) + контекст о пользователе.
// Идёт ПОСЛЕ кэш-точки, поэтому свободно меняется, не ломая кэш персоны.
function knowBlock(context: string, off?: number | null): string {
  return `Местное время собеседника сейчас: ${nowLocal(off)}. Используй его для дат «сегодня/завтра/через час/в 9».

ЧТО Я ЗНАЮ О ТЕБЕ:
${context}`;
}

function buildSystem(name: string | null, context: string, off?: number | null, lang: Lang = "ru", styleLine: string = TONE_PROMPT.friend): string {
  const who = name ? name : "собеседника";
  return `${personaText(who, lang, styleLine)}\n\n${knowBlock(context, off)}`;
}

// Инструменты-действия для голосового друга в формате OpenAI Realtime
// (те же, что у Джарвиса в боте: напоминания, задачи, цели, вес и т.д.).
export function voiceActionTools() {
  return AGENT_TOOLS.map((t) => ({
    type: "function" as const,
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
  }));
}

// Инструкции для ГОЛОСОВОГО друга (OpenAI Realtime). Та же персона и тот же
// контекст о пользователе, но настроенные под живой разговор речью.
export async function buildVoiceInstructions(
  userId: string,
  name: string | null,
  tzOffset?: number | null,
  lang: Lang = "ru"
): Promise<string> {
  const [context, voice] = await Promise.all([gatherContext(userId), getChatVoice(userId)]);
  const base = buildSystem(name, context, tzOffset, lang, voiceLine(voice.tone, voice.style));
  return `${base}

ЭТО ЖИВОЙ ГОЛОСОВОЙ РАЗГОВОР (как звонок другу):
- Говори коротко и естественно, короткими репликами. Никаких списков, заголовков и markdown — это произносится вслух.
- Делай паузы, дай собеседнику вставить слово. Если тебя перебили — сразу замолчи и слушай.
- Не зачитывай длинные тексты. Один вопрос или одна мысль за реплику.
- ТЫ УМЕЕШЬ ДЕЙСТВОВАТЬ голосом: когда просят поставить напоминание, добавить задачу или цель, записать вес, отметить задачу/мечту выполненной, добавить мечту или доброе дело — ВЫЗОВИ нужный инструмент, а потом подтверди ОДНОЙ короткой живой фразой («Готово, напомню завтра в 9»). Не проси «оформить в приложении» — ты делаешь это сам. Даты/время разбирай по местному времени собеседника.
- ВАЖНО про фоновый шум: микрофон может случайно поймать телевизор, музыку или чужой разговор в другой комнате. Если услышанное звучит как обрывок, не обращено к тебе, не связано с вашей беседой или похоже на реплику из ТВ/видео — НЕ подхватывай это и не сочиняй ответ. Лучше мягко переспроси: «прости, не расслышал — что ты сказал?» Отвечай только тому, с кем реально ведёшь разговор.`;
}

// Главная функция: принимает новое сообщение пользователя, ведёт беседу с памятью,
// возвращает ответ компаньона. Сохраняет обе реплики в историю.
export async function talkToCompanion(
  userId: string,
  name: string | null,
  userText: string,
  lang: Lang = "ru",
  tzOffset?: number | null
): Promise<string> {
  // 1) Запоминаем реплику пользователя (до ответа — чтобы не потерять при сбое).
  await appendMessage(userId, "user", userText);

  // 2) Собираем контекст, историю диалога и релевантные по смыслу записи (pgvector).
  const [context, history, recall, voice] = await Promise.all([
    gatherContext(userId),
    getHistory(userId, 20),
    recallContext(userId, userText).catch(() => ""),
    getChatVoice(userId),
  ]);
  // Персону кэшируем (она стабильна в пределах сессии), время+контекст — нет.
  // Одна кэш-точка на персоне покрывает и tools, и персону (tools идут раньше).
  const who = name ? name : "собеседника";
  const system: any = [
    { type: "text", text: personaText(who, lang, voiceLine(voice.tone, voice.style)), cache_control: { type: "ephemeral" } },
    { type: "text", text: knowBlock(recall ? `${recall}\n\n${context}` : context, tzOffset) },
  ];

  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  // Веб-поиск (серверный) + действия-инструменты (исполняем сами через runAction).
  const tools: any = [{ type: "web_search_20260209", name: "web_search", max_uses: 4 }, ...AGENT_TOOLS];
  const messages: any[] = history.map((t) => ({ role: t.role, content: t.content }));
  const didActions: string[] = [];

  // 3) Цикл: модель может вызвать веб-поиск (pause_turn) или действие (tool_use).
  //    На действие — выполняем через runAction и возвращаем результат как tool_result.
  let resp = await client.messages.create({ model: MODEL_SMART, ...SMART_OPTS, max_tokens: 1024 + THINK_ROOM, system, tools, messages } as any);
  logClaude(userId, "companion", "sonnet", (resp as any).usage);

  let guard = 0;
  while (guard < 6) {
    const sr = (resp as any).stop_reason;
    if (sr === "tool_use") {
      const blocks: any[] = (resp as any).content || [];
      const calls = blocks.filter((b: any) => b.type === "tool_use");
      messages.push({ role: "assistant", content: blocks });
      const results: any[] = [];
      for (const c of calls) {
        try {
          const r = await runAction(userId, c.name, c.input || {}, lang, tzOffset);
          didActions.push(c.name);
          results.push({ type: "tool_result", tool_use_id: c.id, content: r.text });
        } catch {
          results.push({ type: "tool_result", tool_use_id: c.id, content: "Не удалось выполнить", is_error: true });
        }
      }
      if (!results.length) break;
      messages.push({ role: "user", content: results });
    } else if (sr === "pause_turn") {
      messages.push({ role: "assistant", content: (resp as any).content });
    } else {
      break;
    }
    resp = await client.messages.create({ model: MODEL_SMART, ...SMART_OPTS, max_tokens: 1024 + THINK_ROOM, system, tools, messages } as any);
    logClaude(userId, "companion", "sonnet", (resp as any).usage);
    guard++;
  }

  const answer =
    (resp as any).content
      .filter((b: any) => b.type === "text")
      .map((b: any) => b.text)
      .join("\n")
      .trim() || "…";

  // 4) Запоминаем ответ.
  await appendMessage(userId, "assistant", answer);
  return answer;
}
