// ============================================================================
// The question reader: the model READS a question into a small query, the
// app checks that query against its own reading of the words, and counts it.
// Nothing the model writes is shown; every figure is counted here.
//
// Why a query and not a list of question kinds (2026-12-21). With twenty
// fixed kinds, a question that fitted none was pushed into the nearest one:
// "where do I shop the most" came back as the biggest category, "which month
// was highest" too, and 19 of 40 everyday questions could not be answered at
// all. A query (what to measure; which categories, places, account or way of
// paying; a purchase-size range; days of the week; one or two spans of time)
// covers most of what people ask with one counting engine.
//
// WHAT KEEPS IT FROM GIVING A WRONG ANSWER, in order:
//   1. The reply format only allows real categories, places, accounts and
//      spans, so the model cannot invent one.
//   2. The app reads the dates, amounts, way of paying, account, places and
//      categories in the question ITSELF (appReading), and the query must
//      agree with that reading exactly (checkQuery). The dates used for
//      counting are the app's own, never the model's. A word the app cannot
//      account for (a holiday, "until", a person, a leftover amount) declines
//      the question.
//   3. Every answer says what it counted (the Counted line).
// Anything that fails is declined with a reason, never answered.
//
// THERE IS NO SECOND LOOK BY THE MODEL, and that was measured, not assumed
// (2026-12-21). Asking it whether a Counted line answered the question was
// tried in four wordings against 20 right and 22 wrong pairs: it let through
// 0, 4, 11 or 17 of the right ones while passing 0, 1, 2 or 4 of the wrong
// ones ("Walmart last month" answered with all of November). It only trades
// one error for the other, so the checks below are the app's own.
//
// Pure by contract like the other logic modules: no DOM, no fetch.
// ============================================================================
import { answerQuestion, resolveRange, formatMoney as money, merchantKey, categoriesNamed, monthName, CATEGORY_SYNONYMS } from "./wiki.js";
import { localDateISO, localMonthKey } from "./dates.js";
import { advanceRenewal } from "./subscriptions.js";

const r2 = (n) => Math.round(n * 100) / 100;
const num = (v) => Number(v || 0);
const pad = (n) => String(n).padStart(2, "0");
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// What a query can measure, each worded for the model.
export const MEASURES = {
  spent: "how much was spent (total, cost me, set me back, dropped, paid), with any filters",
  count: "how many purchases, visits or times",
  average: "the average size of one purchase",
  biggest: "the single largest purchase",
  smallest: "the single smallest purchase",
  last: "the most recent purchase, or when they last paid somewhere",
  list: "the purchases themselves, listed",
  per_month: "average spending per month",
  per_day: "average spending per day",
  share: "what share or percent of all their spending something was",
  top_categories: "which categories had the most spending",
  top_places: "which places they spent the most at",
  top_months: "which months had the most spending",
  compare: "one amount against another: two spans of time, two categories or two places",
  trend: "whether spending is going up or down lately",
  income: "how much money came in: pay, salary, income",
  net: "money in minus money out: saved, left over, ahead or behind",
  savings_rate: "what share of their income they kept",
  spending_vs_income: "whether they spend more than they earn",
  net_worth: "what they own minus what they owe, now",
  owed: "how much they owe in total, now",
  account_balance: "how much is in, or owed on, one of their accounts now",
  budget: "how they are doing against their budgets this month",
  bills_due: "which bills are coming up",
  bill_cost: "what one bill or subscription costs",
  subscriptions_total: "what all their subscriptions cost together",
  biggest_bill: "which bill or subscription costs the most",
  interest: "interest charged on what they owe, or earned on savings",
  portfolio: "how their investments are doing, now",
  cannot_count: "a figure that needs something not listed above",
  open_question: "not asking for a figure: advice, plans, opinions, explanations",
};

export const LEFT_OUT = ["nothing", "a person", "a payment method or card", "a day of the week or time of day", "an amount limit", "a span not listed", "a second category or place", "something else"];
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
export const DAYS = ["any", "weekends", "weekdays", ...WEEKDAYS];

// Advice and plans go to the written answer without being read. "Next week"
// and "will" are deliberately not here: "what bills are due next week" is a
// question about bills, and a prediction is declined by the reader.
export const ADVICE = /\b(should|afford|recommend|worth it|better to|advice|advise|how (?:can|do) i (?:save|cut|spend less|reduce))\b/i;

// A question asking for a figure is never written by the model: read as an
// open question, it is declined instead.
export const ASKS_FOR_FIGURE = /\b(how much|how many|how often|total|what (?:is|was|were|are) my|what did i|when did i|which (?:month|place|category|shop|store|bill)|list|show me)\b/i;

const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const MONTH_CAP = MONTHS.map((m) => m[0].toUpperCase() + m.slice(1));
const ABBR = { jan: 0, feb: 1, apr: 3, jun: 5, jul: 6, aug: 7, sep: 8, sept: 8, oct: 9, nov: 10, dec: 11 };
const MON = `(?:${MONTHS.join("|")}|sept|jan|feb|apr|jun|jul|aug|sep|oct|nov|dec)`;
const monthIndex = (w) => { const x = String(w).toLowerCase().replace(/\.$/, ""); const i = MONTHS.indexOf(x); return i >= 0 ? i : (ABBR[x] ?? -1); };
const NUM_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12 };
const NUM = "(?:\\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve)";
const toNum = (w) => (/^\d+$/.test(w) ? Number(w) : NUM_WORDS[w]);

const isoOf = (y, m0, d) => `${y}-${pad(m0 + 1)}-${pad(d)}`;
const daysIn = (y, m0) => new Date(y, m0 + 1, 0).getDate();
const parseIso = (iso) => String(iso).split("-").map(Number);
const addDays = (iso, n) => { const [y, m, d] = parseIso(iso); return localDateISO(new Date(y, m - 1, d + n)); };
// resolveRange ends a month on "-31" whatever its length; this makes it a
// real day so two readings of one span compare equal.
const realDay = (iso) => { const [y, m, d] = parseIso(iso); return isoOf(y, m - 1, Math.min(d, daysIn(y, m - 1))); };
export const dayLabel = (iso) => { const [y, m, d] = parseIso(iso); return `${d} ${MONTH_CAP[m - 1]} ${y}`; };
const dayMonth = (iso) => { const [, m, d] = parseIso(iso); return `${d} ${MONTH_CAP[m - 1]}`; };
const weekdayOf = (iso) => { const [y, m, d] = parseIso(iso); return new Date(y, m - 1, d).getDay(); };

/** A span with its end clipped to today, so a current period counts up to now. */
function clip(span, today) {
  const t = localDateISO(today);
  const to = realDay(span.to);
  return { ...span, to: to > t ? t : to, partial: to > t };
}
function monthSpan(y, m0, today) {
  const ym = `${y}-${pad(m0 + 1)}`;
  const s = clip({ from: `${ym}-01`, to: `${ym}-31`, label: monthName(ym), kind: "month" }, today);
  return s.partial ? { ...s, label: `${s.label} so far` } : s;
}
function yearSpan(y, today) {
  const s = clip({ from: `${y}-01-01`, to: `${y}-12-31`, label: String(y), kind: "year" }, today);
  return s.partial ? { ...s, label: `${y} so far` } : s;
}
function quarterSpan(q, y, today) {
  const m0 = (q - 1) * 3;
  const names = ["first", "second", "third", "fourth"];
  const s = clip({ from: isoOf(y, m0, 1), to: isoOf(y, m0 + 2, daysIn(y, m0 + 2)), kind: "quarter",
    label: `the ${names[q - 1]} quarter of ${y} (${MONTH_CAP[m0]} to ${MONTH_CAP[m0 + 2]})` }, today);
  return s.partial ? { ...s, label: `${s.label}, so far` } : s;
}
const SEASON_START = { spring: 2, summer: 5, autumn: 8, fall: 8, winter: 11 };
// Seasons are read as northern-hemisphere months, and the Counted line names
// the months, so a different meaning is visible rather than silent.
function seasonSpan(name, y, today) {
  const m0 = SEASON_START[name];
  const endM = m0 + 2;
  const endY = y + Math.floor(endM / 12);
  const em = endM % 12;
  const word = name === "fall" ? "autumn" : name;
  const s = clip({ from: isoOf(y, m0, 1), to: isoOf(endY, em, daysIn(endY, em)), kind: "season",
    label: `${word} ${y}${name === "winter" ? `/${y + 1}` : ""} (${MONTH_CAP[m0]} to ${MONTH_CAP[em]})` }, today);
  return s.partial ? { ...s, label: `${s.label}, so far` } : s;
}
const datesSpan = (from, to, today) => clip({ from, to, kind: "dates", label: from === to ? dayLabel(from) : `${dayLabel(from)} to ${dayLabel(to)}` }, today);

/** The span a value of the reply's `period` names, or null. */
export function periodRange(value, today = new Date()) {
  const v = String(value || "");
  if (!v || v === "none" || v === "unsupported") return null;
  if (v === "dates") return { kind: "dates" };
  let m;
  if ((m = v.match(/^(\d{4})-(\d{2})$/))) return monthSpan(+m[1], +m[2] - 1, today);
  if ((m = v.match(/^(\d{4})$/))) return yearSpan(+m[1], today);
  if ((m = v.match(/^(\d{4})-Q([1-4])$/))) return quarterSpan(+m[2], +m[1], today);
  if ((m = v.match(/^(\d{4})-(spring|summer|autumn|winter)$/))) return seasonSpan(m[2], +m[1], today);
  if ((m = v.match(/^last_(\d+)_(months|days)$/))) { const r = resolveRange(`last ${m[1]} ${m[2]}`, today); return r && clip(r, today); }
  const r = resolveRange(v.replace(/_/g, " "), today);
  return r && clip(r, today);
}

