import { NextRequest, NextResponse } from "next/server";
import { logClaude } from "@/lib/usage";
import { supabaseAdmin } from "@/lib/supabaseAdmin";
import { getCurrentUser } from "@/lib/auth";
import { syncGoogleHealth, googleHealthUserIds } from "@/lib/googleHealth";
import { sendMessage, sendDocument } from "@/lib/telegram";
import { buildObsidianZip } from "@/lib/obsidian";
import { buildFullExport } from "@/lib/fullExport";
import { sendDbDumpToOwner } from "@/lib/dbDump";
import { pruneHandledUpdates } from "@/lib/tgDedupe";
import { monthlyFinanceDigest } from "@/lib/financeCoach";
import { getDueRecurring, markReminded } from "@/lib/recurring";
import { shiftMonth, currentMonth } from "@/lib/finance";
import { bookPromptMessage } from "@/lib/bookPrompts";
import { personalEvening } from "@/lib/eveningPersonal";
import { getAnticipation } from "@/lib/anticipation";
import { normalizeMorningPrefs } from "@/lib/morningPrefs";
import { eveningQuestion, eveningQuestionPick } from "@/lib/dailyQuestions";
import { START_BTN as DAY_START_BTN } from "@/lib/dayCapture";
import { localParts } from "@/lib/pushSchedule";
import { peopleDigestMessage } from "@/lib/peopleCrm";
import { docExpiryMessage, dueExpiryReminders } from "@/lib/docExpiryNudge";
import { logPush } from "@/lib/pushLog";
import { mainKeyboard } from "@/lib/botKeyboard";
import { autoReleaseInactive } from "@/lib/heirs";
import { syncPrivatAll } from "@/lib/privatbank";
import { birthdayGreeting, isBirthdayToday, autoFillBirthdayFromTelegram } from "@/lib/birthday";
import Anthropic from "@anthropic-ai/sdk";
import { MODEL_SMART, SMART_OPTS, THINK_ROOM } from "@/lib/models";

export const runtime = "nodejs";
export const maxDuration = 60;

type Lang = "ru" | "en" | "uk" | "fr" | "es";

// Экранируем спецсимволы для parse_mode:HTML (иначе Telegram молча отклоняет).
function escHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// «Помоги рассказать» под вечерним «как прошёл день?» — кнопка стоит ровно там,
// где случается ступор чистого листа. Нажатие ведёт в пошаговый разбор дня.
const dayHelpBtn = (lang: Lang) => ({
  reply_markup: { inline_keyboard: [[{ text: DAY_START_BTN[lang] || DAY_START_BTN.ru, callback_data: "day:start" }]] },
});

const MSG: Record<Lang, {
  reminder: string;
  reminderStreak: (n: number) => string;
  back: Record<number, string>;
  digestHeader: string;
  digestLang: string;
}> = {
  ru: {
    reminder: "🌙 Как прошёл твой день?\nНаговори пару строк — даже короткая запись важна для твоей Книги жизни.",
    reminderStreak: (n) => `🔥 Твоя серия — ${n} дн. подряд!\nЗапиши сегодняшний день, чтобы не разорвать цепочку.`,
    back: {
      3: "Тебя не было пару дней 🙂\nТвой дневник скучает — расскажи, что нового?",
      7: "Прошла неделя без записей.\nДаже одна строчка сегодня вернёт привычку 🌱",
      14: "Две недели тишины.\nЖизнь идёт — давай сохраним этот момент? 📖",
      30: "Целый месяц прошёл.\nЯ всё помню и жду тебя — вернёшься одной записью? 💛",
    },
    digestHeader: "📅 <b>Твоя неделя</b>",
    digestLang: "русском",
  },
  en: {
    reminder: "🌙 How was your day?\nJot down a couple of lines — even a short note matters for your Book of Life.",
    reminderStreak: (n) => `🔥 Your streak — ${n} days in a row!\nWrite today so you don't break the chain.`,
    back: {
      3: "You've been away a couple of days 🙂\nYour diary misses you — what's new?",
      7: "A week without entries.\nEven one line today brings the habit back 🌱",
      14: "Two weeks of silence.\nLife goes on — let's capture this moment? 📖",
      30: "A whole month has passed.\nI remember everything and I'm waiting — come back with one entry? 💛",
    },
    digestHeader: "📅 <b>Your week</b>",
    digestLang: "English",
  },
  uk: {
    reminder: "🌙 Як минув твій день?\nНаговори кілька рядків — навіть короткий запис важливий для твоєї Книги життя.",
    reminderStreak: (n) => `🔥 Твоя серія — ${n} дн. поспіль!\nЗапиши сьогоднішній день, щоб не розірвати ланцюжок.`,
    back: {
      3: "Тебе не було кілька днів 🙂\nТвій щоденник сумує — розкажи, що нового?",
      7: "Минув тиждень без записів.\nНавіть один рядок сьогодні поверне звичку 🌱",
      14: "Два тижні тиші.\nЖиття триває — збережемо цей момент? 📖",
      30: "Минув цілий місяць.\nЯ все пам'ятаю і чекаю — повернешся одним записом? 💛",
    },
    digestHeader: "📅 <b>Твій тиждень</b>",
    digestLang: "українській",
  },
  fr: {
    reminder: "🌙 Comment s'est passée ta journée ?\nNote quelques lignes — même une courte note compte pour ton Livre de vie.",
    reminderStreak: (n) => `🔥 Ta série — ${n} jours d'affilée !\nÉcris aujourd'hui pour ne pas briser la chaîne.`,
    back: {
      3: "Tu as disparu quelques jours 🙂\nTon journal s'ennuie — quoi de neuf ?",
      7: "Une semaine sans entrées.\nMême une ligne aujourd'hui ramène l'habitude 🌱",
      14: "Deux semaines de silence.\nLa vie continue — on garde ce moment ? 📖",
      30: "Un mois entier s'est écoulé.\nJe me souviens de tout et je t'attends — reviens avec une entrée ? 💛",
    },
    digestHeader: "📅 <b>Ta semaine</b>",
    digestLang: "français",
  },
  es: {
    reminder: "🌙 ¿Cómo estuvo tu día?\nCuéntame un par de líneas — hasta una nota corta importa para tu Libro de la vida.",
    reminderStreak: (n) => `🔥 ¡Tu racha — ${n} días seguidos!\nEscribe hoy para no romper la cadena.`,
    back: {
      3: "Llevas un par de días sin aparecer 🙂\nTu diario te extraña — ¿qué hay de nuevo?",
      7: "Ha pasado una semana sin entradas.\nHasta una línea hoy recupera el hábito 🌱",
      14: "Dos semanas de silencio.\nLa vida sigue — ¿guardamos este momento? 📖",
      30: "Ha pasado un mes entero.\nLo recuerdo todo y te espero — ¿vuelves con una entrada? 💛",
    },
    digestHeader: "📅 <b>Tu semana</b>",
    digestLang: "español",
  },
};

const dayMs = 86400000;
const isoOf = (t: number) => new Date(t).toISOString().slice(0, 10);

// Мягкое напоминание вернуться к «Давай познакомимся», если человек поставил его
// на паузу и притих. Гейтится жёстко (кап числа пингов + кулдаун), чтобы не надоедать.
const ACQ_BACK: Record<Lang, (p: number) => string> = {
  ru: (p) => `🌱 Мы остановились на знакомстве на ${p}% 🙂\nПродолжим? Дальше у меня для тебя вопрос поинтереснее — жми «🌱 Давай познакомимся».`,
  en: (p) => `🌱 We paused our little intro at ${p}% 🙂\nShall we continue? I've got a juicier question waiting — tap “🌱 Let's get acquainted”.`,
  uk: (p) => `🌱 Ми зупинилися на знайомстві на ${p}% 🙂\nПродовжимо? Далі в мене для тебе цікавіше питання — тисни «🌱 Давай познайомимось».`,
  fr: (p) => `🌱 On a mis notre présentation en pause à ${p}% 🙂\nOn continue ? J'ai une question plus croustillante pour toi — appuie sur « 🌱 Faisons connaissance ».`,
  es: (p) => `🌱 Dejamos nuestra pequeña presentación en pausa en el ${p}% 🙂\n¿Seguimos? Tengo una pregunta más jugosa esperando — toca «🌱 Vamos a conocernos».`,
};
const ACQ_NUDGE_CAP = 3;    // не больше 3 пингов-возвратов за всё время
const ACQ_NUDGE_COOLDOWN = 4; // и не чаще раза в 4 дня

// Ежемесячная авто-выгрузка дневника в Obsidian (.zip) — «твои данные всегда у тебя».
const BACKUP_CAPTION: Record<Lang, string> = {
  ru: "📦 <b>Твой дневник за месяц — резервная копия</b>\nВсе записи в обычных Markdown-файлах (Obsidian-vault). Скачай и распакуй — данные останутся у тебя навсегда, независимо от сервиса.",
  en: "📦 <b>Your diary — monthly backup</b>\nAll entries as plain Markdown files (an Obsidian vault). Download and unzip — your data stays with you forever, independent of any service.",
  uk: "📦 <b>Твій щоденник за місяць — резервна копія</b>\nУсі записи у звичайних Markdown-файлах (Obsidian-vault). Завантаж і розпакуй — дані залишаться в тебе назавжди, незалежно від сервісу.",
  fr: "📦 <b>Ton journal — sauvegarde mensuelle</b>\nToutes les entrées en fichiers Markdown (un coffre Obsidian). Télécharge et décompresse — tes données restent à toi pour toujours, indépendamment du service.",
  es: "📦 <b>Tu diario del mes — copia de seguridad</b>\nTodas las entradas en archivos Markdown (un vault de Obsidian). Descarga y descomprime — tus datos se quedan contigo para siempre, sin depender de ningún servicio.",
};

// Еженедельная полная копия ВСЕХ данных (.json) — опция «Копия всех данных раз в неделю».
const FULLBKP_CAPTION: Record<Lang, string> = {
  ru: "🗄 <b>Полная копия всех твоих данных</b>\nЗаписи, финансы, книги, здоровье, путешествия, память — всё в одном файле. Сохрани у себя: данные принадлежат тебе, а это — твой еженедельный экземпляр.",
  en: "🗄 <b>A full copy of all your data</b>\nEntries, finance, books, health, trips, memories — everything in one file. Keep it with you: your data belongs to you, and this is your weekly copy.",
  uk: "🗄 <b>Повна копія всіх твоїх даних</b>\nЗаписи, фінанси, книги, здоров'я, подорожі, пам'ять — усе в одному файлі. Збережи в себе: дані належать тобі, а це — твій щотижневий екземпляр.",
  fr: "🗄 <b>Une copie complète de toutes tes données</b>\nEntrées, finances, livres, santé, voyages, souvenirs — tout dans un fichier. Garde-la chez toi : tes données t'appartiennent, et voici ton exemplaire hebdomadaire.",
  es: "🗄 <b>Una copia completa de todos tus datos</b>\nEntradas, finanzas, libros, salud, viajes, recuerdos — todo en un archivo. Guárdala contigo: tus datos te pertenecen, y esta es tu copia semanal.",
};