/** Every value the reply's `period` may take, from five years back to today. */
export function periodValues(today) {
  const months = [];
  const d = new Date(today.getFullYear() - 4, 0, 1);
  while (localMonthKey(d) <= localMonthKey(today)) { months.push(localMonthKey(d)); d.setMonth(d.getMonth() + 1); }
  const years = [...new Set(months.map((k) => k.slice(0, 4)))];
  const quarters = years.flatMap((y) => [1, 2, 3, 4].map((q) => `${y}-Q${q}`));
  const seasons = years.flatMap((y) => ["spring", "summer", "autumn", "winter"].map((s) => `${y}-${s}`));
  const lastN = Array.from({ length: 35 }, (_, i) => `last_${i + 2}_months`);
  const lastDays = Array.from({ length: 89 }, (_, i) => `last_${i + 2}_days`);
  return { months, all: ["none", "today", "yesterday", "this_week", "last_week", "this_month", "last_month", "this_year", "last_year", ...months, ...years, ...quarters, ...seasons, ...lastN, ...lastDays, "dates", "unsupported"] };
}

// Words that narrow a question in a way the query cannot express. Checked on
// what is LEFT once the app has read its dates, amounts and names, so a
// "between" that is part of a date range is not one of these.
const NARROWING = /\b(until|till|before|after|except|excluding|without|other than|apart from|not counting|between|neighbou?rs?|partner|wife|husband|spouse|boyfriend|girlfriend|friends?|mom|mum|dad|mother|father|parents?|brother|sister|son|daughter|kids?|children|child|roommates?|someone|somebody|people|everyone|others|they|their|them|he|she|his|her|ever|all[- ]time)\b/;
// A question about the future is a prediction, except bills coming up.
const FUTURE_WORDS = /\b(next|tomorrow|will|going to|predict|forecast|expect)\b/;
// Date-like words left over mean a span the app could not read.
const DATE_WORDS = new RegExp(`\\b(day|days|week|weeks|weekend|month|months|year|years|quarter|quarters|season|seasons|tonight|ago|holiday|holidays|christmas|xmas|thanksgiving|easter|halloween|birthday|vacation|semester|mornings?|evenings?|nights?|noon|${WEEKDAYS.join("|")}|${MONTHS.filter((x) => x !== "may").join("|")}|jan|feb|apr|jun|jul|aug|sept?|oct|nov|dec|spring|summer|autumn|winter|20\\d{2}|\\d{1,2}(?:st|nd|rd|th))\\b`);
// Words in a place's name that say what kind of place it is rather than which.
const GENERIC_PLACE = new Set(["market", "store", "stores", "shop", "shops", "cafe", "coffee", "restaurant", "grill", "kitchen", "center", "centre", "company", "power", "energy", "rentals", "rental", "services", "service", "online", "plus", "group", "bank", "card", "account", "credit", "debit", "cash", "the", "and"]);
const GENERIC_ACCOUNT = new Set(["the", "my", "and", "card", "account", "credit", "debit", "cash", "bank"]);
// Words for a category that are really a company: "Amazon" is a shop, and
// counting all of Shopping for it would answer a different question.
const COMPANY_WORDS = /\b(amazon)\b/;
// Words that may follow "at", "from", "with" or "on" without being a shop or
// company the app has never seen.
const PLAIN_AFTER = new Set(["the", "my", "a", "an", "all", "least", "most", "average", "it", "that", "this", "these", "those", "things", "stuff", "everything", "anything", "something", "purchases", "purchase", "bills", "bill", "places", "place", "shops", "stores", "once", "same", "time", "each", "every", "total", "me", "them", "which", "what", "how", "each", "spending", "money"]);
const CATEGORY_WORDS = new Set(Object.entries(CATEGORY_SYNONYMS).flatMap(([c, ws]) => [c.toLowerCase(), ...ws]));
// Words that mean a WHOLE category. Any other word for one ("groceries" for
// Food) is narrower than what the app records, so an answer that counts the
// category says it counted all of it.
const WHOLE_CATEGORY = { Food: ["food"], Transport: ["transport", "transportation"], Subscriptions: ["subscription", "subscriptions"], Shopping: ["shopping"], Utilities: ["utility", "utilities"], Housing: ["housing", "housing costs"], Health: ["health", "healthcare"], Entertainment: ["entertainment"], Other: ["other", "miscellaneous", "misc"] };
// A narrower word may stand for its whole category only where the answer is
// a sum that says so; a single purchase, a list or a ranking of places
// picked from the whole category would name something that was not asked
// about ("most expensive meal out" answered with a grocery run).
const BROAD_OK = new Set(["spent", "count", "average", "per_month", "per_day", "share", "compare", "trend", "budget"]);

/** One question's text, with what has been read out of it replaced by markers. */
function textReader(question, today) {
  const st = {
    t: ` ${String(question || "").toLowerCase().replace(/[\u2018\u2019`]/g, "'").replace(/[?!;:()"]/g, " ").replace(/,(?!\d{3})/g, " ")} `,
    spans: [], rate: null, days: null, min: null, max: null, minInclusive: false, maxInclusive: false,
    payment: null, account: null, places: [], weakPlaces: [], monthsAsked: false, vague: false, reason: null,
  };
  const t0 = localDateISO(today);
  const yearsNamed = [...new Set((st.t.match(/(?<![$\d.,])\b20\d{2}\b/g) || []))];
  const yearHint = yearsNamed.length === 1 ? yearsNamed[0] : null;
  const fail = (why) => { st.reason = st.reason || why; };
  const eat = (re, fn) => {
    st.t = st.t.replace(re, (...a) => {
      const at = a.find((x, i) => i > 0 && typeof x === "number");
      const groups = a.slice(1, a.indexOf(at));
      // What was read is replaced by a marker of the same length (positions
      // order the spans), so "at Greenleaf versus Bean Counter" does not
      // become "at versus" with "versus" looking like an unknown shop.
      return fn(a[0], groups, at) === false ? a[0] : ` ${"#".repeat(Math.max(0, a[0].length - 2))} `.slice(0, a[0].length);
    });
  };
  const addSpan = (span, at) => { if (span) st.spans.push({ ...span, at }); else fail("date"); };
  return { st, eat, addSpan, fail, t0, yearHint };
}