const RECUR_HEAD: Record<Lang, string> = {
  ru: "📅 <b>Регулярные платежи на сегодня</b>\nНапоминаю — записать можно одним нажатием на команду ниже:",
  en: "📅 <b>Recurring payments due today</b>\nA reminder — log each by tapping the command below:",
  uk: "📅 <b>Регулярні платежі на сьогодні</b>\nНагадую — записати можна одним натисканням на команду нижче:",
  fr: "📅 <b>Paiements récurrents du jour</b>\nUn rappel — enregistre chacun en touchant la commande ci-dessous :",
  es: "📅 <b>Pagos recurrentes de hoy</b>\nUn recordatorio — registra cada uno tocando el comando de abajo:",
};

async function weeklyDigest(userId: string, lang: Lang): Promise<string | null> {
  const db = supabaseAdmin();
  const weekAgo = isoOf(Date.now() - 7 * dayMs);
  const { data } = await db
    .from("entries")
    .select("entry_date, summary, raw_text")
    .eq("user_id", userId)
    .gte("entry_date", weekAgo)
    .order("entry_date", { ascending: true });
  if (!data?.length) return null;

  const list = data.map((e) => `${e.entry_date}: ${(e.raw_text || e.summary || "").slice(0, 800)}`).join("\n");
  const m = MSG[lang];
  const prompt = `Ты — AI-биограф дневника LIFE OS. Сделай тёплый короткий обзор недели пользователя на ${m.digestLang} языке по записям ниже: главные события, повторяющаяся тема, 1 инсайт и 1 мягкий совет на следующую неделю. 5–7 строк, по-человечески, без канцелярита.\n\nЗАПИСИ:\n${list}`;
  try {
    const r = await new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY }).messages.create({
      model: MODEL_SMART, ...SMART_OPTS,
      max_tokens: 600 + THINK_ROOM,
      messages: [{ role: "user", content: prompt }],
    });
    logClaude(userId, "weekly-digest", "sonnet", (r as any).usage);
    const text = r.content.filter((b) => b.type === "text").map((b: any) => b.text).join("\n").trim();
    return `${m.digestHeader}\n\n${text}`;
  } catch {
    return null;
  }
}

// ⏳ Заголовок при доставке капсулы времени (тело — то, что написал пользователь).
const CAPSULE_DELIVER: Record<Lang, (created: string) => string> = {
  ru: (d) => `⏳ <b>Капсула времени</b>\nТы запечатал это письмо ${d}. Вот оно — точно в срок:`,
  en: (d) => `⏳ <b>Time capsule</b>\nYou sealed this letter on ${d}. Here it is — right on time:`,
  uk: (d) => `⏳ <b>Капсула часу</b>\nТи запечатав цей лист ${d}. Ось він — точно в строк:`,
  fr: (d) => `⏳ <b>Capsule temporelle</b>\nTu as scellé cette lettre le ${d}. La voici — pile à l'heure :`,
  es: (d) => `⏳ <b>Cápsula del tiempo</b>\nSellaste esta carta el ${d}. Aquí está — justo a tiempo:`,
};

const MOOD_ASK: Record<Lang, string> = {
  ru: "🌙 Как настроение сегодня? Отметь одним тапом — так я лучше пойму, что на тебя влияет.",
  en: "🌙 How's your mood today? Tap once — it helps me see what affects you.",
  uk: "🌙 Який сьогодні настрій? Познач одним дотиком — так я краще зрозумію, що на тебе впливає.",
  fr: "🌙 Ton humeur aujourd'hui ? Un seul tap — ça m'aide à voir ce qui t'influence.",
  es: "🌙 ¿Cómo está tu ánimo hoy? Toca una vez — así entiendo mejor qué te influye.",
};

// Gentle one-tap mood check — only if today has no mood signal yet (no manual
// override and no entry with mood). Silently disabled until day_moods migration runs.
async function sendMoodCheckIfMissing(db: any, u: any, today: string, lang: Lang): Promise<boolean> {
  const r1 = await db.from("day_moods").select("day").eq("user_id", u.id).eq("day", today).maybeSingle();
  if (r1.error) return false; // table not migrated yet
  if (r1.data) return false;
  const { data: em } = await db.from("entries").select("id").eq("user_id", u.id).eq("entry_date", today).not("mood", "is", null).limit(1);
  if (em && em.length) return false;
  const faces: [string, number][] = [["😄", 5], ["🙂", 4], ["😐", 3], ["🙁", 2], ["😢", 1]];
  const kb = { inline_keyboard: [faces.map(([e, b]) => ({ text: e, callback_data: `mood:${today}:${b}` }))] };
  await sendMessage(u.chat_id, MOOD_ASK[lang] || MOOD_ASK.ru, { reply_markup: kb });
  return true;
}


// Самотесты (?bday=, ?people=) может дёргать и владелец из браузера — по сессии,
// без знания TELEGRAM_WEBHOOK_SECRET: /api/cron?bday=self в залогиненном Safari.
const OWNER_ID = "00000000-0000-0000-0000-000000000000";
async function ownerViaCookie(): Promise<boolean> {
  try {
    const u = await getCurrentUser();
    return !!u && (u as any).id === OWNER_ID;
  } catch {
    return false;
  }
}