/** Reads every span of time out of the text, forward for bills coming up. */
function eatDates({ st, eat, addSpan, fail, t0, yearHint }, { future = false, today }) {
  const DAY = `(?:${MON}\\.?\\s+\\d{1,2}(?:st|nd|rd|th)?(?!\\d)(?:\\s+20\\d{2})?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON}\\.?(?:\\s+20\\d{2})?|20\\d{2}-\\d{2}-\\d{2})`;
  const parseDay = (text, hint) => {
    let m = text.match(/^(20\d{2})-(\d{2})-(\d{2})$/);
    let mi; let d; let y;
    if (m) { y = m[1]; mi = +m[2] - 1; d = +m[3]; }
    else if ((m = text.match(new RegExp(`^(${MON})\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:\\s+(20\\d{2}))?$`)))) { mi = monthIndex(m[1]); d = +m[2]; y = m[3]; }
    else if ((m = text.match(new RegExp(`^(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${MON})\\.?(?:\\s+(20\\d{2}))?$`)))) { mi = monthIndex(m[2]); d = +m[1]; y = m[3]; }
    else return null;
    y = y || hint;
    let year = y ? Number(y) : today.getFullYear();
    if (mi < 0 || d < 1 || d > daysIn(year, mi)) return null;
    let iso = isoOf(year, mi, d);
    if (!y && iso > t0) { year -= 1; iso = d <= daysIn(year, mi) ? isoOf(year, mi, d) : null; }
    return iso;
  };

  if (future) {
    // Bills that are coming up: only forward spans make sense.
    eat(/\b(?:in\s+)?(?:the\s+)?next\s+(\S+)\s+days?\b/g, (m, g, at) => {
      const n = toNum(g[0]);
      if (!n) return false;
      addSpan({ from: t0, to: addDays(t0, n - 1), label: `the next ${n} days (${dayMonth(t0)} to ${dayMonth(addDays(t0, n - 1))})`, kind: "future" }, at);
    });
    eat(/\b(?:in\s+)?(?:the\s+)?next\s+(\S+)\s+weeks?\b/g, (m, g, at) => {
      const n = toNum(g[0]);
      if (!n) return false;
      const end = addDays(t0, n * 7 - 1);
      addSpan({ from: t0, to: end, label: `the next ${n * 7} days (${dayMonth(t0)} to ${dayMonth(end)})`, kind: "future" }, at);
    });
    eat(/\b(?:this|the coming)\s+week\b/g, (m, g, at) => addSpan({ from: t0, to: addDays(t0, 6), label: `the next 7 days (${dayMonth(t0)} to ${dayMonth(addDays(t0, 6))})`, kind: "future" }, at));
    eat(/\bnext\s+week\b/g, (m, g, at) => addSpan({ from: addDays(t0, 7), to: addDays(t0, 13), label: `the week from ${dayMonth(addDays(t0, 7))} to ${dayMonth(addDays(t0, 13))}`, kind: "future" }, at));
    eat(/\b(?:the\s+rest\s+of\s+)?this\s+month\b/g, (m, g, at) => {
      const [y, mo] = parseIso(t0);
      addSpan({ from: t0, to: isoOf(y, mo - 1, daysIn(y, mo - 1)), label: `the rest of ${monthName(t0.slice(0, 7))}`, kind: "future" }, at);
    });
    eat(/\bnext\s+month\b/g, (m, g, at) => {
      const d = new Date(today.getFullYear(), today.getMonth() + 1, 1);
      addSpan({ from: localDateISO(d), to: isoOf(d.getFullYear(), d.getMonth(), daysIn(d.getFullYear(), d.getMonth())), label: monthName(localMonthKey(d)), kind: "future" }, at);
    });
    eat(/\btoday\b/g, (m, g, at) => addSpan({ from: t0, to: t0, label: "today", kind: "future" }, at));
    eat(/\btomorrow\b/g, (m, g, at) => addSpan({ from: addDays(t0, 1), to: addDays(t0, 1), label: "tomorrow", kind: "future" }, at));
  } else {
    // A range of days, or of months.
    eat(new RegExp(`\\b(?:between|from)\\s+(${DAY})\\s+(?:and|to|until|till|through|thru)\\s+(${DAY}|\\d{1,2}(?:st|nd|rd|th)?)(?![a-z0-9])|\\b(${DAY})\\s+(?:to|until|till|through|thru)\\s+(${DAY}|\\d{1,2}(?:st|nd|rd|th)?)(?![a-z0-9])`, "g"), (m, g, at) => {
      const a = g[0] || g[2]; let b = g[1] || g[3];
      const from = parseDay(a, yearHint);
      if (!from) return false;
      if (/^\d{1,2}(?:st|nd|rd|th)?$/.test(b)) b = `${MONTHS[+from.slice(5, 7) - 1]} ${b.replace(/\D/g, "")} ${from.slice(0, 4)}`;
      else if (!/20\d{2}/.test(b)) b = `${b} ${from.slice(0, 4)}`;
      const to = parseDay(b, from.slice(0, 4));
      if (!to || to < from) return false;
      addSpan(datesSpan(from, to, today), at);
    });
    eat(new RegExp(`\\b(?:between|from)\\s+(${MON})(?:\\s+(20\\d{2}))?\\s+(?:and|to|until|through)\\s+(${MON})(?:\\s+(20\\d{2}))?\\b`, "g"), (m, g, at) => {
      const m1 = monthIndex(g[0]); const m2 = monthIndex(g[2]);
      let y2 = Number(g[3] || g[1] || yearHint || today.getFullYear());
      let y1 = Number(g[1] || (m1 > m2 ? y2 - 1 : y2));
      if (!g[1] && !g[3] && !yearHint && isoOf(y2, m2, 1) > t0) { y1 -= 1; y2 -= 1; }
      const from = isoOf(y1, m1, 1);
      if (from > t0) return false;
      addSpan(clip({ from, to: isoOf(y2, m2, daysIn(y2, m2)), kind: "months", label: `${monthName(from.slice(0, 7))} to ${monthName(isoOf(y2, m2, 1).slice(0, 7))}` }, today), at);
    });
    // "since September", "since 5 October", "since last month".
    eat(new RegExp(`\\bsince\\s+(?:the\\s+(?:start|beginning)\\s+of\\s+)?(?:(${DAY})|(${MON})(?:\\s+(20\\d{2}))?|(20\\d{2})|(last month|last year|this month|this year|the year))\\b`, "g"), (m, g, at) => {
      let from = null;
      if (g[0]) from = parseDay(g[0], yearHint);
      else if (g[1]) {
        const mi = monthIndex(g[1]);
        let y = Number(g[2] || yearHint || today.getFullYear());
        if (!g[2] && !yearHint && isoOf(y, mi, 1) > t0) y -= 1;
        from = isoOf(y, mi, 1);
      } else if (g[3]) from = `${g[3]}-01-01`;
      else if (g[4] === "last month") from = localDateISO(new Date(today.getFullYear(), today.getMonth() - 1, 1));
      else if (g[4] === "this month") from = `${localMonthKey(today)}-01`;
      else if (g[4] === "last year") from = `${today.getFullYear() - 1}-01-01`;
      else from = `${today.getFullYear()}-01-01`;
      if (!from || from > t0) return false;
      addSpan({ from, to: t0, kind: g[0] ? "dates" : "since-month", label: `the time since ${dayLabel(from)}` }, at);
    });
    // "last weekend" is the Saturday and Sunday before today; "this weekend"
    // the one under way.
    eat(/\b(?:on\s+|over\s+)?(last|this|past)\s+weekend\b/g, (m, g, at) => {
      const wd = today.getDay();
      let sat;
      if (g[0] === "this") { if (wd !== 6 && wd !== 0) return false; sat = wd === 6 ? t0 : addDays(t0, -1); }
      // On a Saturday or Sunday "last weekend" could mean this one or the one
      // before, so it is not read.
      else { if (wd === 6 || wd === 0) { fail("date"); return true; } sat = addDays(t0, -(wd + 1)); }
      addSpan(datesSpan(sat, addDays(sat, 1), today), at);
    });
    // "last Friday" is one day.
    eat(new RegExp(`\\blast\\s+(${WEEKDAYS.join("|")})\\b`, "g"), (m, g, at) => {
      const want = WEEKDAYS.indexOf(g[0]);
      let d = addDays(t0, -1);
      while (weekdayOf(d) !== want) d = addDays(d, -1);
      addSpan(datesSpan(d, d, today), at);
    });
    eat(new RegExp(`\\b(?:on\\s+)?(${DAY})(?![a-z0-9])`, "g"), (m, g, at) => {
      const d = parseDay(g[0], yearHint);
      if (!d) return false;
      addSpan(datesSpan(d, d, today), at);
    });
    eat(/\b(?:in\s+|during\s+|for\s+|over\s+)?(?:the\s+)?(?:(first|second|third|fourth|1st|2nd|3rd|4th|last|this|previous|past)\s+quarter|q([1-4]))(?:\s+(?:of\s+)?(20\d{2}))?\b/g, (m, g, at) => {
      const cur = Math.floor(today.getMonth() / 3) + 1;
      let q; let y = g[2] ? Number(g[2]) : null;
      if (g[1]) q = Number(g[1]);
      else if (g[0] === "this") { q = cur; y = y ?? today.getFullYear(); }
      else if (["last", "previous", "past"].includes(g[0])) { q = cur === 1 ? 4 : cur - 1; y = y ?? (cur === 1 ? today.getFullYear() - 1 : today.getFullYear()); }
      else q = { first: 1, "1st": 1, second: 2, "2nd": 2, third: 3, "3rd": 3, fourth: 4, "4th": 4 }[g[0]];
      if (y == null) {
        y = Number(yearHint || today.getFullYear());
        if (!yearHint && isoOf(y, (q - 1) * 3, 1) > t0) y -= 1;
      }
      const s = quarterSpan(q, y, today);
      if (s.from > t0) { fail("date"); return true; }
      addSpan(s, at);
    });
    eat(/\b(?:in\s+|during\s+|over\s+)?(the\s+)?(?:(this|last|past)\s+)?(spring|summer|autumn|fall|winter)(?:\s+(?:of\s+)?(20\d{2}))?\b/g, (m, g, at) => {
      const [the, qual, name, yr] = g;
      // "fall" is a season only when something marks it as one: "did my
      // spending fall" is a verb.
      if (name === "fall" && !the && !qual && !yr && !/\b(?:in|during|over)\s/.test(m)) return false;
      const y0 = today.getFullYear();
      let span = null;
      if (yr) {
        // "winter 2026" could be either side of New Year.
        if (name === "winter") { fail("date"); return true; }
        span = seasonSpan(name, Number(yr), today);
      } else {
        const cands = [y0, y0 - 1, y0 - 2].map((y) => seasonSpan(name, y, today)).filter((s) => s.from <= t0);
        if (qual === "last" || qual === "past") span = cands.find((s) => !s.partial) || null;
        else if (qual === "this") span = cands.find((s) => s.partial || s.from.slice(0, 4) === String(y0)) || null;
        else span = cands[0] || null;
      }
      if (!span || span.from > t0) { fail("date"); return true; }
      addSpan(span, at);
    });
    // Relative spans, read the way instant answers read them.
    eat(new RegExp(`\\b(?:in\\s+|during\\s+|over\\s+|for\\s+)?(?:the\\s+)?(?:last|past|previous)\\s+(${NUM})\\s+(days?|weeks?|months?|years?)\\b`, "g"), (m, g, at) => {
      const n = toNum(g[0]);
      if (!n) return false;
      const unit = g[1].replace(/s$/, "");
      const phrase = unit === "day" ? `last ${n} days` : unit === "week" ? `last ${n * 7} days` : unit === "month" ? `last ${n} months` : `last ${n * 12} months`;
      const r = resolveRange(phrase, today);
      addSpan(r && { ...clip(r, today), kind: "relative" }, at);
    });
    eat(/\b(?:so\s+far\s+)?(?:in\s+|during\s+|for\s+|over\s+)?(?:the\s+)?(this|current|last|past|previous)\s+(week|month|year)(?:\s+so\s+far)?\b|\b(today|yesterday|ytd|year to date)\b/g, (m, g, at) => {
      let phrase;
      if (g[2]) phrase = g[2] === "ytd" || g[2] === "year to date" ? "this year" : g[2];
      else {
        const which = g[0] === "current" ? "this" : g[0] === "previous" ? "last" : g[0];
        if (which === "past") phrase = g[1] === "week" ? "past week" : g[1] === "month" ? "last 30 days" : "last 12 months";
        else phrase = `${which} ${g[1]}`;
      }
      const r = resolveRange(phrase, today);
      addSpan(r && { ...clip(r, today), kind: "relative" }, at);
    });
    // Month names, guarding "may" the verb.
    eat(new RegExp(`(\\b(?:in|during|for|of|and|or|vs|versus|to|than|from)\\s+)?\\b(${MON})\\.?(?:\\s+(?:of\\s+)?(20\\d{2}))?\\b`, "g"), (m, g, at) => {
      const [lead, word, yr] = g;
      if (word === "may" && !lead && !yr) return false;
      const mi = monthIndex(word);
      let y = Number(yr || yearHint || today.getFullYear());
      if (!yr && !yearHint && isoOf(y, mi, 1) > t0) y -= 1;
      if (isoOf(y, mi, 1) > t0) { fail("date"); return true; }
      addSpan(monthSpan(y, mi, today), at);
    });
    eat(/(?<![$\d.,])(?<!\$\s)\b(?:in\s+|during\s+|for\s+|of\s+)?(20\d{2})\b/g, (m, g, at) => {
      if (`${g[0]}-01-01` > t0) { fail("date"); return true; }
      addSpan(yearSpan(Number(g[0]), today), at);
    });
  }
}

/**
 * Only the spans of time in a question: { text, spans, reason }, for the
 * records path (qaRecords.js), so both read a date the same way. `text` has
 * each span replaced by a run of # marks.
 */
export function readDates(question, { today = new Date(), future = false } = {}) {
  const R = textReader(question, today);
  eatDates(R, { future, today });
  R.st.spans.sort((a, b) => a.at - b.at);
  return { text: R.st.t, spans: R.st.spans, reason: R.st.reason };
}

/**
 * The app's own reading of a question: its spans of time, purchase-size
 * range, way of paying, account, days of the week, places and categories,
 * plus a reason when something in it cannot be read. `future` reads spans
 * forward, for bills that are coming up.
 */
export function appReading(question, { today = new Date(), accounts = [], placeNames = [], expenses = [], future = false, measure = null } = {}) {
  const R = textReader(question, today);
  const { st, eat, fail } = R;

  // Places: whole names first, then a word that belongs to only one name. A
  // word that is also an everyday word for a category ("pharmacy", "fuel") is
  // noted as either reading, so "the pharmacy" may be the place or Health.
  const names = [...new Set(placeNames.map((n) => String(n || "").trim()).filter((n) => n.length > 2))].sort((a, b) => b.length - a.length);
  for (const name of names) {
    eat(new RegExp(`(?<![a-z0-9])${escRe(name.toLowerCase())}(?:'s)?(?![a-z0-9])`, "g"), () => { if (!st.places.includes(name)) st.places.push(name); });
  }
  const owners = new Map();
  for (const name of names) {
    for (const w of new Set(name.toLowerCase().split(/[^a-z0-9]+/).filter((x) => x.length >= 4 && !GENERIC_PLACE.has(x)))) {
      owners.set(w, [...(owners.get(w) || []), name]);
    }
  }
  for (const [w, who] of owners) {
    if (who.length !== 1) continue;
    const re = new RegExp(`(?<![a-z0-9])${escRe(w)}(?:s|'s)?(?![a-z0-9])`, "g");
    if (!new RegExp(re.source).test(st.t)) continue;
    if (CATEGORY_WORDS.has(w)) { st.weakPlaces.push({ word: w, place: who[0] }); continue; }
    eat(re, () => { if (!st.places.includes(who[0])) st.places.push(who[0]); });
  }

  // Accounts: the account whose own words the question uses most.
  const info = accounts.map((a) => {
    const words = [...new Set(`${a.label || ""} ${a.bank || ""} ${a.name || ""}`.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !GENERIC_ACCOUNT.has(w)))];
    return { a, found: words.filter((w) => new RegExp(`(?<![a-z0-9])${escRe(w)}(?![a-z0-9])`).test(st.t)) };
  });
  let cands = info.filter((x) => x.found.length);
  if (cands.length > 1) { const best = Math.max(...cands.map((x) => x.found.length)); cands = cands.filter((x) => x.found.length === best); }
  if (cands.length > 1) fail("account");
  else if (cands.length === 1) {
    st.account = cands[0].a;
    const alt = cands[0].found.map(escRe).join("|");
    eat(new RegExp(`(?:\\b(?:on|in|from|with|using|my|the)\\s+)*(?:(?<![a-z0-9])(?:${alt})(?![a-z0-9])\\s*)+(?:\\s*(?:credit card|debit card|card|account|checking|savings))*(?![a-z])`, "g"), () => {});
  }

  // How it was paid.
  eat(/\b(?:(?:on|with|using|by|via|in|paid (?:by|with|on|in|using))\s+)?(?:my\s+|a\s+|the\s+)?(credit cards?|credit|debit cards?|debit)\b/g, (m, g) => {
    const p = g[0].startsWith("credit") ? "credit" : "debit";
    if (st.payment && st.payment !== p) fail("payment");
    st.payment = p;
  });
  eat(/\b(?:(?:in|with|using|paid in|by)\s+)?cash\b/g, () => { if (st.payment && st.payment !== "cash") fail("payment"); st.payment = "cash"; });
  // In a balance question "cash" is the Cash account (the app keeps exactly
  // one), not a way of paying.
  const cashAccounts = accounts.filter((a) => String(a.label || "").trim().toLowerCase() === "cash");
  if (measure === "account_balance" && st.payment === "cash" && !st.account && cashAccounts.length === 1) { st.account = cashAccounts[0]; st.payment = null; }

  // A purchase-size limit, only when it is about purchases ("purchases over
  // $100"). "Did I spend more than $500" is a different question: it stays
  // unread and is declined.
  eat(/\b(purchases?|transactions?|expenses?|things|items?|anything|something|payments?|charges?|ones|stuff|buys)\s+(?:that\s+(?:were|was|are|is|cost|costs)\s+|costing\s+|worth\s+|of\s+)?(over|above|more than|greater than|bigger than|at least|under|below|less than|smaller than|at most|cheaper than|between)\s+\$?\s*(\d[\d,]*(?:\.\d+)?)(?:\s*(?:dollars|bucks))?(?:\s+and\s+\$?\s*(\d[\d,]*(?:\.\d+)?)(?:\s*(?:dollars|bucks))?)?/g, (m, g) => {
    const a = Number(g[2].replace(/,/g, ""));
    const b = g[3] ? Number(g[3].replace(/,/g, "")) : null;
    if (g[1] === "between") {
      if (b == null || b < a) return false;
      st.min = a; st.max = b; st.minInclusive = st.maxInclusive = true;
      return true;
    }
    if (b != null) return false;
    if (/^(over|above|more than|greater than|bigger than)$/.test(g[1])) st.min = a;
    else if (g[1] === "at least") { st.min = a; st.minInclusive = true; }
    else if (g[1] === "at most") { st.max = a; st.maxInclusive = true; }
    else st.max = a;
    return true;
  });

  // "a month", "per day", "monthly": an average, not a span.
  eat(/\b(?:on\s+)?(?:an?\s+)?average\s+(?:per|a|each|every)\s+(day|week|month|year)\b|\b(?:in\s+|on\s+)?(?:an?\s+)(?:typical|average|normal|usual|regular)\s+(day|week|month|year)\b|\b(?:per|a|each|every)\s+(day|week|month|year)\b|\b(daily|weekly|monthly|yearly|annually)\b/g, (m, g) => {
    const unit = g[0] || g[1] || g[2] || { daily: "day", weekly: "week", monthly: "month", yearly: "year", annually: "year" }[g[3]];
    if (st.rate && st.rate !== unit) fail(`word:${m.trim()}`);
    st.rate = unit;
  });
  eat(/\b(?:which|what)\s+months?\b|\b(?:highest|biggest|most expensive|worst|lowest|cheapest|top)\s+months?\b|\bmonth by month\b|\bby month\b/g, () => { st.monthsAsked = true; });
  eat(/\b(lately|recently|these days|of late|so far)\b/g, () => { st.vague = true; });

  // Days of the week.
  eat(/\b(?:on\s+)?(?:saturdays?\s+(?:and|or|&)\s+sundays?|sundays?\s+(?:and|or|&)\s+saturdays?)\b/g, () => { if (st.days && st.days !== "weekends") fail("days"); st.days = "weekends"; });
  eat(/\b(?:on\s+)?mondays?\s+(?:to|through|thru|-)\s+fridays?\b/g, () => { if (st.days && st.days !== "weekdays") fail("days"); st.days = "weekdays"; });
  eat(/\b(?:on\s+|at\s+)?(?:the\s+)?(weekends|weekdays)\b|\b(?:on|at)\s+the\s+(weekend)\b/g, (m, g) => {
    const d = g[0] || "weekends";
    if (st.days && st.days !== d) fail("days");
    st.days = d;
  });
  eat(new RegExp(`\\b(?:on\\s+)?(${WEEKDAYS.join("|")})s\\b`, "g"), (m, g) => {
    if (st.days && st.days !== g[0]) fail("days");
    st.days = g[0];
  });

  eatDates(R, { future, today });
  st.spans.sort((a, b) => a.at - b.at);

  // Whatever is left must hold nothing the query cannot express.
  const rest = st.t;
  if (!st.reason) {
    const dateLeft = rest.match(DATE_WORDS);
    const amountLeft = /\$\s*\d|\b\d[\d,]*(?:\.\d+)?\s*(?:dollars|bucks)\b/.test(rest);
    const payLeft = rest.match(/\b(cash|cards?|credit|debit|accounts?)\b/) || rest.match(/\b\d+(?:\.\d+)?\b/);
    const narrow = rest.match(NARROWING) || (!future && rest.match(FUTURE_WORDS));
    if (dateLeft) fail("date");
    else if (amountLeft) fail("amount");
    else if (payLeft) fail(`word:${payLeft[0]}`);
    else if (narrow) fail(`word:${narrow[0]}`);
  }
  // A shop or company the records do not hold, after a word that introduces
  // one, means the question is about a place the app cannot count.
  if (!st.reason) {
    const company = rest.match(COMPANY_WORDS);
    if (company) fail("unknown place");
    for (const m of rest.matchAll(/\b(at|from|with|on|(?:pay|paid|paying|sent|send|gave|give|went|go|going)\s+to)\s+(?:(?:the|my|a|an)\s+)?([a-z][a-z'&.-]*)/g)) {
      const w = m[2].replace(/'s$/, "");
      if (PLAIN_AFTER.has(w) || CATEGORY_WORDS.has(w) || CATEGORY_WORDS.has(w.replace(/s$/, ""))) continue;
      // After "on" it is usually a thing ("gifts"), after "at" a place.
      fail(m[1] === "on" ? `word:${w}` : "unknown place");
      break;
    }
  }
  // Categories, from what is left once places were taken out, so "Starlight
  // Cinema" is a place and not also Entertainment.
  st.cats = categoriesNamed(rest, expenses);
  st.wholeCats = st.cats.filter((c) => (WHOLE_CATEGORY[c] || [c.toLowerCase()]).some((w) => new RegExp(`(?<![a-z0-9])${escRe(w)}(?![a-z0-9])`).test(rest)));
  st.rest = rest;
  return st;
}

const INCOME_MEASURES = new Set(["income", "net", "savings_rate", "spending_vs_income"]);
const PAY_WORDS = /\b(pay ?checks?|paychecks?|payslips?|salary|salaries|wages|income|earn\w*|take-?home|came in|come in|coming in|bring in|brought in)\b/;
// Words each kind of question needs, read from what is LEFT once dates and
// names were taken out, so "last" in "last month" is not "when did I last".
const KIND_WORDS = {
  count: /\b(how many|how often|number of|times|visits?|trips?|count)\b/,
  last: /\b(when|last|latest|most recent|most recently)\b/,
  list: /\b(list|show|see|everything|what did i buy|what i bought|which purchases|what were|itemi[sz]e|each purchase|every purchase|all (?:my |the )?purchases|what did i (?:spend|pay) .*on)\b/,
  biggest: /\b(biggest|largest|most expensive|priciest|highest|most i (?:have )?spent|most i paid)\b/,
  smallest: /\b(smallest|cheapest|least expensive|lowest)\b/,
  average: /\b(average|typical|usual|mean)\b/,
  share: /\b(percent|percentage|share|proportion|fraction|what part|how much of)\b/,
  top_places: /\b(where|places?|shops?|stores?|merchants?|most at)\b/,
  top_categories: /\b(categor\w*|where|what (?:do|did|have) i spend (?:the )?most|most money on|biggest expenses?)\b/,
  trend: /\b(up|down|rising|falling|fall|increas\w*|decreas\w*|trend\w*|going|climb\w*|grow\w*|higher|lower|more|less)\b/,
  compare: /\b(more|less|compare\w*|versus|vs|than|against|or|difference|differ)\b/,
  income: PAY_WORDS,
  net: /\b(save|saved|saving|left over|leftover|ahead|behind|net|surplus|deficit|more than i|in minus out|in and out)\b/,
  savings_rate: /\b(rate|percent|percentage|share|fraction|proportion|kept|keep)\b/,
  spending_vs_income: /\b(earn\w*|income|make|made|pay|paid|came in|bring in|salary)\b/,
  net_worth: /\b(worth|own|assets)\b/,
  owed: /\b(owe|owed|owing|debts?)\b/,
  budget: /\bbudget/,
  bills_due: /\b(bills?|due|coming up|upcoming|renew\w*|subscriptions?|charges?)\b/,
  interest: /\binterest\b/,
  portfolio: /\b(portfolio|investments?|invested|investing|stocks?|shares|holdings?)\b/,
  subscriptions_total: /\b(subscriptions?|streaming|memberships?|bills)\b/,
  biggest_bill: /\b(bills?|subscriptions?)\b/,
};

/** The category every recorded purchase at a place is in, or null. */
function placeCategory(place, expenses) {
  const cats = new Set(expenses.filter((e) => merchantKey(e.merchant) === merchantKey(place)).map((e) => e.category));
  return cats.size === 1 ? [...cats][0] : null;
}

/**
 * Where the query contradicts the app's own reading of the question, a short
 * reason; null when it agrees on everything.
 */
export function checkQuery(question, query, reading, { expenses = [], today = new Date() } = {}) {
  const q = String(question || "").toLowerCase();
  const m = query.measure;
  if (!MEASURES[m] || m === "cannot_count" || m === "open_question") return "cannot";
  if (reading.reason) return reading.reason;
  if (query.left_out && query.left_out !== "nothing") return "left out";
  const other = String(query.other_places || "").trim();
  if (other && !/^(?:none|n\/?a|null|-)$/i.test(other)) return "unknown place";

  // Places: every place the app read must be in the query, and every place in
  // the query must be one the app read, or a category word that is also part
  // of exactly one place's name.
  const places = query.places || [];
  for (const p of reading.places) if (!places.some((x) => merchantKey(x) === merchantKey(p))) return "place";
  for (const p of places) {
    if (!reading.places.some((x) => merchantKey(x) === merchantKey(p)) && !reading.weakPlaces.some((w) => merchantKey(w.place) === merchantKey(p))) return "place";
  }
  // Categories: each one the app read must be in the query, or be the only
  // category of a place the query names. One the app did not read is allowed
  // only alone, and the answer then says it counted that category whole.
  const cats = query.categories || [];
  const coveredByPlace = (c) => places.some((p) => placeCategory(p, expenses) === c);
  for (const c of reading.cats) if (!cats.includes(c) && !coveredByPlace(c)) return "category";
  // A category the app did not read in the question is the model guessing
  // ("gifts" read as Shopping), unless it is the only category of a place.
  if (cats.some((c) => !reading.cats.includes(c) && !coveredByPlace(c))) return "category";
  const narrower = cats.filter((c) => !(reading.wholeCats || []).includes(c) && !coveredByPlace(c));
  if (narrower.length && !BROAD_OK.has(m)) return "narrower";

  if ((reading.account ? reading.account.label : "none") !== (query.account || "none")) return "account";
  // Optional fields: left out is no opinion, given must agree.
  const given = (k) => query[k] !== undefined;
  if (given("payment") && (reading.payment || "any") !== (query.payment || "any")) return "payment";
  const same = (a, b) => (a == null ? null : Number(a)) === (b == null ? null : Number(b));
  if ((given("min_amount") && !same(reading.min, query.min_amount)) || (given("max_amount") && !same(reading.max, query.max_amount))) return "amount";
  if (given("days") && (reading.days || "any") !== (query.days || "any")) return "days";

  // Spans: the same number, each the same days. Bills read forward and are
  // counted from the app's forward reading alone.
  const NOW = new Set(["account_balance", "net_worth", "owed", "portfolio", "subscriptions_total", "biggest_bill", "bill_cost"]);
  const implied = (p) => (NOW.has(m) && p === "today") || (m === "budget" && p === "this_month");
  if (m !== "bills_due" && !(m === "trend" && !reading.spans.length)) {
    const asked = [query.period, query.period2].filter((p) => p && p !== "none" && !(implied(p) && !reading.spans.length));
    if (asked.includes("unsupported")) return "date";
    if (asked.length !== reading.spans.length) return "date";
    for (let i = 0; i < asked.length; i++) {
      const theirs = periodRange(asked[i], today);
      const mine = reading.spans[i];
      if (!theirs) return "date";
      if (theirs.kind === "dates") {
        if (mine.kind !== "dates" && mine.kind !== "since-month") return "date";
        continue;
      }
      if (theirs.from !== mine.from || theirs.to !== mine.to) return "date";
    }
  }
  // "lately" with no span named: only a trend has a definition for it.
  if (reading.vague && m !== "trend" && !reading.spans.length) return "date";

  // "a month" and "a day" ask for an average; any other rate is not counted.
  const RATE_OK = { month: ["per_month", "bill_cost", "subscriptions_total", "biggest_bill", "budget"], day: ["per_day"] };
  if (reading.rate && !(RATE_OK[reading.rate] || []).includes(m)) return `word:a ${reading.rate}`;
  if (m === "per_month" && reading.rate !== "month") return "kind";
  if (m === "per_day" && reading.rate !== "day") return "kind";
  if (reading.monthsAsked !== (m === "top_months")) return "kind";
  // A count asked for is answered with a count, and a shop is not a category.
  if (/\b(how many|how often|number of)\b/.test(reading.rest) && m !== "count") return "kind";
  if (/\b(shops?|stores?|places?|merchants?)\b/.test(reading.rest) && m === "top_categories") return "kind";
  if (m === "top_places" && /\b(shop|shops|shopping|store|stores)\b/.test(q)) return "shops";

  // Money coming in is never answered with spending, and the other way round.
  if (PAY_WORDS.test(q) && !INCOME_MEASURES.has(m) && m !== "interest") return "income asked";
  if (INCOME_MEASURES.has(m) && (cats.length || places.length || reading.account || reading.payment || reading.min != null || reading.max != null || reading.days)) return "cannot";

  const need = KIND_WORDS[m];
  if (need && !need.test(m === "compare" ? q : reading.rest)) return "kind";
  return null;
}

// ---- Counting ---------------------------------------------------------------

const PAY_LABEL = { credit: "paid by credit card", debit: "paid by debit card", cash: "paid in cash" };
const listWords = (xs) => (xs.length <= 1 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const dayWords = (d) => (d === "weekends" || d === "weekdays" ? d : `${d[0].toUpperCase()}${d.slice(1)}s`);

function amountWords(r) {
  if (r.min != null && r.max != null) return `from ${money(r.min)} to ${money(r.max)}`;
  if (r.min != null) return `${r.minInclusive ? "of at least" : "over"} ${money(r.min)}`;
  if (r.max != null) return `${r.maxInclusive ? "of at most" : "under"} ${money(r.max)}`;
  return "";
}

/** The filters of a query, in words: " on Food at Greenleaf Market, paid in cash, on weekends". */
function scopeWords(query, reading, expenses) {
  const places = query.places || [];
  const cats = (query.categories || []).filter((c) => !places.some((p) => placeCategory(p, expenses) === c));
  const parts = [];
  if (cats.length) {
    // Reached through a narrower word ("groceries" for Food): said plainly,
    // because the app records the category, not what each purchase was.
    const narrower = cats.filter((c) => !(reading.wholeCats || []).includes(c));
    parts.push(` on ${listWords(cats)}${narrower.length ? ` (everything recorded under ${listWords(narrower)}, not only what you named)` : ""}`);
  }
  if (places.length) parts.push(` at ${listWords(places)}`);
  if (reading.account) parts.push(`, from ${reading.account.label}`);
  if (reading.payment) parts.push(`, ${PAY_LABEL[reading.payment]}`);
  if (reading.days) parts.push(`, on ${dayWords(reading.days)}`);
  const amt = amountWords(reading);
  if (amt) parts.push(`, only purchases ${amt}`);
  return parts.join("");
}

function rowFilter(query, reading) {
  const cats = query.categories || [];
  const places = (query.places || []).map(merchantKey);
  const acct = reading.account;
  return (e) => {
    if (cats.length && !cats.includes(e.category)) return false;
    if (places.length && !places.includes(merchantKey(e.merchant))) return false;
    if (acct && e.account_id !== acct.id) return false;
    if (reading.payment && e.payment_type !== reading.payment) return false;
    if (reading.days) {
      const wd = weekdayOf(e.occurred_at);
      if (reading.days === "weekends" && wd !== 0 && wd !== 6) return false;
      if (reading.days === "weekdays" && (wd === 0 || wd === 6)) return false;
      if (WEEKDAYS.includes(reading.days) && wd !== WEEKDAYS.indexOf(reading.days)) return false;
    }
    if (reading.min != null || reading.max != null) {
      // A refund is not a purchase of any size.
      const a = num(e.amount);
      if (a <= 0) return false;
      if (reading.min != null && (reading.minInclusive ? a < reading.min : a <= reading.min)) return false;
      if (reading.max != null && (reading.maxInclusive ? a > reading.max : a >= reading.max)) return false;
    }
    return true;
  };
}

const inSpan = (span) => (row) => (row.occurred_at || "") >= span.from && (row.occurred_at || "") <= span.to;
const placeOf = (e) => {
  const place = (e.merchant || "").trim();
  const note = (e.description || "").trim();
  return place && note && merchantKey(note) !== merchantKey(place) ? `${place} (${note})` : place || note;
};
const sum = (rows) => r2(rows.reduce((s, e) => s + num(e.amount), 0));
const txWord = (n) => `transaction${n === 1 ? "" : "s"}`;

const MEASURE_WORDS = {
  spent: "Total spent", count: "Number of purchases", average: "Average purchase", biggest: "Your single biggest purchase",
  smallest: "Your single smallest purchase", last: "Your most recent purchase", list: "Your purchases",
  per_month: "Average spending per month", per_day: "Average spending per day",
  top_categories: "Categories with the most spending", top_places: "Places with the most money spent",
  top_months: "Months with the most spending", income: "Money that came in",
  net: "Money in minus money out", savings_rate: "The share of what came in that you kept",
  spending_vs_income: "Money in against money out",
};

/**
 * Count the query. Returns { answer, counted } or { decline: reason }.
 * Totals, counts and averages count refunds exactly as instant answers do
 * (a refund is a negative expense); tests/qa.test.mjs holds the two to the
 * same figures. Questions that already have an instant-answer definition
 * (trend, a typical month, net worth, debts, bills) are answered BY tier 1,
 * so there is one definition of each. `data` carries the same figures the
 * app's pages show: account balances, this month's budgets, the portfolio
 * totals, the interest rows the app recorded, and how far back rows go.
 */
export function runQuery(question, query, reading, data) {
  const { expenses = [], income = [], subscriptions = [], history = null, today = new Date() } = data;
  const m = query.measure;
  const scope = scopeWords(query, reading, expenses);
  const spans = reading.spans;
  const filtered = (query.categories || []).length || (query.places || []).length || reading.account || reading.payment || reading.days || reading.min != null || reading.max != null;
  const t0 = localDateISO(today);
  const windowSpan = history && history.from ? { from: history.from, to: t0, label: `the last ${history.months} months` } : null;
  const earliest = spans.map((s) => s.from).sort()[0];
  if (m !== "bills_due" && history && history.from && earliest && earliest < history.from) return { decline: "history" };
  const span = spans[0] || windowSpan;
  const when = span ? ` in ${span.label}` : "";
  const keep = rowFilter(query, reading);
  const rowsIn = (s) => expenses.filter((e) => (!s || inSpan(s)(e)) && keep(e));
  const delegate = (canon, counted) => {
    const a = answerQuestion(canon, data);
    return a ? { answer: a.answer, counted } : { decline: "none" };
  };
  const oneSpan = spans.length <= 1;
  const otherFilters = reading.account || reading.payment || reading.days || reading.min != null || reading.max != null;

  switch (m) {
    case "spent": case "count": case "average": case "biggest": case "smallest": case "last": case "list": {
      if (!oneSpan) return { decline: "cannot" };
      // A bare "how much have I spent" names nothing to scope by: all time?
      // this month? Declined, as instant answers decline it.
      if (m === "spent" && !spans.length && !filtered) return { decline: "cannot" };
      const rows = rowsIn(span);
      const counted = `${MEASURE_WORDS[m]}${scope}${when}.`;
      if (!rows.length) return { answer: `You have nothing recorded${scope}${when}.`, counted };
      if (m === "spent") return { answer: `You spent ${money(sum(rows))}${scope}${when}, across ${rows.length} ${txWord(rows.length)}.`, counted };
      if (m === "count") return { answer: `${rows.length} ${txWord(rows.length)}${scope}${when}.`, counted };
      if (m === "average") return { answer: `Your average transaction${scope}${when} was ${money(r2(sum(rows) / rows.length))}, across ${rows.length} of them.`, counted };
      if (m === "biggest" || m === "smallest") {
        const row = [...rows].sort((a, b) => (m === "biggest" ? num(b.amount) - num(a.amount) : num(a.amount) - num(b.amount)))[0];
        return { answer: `Your ${m === "biggest" ? "biggest single" : "smallest"} expense${scope}${when} was ${money(num(row.amount))} at ${placeOf(row)} on ${row.occurred_at}.`, counted };
      }
      const newest = [...rows].sort((a, b) => (b.occurred_at || "").localeCompare(a.occurred_at || ""));
      if (m === "last") return { answer: `Your most recent purchase${scope}${when} was ${money(num(newest[0].amount))} at ${placeOf(newest[0])} on ${newest[0].occurred_at}.`, counted };
      const shown = newest.slice(0, 10);
      return { answer: `${rows.length} ${txWord(rows.length)}${scope}${when}${rows.length > 10 ? ", the latest 10" : ""}: ${shown.map((e) => `${e.occurred_at} ${placeOf(e)} ${money(num(e.amount))}`).join("; ")}.`, counted };
    }
    case "per_month": {
      if (!spans.length && !filtered) return delegate("what do I usually spend in a month", "What you spend in a typical month.");
      if (!oneSpan) return { decline: "cannot" };
      // Complete calendar months only: a part month would pull the average down.
      let s = span;
      if (s.partial || s.to === t0) {
        const [y, mo] = parseIso(t0);
        const lastFull = new Date(y, mo - 2, 1);
        s = { ...s, to: isoOf(lastFull.getFullYear(), lastFull.getMonth(), daysIn(lastFull.getFullYear(), lastFull.getMonth())) };
      }
      const months = [];
      for (let d = new Date(+s.from.slice(0, 4), +s.from.slice(5, 7) - 1, 1); localDateISO(d) <= s.to; d.setMonth(d.getMonth() + 1)) months.push(localMonthKey(d));
      const [ty, tm] = parseIso(s.to);
      if (s.from.slice(8) !== "01" || Number(s.to.slice(8)) !== daysIn(ty, tm - 1) || months.length < 2) return { decline: "cannot" };
      const rows = rowsIn(s);
      const over = `the ${months.length} complete months from ${monthName(months[0])} to ${monthName(months.at(-1))}`;
      return { answer: `You spent an average of ${money(r2(sum(rows) / months.length))} a month${scope} over ${over}, ${money(sum(rows))} in total.`,
        counted: `${MEASURE_WORDS[m]}${scope}, over ${over}.` };
    }
    case "per_day": {
      if (!oneSpan) return { decline: "cannot" };
      const s = spans[0] || { from: addDays(t0, -29), to: t0 };
      const [y1, m1, d1] = parseIso(s.from); const [y2, m2, d2] = parseIso(s.to);
      const n = Math.round((new Date(y2, m2 - 1, d2) - new Date(y1, m1 - 1, d1)) / 86400000) + 1;
      if (n < 2) return { decline: "cannot" };
      const rows = rowsIn(s);
      const over = `the ${n} days from ${dayLabel(s.from)} to ${dayLabel(s.to)}`;
      return { answer: `You spent an average of ${money(r2(sum(rows) / n))} a day${scope} over ${over}, ${money(sum(rows))} in total.`,
        counted: `${MEASURE_WORDS[m]}${scope}, over ${over}.` };
    }
    case "share": {
      if (!filtered || !oneSpan) return { decline: "cannot" };
      const part = sum(rowsIn(span));
      const all = sum(expenses.filter((e) => !span || inSpan(span)(e)));
      const counted = `Spending${scope}${when}, as a share of all your spending then.`;
      if (all <= 0) return { answer: `You have nothing recorded${when}.`, counted };
      // One decimal under 10%, so half a percent is not said as 1%.
      const pct = (part / all) * 100;
      const shown = Math.abs(pct) < 10 ? (Math.round(pct * 10) / 10).toFixed(1) : String(Math.round(pct));
      return { answer: `${money(part)}${scope}${when} was ${shown}% of everything you spent then (${money(all)}).`, counted };
    }
    case "top_categories": case "top_places": case "top_months": {
      if (!oneSpan) return { decline: "cannot" };
      if (m === "top_categories" && (query.categories || []).length) return { decline: "cannot" };
      if (m === "top_places" && (query.places || []).length) return { decline: "cannot" };
      const rows = rowsIn(span);
      const counted = `${MEASURE_WORDS[m]}${scope}${when}.`;
      if (!rows.length) return { answer: `You have nothing recorded${scope}${when}.`, counted };
      const groups = new Map();
      for (const e of rows) {
        const name = m === "top_categories" ? e.category || "Uncategorized" : m === "top_places" ? (e.merchant || "").trim() || "(no place recorded)" : e.occurred_at.slice(0, 7);
        const key = m === "top_places" ? merchantKey(name) : name;
        const g = groups.get(key) || { name, total: 0, n: 0 };
        g.total = r2(g.total + num(e.amount)); g.n += 1;
        groups.set(key, g);
      }
      const top = [...groups.values()].sort((a, b) => b.total - a.total).slice(0, 3);
      const nameOf = (g) => (m === "top_months" ? monthName(g.name) + (g.name === localMonthKey(today) ? " so far" : "") : g.name);
      const lead = m === "top_places" ? "Most at" : m === "top_months" ? "Highest was" : "Most on";
      return { answer: `${lead} ${top.map((g) => `${nameOf(g)} (${money(g.total)}${m === "top_places" ? `, ${g.n} ${g.n === 1 ? "purchase" : "purchases"}` : ""})`).join(", then ")}${scope}${when}.`, counted };
    }
    case "compare": {
      const cats = query.categories || []; const places = query.places || [];
      if (spans.length === 2 && cats.length <= 1 && places.length <= 1) {
        const [a, b] = spans;
        const ta = sum(rowsIn(a)); const tb = sum(rowsIn(b));
        return { answer: `You spent ${money(ta)}${scope} in ${a.label} against ${money(tb)} in ${b.label}, so ${ta === tb ? "the same" : `${money(r2(Math.abs(ta - tb)))} more in ${ta > tb ? a.label : b.label}`}.`,
          counted: `Spending${scope} in ${a.label} and in ${b.label}, side by side.` };
      }
      const pair = cats.length === 2 && !places.length ? cats.map((c) => ({ f: (e) => e.category === c, word: `on ${c}` }))
        : places.length === 2 && !cats.length ? places.map((p) => ({ f: (e) => merchantKey(e.merchant) === merchantKey(p), word: `at ${p}` })) : null;
      if (!pair || !oneSpan || otherFilters) return { decline: "cannot" };
      const base = expenses.filter((e) => !span || inSpan(span)(e));
      const [x, y] = pair.map((p) => ({ ...p, total: sum(base.filter(p.f)) }));
      return { answer: `You spent ${money(x.total)} ${x.word} against ${money(y.total)} ${y.word}${when}, so ${x.total === y.total ? "the same" : `${money(r2(Math.abs(x.total - y.total)))} more ${x.total > y.total ? x.word : y.word}`}.`,
        counted: `Spending ${x.word} and ${y.word}${when}, side by side.` };
    }
    case "trend": {
      if (spans.length || (query.places || []).length || (query.categories || []).length > 1 || otherFilters) return { decline: "cannot" };
      const c = (query.categories || [])[0];
      return delegate(`is my${c ? ` ${c}` : ""} spending going up`, `Whether ${c ? `${c} spending` : "your spending"} is rising, comparing the last three complete months with the three before.`);
    }
    case "income": case "net": case "savings_rate": case "spending_vs_income": {
      if (!oneSpan) return { decline: "cannot" };
      const inc = r2(income.filter((r) => !span || inSpan(span)(r)).reduce((s, r) => s + num(r.amount), 0));
      const out = sum(expenses.filter((e) => !span || inSpan(span)(e)));
      const counted = `${MEASURE_WORDS[m]}${when}.`;
      if (m === "income") return { answer: inc ? `You had ${money(inc)} come in${when}.` : `You have nothing recorded as coming in${when}.`, counted };
      if (m === "net") {
        const d = r2(inc - out);
        return { answer: `${span ? `In ${span.label}, ` : ""}${money(inc)} came in and ${money(out)} went out, so you were ${d >= 0 ? "ahead" : "behind"} by ${money(Math.abs(d))}.`, counted };
      }
      if (inc <= 0) return { decline: "no income" };
      if (m === "savings_rate") return { answer: `Of the ${money(inc)} that came in${when}, you spent ${money(out)} and kept ${Math.round(((inc - out) / inc) * 100)}%.`, counted };
      return { answer: `${money(inc)} came in${when} and ${money(out)} went out, so you are spending ${out > inc ? "more" : "less"} than you earn.`, counted };
    }
    case "net_worth": case "owed": {
      if (spans.some((s) => s.from !== t0) || filtered) return { decline: "cannot" };
      return delegate(m === "net_worth" ? "what is my net worth" : "how much do I owe", m === "net_worth" ? "Your net worth now." : "Everything you owe now.");
    }
    case "subscriptions_total": case "biggest_bill": {
      if (spans.length || filtered) return { decline: "cannot" };
      return delegate(m === "subscriptions_total" ? "what do my subscriptions cost" : "what is my biggest bill",
        m === "subscriptions_total" ? "What your active subscriptions cost." : "Your most expensive bill or subscription.");
    }
    case "bill_cost": {
      const places = query.places || [];
      if (spans.length || places.length !== 1 || (query.categories || []).length > 1 || otherFilters) return { decline: "cannot" };
      return delegate(`how much does ${places[0]} cost`, `What ${places[0]} costs.`);
    }
    case "account_balance": {
      if (spans.some((s) => s.from !== t0) || !reading.account || (query.categories || []).length || (query.places || []).length || reading.payment || reading.days || reading.min != null || reading.max != null) return { decline: "cannot" };
      const a = (data.accounts || []).find((x) => x.id === reading.account.id);
      if (!a) return { decline: "cannot" };
      return { answer: a.side === "owed" ? `You owe ${money(a.balance)} on ${a.label}.` : `Your ${a.label} balance is ${money(a.balance)}.`,
        counted: `The balance of ${a.label} now, as its account shows it.` };
    }
    case "budget": {
      const thisMonth = spans.length === 0 || (spans.length === 1 && spans[0].from === `${localMonthKey(today)}-01` && spans[0].to === t0);
      const cats = query.categories || [];
      if (!thisMonth || cats.length > 1 || (query.places || []).length || otherFilters) return { decline: "cannot" };
      const rows = data.budgets || [];
      const month = monthName(localMonthKey(today));
      const line = (b) => `${b.category}: ${money(b.spent)} of ${money(b.limit)}, ${b.over ? `over by ${money(r2(b.spent - b.limit))}` : `${money(r2(b.limit - b.spent))} left`}`;
      if (cats.length) {
        const b = rows.find((x) => x.category === cats[0]);
        return { answer: b ? `${line(b)} in ${month} so far.` : `You have no budget set for ${cats[0]}.`, counted: `Your ${cats[0]} budget in ${month} so far.` };
      }
      if (!rows.length) return { answer: "You have no budgets set.", counted: `Your budgets in ${month} so far.` };
      const over = rows.filter((b) => b.over); const under = rows.filter((b) => !b.over);
      return { answer: `${over.length ? `Over budget: ${over.map(line).join("; ")}.` : "Nothing is over budget."}${under.length ? ` ${under.map(line).join("; ")}.` : ""}`,
        counted: `Your budgets in ${month} so far.` };
    }
    case "bills_due": {
      if (filtered || spans.length > 1) return { decline: "cannot" };
      const w = spans[0] || { from: t0, to: addDays(t0, 29), label: `the next 30 days (${dayMonth(t0)} to ${dayMonth(addDays(t0, 29))})` };
      const due = []; let undated = 0; let stuck = 0;
      for (const s of subscriptions.filter((x) => x.is_active)) {
        if (!s.next_renewal) { undated += 1; continue; }
        // A bill whose date was never moved on (one with no account) is
        // stepped forward, the way Safe to spend steps it.
        let d = s.next_renewal; let guard = 0;
        while (d < w.from && guard++ < 400) { const n = advanceRenewal(d, s.billing_cycle); if (n === d) break; d = n; }
        if (d < w.from) { stuck += 1; continue; }
        guard = 0;
        while (d >= w.from && d <= w.to && guard++ < 60) { due.push({ name: s.name, amount: num(s.amount), date: d }); const n = advanceRenewal(d, s.billing_cycle); if (n === d) break; d = n; }
      }
      due.sort((a, b) => a.date.localeCompare(b.date));
      const note = (undated ? ` ${undated} bill${undated === 1 ? " has" : "s have"} no date set, so ${undated === 1 ? "is" : "are"} not listed.` : "")
        + (stuck ? ` ${stuck} bill${stuck === 1 ? " is" : "s are"} past ${stuck === 1 ? "its" : "their"} date on a schedule with no set gap, so ${stuck === 1 ? "is" : "are"} not listed.` : "");
      const counted = `Bills due ${/^(?:today|tomorrow)/.test(w.label) ? "" : "in "}${w.label}.`;
      if (!due.length) return { answer: `No bills are due ${/^(?:today|tomorrow)/.test(w.label) ? "" : "in "}${w.label}.${note}`, counted };
      return { answer: `Due ${/^(?:today|tomorrow)/.test(w.label) ? "" : "in "}${w.label}: ${due.map((b) => `${b.name} ${money(b.amount)} on ${dayMonth(b.date)}`).join("; ")}. ${money(r2(due.reduce((s, b) => s + b.amount, 0)))} in total.${note}`, counted };
    }
    case "interest": {
      if ((query.categories || []).length || (query.places || []).length || reading.payment || reading.days || reading.min != null || reading.max != null || !oneSpan) return { decline: "cannot" };
      const from = data.activityFrom;
      const s = spans[0] || (from ? { from, to: t0, label: windowSpan ? windowSpan.label : `the time since ${dayLabel(from)}` } : null);
      if (!s || (from && s.from < from)) return { decline: "history" };
      // Every interest row carries the account it was charged to or paid into.
      const acct = reading.account;
      const rows = (data.activity || []).filter(inSpan(s)).filter((r) => !acct || r.account_id === acct.id);
      const on = acct ? ` on ${acct.label}` : "";
      // Only the app's own interest jobs write these, and they say so in the
      // description, so nothing typed in is counted as interest.
      const charged = rows.filter((r) => r.kind === "owed_adjust" && String(r.description || "").startsWith("Interest on "));
      const earned = rows.filter((r) => r.kind === "income" && String(r.description || "").startsWith("Interest from "));
      const parts = [];
      if (charged.length) parts.push(`The app added ${money(sum(charged))} of estimated interest to what you owe${on} in ${s.label}, over ${charged.length} ${charged.length === 1 ? "charge" : "charges"}.`);
      if (earned.length) parts.push(`It recorded ${money(sum(earned))} of interest earned${on || " on savings"} in ${s.label}.`);
      return { answer: parts.length ? parts.join(" ") : `No interest was recorded${on} in ${s.label}.`, counted: `Interest the app recorded${on || " on what you owe and on savings"} in ${s.label}.` };
    }
    case "portfolio": {
      if (spans.some((s) => s.from !== t0) || filtered) return { decline: "cannot" };
      const p = data.portfolio;
      const counted = "Your investments now, as the Investments page shows them.";
      if (!p || !p.count) return { answer: "You have no investments recorded.", counted };
      const signed = (v) => `${v >= 0 ? "up" : "down"} ${money(Math.abs(v))}`;
      const parts = [`Your investments are worth ${money(p.totalValue)}.`];
      if (p.todayChange != null) parts.push(`Today they are ${signed(p.todayChange)}${p.todayChangePct != null ? ` (${Math.abs(p.todayChangePct).toFixed(2)}%)` : ""}.`);
      if (p.totalGainLoss != null) parts.push(`Overall they are ${signed(p.totalGainLoss)} on the ${money(p.totalCostBasis)} they cost.`);
      return { answer: parts.join(" "), counted };
    }
    default:
      return { decline: "cannot" };
  }
}

// ---- Asking the model ---------------------------------------------------------

/** The reply format, as a JSON schema the model's output is held to. */
export function querySchema({ categories, names, accounts, periods }) {
  return {
    type: "object",
    properties: {
      measure: { enum: Object.keys(MEASURES) },
      categories: { type: "array", items: { enum: categories }, maxItems: 3 },
      places: names.length ? { type: "array", items: { enum: names }, maxItems: 3 } : { type: "array", maxItems: 0 },
      other_places: { type: "string", maxLength: 60 },
      account: { enum: ["none", ...accounts] },
      payment: { enum: ["any", "credit", "debit", "cash"] },
      min_amount: { anyOf: [{ type: "number" }, { type: "null" }] },
      max_amount: { anyOf: [{ type: "number" }, { type: "null" }] },
      days: { enum: DAYS },
      period: { enum: periods.all },
      period2: { enum: periods.all.filter((p) => p !== "unsupported") },
      left_out: { enum: LEFT_OUT },
    },
    // What it measures, the categories, places, account and spans are
    // required: with them optional the model left out places and accounts
    // the question named. How it was paid, purchase size and days of the
    // week are optional: the app reads those words itself and counts by its
    // own reading, so a field left out is no opinion, while a value given
    // must agree. Every field written costs time (the reply is about 18
    // tokens a second), which is also why the reply is asked for on one line.
    required: ["measure", "categories", "places", "other_places", "account", "period", "period2", "left_out"],
  };
}

/**
 * The part of the prompt that is the same for every question that day. Sent on
 * its own ahead of time so the model has already read it, so it must never
 * hold anything of the user's: their categories, places and accounts come
 * after it and go only with a question they asked.
 */
export function queryPromptOpening(today) {
  return `Turn a question about someone's own money into a query. Today is ${localDateISO(today)}, a ${WEEKDAYS[today.getDay()]}.

measure, one of:
${Object.entries(MEASURES).map(([k, v]) => `- ${k}: ${v}`).join("\n")}

`;
}

export function queryPrompt(question, { categories, names, accounts, today }) {
  const lastMonth = new Date(today.getFullYear(), today.getMonth() - 1, 1);
  return `${queryPromptOpening(today)}Their categories: ${categories.join(", ")}.
Places and bills they have paid: ${names.join(", ") || "(none yet)"}.
Their accounts: ${accounts.join(", ") || "(none)"}.

Fields, leaving out any that do not apply:
- categories: categories the question limits to; everyday words count (groceries or coffee are Food, fuel is Transport, rent is Housing). [] if none.
- places: places or bills from the list that the question names, even partly ("Greenleaf" is "Greenleaf Market"). A kind of spending is a category, not a place. Only what the question itself names: for bills_due, do not list the bills. [] if none.
- other_places: any shop, company or bill the question names that is not in the list, as written; "" if none.
- account: one of their accounts if the question names it, else "none".
- payment: "credit", "debit" or "cash" when the question says how they paid without naming an account, else "any".
- min_amount, max_amount: only a limit on purchase size ("purchases over $100" is min_amount 100), else null.
- days: "weekends", "weekdays", or one day name when only that weekday counts ("on Fridays"), else "any".
- period: "none" if no time is named. A month named without a year is the most recent one, so "${MONTH_CAP[lastMonth.getMonth()]}" is ${localMonthKey(lastMonth)}. Otherwise "today", "yesterday", "this_week", "last_week", "this_month", "last_month", "this_year", "last_year"; a month "YYYY-MM"; a year "YYYY"; "last_N_months" (the current month counts, so "since September" in December is "last_4_months"); "last_N_days"; a quarter "YYYY-Q1"; a season "YYYY-summer" (winter "YYYY-winter" runs December YYYY to February); "dates" for exact calendar days ("on December 1st", "October 5 to 20"); "unsupported" for anything else.
- period2: only for compare between two spans of time, the second span; else "none".
- left_out: what the query could not include from the question, else "nothing".
Use cannot_count or open_question when unsure. Never guess.
Reply with compact JSON on one line.

Question: ${question}`;
}

/** Why a question was not answered, in plain words. */
export function declineMessage(reason) {
  const tryThis = ' Try one category, place or span of time at a time, like "how much did I spend on food last month".';
  if (reason === "date") return "The dates in that question could not be read for certain, so no figure is shown." + tryThis;
  if (reason === "not kept") return "The app does not keep a credit score. It only knows what you have entered: your accounts, debts, bills, income and spending.";
  if (reason === "history") return "That reaches back further than the records the app has here, so no figure is shown.";
  if (reason === "category") return "The categories in that question could not be matched for certain, so no figure is shown." + tryThis;
  if (reason === "narrower") return "The app records spending by category, and that asks about something narrower than a category, so it cannot pick out the right purchase. Ask about the whole category, or about one place.";
  if (reason === "place" || reason === "unknown place") return "That names a place the app could not match to your records exactly, so no figure is shown.";
  if (reason === "account" || reason === "payment") return "The account or way of paying in that question could not be matched for certain, so no figure is shown.";
  if (reason === "amount") return "The amount in that question could not be read as a limit on purchase size, so no figure is shown.";
  if (reason === "shops") return 'The app does not know which of your places are shops, so it cannot rank them that way. Try "where do I spend the most money".';
  if (reason === "income asked") return "That asks about money coming in in a way the app cannot count exactly, so no figure is shown.";
  if (reason === "no income") return "There is no money recorded as coming in for that span, so there is nothing to compare against.";
  if (reason === "figure") return "That asks for a figure the app cannot count exactly from your records, so no figure is shown." + tryThis;
  if (reason && reason.startsWith("word:")) {
    return `That depends on "${reason.slice(5)}", which the app cannot count exactly, so no figure is shown. It counts by category, place, account, way of paying, purchase size, day of the week and span of time.`;
  }
  return "That can't be counted exactly from your records, so no figure is shown." + tryThis;
}