export async function GET(req: NextRequest) {
  // Безопасный самотест доставки: /api/cron?test=<TELEGRAM_WEBHOOK_SECRET>
  // Шлёт ОДИН тестовый пуш владельцу и выходит (без массовой рассылки).
  // Самотест антиципации: считает подсказку для владельца и шлёт её (или сообщает,
  // что сильного сигнала нет). Только по ключу. ?anticipate=<secret>&force=1 минует кэш.
  const ant = req.nextUrl.searchParams.get("anticipate");
  if (ant !== null) {
    if (ant !== process.env.TELEGRAM_WEBHOOK_SECRET) return NextResponse.json({ ok: false, error: "bad key" }, { status: 401 });
    const chat = process.env.TELEGRAM_ALLOWED_CHAT_ID;
    const db = supabaseAdmin();
    const { data: u } = await db.from("users").select("id, lang").eq("chat_id", Number(chat)).maybeSingle();
    if (!u) return NextResponse.json({ ok: false, error: "no_user" });
    if (req.nextUrl.searchParams.get("force") === "1") {
      try { await db.from("anticipations").delete().eq("user_id", (u as any).id); } catch {}
    }
    const nudge = await getAnticipation((u as any).id, ((u as any).lang as any) || "ru");
    if (nudge && chat) await sendMessage(Number(chat), `✨ ${escHtml(nudge)}`);
    return NextResponse.json({ ok: true, chat, anticipation: nudge || null });
  }

  // Самотест ежемесячной выгрузки: /api/cron?backup=<secret> — собирает и шлёт .zip владельцу.
  const bkp = req.nextUrl.searchParams.get("backup");
  if (bkp !== null) {
    const okKey = bkp === process.env.TELEGRAM_WEBHOOK_SECRET || (!!process.env.BACKUP_KEY && bkp === process.env.BACKUP_KEY);
    if (!okKey) return NextResponse.json({ ok: false, error: "bad key" }, { status: 401 });
    const chat = process.env.TELEGRAM_ALLOWED_CHAT_ID;
    const db = supabaseAdmin();
    const { data: u } = await db.from("users").select("id, lang, name").eq("chat_id", Number(chat)).maybeSingle();
    if (!u || !chat) return NextResponse.json({ ok: false, error: "no_user" });
    const lang: Lang = (["ru", "en", "uk", "fr", "es"].includes((u as any).lang) ? (u as any).lang : "ru") as Lang;
    try {
      const zip = await buildObsidianZip((u as any).id, (u as any).name || undefined);
      const fname = `LIFE_OS_Obsidian_${new Date().toISOString().slice(0, 7)}.zip`;
      const sent = await sendDocument(Number(chat), zip, fname, { caption: BACKUP_CAPTION[lang], parse_mode: "HTML" });
      return NextResponse.json({ ok: sent, backup: true, bytes: zip.length });
    } catch (e: any) {
      return NextResponse.json({ ok: false, backup: true, error: String(e?.message || e) });
    }
  }

  // Самотест еженедельной полной копии данных: /api/cron?fullbackup=<secret> — собирает и шлёт .json владельцу.
  const fbk = req.nextUrl.searchParams.get("fullbackup");
  if (fbk !== null) {
    const okKey = fbk === process.env.TELEGRAM_WEBHOOK_SECRET || (!!process.env.BACKUP_KEY && fbk === process.env.BACKUP_KEY);
    if (!okKey) return NextResponse.json({ ok: false, error: "bad key" }, { status: 401 });
    const chat = process.env.TELEGRAM_ALLOWED_CHAT_ID;
    const db = supabaseAdmin();
    const { data: u } = await db.from("users").select("id, lang, name").eq("chat_id", Number(chat)).maybeSingle();
    if (!u || !chat) return NextResponse.json({ ok: false, error: "no_user" });
    const lang: Lang = (["ru", "en", "uk", "fr", "es"].includes((u as any).lang) ? (u as any).lang : "ru") as Lang;
    try {
      const { data, counts } = await buildFullExport((u as any).id, (u as any).name);
      const buf = Buffer.from(JSON.stringify(data, null, 2), "utf8");
      const fname = `LIFE_OS_export_${new Date().toISOString().slice(0, 10)}.json`;
      const sent = await sendDocument(Number(chat), buf, fname, { caption: FULLBKP_CAPTION[lang], parse_mode: "HTML" });
      return NextResponse.json({ ok: sent, fullbackup: true, bytes: buf.length, counts });
    } catch (e: any) {
      return NextResponse.json({ ok: false, fullbackup: true, error: String(e?.message || e) });
    }
  }

  // Самотест еженедельного дампа ВСЕЙ базы: /api/cron?dbdump=<secret> — собирает и шлёт .zip владельцу.
  const dbd = req.nextUrl.searchParams.get("dbdump");
  if (dbd !== null) {
    const okKey = dbd === process.env.TELEGRAM_WEBHOOK_SECRET || (!!process.env.BACKUP_KEY && dbd === process.env.BACKUP_KEY);
    if (!okKey) return NextResponse.json({ ok: false, error: "bad key" }, { status: 401 });
    try {
      const r = await sendDbDumpToOwner();
      return NextResponse.json({ ok: r.sent, dbdump: true, tables: r.tables, rows: r.rows, bytes: r.bytes, skipped: r.skipped });
    } catch (e: any) {
      return NextResponse.json({ ok: false, dbdump: true, error: String(e?.message || e) });
    }
  }

  // Самотест дайджеста «Повод написать»: /api/cron?people=<secret> — шлёт владельцу
  // (или отвечает, что давно не упоминавшихся близких нет), без массовой рассылки.
  const ppl = req.nextUrl.searchParams.get("people");
  if (ppl !== null) {
    if (ppl !== process.env.TELEGRAM_WEBHOOK_SECRET && !(await ownerViaCookie())) return NextResponse.json({ ok: false, error: "bad key" }, { status: 401 });
    const chat = process.env.TELEGRAM_ALLOWED_CHAT_ID;
    const db2 = supabaseAdmin();
    const { data: u } = await db2.from("users").select("id, lang").eq("chat_id", Number(chat)).maybeSingle();
    if (!u || !chat) return NextResponse.json({ ok: false, error: "no_user" });
    const lang: Lang = (["ru", "en", "uk", "fr", "es"].includes((u as any).lang) ? (u as any).lang : "ru") as Lang;
    const msg = await peopleDigestMessage((u as any).id, lang);
    if (msg) await sendMessage(Number(chat), msg);
    return NextResponse.json({ ok: true, people: true, sent: !!msg });
  }

  // Самотест поздравления с ДР: /api/cron?bday=<secret> — шлёт владельцу тестовое
  // поздравление (как будто сегодня его день рождения), без записи в БД.
  const bd = req.nextUrl.searchParams.get("bday");
  if (bd !== null) {
    if (bd !== process.env.TELEGRAM_WEBHOOK_SECRET && !(await ownerViaCookie())) return NextResponse.json({ ok: false, error: "bad key" }, { status: 401 });
    const chat = process.env.TELEGRAM_ALLOWED_CHAT_ID;
    const db3 = supabaseAdmin();
    const { data: u } = await db3.from("users").select("id, lang, name").eq("chat_id", Number(chat)).maybeSingle();
    if (!u || !chat) return NextResponse.json({ ok: false, error: "no_user" });
    const lang: Lang = (["ru", "en", "uk", "fr", "es"].includes((u as any).lang) ? (u as any).lang : "ru") as Lang;
    const text = await birthdayGreeting((u as any).id, lang, (u as any).name || null, null);
    await sendMessage(Number(chat), text);
    return NextResponse.json({ ok: true, bday: true });
  }

  // Самотест «Скоро истекают сроки»: /api/cron?docexpiry=<secret|self>.
  const de = req.nextUrl.searchParams.get("docexpiry");
  if (de !== null) {
    if (de !== process.env.TELEGRAM_WEBHOOK_SECRET && !(await ownerViaCookie())) return NextResponse.json({ ok: false, error: "bad key" }, { status: 401 });
    const chat = process.env.TELEGRAM_ALLOWED_CHAT_ID;
    const dbx = supabaseAdmin();
    const { data: u } = await dbx.from("users").select("id, lang").eq("chat_id", Number(chat)).maybeSingle();
    if (!u || !chat) return NextResponse.json({ ok: false, error: "no_user" });
    const lang: Lang = (["ru", "en", "uk", "fr", "es"].includes((u as any).lang) ? (u as any).lang : "ru") as Lang;
    const today = new Date().toISOString().slice(0, 10);
    const msg = await docExpiryMessage((u as any).id, lang, today);
    if (msg) await sendMessage(Number(chat), msg);
    return NextResponse.json({ ok: true, docexpiry: true, sent: !!msg });
  }

  const test = req.nextUrl.searchParams.get("test");
  if (test !== null) {
    if (test !== process.env.TELEGRAM_WEBHOOK_SECRET) {
      return NextResponse.json({ ok: false, error: "bad key" }, { status: 401 });
    }
    const chat = process.env.TELEGRAM_ALLOWED_CHAT_ID;
    if (!chat) return NextResponse.json({ ok: false, error: "no TELEGRAM_ALLOWED_CHAT_ID" });
    try {
      await sendMessage(Number(chat), "🔔 Тест пуша LIFE OS. Видишь это сообщение — значит доставка работает, и вопрос только в расписании крона.");
      return NextResponse.json({ ok: true, test: true, chat });
    } catch (e: any) {
      return NextResponse.json({ ok: false, test: true, error: String(e?.message || e) });
    }
  }

  // Vercel Cron присылает Authorization: Bearer <CRON_SECRET>.
  // Закрыто по умолчанию: раньше проверка шла, только если переменная задана, —
  // и стоило ей пропасть из окружения, вечернюю рассылку всем пользователям мог
  // запустить любой, кто знает адрес. Нет секрета — нет входа.
  const auth = req.headers.get("authorization");
  if (!process.env.CRON_SECRET || auth !== `Bearer ${process.env.CRON_SECRET}`) {
    return NextResponse.json({ ok: false }, { status: 401 });
  }

  const db = supabaseAdmin();

  // Отметки обработанных сообщений Telegram нужны только пару дней — чистим.
  await pruneHandledUpdates(3);

  // Подтягиваем свежие данные у всех, кто подключил Fitbit/Google Health (последние 2 дня).
  let fitbitSynced = 0;
  try {
    const ids = await googleHealthUserIds();
    for (const uid of ids) {
      try { if ((await syncGoogleHealth(uid, 2)) >= 0) fitbitSynced++; } catch (e) { console.error("googlehealth cron", uid, e); }
    }
  } catch (e) {
    console.error("googlehealth cron", e);
  }

  // ПриватБанк (ФОП): вебхуков нет — подтягиваем свежие операции (последние 4 дня).
  let privatSynced = 0;
  try { privatSynced = await syncPrivatAll(4); } catch (e) { console.error("privat cron", e); }

  // push_enabled может ещё не существовать (миграция не запущена) — мягкий фолбэк.
  let users: any[] | null = null;
  {
    // birthday/bday_wished_on могут ещё не существовать (birthday.sql не применён) — каскад фолбэков.
    const r0 = await db.from("users").select("id, chat_id, lang, name, created_at, push_enabled, morning_prefs, birthday, bday_wished_on").not("chat_id", "is", null);
    if (!r0.error) users = r0.data as any;
    else {
      const r = await db.from("users").select("id, chat_id, lang, name, created_at, push_enabled, morning_prefs").not("chat_id", "is", null);
      if (r.error) {
        const r2 = await db.from("users").select("id, chat_id, lang, name, created_at").not("chat_id", "is", null);
        users = r2.data as any;
      } else users = r.data as any;
    }
  }
  const todayT = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z").getTime();
  const today = isoOf(todayT);
  const isSunday = new Date().getUTCDay() === 0;
  // День года — для ротации «вопроса для книги». В «вопросный день» (примерно
  // дважды в неделю) обычное напоминание заменяем тёплым наводящим вопросом.
  const nowD = new Date();
  const doy = Math.floor((nowD.getTime() - new Date(nowD.getUTCFullYear(), 0, 0).getTime()) / 86400000);
  const isBookQuestionDay = doy % 3 === 0;
  const isFirstOfMonth = new Date().getUTCDate() === 1;
  const prevMonth = shiftMonth(currentMonth(), -1); // отчёт за завершившийся месяц

  const stats = { reminders: 0, streakReminders: 0, winbacks: 0, digests: 0, financeDigests: 0, bookQuestions: 0, recurringReminders: 0, backups: 0, fullBackups: 0, capsules: 0, heirsReleased: 0, birthdays: 0, dbDump: false };

  // 🗄 Воскресенье — еженедельный дамп всей базы владельцу (не зависит от пользовательского цикла).
  if (isSunday) {
    try { stats.dbDump = (await sendDbDumpToOwner()).sent; } catch (e) { console.error("db dump", e); }
  }

  // 👨‍👩‍👧 Наследники: авто-раскрытие «по долгому молчанию» (dead-man's switch) — глобально, раз за прогон.
  try { stats.heirsReleased = await autoReleaseInactive(); } catch { /* нет таблицы heirs — пропускаем */ }

  for (const u of users || []) {
    try {
      if (u.push_enabled === false) continue; // пользователь выключил пуши в Профиле
      const lang: Lang = (["ru", "en", "uk", "fr", "es"].includes(u.lang) ? u.lang : "ru") as Lang;
      const m = MSG[lang];
      const prefs = normalizeMorningPrefs(u.morning_prefs);
      const lp = localParts(prefs.tz, nowD);

      // ⏳ Доставка капсул времени — по назначенному дню, независимо от тихих дней
      // (это не пуш-напоминание, а письмо, которое пользователь сам запланировал).
      try {
        const { data: caps } = await db.from("time_capsules").select("id, body, created_at").eq("user_id", u.id).eq("delivered", false).lte("deliver_on", today).limit(20);
        for (const c of (caps || []) as any[]) {
          const created = String(c.created_at || "").slice(0, 10);
          await sendMessage(u.chat_id, `${(CAPSULE_DELIVER[lang] || CAPSULE_DELIVER.ru)(created)}\n\n${escHtml(c.body || "")}`);
          await db.from("time_capsules").update({ delivered: true, delivered_at: new Date().toISOString() }).eq("id", c.id);
          stats.capsules++;
        }
      } catch { /* таблицы капсул может не быть — мягко пропускаем */ }

      // 🎁 Автоподхват ДР из Telegram-профиля — по понедельникам для тех, у кого
      // дата пуста (видна боту, только если открыта в приватности Telegram).
      // Своя названная дата главнее: заполняем только пустое поле.
      if (!u.birthday && lp.weekday === 1) {
        try {
          const iso = await autoFillBirthdayFromTelegram(u.id, u.chat_id);
          if (iso) { u.birthday = iso; (stats as any).bdayAutofilled = ((stats as any).bdayAutofilled || 0) + 1; }
        } catch { /* тихо: нет колонки или приватность закрыта */ }
      }

      // 🎂 День рождения пользователя — поздравляем раз в год, поверх «тихих дней»
      // (это подарок, а не напоминание). После поздравления вечер оставляем ему:
      // никаких других пушей в этот прогон.
      try {
        if (u.birthday && isBirthdayToday(String(u.birthday), lp.dateKey)
            && String(u.bday_wished_on || "").slice(0, 4) !== lp.dateKey.slice(0, 4)) {
          const text = await birthdayGreeting(u.id, lang, u.name || null, String(u.birthday), lp.dateKey);
          await sendMessage(u.chat_id, text);
          await db.from("users").update({ bday_wished_on: lp.dateKey }).eq("id", u.id);
          logPush(u.id, "birthday").catch(() => {});
          stats.birthdays++;
          continue;
        }
      } catch (e) { console.error("birthday", u.id, e); }

      if (prefs.quietDays.includes(lp.weekday)) continue; // тихий день — никаких пушей
      const ev = prefs.evening;
      // Недельный AI-итог — в выбранный пользователем день (по умолчанию воскресенье).
      const isWeeklyDay = prefs.weekly.enabled && lp.weekday === prefs.weekly.day;

      const { data: ents } = await db
        .from("entries")
        .select("entry_date")
        .eq("user_id", u.id)
        .order("entry_date", { ascending: false })
        .limit(40);
      const days = Array.from(new Set((ents || []).map((e: any) => e.entry_date)));
      const wroteToday = days[0] === today;

      // 1-го числа — ежемесячный финансовый отчёт за прошлый месяц (если были операции).
      if (isFirstOfMonth) {
        if (prefs.financeEnabled !== false) try {
          const fin = await monthlyFinanceDigest(u.id, lang, prevMonth);
          if (fin) { await sendMessage(u.chat_id, fin); stats.financeDigests++; }
        } catch (e) { console.error("finance digest", u.id, e); }

        // Ежемесячная авто-выгрузка дневника в Obsidian (.zip) — только если есть записи.
        if (prefs.backupEnabled !== false && days.length) {
          try {
            const zip = await buildObsidianZip(u.id, u.name || undefined);
            const fname = `LIFE_OS_Obsidian_${today.slice(0, 7)}.zip`;
            const sent = await sendDocument(u.chat_id, zip, fname, { caption: BACKUP_CAPTION[lang], parse_mode: "HTML" });
            if (sent) stats.backups++;
          } catch (e) { console.error("obsidian backup", u.id, e); }
        }
      }

      // Еженедельная полная копия всех данных (.json) — по воскресеньям, только
      // если пользователь сам включил опцию в «Пуш-уведомлениях» (opt-in).
      if (isSunday && prefs.fullBackupWeekly && days.length) {
        try {
          const { data } = await buildFullExport(u.id, u.name);
          const buf = Buffer.from(JSON.stringify(data, null, 2), "utf8");
          const fname = `LIFE_OS_export_${today}.json`;
          const sent = await sendDocument(u.chat_id, buf, fname, { caption: FULLBKP_CAPTION[lang], parse_mode: "HTML" });
          if (sent) stats.fullBackups++;
        } catch (e) { console.error("full backup", u.id, e); }
      }

      // Напоминания о регулярных платежах, у которых сегодня день списания.
      if (prefs.recurringEnabled !== false) try {
        const due = await getDueRecurring(u.id, today);
        if (due.length) {
          const sym: Record<string, string> = { USD: "$", EUR: "€", UAH: "₴", RUB: "₽", GBP: "£", PLN: "zł", KZT: "₸", GEL: "₾", TRY: "₺", AED: "AED" };
          const head = RECUR_HEAD[lang] || RECUR_HEAD.ru;
          const lines = [head];
          for (const r of due) {
            const cmd = r.kind === "income" ? "/income" : "/spend";
            const cat = [r.category, r.subcategory].filter(Boolean).join(" / ");
            const title = r.note || cat || "—";
            lines.push(`• ${r.kind === "income" ? "📈" : "💸"} <b>${r.amount} ${sym[r.currency] || r.currency}</b> — ${title}\n  <code>${cmd} ${r.amount} ${r.currency.toLowerCase()} ${cat}</code>`);
          }
          await sendMessage(u.chat_id, lines.join("\n"));
          await markReminded(due.map((r) => r.id), today);
          stats.recurringReminders++;
        }
      } catch (e) { console.error("recurring", u.id, e); }

      // AI-обзор недели — в выбранный день (по умолчанию воскресенье).
      if (isWeeklyDay) {
        const digest = await weeklyDigest(u.id, lang);
        if (digest) {
          await sendMessage(u.chat_id, digest);
          logPush(u.id, "weekly").catch(() => {});
          stats.digests++;
        }
      }

      // 💛 «Повод написать» — раз в неделю по средам: близкие люди, давно не
      // появлявшиеся в записях (+ активное обещание как повод). Молчим, если некого.
      if (!isWeeklyDay && lp.weekday === 3 && prefs.remindersEnabled !== false) {
        try {
          const msg = await peopleDigestMessage(u.id, lang);
          if (msg) {
            await sendMessage(u.chat_id, msg);
            logPush(u.id, "people").catch(() => {});
            (stats as any).peopleDigests = ((stats as any).peopleDigests || 0) + 1;
          }
        } catch (e) { console.error("people digest", u.id, e); }
      }

      // ⏳ Сроки документов — ступенчато: за год, полгода, 90/30/14/7/1 день и «истёк».
      // На каждом рубеже один пуш (дедуп в morning_prefs.docExpiryNotified). Проверяем
      // раз в день (около 10:00 локальных), уважаем «напоминания записать».
      if (lp.hour === 10 && prefs.remindersEnabled !== false) {
        try {
          const raw = (u.morning_prefs && typeof u.morning_prefs === "object") ? (u.morning_prefs as any) : {};
          const notified = (raw.docExpiryNotified && typeof raw.docExpiryNotified === "object") ? raw.docExpiryNotified : {};
          const { message, nextNotified, changed } = await dueExpiryReminders(u.id, lang, lp.dateKey, notified);
          if (message) {
            await sendMessage(u.chat_id, message);
            logPush(u.id, "docexpiry").catch(() => {});
            (stats as any).docExpiry = ((stats as any).docExpiry || 0) + 1;
          }
          if (changed) await db.from("users").update({ morning_prefs: { ...raw, docExpiryNotified: nextNotified } }).eq("id", u.id);
        } catch (e) { console.error("doc expiry", u.id, e); }
      }

      // 🌱 Возврат к знакомству: человек поставил «Давай познакомимся» на паузу
      // (active=false) на 1..99% и притих. Пингуем мягко — не чаще раза в 4 дня и
      // не больше 3 раз всего; уважаем «напоминания записать». Имеет приоритет над
      // обычным вечерним напоминанием (это тёплее и релевантнее для новичка).
      if (!isWeeklyDay && !prefs.acquaintActive && prefs.acquaintPct >= 1 && prefs.acquaintPct <= 99
          && prefs.remindersEnabled !== false && (prefs.acquaintNudges || 0) < ACQ_NUDGE_CAP) {
        const lastT = prefs.acquaintNudgedOn ? new Date(prefs.acquaintNudgedOn + "T00:00:00Z").getTime() : 0;
        const daysSince = lastT ? Math.round((todayT - lastT) / dayMs) : 999;
        if (daysSince >= ACQ_NUDGE_COOLDOWN) {
          try {
            await sendMessage(u.chat_id, ACQ_BACK[lang](prefs.acquaintPct), { reply_markup: mainKeyboard(lang, prefs.acquaintPct) });
            await db.from("users").update({ morning_prefs: { ...prefs, acquaintNudgedOn: today, acquaintNudges: (prefs.acquaintNudges || 0) + 1 } }).eq("id", u.id);
            logPush(u.id, "acquaint").catch(() => {});
            (stats as any).acquaintNudges = ((stats as any).acquaintNudges || 0) + 1;
          } catch (e) { console.error("acquaint nudge", u.id, e); }
          continue; // в этот вечер больше ничего не шлём
        }
      }

      // Активным (писал сегодня) напоминания не шлём, но в «вопросный день»
      // даём тёплый «вопрос для книги» — приглашение дополнить главу, без нудёжа.
      // На воскресенье не дублируем (там AI-обзор недели).
      if (wroteToday) {
        // Антиципация «Джарвис заметил…»: ~1×/неделю активным, и только если AI
        // нашёл сильный сигнал (иначе молчим). Имеет приоритет над «вопросом для книги».
        if (ev.enabled && doy % 7 === 2 && !isWeeklyDay) {
          try {
            const nudge = await getAnticipation(u.id, lang);
            if (nudge) {
              await sendMessage(u.chat_id, `✨ ${escHtml(nudge)}`);
              logPush(u.id, "evening").catch(() => {});
              (stats as any).anticipations = ((stats as any).anticipations || 0) + 1;
              continue;
            }
          } catch (e) { console.error("anticipation active", u.id, e); }
        }
        let bookFired = false;
        if (ev.enabled && isBookQuestionDay && !isWeeklyDay) {
          try {
            const q = await personalEvening(u.id, lang, prefs);
            if (q) { await sendMessage(u.chat_id, bookPromptMessage(lang, q.question)); logPush(u.id, "evening", { question: q.question, qKey: q.key, qSource: q.source }).catch(() => {}); stats.bookQuestions++; bookFired = true; }
          } catch (e) { console.error("book prompt active", u.id, e); }
        }
        // Иначе — мягкий вопрос про настроение (только если сегодня нет сигнала).
        if (!bookFired && ev.enabled && !isWeeklyDay) {
          try { if (await sendMoodCheckIfMissing(db, u, today, lang)) (stats as any).moodChecks = ((stats as any).moodChecks || 0) + 1; } catch (e) { console.error("mood check", u.id, e); }
        }
        continue;
      }

      // Сколько дней «тишины»: от последней записи или от регистрации.
      let gap: number;
      let streak = 0;
      if (days.length) {
        gap = Math.round((todayT - new Date(days[0] + "T00:00:00Z").getTime()) / dayMs);
        streak = 1;
        for (let i = 1; i < days.length; i++) {
          const diff = Math.round((new Date(days[i - 1] + "T00:00:00Z").getTime() - new Date(days[i] + "T00:00:00Z").getTime()) / dayMs);
          if (diff === 1) streak++;
          else break;
        }
      } else {
        const created = u.created_at ? new Date(String(u.created_at).slice(0, 10) + "T00:00:00Z").getTime() : todayT;
        gap = Math.max(1, Math.round((todayT - created) / dayMs));
      }

      if (gap <= 2) {
        // Активные — мягкое напоминание; если серия жива (писал вчера) — мотивируем не разорвать.
        if (gap === 1 && streak >= 2) {
          if (prefs.remindersEnabled !== false) {
            const eq = eveningQuestionPick(lang, doy);
            await sendMessage(u.chat_id, m.reminderStreak(streak) + "\n\n" + eq.text, dayHelpBtn(lang));
            logPush(u.id, "evening", { question: eq.text, qKey: eq.key, qSource: "daily" }).catch(() => {});
            stats.streakReminders++;
          }
        } else {
          // В «вопросный день» — тёплый наводящий вопрос для книги (не зависит от «напоминаний записать»).
          let asked = false;
          if (ev.enabled && isBookQuestionDay) {
            try {
              const q = await personalEvening(u.id, lang, prefs);
              if (q) { await sendMessage(u.chat_id, bookPromptMessage(lang, q.question)); logPush(u.id, "evening", { question: q.question, qKey: q.key, qSource: q.source }).catch(() => {}); stats.bookQuestions++; asked = true; }
            } catch (e) { console.error("book prompt", u.id, e); }
          }
          if (!asked && prefs.remindersEnabled !== false) {
            const eq = eveningQuestionPick(lang, doy);
            await sendMessage(u.chat_id, m.reminder + "\n\n" + eq.text, dayHelpBtn(lang));
            logPush(u.id, "evening", { question: eq.text, qKey: eq.key, qSource: "daily" }).catch(() => {});
            stats.reminders++;
          }
        }
      } else if (m.back[gap]) {
        // Разнесённый возврат — только на 3/7/14/30 день тишины, дальше не беспокоим.
        if (prefs.remindersEnabled !== false) {
          await sendMessage(u.chat_id, m.back[gap]);
          stats.winbacks++;
        }
      }
    } catch (e) {
      console.error("cron user", u.id, e);
    }
  }

  return NextResponse.json({ ok: true, ...stats, fitbitSynced, privatSynced, sunday: isSunday });
}
