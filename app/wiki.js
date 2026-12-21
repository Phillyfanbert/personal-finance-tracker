// ============================================================================
// The per-user wiki, and the answer path built to a hard accuracy rule:
// EVERY NUMBER SHOWN TO THE USER IS COMPUTED HERE, never by a model.
//
// That rule came from a measurement (2026-09-03). Asked the same question two
// ways over the same data, the model handed 150 raw transactions answered
// "$807.11" when the true total was $3,362.37 - a confident, specific,
// four-times-wrong figure from a normal completion, not a truncation. Handed
// the total already computed, it answered $3,362.37 exactly, in 4.1s instead
// of 62.1s. Correctness and speed both come from doing the arithmetic here.
//
// Three exported concerns, in the order the Q&A uses them:
//
//   answerQuestion()    tier 1 - recognises a question shape and answers it
//                       outright, with no model involved at all. Exact and
//                       instant, and returns null rather than guessing.
//   collectAllowedFigures() / verifyAnswerFigures()
//                       tier 2 - the model may only PHRASE facts it was
//                       handed, so every dollar amount and percentage in its
//                       prose must trace back to a computed figure. One that
//                       does not cannot have come from this user's data, so
//                       the answer is rejected rather than shown.
//   deriveWikiFacts()   the durable knowledge itself: things only visible
//                       across months, which a single snapshot cannot
//                       re-derive.
//
// Pure by contract, like every other logic module here - no DOM, no
// sb.from(), no fetch. app.js owns all of that.
// ============================================================================
import { localMonthKey, localDateISO } from "./dates.js";
import { monthLabel } from "./charts.js";
// Reused rather than reimplemented. An earlier version of this file had its
// own recurring-merchant detector, which was both a duplicate and a worse
// one: this groups on merchant AND exact amount, matches the real gaps
// between charges against known billing intervals, checks the run is still
// current, and excludes anything already declared as a subscription.
import { detectRecurringExpenses } from "./subscriptions.js";

// Two windows that both happen to be six months and are NOT the same thing.
// Named rather than left as bare 6s so the next person can see at a glance
// whether two of them are the same six or merely look alike - the Reports
// tile and the Q&A already drifted apart once over exactly that, and gave
// two different answers to one question.

// How far back to look before saying something is going up or down. Six
// months splits into two three-month halves, which is the shortest span
// where "the last stretch against the one before" means anything.
export const TREND_WINDOW_MONTHS = 6;

// How much history the model is shown. A different question from the one
// above: this is about how much can usefully fit in a prompt, not about how
// long a trend needs to be visible. **app.js's RAG boundary must use this
// same constant** - the vector search deliberately looks only at
// transactions OLDER than this window, so if the two ever diverge the Q&A
// either double-counts a month or misses one entirely.
export const CONTEXT_WINDOW_MONTHS = 6;

// The cap on transactions sent with that context. Same class of unnamed
// number as the windows above.
const CONTEXT_MAX_TRANSACTIONS = 150;

const r2 = (n) => Math.round(n * 100) / 100;
// The one money format for every sentence this module writes: "$315,693.56",
// and "-$40.00" for a negative. These were written "$" + toFixed(2), which
// printed a net worth as "$315693.56" beside a card showing "$315,693.56",
// and a negative as "$-40.00". en-US on purpose rather than the browser's
// locale: the app is US dollars only, and the same strings are handed to the
// model as context, where a locale's "1.234,56" would read as a different
// number.
const money = (n) => {
  const v = Number(n || 0);
  return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
// One place a merchant's name is compared. "Chipotle" and "chipotle" are the
// same place: typed entries, imports and the model's own parse do not agree
// on capitals, and treating them as two merchants made "how much have I spent
// at Chipotle" ambiguous, so it was not answered at all.
const merchantKey = (name) => String(name || "").trim().toLowerCase();
const paidAt = (e, merchant) => merchantKey(e.merchant) === merchantKey(merchant);
const num = (v) => Number(v || 0);
const monthOf = (row) => (row.occurred_at || "").slice(0, 7);

const MONTH_NAMES = [
  "january", "february", "march", "april", "may", "june",
  "july", "august", "september", "october", "november", "december",
];

/**
 * "2026-08" -> "August 2026". Delegates to charts.js rather than keeping a
 * second implementation: the two used to disagree ("Aug 2026" on the Reports
 * cards against "August 2026" in an answer), which is one month spelled two
 * ways on a single page.
 */
export function monthName(ym) {
  const str = String(ym || "");
  return /^\d{4}-\d{2}$/.test(str) ? monthLabel(str) : str;
}

/** Step a "YYYY-MM" key back n months. */
export function shiftMonth(ym, n) {
  const [y, m] = String(ym).split("-").map(Number);
  const d = new Date(y, m - 1 - n, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

function median(values) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : r2((s[mid - 1] + s[mid]) / 2);
}

/** Totals per month key, only for months that actually contain spending. */
function totalsByMonth(expenses) {
  const map = new Map();
  for (const e of expenses) {
    const ym = monthOf(e);
    if (!ym) continue;
    map.set(ym, r2((map.get(ym) || 0) + num(e.amount)));
  }
  return map;
}

function totalFor(expenses, predicate) {
  return r2(expenses.filter(predicate).reduce((sum, e) => sum + num(e.amount), 0));
}

function categoriesIn(expenses) {
  return [...new Set(expenses.map((e) => e.category).filter(Boolean))];
}

// ---- Fact derivation --------------------------------------------------------
// Every fact carries `figures`: the named numbers behind its sentence. They
// are what the page displays, what a recompute refreshes, and the allow-list
// the model is checked against - so a fact with no figures is not a fact.

/**
 * Derive the durable, cross-time facts for one user.
 * @returns {{key:string,title:string,body:string,figures:object,as_of:string}[]}
 */
export function deriveWikiFacts({ expenses = [], subscriptions = [], profile = null, today = new Date(), windowMonths = TREND_WINDOW_MONTHS } = {}) {
  const facts = [];
  const asOf = localMonthKey(today);
  const thisMonth = asOf;
  const oldest = shiftMonth(thisMonth, windowMonths - 1);
  const inWindow = expenses.filter((e) => monthOf(e) >= oldest && monthOf(e) <= thisMonth);
  const monthTotals = totalsByMonth(inWindow);

  // No "typical month" fact. renderReports()'s own stat tile already computes
  // that figure, over the same 6-month window and with the same
  // divide-by-months-that-contain-something rule, so a fact would have been
  // the identical number in a second place. answerTypicalMonth() below
  // answers the question directly instead, which needs no stored fact.

  // Per-category average and direction. Only for categories with real spend.
  for (const cat of categoriesIn(inWindow)) {
    const rows = inWindow.filter((e) => e.category === cat);
    const catMonths = totalsByMonth(rows);
    const total = r2([...catMonths.values()].reduce((a, b) => a + b, 0));
    if (total <= 0) continue;
    const average = r2(total / catMonths.size);

    // A category fact is only worth stating when it can say something the
    // Reports bar chart cannot, which means a comparison ACROSS time. With a
    // single month there is no comparison to make and the "fact" is just the
    // chart bar restated in a sentence - the redundancy this whole card is
    // supposed to avoid. Both halves must contain spending: comparing
    // against an empty earlier half would report a change in LOGGING as if
    // it were a change in spending.
    const mid = shiftMonth(thisMonth, Math.floor(windowMonths / 2) - 1);
    const recent = totalFor(rows, (e) => monthOf(e) >= mid);
    const earlier = totalFor(rows, (e) => monthOf(e) < mid);
    if (!(recent > 0 && earlier > 0)) continue;

    const changePct = r2(((recent - earlier) / earlier) * 100);
    const figures = { total, average, months_counted: catMonths.size, recent_half: recent, earlier_half: earlier, change_pct: changePct };
    const body = changePct === 0
      ? `${cat} runs about ${money(average)} a month, level with where it was earlier in the year.`
      : `${cat} runs about ${money(average)} a month, ${changePct > 0 ? "up" : "down"} ${Math.abs(changePct).toFixed(0)}% on the first half of the last ${windowMonths} months.`;
    facts.push({ key: `category:${cat}`, title: cat, body, figures, as_of: asOf });
  }

  // A month well clear of the median, plus the user's own explanation if one
  // exists. The note is the only part of this file that is not derived, and
  // it is also the only part that can say WHY.
  const totalsList = [...monthTotals.values()];
  const med = median(totalsList);
  if (med != null && totalsList.length >= 3) {
    for (const [ym, total] of monthTotals) {
      if (total <= med * 1.5 || total - med < 1) continue;
      const abovePct = r2(((total - med) / med) * 100);
      const notes = inWindow
        .filter((e) => monthOf(e) === ym && (e.note || "").trim())
        .map((e) => e.note.trim());
      let body = `${monthName(ym)} came to ${money(total)}, ${abovePct.toFixed(0)}% above your median month of ${money(med)}.`;
      if (notes.length) body += ` You explained it: ${notes.join("; ")}.`;
      facts.push({
        key: `month_outlier:${ym}`,
        title: `${monthName(ym)} stands out`,
        body,
        figures: { total, median: med, above_pct: abovePct },
        as_of: asOf,
      });
    }
  }

  // No "is regular" fact. subscriptions.js's detectRecurringExpenses()
  // already detects recurring merchants, has its own card on the Log page,
  // and does it far more rigorously - grouping on merchant AND exact amount,
  // matching the real gap between charges against known intervals, and
  // checking the run is still current. This module only looks for a price
  // MOVE, which that detector does not report and no chart shows.
  const byMerchant = new Map();
  const spelling = new Map(); // merchantKey -> the first spelling seen
  for (const e of inWindow) {
    const typed = (e.merchant || "").trim();
    if (!typed) continue;
    if (!spelling.has(merchantKey(typed))) spelling.set(merchantKey(typed), typed);
    const name = spelling.get(merchantKey(typed));
    if (!byMerchant.has(name)) byMerchant.set(name, []);
    byMerchant.get(name).push(e);
  }
  for (const [name, rows] of byMerchant) {
    const months = new Set(rows.map(monthOf));
    if (months.size < 3) continue;

    // A merchant whose amount genuinely moved, which is only visible across
    // time and is exactly what a single snapshot cannot tell you.
    const sorted = [...rows].sort((a, b) => (a.occurred_at || "").localeCompare(b.occurred_at || ""));
    const first = num(sorted[0].amount);
    const last = num(sorted[sorted.length - 1].amount);
    if (first > 0 && Math.abs(last - first) / first >= 0.1) {
      const changePct = r2(((last - first) / first) * 100);
      facts.push({
        key: `price_change:${name}`,
        title: `${name} changed price`,
        body: `${name} went from ${money(first)} to ${money(last)}, ${changePct > 0 ? "up" : "down"} ${Math.abs(changePct).toFixed(0)}%.`,
        figures: { from: first, to: last, change_pct: changePct },
        as_of: asOf,
      });
    }
  }

  // No subscriptions fact. The figure is already on the Subscriptions page,
  // in the monthly report's own tile, and answerable directly by tier 1 - a
  // fourth copy on this card would be the same number in four places and
  // nothing learned. buildVerifiedContext() still passes the total to the
  // model as a computed aggregate, so nothing downstream loses it.

  // No profile fact. It only restated the Profile page in another place,
  // carried no figures, and so answered no question and verified nothing.

  return facts;
}

// ---- Tier 1: answers computed outright, with no model ----------------------

/** Resolve a month reference in a question to a "YYYY-MM" key, or null. */
export function resolveMonth(question, today = new Date()) {
  const q = question.toLowerCase();
  const thisMonth = localMonthKey(today);
  if (/\blast month\b/.test(q)) return shiftMonth(thisMonth, 1);
  if (/\b(this|current) month\b/.test(q)) return thisMonth;
  for (let i = 0; i < MONTH_NAMES.length; i++) {
    if (!new RegExp(`(?<![a-z])${MONTH_NAMES[i]}(?![a-z])`).test(q)) continue;
    const yearMatch = q.match(/\b(20\d{2})\b/);
    const year = yearMatch ? Number(yearMatch[1]) : Number(thisMonth.slice(0, 4));
    const key = `${year}-${String(i + 1).padStart(2, "0")}`;
    // A bare month name with no year means the most recent one that has
    // already happened, not a month in the future.
    return key > thisMonth && !yearMatch ? `${year - 1}-${String(i + 1).padStart(2, "0")}` : key;
  }
  return null;
}

// Nobody asks "how much did I spend on Food". They ask about groceries,
// eating out, petrol, rent. Without these a perfectly ordinary question fell
// through to the slow model path purely over vocabulary.
const CATEGORY_SYNONYMS = {
  Food: ["groceries", "grocery", "eating out", "eat out", "restaurants", "restaurant", "takeaway", "takeout", "dining", "dining out", "coffee", "lunch", "lunches", "dinner", "dinners", "breakfast", "meals", "food"],
  // No bare "car" or "gas": both are ordinary English long before they are
  // spending categories, and "how do I fix my car engine" was reaching the
  // model because of it. A synonym has to be a word people use ABOUT money.
  Transport: ["transport", "transportation", "petrol", "fuel", "commute", "commuting", "train fare", "bus fare", "taxi", "taxis", "rideshare", "parking"],
  Subscriptions: ["subscriptions", "subscription", "streaming", "memberships", "membership"],
  Shopping: ["shopping", "clothes", "clothing", "amazon", "online shopping", "retail"],
  Utilities: ["utilities", "utility", "electric", "electricity", "water bill", "internet", "broadband", "phone bill", "heating"],
  Housing: ["housing", "rent", "mortgage", "landlord", "housing costs"],
  Health: ["health", "healthcare", "medical", "doctor", "dentist", "pharmacy", "prescriptions", "gym"],
  Entertainment: ["entertainment", "fun", "going out", "movies", "cinema", "concerts", "games", "hobbies"],
  Other: ["other", "miscellaneous", "misc"],
};

/**
 * Find which of the user's own categories a question names, by the category's
 * own name or by an everyday word for it. Exactly one or nothing: a question
 * naming two categories is a comparison this does not do, and picking one of
 * them would answer something nobody asked.
 */
export function resolveCategory(question, expenses) {
  const q = question.toLowerCase();
  const present = categoriesIn(expenses);
  const hits = present.filter((c) => {
    const terms = [c, ...(CATEGORY_SYNONYMS[c] || [])];
    return terms.some((t) => mentionsWholeWord(q, t));
  });
  return hits.length === 1 ? hits[0] : null;
}

/**
 * Every one of the user's categories a question names, by name or by an
 * everyday word for it. resolveCategory() wants exactly one; the reader's
 * checks need all of them, so "food and transport" is seen as two.
 */
export function categoriesNamed(question, expenses) {
  const q = String(question || "").toLowerCase();
  return categoriesIn(expenses).filter((c) => [c, ...(CATEGORY_SYNONYMS[c] || [])].some((t) => mentionsWholeWord(q, t)));
}

// Shared with the question reader (qaReader.js), so an answer it counts is
// worded and grouped exactly as an instant one.
export { money as formatMoney, merchantKey, CATEGORY_SYNONYMS };

/** A merchant the user has actually paid, named in the question. */
export function resolveMerchant(question, expenses) {
  const q = question.toLowerCase();
  // Grouped without regard to capitals, keeping the first spelling seen for
  // the answer to use.
  const names = new Map();
  for (const e of expenses) {
    const name = (e.merchant || "").trim();
    if (name.length > 2 && !names.has(merchantKey(name))) names.set(merchantKey(name), name);
  }
  const hits = [...names.keys()].filter((key) => mentionsWholeWord(q, key));
  return hits.length === 1 ? names.get(hits[0]) : null;
}

/** Every month a question names, in the order named. */
export function resolveMonths(question, today = new Date()) {
  const q = String(question || "").toLowerCase();
  const thisMonth = localMonthKey(today);
  const out = [];
  for (const m of q.matchAll(/(?<![a-z])(january|february|march|april|may|june|july|august|september|october|november|december)(?![a-z])/g)) {
    const idx = MONTH_NAMES.indexOf(m[1]);
    const yearMatch = q.match(/\b(20\d{2})\b/);
    const year = yearMatch ? Number(yearMatch[1]) : Number(thisMonth.slice(0, 4));
    let key = `${year}-${String(idx + 1).padStart(2, "0")}`;
    if (key > thisMonth && !yearMatch) key = `${year - 1}-${String(idx + 1).padStart(2, "0")}`;
    if (!out.includes(key)) out.push(key);
  }
  return out;
}

/**
 * A date range the question asks about: a single month, "last N months",
 * a named year, or nothing. Returned as inclusive YYYY-MM bounds plus the
 * words to describe it back, so every answer states the span it used rather
 * than leaving the reader to assume one.
 */
export function resolveRange(question, today = new Date()) {
  const q = String(question || "").toLowerCase();
  const thisMonth = localMonthKey(today);

  const dayOf = (d) => localDateISO(d);
  const shiftDays = (d, n) => { const x = new Date(d); x.setDate(x.getDate() + n); return x; };
  const monthSpan = (ym) => ({ from: `${ym}-01`, to: `${ym}-31`, label: monthName(ym) });

  if (/\byesterday\b/.test(q)) {
    const d = dayOf(shiftDays(today, -1));
    return { from: d, to: d, label: "yesterday" };
  }
  if (/\btoday\b/.test(q)) {
    const d = dayOf(today);
    return { from: d, to: d, label: "today" };
  }
  if (/\blast week\b/.test(q)) {
    // Days 8 to 14 back, not a calendar week, so the answer names the days.
    const from = shiftDays(today, -14);
    const to = shiftDays(today, -8);
    const said = (d) => `${d.getDate()} ${MONTH_NAMES[d.getMonth()][0].toUpperCase()}${MONTH_NAMES[d.getMonth()].slice(1)}`;
    return { from: dayOf(from), to: dayOf(to), label: `the week from ${said(from)} to ${said(to)}` };
  }
  if (/\b(this week|past week|last 7 days|past 7 days)\b/.test(q)) {
    return { from: dayOf(shiftDays(today, -6)), to: dayOf(today), label: "the last 7 days" };
  }
  const lastNDays = q.match(/\blast (\d+)\s+days?\b/);
  if (lastNDays) {
    const n = Math.min(400, Number(lastNDays[1]));
    if (n >= 1) return { from: dayOf(shiftDays(today, -(n - 1))), to: dayOf(today), label: `the last ${n} days` };
  }

  const lastN = q.match(/\blast (\d+|three|six|twelve)\s+months?\b/);
  if (lastN) {
    const words = { three: 3, six: 6, twelve: 12 };
    const n = Math.min(60, words[lastN[1]] || Number(lastN[1]));
    if (n >= 1) return { from: `${shiftMonth(thisMonth, n - 1)}-01`, to: `${thisMonth}-31`, label: `the last ${n} months` };
  }
  if (/\bthis year\b/.test(q)) {
    const y = thisMonth.slice(0, 4);
    return { from: `${y}-01-01`, to: `${thisMonth}-31`, label: `${y} so far` };
  }
  if (/\blast year\b/.test(q)) {
    const y = String(Number(thisMonth.slice(0, 4)) - 1);
    return { from: `${y}-01-01`, to: `${y}-12-31`, label: y };
  }
  const month = resolveMonth(q, today);
  if (month) return monthSpan(month);
  // A year named outright ("in 2025"). Without this the year was ignored and
  // the question was answered across everything on hand, so "how much did I
  // spend on food in 2025" came back with this year's food as well. Only
  // after a word that makes it a date: "purchases over 2000" is an amount.
  const namedYear = q.match(/\b(?:in|during|for|of)\s+(20\d{2})\b/);
  if (namedYear) {
    const y = namedYear[1];
    return y === thisMonth.slice(0, 4)
      ? { from: `${y}-01-01`, to: `${thisMonth}-31`, label: `${y} so far` }
      : { from: `${y}-01-01`, to: `${y}-12-31`, label: y };
  }
  return null;
}

// ---- Tier 1's gate: every word accounted for ------------------------------
//
// Tier 1 used to answer whenever it recognised SOMETHING in a question, and
// quietly dropped whatever it did not: "what did I pay Oakview this year" was
// answered with everything spent this year, "how many paychecks did I get"
// with a count of purchases, "food and transport combined" with all spending,
// each labelled exact. Measured on 73 made-up questions, 24 got a wrong
// answer that way.
//
// So it now answers only a question it understands COMPLETELY. The question
// is reduced to a skeleton, with the one place, category and date it named
// replaced by @place, @cat and @date, and that skeleton must match one of the
// shapes below word for word. Anything left over (a name it does not know, a
// second category, "since", "weekends", "per month") means no answer here,
// and the question goes to the reader, which states what it counted. And the
// answer it computes must be the shape that matched, so a skeleton can never
// be answered by a different branch.

// The words that mean a WHOLE category. Narrower words ("groceries", "rent",
// "coffee") are not here on purpose: answering them with the whole category
// counted more than was asked.
const WHOLE_CATEGORY_WORDS = {
  Food: ["food"],
  Transport: ["transport", "transportation"],
  Subscriptions: ["subscriptions"],
  Shopping: ["shopping"],
  Utilities: ["utilities"],
  Housing: ["housing"],
  Health: ["health", "healthcare"],
  Entertainment: ["entertainment"],
  Other: ["other"],
};

// The date phrases resolveRange() reads, in its order, each taking the
// preposition in front of it. Kept beside it: a phrase added there and not
// here only means fewer instant answers, never a wrong one.
const DATE_PHRASES = [
  [/\b(?:in |during |over |for )?(?:the )?last (\d+) days?\b/g, "last n days"],
  [/\b(?:in |during |over |for )?(?:the )?last (?:\d+|three|six|twelve) months?\b/g, "last n months"],
  [/\b(?:in |during |over )?(?:the )?(?:this week|past week|last 7 days|past 7 days)\b/g, "last 7 days"],
  [/\b(?:in |during |over )?(?:the )?last week\b/g, "last week"],
  [/\byesterday\b/g, "yesterday"],
  [/\btoday\b/g, "today"],
  [/\b(?:so far )?(?:in |during )?this year(?: so far)?\b/g, "this year"],
  [/\b(?:in |during )?last year\b/g, "last year"],
  [/\b(?:so far )?(?:in |during )?(?:this|current) month(?: so far)?\b/g, "this month"],
  [/\b(?:in |during )?last month\b/g, "last month"],
  [/\b(?:in |during |for |of )?(?:january|february|march|april|may|june|july|august|september|october|november|december)(?: (?:of )?20\d{2})?\b/g, "month"],
  [/\b(?:in|during|for|of) 20\d{2}\b/g, "year"],
];

const MONTH_CAPTURE = "(?:january|february|march|april|may|june|july|august|september|october|november|december)";

/**
 * The question with what it names replaced by placeholders, or null when it
 * names something twice in a way no shape below accepts.
 */
export function questionSkeleton(question, { expenses = [], subscriptions = [] } = {}) {
  let q = ` ${String(question || "").toLowerCase().replace(/[\u2018\u2019`]/g, "'")} `;
  q = q.replace(/\bwhat's\b/g, "what is").replace(/\bwhere's\b/g, "where is")
    .replace(/\bi've\b/g, "i have").replace(/\bi'm\b/g, "i am");
  const found = { places: [], cats: [], dates: [], years: new Set() };
  // Places first, longest first, so a name holding a category word ("Food
  // Lion") or another place's name is taken whole.
  const names = [...new Set([...expenses.map((e) => e.merchant), ...subscriptions.map((x) => x.name)]
    .map((n) => String(n || "").trim()).filter((n) => n.length > 2))]
    .sort((a, b) => b.length - a.length);
  for (const name of names) {
    const re = new RegExp(`(?<![a-z0-9])${name.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "g");
    q = q.replace(re, () => { found.places.push(name); return " @place "; });
  }
  for (const [cat, words] of Object.entries(WHOLE_CATEGORY_WORDS)) {
    for (const w of words) {
      q = q.replace(new RegExp(`(?<![a-z0-9@])${w}(?![a-z0-9])`, "g"), () => { found.cats.push(cat); return " @cat "; });
    }
  }
  for (const [re, kind] of DATE_PHRASES) {
    q = q.replace(re, (m) => {
      found.dates.push(kind);
      const y = m.match(/20\d{2}/);
      if (y) found.years.add(y[0]);
      return " @date ";
    });
  }
  q = q.replace(/[^a-z0-9@ ]+/g, " ").replace(/\s+/g, " ").trim()
    .replace(/^(?:(?:please|hey|hi|ok|okay|so) )*(?:(?:can|could|would) you )?(?:please )?(?:tell me |show me )?/, "")
    .replace(/ please$/, "");
  return { skeleton: q, ...found, years: [...found.years] };
}

const DATE = "(?: @date)?";
const SCOPE = "(?: (?:on|at) (?:@cat|@place))?";
const oneDate = (f) => f.dates.length <= 1;
const TIER_ONE_SHAPES = [
  ["spend_total", `(?:how much|what) (?:did|have) i (?:spend|spent|paid)(?: in total| altogether)?${SCOPE}${DATE}`],
  ["spend_total", `how much (?:on|at) (?:@cat|@place)${DATE}`],
  ["spend_total", `(?:what (?:is|was) )?(?:my )?(?:total )?spending${SCOPE}${DATE}`],
  ["spend_total", `(?:what (?:is|was) )?(?:my )?(?:total )?@cat spending${DATE}`],
  // "came in" loses its "in" when a date follows ("came in this year" reads
  // as "came" plus the date), so it is optional.
  ["income_total", `how much (?:did i (?:earn|make|get paid)|have i (?:earned|made)|income (?:came(?: in)?|did i (?:have|get))|money came(?: in)?|came(?: in)?)${DATE}`],
  ["income_total", `what (?:is|was) my (?:total )?income${DATE}`],
  ["net", `how much (?:did i save|have i saved|did i have left(?: over)?)${DATE}`],
  ["count", `how many (?:transactions|purchases|payments|expenses)(?: did i make| have i made)?${SCOPE}${DATE}`],
  ["count", `how many times did i (?:pay|shop|spend money|go|buy something)(?: at| from| to)? @place${DATE}`],
  ["biggest_expense", `what (?:was|is) my (?:biggest|largest|most expensive|priciest) (?:single )?(?:expense|purchase|transaction|payment)${DATE}`],
  ["smallest_expense", `what (?:was|is) my (?:smallest|cheapest) (?:single )?(?:expense|purchase|transaction|payment)${SCOPE}${DATE}`],
  ["average_purchase", `what (?:was|is) my average (?:transaction|purchase|expense|payment)${SCOPE}${DATE}`],
  ["biggest_category", `what (?:was|is) my (?:biggest|largest|top) (?:spending )?category${DATE}`],
  ["where_money_went", `where (?:did|does|is|has) (?:all )?my money (?:go|going|gone)${DATE}`],
  ["compare_months", `did i spend more(?: on @cat)? @date or @date`, (f) => f.dates.length === 2 && f.dates.every((d) => d === "month") && f.years.length <= 1],
  ["compare_months", `(?:am i spending|have i spent|did i spend) (?:more|less)(?: on @cat)? @date than @date`, (f) => f.dates.join() === "this month,last month"],
  ["compare_months", `(?:am i spending|have i spent) (?:more|less)(?: on @cat)? than @date`, (f) => f.dates.join() === "last month"],
  ["trend", `is my(?: @cat)? spending (?:going up|going down|rising|falling|increasing|decreasing)`],
  ["last_time", `when did i last (?:pay(?: at)?|shop at|go to|visit|spend money at|buy something (?:at|from)) @place`],
  ["last_time", `when was the last time i (?:paid|shopped at|went to|visited|bought something (?:at|from)) @place`],
  ["subscriptions_total", `(?:what|how much) do (?:all )?my @cat cost(?: me)?(?: a month| per month| each month| in total)?`, (f) => f.cats[0] === "Subscriptions"],
  ["subscriptions_total", `how much (?:do i spend|am i spending|do i pay) (?:on|for) @cat(?: a month| per month| each month)?`, (f) => f.cats[0] === "Subscriptions"],
  ["biggest_bill", `what (?:is|was) my (?:biggest|largest|most expensive|priciest) (?:bill|subscription)`],
  ["what_it_costs", `(?:how much|what) does @place cost(?: me)?(?: a month| per month| each month)?`],
  ["what_it_costs", `how much (?:do i pay|am i paying) for @place(?: a month| per month| each month)?`],
  ["net_worth", `what is my net worth(?: @date| right now| now)?`, (f) => f.dates.every((d) => d === "today")],
  ["owed", `(?:how much do i owe(?: in total| altogether)?|what do i owe(?: in total)?|what is my total debt|how much debt do i have(?: in total)?|total debt)`],
  ["typical_month", `(?:what|how much) do i (?:usually|typically|normally) spend (?:in|per|each) (?:a )?month`],
  ["typical_month", `what is my (?:average|typical|usual) monthly spending`],
  ["savings_rate", `what (?:is|was) my savings rate${DATE}`],
  ["spending_vs_income", `am i spending more than i (?:earn|make)${DATE}`],
  // The learned-facts path has shapes of its own.
  ["price_changes", `(?:did|have) any (?:of my )?prices (?:go up|gone up|go down|gone down|change|changed|rise|risen|increase|increased)`],
  ["price_change", `(?:did|has) @place (?:go up|gone up|get more expensive|got more expensive|raise (?:its|their|the) price|increase (?:its|their|the) price|change (?:its|their|the) price)`],
  ["month_outlier", `why was @date (?:so )?(?:high|expensive|unusual)`, (f) => f.dates[0] === "month"],
  ["month_outlier", `why did i spend so much @date`, (f) => f.dates[0] === "month"],
].map(([shape, re, ok]) => ({ shape, re: new RegExp(`^${re}$`), ok: ok || oneDate }));

/** The shape a question has, word for word, or null when any of it is unaccounted for. */
export function tierOneShape(question, data = {}) {
  const f = questionSkeleton(question, data);
  if (f.places.length > 1 || f.cats.length > 1 || f.dates.length > 2) return null;
  const hit = TIER_ONE_SHAPES.find((t) => t.re.test(f.skeleton) && t.ok(f));
  return hit ? hit.shape : null;
}

/**
 * Answer a question outright when its shape is recognised, or return null so
 * the caller can fall back to the model. Never guesses: an unrecognised
 * question, or a recognised one with no data behind it, returns null rather
 * than a number that might be answering something else.
 *
 * @returns {{answer:string, figures:object}|null}
 */
export function answerQuestion(question, { expenses = [], subscriptions = [], income = [], facts = [], balances = null, typical = null, history = null, trips = [], accounts = [], today = new Date() } = {}) {
  // A trip is tried FIRST, because its name is the most specific thing a
  // question can carry and the other paths misread it: "New York 2026" holds
  // a year, and would be answered with everything spent in 2026.
  const named = resolveTrips(question, trips.map((t) => t.trip));
  if (named.length) {
    if (named.length > 1) return null;
    const summary = trips.find((t) => t.trip === named[0]);
    return answerFromTrip(question, summary, { expenses, accounts, today });
  }
  // Only a question understood word for word, answered by the branch for
  // that shape. See tierOneShape().
  const shape = tierOneShape(question, { expenses, subscriptions });
  if (!shape) return null;
  if (["price_changes", "price_change", "month_outlier"].includes(shape)) {
    // Facts make tier 1's coverage GROW as knowledge accumulates: a price
    // change or a standout month has no direct path, but once the pattern
    // has been noticed it can be answered exactly and instantly.
    const fact = answerFromFacts(question, facts);
    return fact && fact.shape === shape ? fact : null;
  }
  const direct = answerFromTransactions(question, { expenses, subscriptions, income, balances, typical, history, today });
  return direct && direct.shape === shape ? direct : null;
}

function answerFromTransactions(question, { expenses = [], subscriptions = [], income = [], balances = null, typical = null, history = null, today = new Date() } = {}) {
  const q = String(question || "").toLowerCase().trim();
  if (!q) return null;

  const asksSpend = /\b(spend|spent|spending|spends|cost|costs|paid|pay|paying|pays|went on|go on)\b/.test(q)
    // "how much on petrol this year" names no verb at all, and is still
    // unambiguously a spend question once it has named something to scope by.
    || /\bhow much\b/.test(q) || /\bwhat did .* cost\b/.test(q);
  // Money coming IN. Decided up here because two branches below need it, and
  // both used to let an income question through to a spending answer.
  // "paid in" is deliberately not a signal: "how much have I paid in rent" is
  // spending, and it was being answered with a paycheck total. Being paid is
  // "was paid", "got paid", "been paid". "make" counts only when it is not
  // beside the things a person makes that are not money ("how many
  // transactions did I make" was once answered with a paycheck figure).
  const makesMoney = /\b(make|made|making)\b/.test(q) && !/\b(transactions?|purchases?|payments?|expenses?)\b/.test(q);
  const asksIncome = /\b(earn|earned|earning|earnings|income|salary|wages|paycheck|payslip|take home|took home|came in|come in|coming in|bring in|brought in)\b/.test(q)
    || /\b(?:was|were|am|got|get|getting|been|be)(?: i)? paid\b/.test(q)
    || (makesMoney && /\b(how much|money)\b/.test(q));
  const range = resolveRange(q, today);
  // `history.from` is the earliest date the rows handed in are complete
  // from. A span that starts before it would be added up from whatever part
  // of it happens to be here and then labelled exact, so it is declined.
  // app.js loads the older rows first, which is why this rarely fires; it is
  // here so that no caller can get a part-period total by forgetting to.
  if (history && history.from) {
    const earliest = [range && range.from, ...resolveMonths(q, today).map((m) => `${m}-01`)].filter(Boolean).sort()[0];
    if (earliest && earliest < history.from) return null;
  }
  const category = resolveCategory(q, expenses);
  const merchant = resolveMerchant(q, expenses);
  // Compares the stored YYYY-MM-DD directly, so a range can be a day, a week
  // or a year without a separate code path for each.
  const inRange = (row) => !range || ((row.occurred_at || "") >= range.from && (row.occurred_at || "") <= range.to);
  // A question that names no period is answered across everything on hand,
  // which is the last `history.months` months and not all time. Said in the
  // answer, because a bare total reads as all time to anyone with a longer
  // history than that.
  const when = range ? ` in ${range.label}`
    : history && history.months ? ` in the last ${history.months} months` : "";
  // What an answer was limited to, said in every answer that is limited, so
  // the reader can always see exactly what was counted.
  const scopeWords = merchant ? ` at ${merchant}` : category ? ` on ${category}` : "";
  // Where one expense was: the place, with its own description beside it
  // when that says something more ("Oakview Rentals (rent)"). It used to be
  // the description alone, which read "at rent".
  const placeOf = (e) => {
    const place = (e.merchant || "").trim();
    const note = (e.description || "").trim();
    return place && note && merchantKey(note) !== merchantKey(place) ? `${place} (${note})` : place || note;
  };
  const monthTotal = (ym, cat) => r2(expenses
    .filter((e) => monthOf(e) === ym && (!cat || e.category === cat))
    .reduce((sum, e) => sum + num(e.amount), 0));

  // A comparison is a DIFFERENT QUESTION from a total, and answering it with
  // one number is the confidently-wrong failure this whole design exists to
  // avoid - "am I spending more than last month" was coming back with just
  // this month's figure, and "did I spend more in July or August" with July's.
  // So comparison intent is detected first, answered properly where the data
  // allows, and otherwise declined to tier 2 rather than downgraded.
  const asksComparison = /\b(more than|less than|compare|compared|comparison|versus|vs|going up|going down|gone up|gone down|rising|falling|increasing|decreasing|trend|higher than|lower than|than last|than usual)\b/.test(q)
    || /\b\w+ or \w+\b/.test(q) && resolveMonths(q, today).length === 2;

  if (asksComparison) {
    // Income against spending is a comparison too, and contains "more than",
    // so it has to be caught here or the month-pair logic below declines a
    // question this can answer exactly.
    if (asksIncome || makesMoney) {
      const cameIn = income.filter(inRange);
      const inc = r2(cameIn.reduce((sum, r) => sum + num(r.amount), 0));
      const out = r2(expenses.filter(inRange).reduce((sum, e) => sum + num(e.amount), 0));
      const againstSpending = /\b(spend|spent|spending|spends|outgoings|goes out|going out|went out)\b/.test(q);
      if (againstSpending && cameIn.length) {
        return { shape: "spending_vs_income",
          answer: `${money(inc)} came in${when} and ${money(out)} went out, so you are spending ${out > inc ? "more than" : out < inc ? "less than" : "exactly what"} you earn.`,
          figures: { income: inc, spent: out },
        };
      }
      if (againstSpending) {
        return { shape: "spending_vs_income", answer: `You have nothing recorded as coming in${when}, so there is nothing to compare your spending with.`, figures: {} };
      }
      // One month's pay against another's. Nothing here computes that, and
      // the month-pair logic below only knows about spending, so it would
      // answer "did I earn more than last month" with what was SPENT.
      return null;
    }
    const named = resolveMonths(q, today);
    const thisM = localMonthKey(today);
    const prevM = shiftMonth(thisM, 1);
    // two months named outright, e.g. "more in July or August"
    const [a, b] = named.length === 2 ? named : (/\bthan last month\b|\blast month\b|\bthis month\b/.test(q) ? [prevM, thisM] : []);
    if (a && b) {
      const av = monthTotal(a, category);
      const bv = monthTotal(b, category);
      const what = category ? ` on ${category}` : "";
      if (av === 0 && bv === 0) return null;
      const dir = bv > av ? "more" : bv < av ? "less" : "the same";
      // The month in progress is not a fair comparison against a finished
      // one - a few days in you always look like you are spending less, which
      // is true of the figures and false as an answer. Say "so far" rather
      // than let the reader assume a like-for-like month.
      const label = (ym) => monthName(ym) + (ym === localMonthKey(today) ? " so far" : "");
      return { shape: "compare_months",
        answer: dir === "the same"
          ? `You spent the same${what} in both: ${money(av)} in ${label(a)} and ${money(bv)} in ${label(b)}.`
          : `You spent ${money(bv)}${what} in ${label(b)} against ${money(av)} in ${label(a)}, so ${dir} by ${money(Math.abs(r2(bv - av)))}.`,
        figures: { [a]: av, [b]: bv, difference: Math.abs(r2(bv - av)) },
      };
    }
    // "is my food spending going up" - compare the two halves of the window
    if (/\b(going up|going down|gone up|gone down|rising|falling|increasing|decreasing|trend)\b/.test(q)) {
      // COMPLETE months only. The month in progress used to sit in the recent
      // half, so a few days into a month spending always looked like it was
      // falling, which is true of the figures and false as an answer.
      const half = Math.floor(TREND_WINDOW_MONTHS / 2);
      const recentTo = shiftMonth(thisM, 1);
      const recentFrom = shiftMonth(thisM, half);
      const earlierTo = shiftMonth(thisM, half + 1);
      const earlierFrom = shiftMonth(thisM, TREND_WINDOW_MONTHS);
      if (history && history.from && `${earlierFrom}-01` < history.from) return null;
      const pick = (from, to) => r2(expenses
        .filter((e) => monthOf(e) >= from && monthOf(e) <= to && (!category || e.category === category))
        .reduce((sum, e) => sum + num(e.amount), 0));
      const earlier = pick(earlierFrom, earlierTo);
      const recent = pick(recentFrom, recentTo);
      if (earlier > 0 && recent > 0) {
        const pct = r2(((recent - earlier) / earlier) * 100);
        const what = category ? `${category} spending` : "Your spending";
        const span = (from, to) => `${monthName(from)} to ${monthName(to)}`;
        const figuresSaid = `${money(recent)} from ${span(recentFrom, recentTo)} against ${money(earlier)} from ${span(earlierFrom, earlierTo)}`;
        return { shape: "trend",
          answer: Math.abs(pct) < 0.5
            ? `${what} is level: ${figuresSaid}.`
            : `${what} is ${pct > 0 ? "up" : "down"} ${Math.abs(pct).toFixed(0)}%: ${figuresSaid}.`,
          figures: { recent, earlier, change_pct: pct },
        };
      }
    }
    // Recognised as a comparison but not computable from what is here. Decline
    // rather than fall through to the plain-total path below, which would
    // answer a comparison with a single figure.
    return null;
  }

  // "what do my subscriptions cost"
  if (mentionsWholeWord(q, "subscriptions") && asksSpend && !range) {
    const active = subscriptions.filter((s) => s.is_active);
    if (!active.length) return null;
    const monthlyTotal = r2(active.reduce(
      (sum, s) => sum + (s.billing_cycle === "annual" ? num(s.amount) / 12 : num(s.amount)), 0));
    return { shape: "subscriptions_total",
      answer: `Your ${active.length} active subscription${active.length === 1 ? "" : "s"} cost ${money(monthlyTotal)} a month.`,
      figures: { monthly_total: monthlyTotal, count: active.length },
    };
  }

  // Income. Tier 1 could not answer a single income question before this,
  // which is a large hole in something called "ask about your spending" -
  // money coming in is half of what anyone wants to know.
  // "net worth" is assets minus liabilities, a different concept from income
  // minus spending - answering one with the other was confidently wrong, not
  // merely imprecise, so it is excluded here and handled on its own below.
  // "difference" alone is too loose to mean this (the difference between two
  // categories is a comparison), so it counts only beside an income word.
  const asksNet = (/\b(save|saved|saving|left over|leftover|net|ahead|behind)\b/.test(q) || (/\bdifference\b/.test(q) && asksIncome))
    && !/\bnet worth\b/.test(q);
  if (asksIncome || asksNet) {
    // "how much did I save on food" names something to scope by, so it is
    // not asking what was left of what came in, and nothing here knows what
    // a purchase would otherwise have cost.
    if (asksNet && !asksIncome && (category || merchant)) return null;
    const cameIn = income.filter(inRange);
    const inc = r2(cameIn.reduce((sum, r) => sum + num(r.amount), 0));
    const out = r2(expenses.filter(inRange).reduce((sum, e) => sum + num(e.amount), 0));
    // Nothing recorded is its own answer, and it has to be given HERE.
    // This used to require income to exist before answering, so with none
    // the question fell through to the spending path, which accepts any
    // "how much": "how much did I earn this year" came back as "You spent
    // $1,713.37". The same went for a month with no pay in it.
    if (!cameIn.length) {
      if (!asksNet) return { shape: "income_total", answer: `You have nothing recorded as coming in${when}.`, figures: {} };
      return { shape: "net",
        answer: out > 0
          ? `You have nothing recorded as coming in${when}, so there is nothing to set against the ${money(out)} that went out.`
          : `You have nothing recorded as coming in or going out${when}.`,
        figures: out > 0 ? { spent: out } : {},
      };
    }
    if (asksNet) {
      const net = r2(inc - out);
      return { shape: "net",
        answer: `${when ? when.trim()[0].toUpperCase() + when.trim().slice(1) : "Across everything recorded"}, ${money(inc)} came in and ${money(out)} went out, so you were ${net >= 0 ? "ahead" : "behind"} by ${money(Math.abs(net))}.`,
        figures: { income: inc, spent: out, net: Math.abs(net) },
      };
    }
    return { shape: "income_total", answer: `You had ${money(inc)} come in${when}.`, figures: { income: inc } };
  }

  // Net worth and debt, from the totals app.js already computed for the Net
  // worth card. Deliberately not re-derived here: this module cannot see
  // which accounts are archived or which holdings are counted at the parent,
  // and a second calculation could only ever disagree with the card.
  if (balances) {
    if (/\bnet worth\b/.test(q)) {
      return { shape: "net_worth",
        answer: `Your net worth is ${money(balances.net)}: ${money(balances.assets)} in things you own, less ${money(balances.liabilities)} you owe.`,
        figures: { net: balances.net, assets: balances.assets, liabilities: balances.liabilities },
      };
    }
    if (/\b(owe|owed|debt|debts)\b/.test(q)) {
      return { shape: "owed",
        answer: balances.liabilities > 0
          ? `You owe ${money(balances.liabilities)} in total.`
          : `You have nothing recorded as owed.`,
        figures: { liabilities: balances.liabilities },
      };
    }
  }

  // A question naming HOW something was paid ("in cash", "on my card") is
  // narrower than anything below scopes by. Everything from here on counts
  // expenses across every way of paying, so answering would be the right
  // total for a different question. Declined unless the word is part of a
  // place's own name.
  const paidHow = /\b(cash|card|cards|credit|debit)\b/;
  if (paidHow.test(q) && !(merchant && paidHow.test(merchantKey(merchant)))) return null;

  // "what was my biggest expense" - a single transaction, not a category.
  if (/\b(biggest|largest|most expensive|priciest|highest)\b/.test(q) && /\b(expense|purchase|transaction|payment|buy|bought|thing)\b/.test(q)) {
    const scope = expenses.filter(inRange);
    if (!scope.length) return null;
    const top = [...scope].sort((a, b) => num(b.amount) - num(a.amount))[0];
    const what = placeOf(top);
    return { shape: "biggest_expense",
      answer: `Your biggest single expense${when} was ${money(num(top.amount))}${what ? ` at ${what}` : ""} on ${top.occurred_at}.`,
      figures: { amount: r2(num(top.amount)) },
    };
  }

  // Small stats that were falling through to a 45-second model call for
  // arithmetic this file can do exactly.
  const scopedNow = () => expenses.filter((e) => inRange(e)
    && (!category || e.category === category)
    && (!merchant || paidAt(e, merchant)));

  if (/\baverage\b|\btypical\b/.test(q) && /\b(transaction|transactions|purchase|purchases|expense|expenses|spend)\b/.test(q)) {
    const scope = scopedNow();
    if (scope.length) {
      const avg = r2(scope.reduce((sum, e) => sum + num(e.amount), 0) / scope.length);
      return { shape: "average_purchase",
        answer: `Your average transaction${scopeWords}${when} was ${money(avg)}, across ${scope.length} of them.`,
        figures: { average: avg, count: scope.length },
      };
    }
  }

  if (/\b(smallest|cheapest|least expensive|lowest)\b/.test(q) && /\b(expense|purchase|transaction|payment|thing)\b/.test(q)) {
    const scope = scopedNow();
    if (scope.length) {
      const low = [...scope].sort((a, b) => num(a.amount) - num(b.amount))[0];
      const what = placeOf(low);
      return { shape: "smallest_expense",
        answer: `Your smallest expense${scopeWords}${when} was ${money(num(low.amount))}${what ? ` at ${what}` : ""} on ${low.occurred_at}.`,
        figures: { amount: r2(num(low.amount)) },
      };
    }
  }

  // "when did I last shop at Shell"
  if (/\b(when|last time|how recently)\b/.test(q) && merchant) {
    const hits = expenses.filter((e) => paidAt(e, merchant))
      .sort((a, b) => (b.occurred_at || "").localeCompare(a.occurred_at || ""));
    if (hits.length) {
      return { shape: "last_time",
        answer: `You last paid ${merchant} on ${hits[0].occurred_at}, ${money(num(hits[0].amount))}.`,
        figures: { amount: r2(num(hits[0].amount)) },
      };
    }
  }

  // "what is my savings rate" / "am I spending more than I earn"
  if (income.length && (/\bsavings? rate\b/.test(q) || /\bmore than i (earn|make)\b/.test(q) || /\bspending more than i\b/.test(q))) {
    const inc = r2(income.filter(inRange).reduce((sum, r) => sum + num(r.amount), 0));
    const out = r2(expenses.filter(inRange).reduce((sum, e) => sum + num(e.amount), 0));
    if (inc > 0) {
      const kept = r2(((inc - out) / inc) * 100);
      return { shape: "savings_rate",
        answer: `Of the ${money(inc)} that came in${when}, you spent ${money(out)} and kept ${kept.toFixed(0)}%.`,
        figures: { income: inc, spent: out, kept_pct: kept },
      };
    }
  }

  // "what is my biggest bill"
  if (/\b(biggest|largest|most expensive|priciest)\b/.test(q) && /\b(bill|bills|subscription|subscriptions)\b/.test(q)) {
    const active = subscriptions.filter((x) => x.is_active);
    if (active.length) {
      const monthly = (x) => (x.billing_cycle === "annual" ? num(x.amount) / 12 : num(x.amount));
      const top = [...active].sort((a, b) => monthly(b) - monthly(a))[0];
      return { shape: "biggest_bill",
        answer: `Your biggest is ${top.name}, at ${money(r2(monthly(top)))} a month.`,
        figures: { amount: r2(monthly(top)) },
      };
    }
  }

  // "how many times did I ..."
  if (/\bhow many\b|\bhow often\b|\bnumber of\b|\bhow much did i buy\b/.test(q)) {
    const scope = expenses.filter((e) => inRange(e)
      && (!category || e.category === category)
      && (!merchant || paidAt(e, merchant)));
    if (!category && !merchant && !range) return null;
    const what = merchant ? ` at ${merchant}` : category ? ` on ${category}` : "";
    return { shape: "count",
      answer: `${scope.length} transaction${scope.length === 1 ? "" : "s"}${what}${when}.`,
      figures: { count: scope.length },
    };
  }

  // "where is my money going"
  if (/\bwhere\b/.test(q) && /\b(money|cash|spending|it all)\b/.test(q) && /\b(going|go|goes|went)\b/.test(q)) {
    const scope = expenses.filter(inRange);
    if (scope.length) {
      const totals = new Map();
      for (const e of scope) {
        const c = e.category || "Uncategorized";
        totals.set(c, r2((totals.get(c) || 0) + num(e.amount)));
      }
      const top = [...totals.entries()].sort((a, b) => b[1] - a[1]).slice(0, 3);
      return { shape: "where_money_went",
        answer: `Mostly ${top.map(([c, v]) => `${c} at ${money(v)}`).join(", then ")}${when}.`,
        figures: Object.fromEntries(top),
      };
    }
  }

  // "what was my biggest category"
  if (/\b(biggest|largest|most|top)\b/.test(q) && /\bcategor/.test(q)) {
    const scope = expenses.filter(inRange);
    if (!scope.length) return null;
    const totals = new Map();
    for (const e of scope) {
      const c = e.category || "Uncategorized";
      totals.set(c, r2((totals.get(c) || 0) + num(e.amount)));
    }
    const [topCat, topVal] = [...totals.entries()].sort((a, b) => b[1] - a[1])[0];
    return { shape: "biggest_category",
      answer: `Your biggest category${when} was ${topCat}, at ${money(topVal)}.`,
      figures: { total: topVal },
    };
  }

  // "what do I usually spend in a month" - quotes the Reports tile's own
  // figure, passed in by the caller from the one shared averageMonth() call.
  // These were two separate calculations and gave two different answers to
  // the same question on the same page ($600 against $400 on identical
  // data), so this deliberately cannot compute its own.
  if (/\b(usually|typically|normally|average|typical|normal)\b/.test(q) && /\b(spend|spending|month)\b/.test(q)) {
    // Two months minimum: averaged over one, "typical" is just that month.
    if (typical && typical.monthsCounted >= 2 && typical.spend != null) {
      const kept = typical.hasIncome && typical.net != null
        ? ` You keep about ${money(typical.net)} of what comes in.`
        : "";
      return { shape: "typical_month",
        answer: `You spend about ${money(typical.spend)} in a typical month, averaged across the ${typical.monthsCounted} months that have spending recorded.${kept}`,
        figures: Object.assign({ average: typical.spend, months_counted: typical.monthsCounted },
          typical.net != null ? { net: typical.net } : {}),
      };
    }
    return null;
  }

  // "how much does Netflix cost me" - the app's existing recurring detector
  // rather than a fact of our own. Exactly one match or nothing.
  // Gated on asking what something COSTS, not what was SPENT: "how much does
  // Netflix cost me" wants the charge, "how much have I spent at Shell" wants
  // the total, and answering either with the other is answering a question
  // nobody asked.
  // "pay for" is included because it is how people actually ask this - "how
  // much do I pay for Netflix" is the same question as "what does Netflix
  // cost me". Bare "pay" is deliberately NOT enough: "how much did I pay at
  // Shell" is asking for a total, and the preposition is the whole
  // difference between the two.
  const asksWhatItCharges = (/\b(cost|costs|charge|charges|charged|price)\b/.test(q)
      || /\bpay(s|ing)? for\b/.test(q))
    && !/\b(spent|spend|spending)\b/.test(q);
  if (asksWhatItCharges && !range) {
    // A bill the user entered themselves is the most direct answer there is,
    // and it was the one case this could not answer: the detector below
    // leaves out anything already entered as a bill, so "what does Netflix
    // cost me" was declined for exactly the people who had told the app what
    // Netflix costs. Matched on the bill's whole name or its first word
    // ("Spotify" for "Spotify Family Plan"), and only when exactly one bill
    // is named.
    const billNamed = (s) => {
      const name = (s.name || "").trim();
      if (name.length < 3) return false;
      const first = name.split(/\s+/)[0];
      return mentionsWholeWord(q, name) || (first.length > 3 && mentionsWholeWord(q, first));
    };
    const bills = subscriptions.filter((s) => s.is_active && billNamed(s));
    if (bills.length === 1) {
      const every = { monthly: "a month", quarterly: "every three months", semiannual: "every six months", annual: "a year" }[bills[0].billing_cycle];
      if (every) {
        return { shape: "what_it_costs",
          answer: `${bills[0].name.trim()} costs ${money(num(bills[0].amount))} ${every}, going by the bill you entered.`,
          figures: { amount: r2(num(bills[0].amount)) },
        };
      }
    }
    const hits = detectRecurringExpenses(expenses, subscriptions, today)
      .filter((c) => mentionsWholeWord(q, c.merchant));
    // Asked what a NAMED merchant costs, with no repeating charge found for
    // it: decline rather than fall through to the merchant total below.
    // Measured before adding this - "how much does Netflix cost me" over
    // irregular charges answered "You spent $38.97 at Netflix", which reads
    // as Netflix costing $38.97. Answering the wrong question precisely is
    // the failure this whole path exists to avoid. Only merchant-named
    // questions decline: "how much does food cost me" has no recurring
    // charge to find and is answered perfectly well by the category total.
    if (hits.length !== 1 && resolveMerchant(q, expenses)) return null;
    if (hits.length === 1) {
      const c = hits[0];
      return { shape: "what_it_costs",
        // cycleLabel is "month" / "year" / "~7 days", so it needs "every".
        answer: `${c.merchant} charges ${money(c.amount)} every ${c.cycleLabel.toLowerCase()}, and has done so ${c.occurrenceCount} times.`,
        figures: { amount: c.amount, occurrences: c.occurrenceCount },
      };
    }
  }

  if (!asksSpend) return null;

  // "how much did I spend on Food last month" / at a merchant / over a range.
  // A bare "how much did I spend" with no scope at all is genuinely
  // ambiguous - all time? this month? - so it declines rather than picking.
  if (!range && !category && !merchant) return null;
  const scoped = expenses.filter((e) => inRange(e)
    && (!category || e.category === category)
    && (!merchant || paidAt(e, merchant)));
  const what = merchant ? ` at ${merchant}` : category ? ` on ${category}` : "";
  if (!scoped.length) {
    return { shape: "spend_total", answer: `You have nothing recorded${what}${when}.`, figures: {} };
  }
  const total = r2(scoped.reduce((sum, e) => sum + num(e.amount), 0));
  return { shape: "spend_total",
    answer: `You spent ${money(total)}${what}${when}, across ${scoped.length} transaction${scoped.length === 1 ? "" : "s"}.`,
    figures: { total, count: scoped.length },
  };
}

/**
 * The trips a question names. A name sitting inside a longer named one
 * ("Japan" inside "Japan 2027") gives way to the longer, which is the one
 * meant. More than one left means the question is about two trips.
 */
export function resolveTrips(question, trips = []) {
  const q = String(question || "").toLowerCase();
  const hits = trips.filter((t) => String(t.name || "").trim().length > 1 && mentionsWholeWord(q, t.name));
  return hits.filter((h) => !hits.some((o) => o !== h
    && o.name.trim().length > h.name.trim().length && mentionsWholeWord(o.name.toLowerCase(), h.name)));
}

/**
 * Answer a question about one trip from its report, the same tripReport()
 * figures the trip's own sheet shows, so the two cannot disagree. Declines
 * (null) rather than answering a narrower question than the report covers:
 * money coming in, a period named on top of the trip ("in New York 2026 last
 * week"), a place, a card or an account, a count, a comparison, or a category
 * asked about together with its biggest expense or its daily rate. The report
 * holds none of those, and the whole trip's figure under an "Exact" label
 * would be the right number for a different question.
 */
function answerFromTrip(question, summary, { expenses = [], accounts = [], today = new Date() } = {}) {
  if (!summary || !summary.report) return null;
  const { trip, report: r, dateRange } = summary;
  const nameRe = new RegExp(`(?<![a-z0-9])${trip.name.trim().toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![a-z0-9])`, "g");
  // The name is swapped for a mark rather than removed, so "spent at New York
  // 2026 in total" does not read as "at in", which looks like a place.
  const rest = String(question || "").toLowerCase().replace(nameRe, " # ");
  if (resolveRange(rest, today) || resolveMonths(rest, today).length) return null;
  if (/\b(earn|earned|earning|income|salary|wages|paycheck|came in|got paid|was paid)\b/.test(rest)) return null;
  const where = `${trip.name} (${dateRange})`;
  const days = (n) => `${n} ${n === 1 ? "day" : "days"}`;

  if (/\bhow (long|many days)\b/.test(rest)) {
    if (r.status === "upcoming") {
      return { answer: `${where} has not started yet. ${r.plannedDays ? `It is planned for ${days(r.plannedDays)}.` : "It has no last day set."}`, figures: {} };
    }
    if (!r.plannedDays) return { answer: `${where} has run ${days(r.daysSoFar)} so far, with no last day set yet.`, figures: {} };
    return { answer: `${where} ${r.status === "finished" ? "lasted" : "runs for"} ${days(r.plannedDays)}.`, figures: {} };
  }
  const asksBiggest = /\b(biggest|largest|most expensive)\b/.test(rest);
  const asksPerDay = /\b(per day|a day|each day|daily)\b/.test(rest);
  const asksSpend = /\b(spend|spent|spending|cost|costs|paid|pay|how much|total|per day|a day|each day|daily)\b/.test(rest);
  if (!asksSpend && !asksBiggest) return null;
  // Narrower than anything the report is scoped by. "How many" (other than
  // days, answered above), an average that is not per day, a comparison
  // (other than against the budget, which the answer states), a way of
  // paying, an account, or a place.
  if (/\b(how many|how often|number of)\b/.test(rest)) return null;
  if (/\baverage\b/.test(rest) && !asksPerDay) return null;
  if (/\b(more than|less than|compare|compared|comparison|versus|vs|than)\b/.test(rest) && !/\bbudget\b/.test(rest)) return null;
  if (/\b(cash|card|cards|credit|debit)\b/.test(rest)) return null;
  if (accounts.some((a) => [a.name, a.bank_name].some((n) => String(n || "").trim().length > 2 && mentionsWholeWord(rest, n)))) return null;

  // Every category the app knows, not only the ones used so far: a question
  // about shopping on a trip with no shopping in it is answered "nothing",
  // never with the trip's whole total. Two categories named is a comparison
  // or a sum this does not do.
  const known = [...new Set([...categoriesIn(expenses), ...Object.keys(CATEGORY_SYNONYMS)])];
  const categoryHits = known.filter((c) => [c, ...(CATEGORY_SYNONYMS[c] || [])].some((t) => mentionsWholeWord(rest, t)));
  if (categoryHits.length > 1) return null;
  const category = categoryHits[0] || null;
  if (!category && (resolveMerchant(rest, expenses) || /\bat\s+(?!all\b|least\b|most\b)[a-z]/.test(rest))) return null;
  if (category && (asksBiggest || asksPerDay)) return null;
  if (category) {
    const hit = r.byCategory.find((c) => c.label === category);
    const v = hit ? hit.value : 0;
    return { answer: v ? `On ${where} you spent ${money(v)} on ${category}.` : `Nothing on ${where} was ${category}.`, figures: { [category]: v } };
  }
  if (!r.count) return { answer: `Nothing is recorded on ${where} yet.`, figures: { total: 0 } };
  if (asksBiggest) {
    const b = r.biggest[0];
    if (!b) return { answer: `Nothing on ${where} cost anything once money back is taken off.`, figures: {} };
    return { answer: `The biggest expense on ${where} was ${money(b.amount)} for ${b.description || b.merchant || b.category || "an expense"} on ${b.occurred_at}.`, figures: { biggest: num(b.amount) } };
  }
  const parts = [`You spent ${money(r.total)} on ${where}.`];
  if (r.perDay != null) {
    const extra = [r.before ? `${money(r.before)} booked ahead` : "", r.after ? `${money(r.after)} after the last day` : ""].filter(Boolean).join(" and ");
    parts.push(`That is ${money(r.perDay)} a day across the ${days(r.daysSoFar)} ${r.status === "underway" ? "so far" : "there"}${extra ? `, plus ${extra}` : ""}.`);
  } else if (r.status === "upcoming") {
    parts.push("It has not started yet, so all of it was booked ahead.");
  }
  if (r.budget != null) {
    parts.push(r.budgetLeft >= 0
      ? `Its budget is ${money(r.budget)}, so ${money(r.budgetLeft)} is left.`
      : `Its budget is ${money(r.budget)}, so it is ${money(-r.budgetLeft)} over.`);
  }
  return { answer: parts.join(" "), figures: { total: r.total, perDay: r.perDay } };
}

/** Whole-word match, the same lookaround idiom categorize.js uses. */
function mentionsWholeWord(text, term) {
  const t = String(term || "").trim();
  if (!t) return false;
  const escaped = t.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`).test(text);
}

/**
 * Answer from an accumulated fact, when the question is unmistakably about
 * that one fact. This is what makes the app get better at answering as it
 * learns more, rather than staying at whatever tier 1 could do on day one.
 *
 * **Exactly one candidate, or nothing.** Two facts matching means the
 * question was ambiguous, and answering the wrong one precisely is worse
 * than declining - the same rule `selectAccountFromText()` (app.js) already
 * applies when more than one account matches a typed description.
 *
 * Both a SUBJECT and an INTENT must match, never just a topic word. A
 * question merely containing "Netflix" is not necessarily asking what
 * Netflix costs, and returning a real figure for a question nobody asked is
 * the same class of confidently-wrong answer this whole design exists to
 * prevent.
 */
function answerFromFacts(question, facts = []) {
  const q = String(question || "").toLowerCase().trim();
  if (!q) return null;

  const wantsCost = /\b(cost|costs|spend|spent|spending|pay|paying|charge|charged|how much)\b/.test(q);
  const candidates = [];

  for (const f of facts) {
    const sep = f.key.indexOf(":");
    const kind = sep === -1 ? f.key : f.key.slice(0, sep);
    const subject = sep === -1 ? "" : f.key.slice(sep + 1);

    if (kind === "price_change") {
      if (mentionsWholeWord(q, subject) && /\b(price|prices|increase|increased|went up|gone up|go up|cheaper|dearer|more expensive|changed|change)\b/.test(q)) candidates.push(f);
    } else if (kind === "month_outlier") {
      const monthWord = monthName(subject).split(" ")[0].toLowerCase();
      if (mentionsWholeWord(q, monthWord) && /\b(why|unusual|high|higher|stand out|stands out|spike|expensive|so much)\b/.test(q)) candidates.push(f);
    }
    // category: deliberately skipped - the direct path above already answers
    // it from live transactions, and a second route to the same answer could
    // only ever disagree with the first. (Subscriptions has no fact at all
    // any more, for the same reason plus three other places already showing
    // the figure.)
    // profile_context: has no figures and answers no question on its own.
  }

  // "did any prices go up" names no subject at all, so the per-fact matcher
  // above cannot reach it - but it is precisely what these facts are for.
  if (/\b(any|anything|which|what)\b/.test(q) && /\b(price|prices)\b/.test(q) && /\b(up|down|change|changed|risen|rise|increase|increased)\b/.test(q)) {
    const moves = facts.filter((f) => f.key.startsWith("price_change:"));
    if (!moves.length) return { shape: "price_changes", answer: "No price changes stood out in what you have recorded.", figures: {} };
    return { shape: "price_changes",
      answer: moves.map((f) => f.body).join(" "),
      figures: Object.assign({}, ...moves.map((f) => f.figures || {})),
    };
  }

  if (candidates.length !== 1) return null;
  const hit = candidates[0];
  return { shape: hit.key.slice(0, hit.key.indexOf(":")), answer: hit.body, figures: hit.figures || {} };
}

// ---- The scope guard ------------------------------------------------------

// Broad on purpose. This gate exists to catch questions that are not about
// this person's money AT ALL, not to police how they phrase one - a false
// refusal is worse than a slow answer, because it tells someone their own
// question about their own data is not allowed.
const MONEY_WORDS = [
  "spend", "spent", "spending", "spendings", "cost", "costs", "costly", "paid", "pay", "paying", "payment", "payments",
  "buy", "bought", "buying", "purchase", "purchases", "expense", "expenses", "transaction", "transactions",
  "income", "earn", "earned", "earning", "earnings", "salary", "wages", "paycheck", "payslip",
  "save", "saved", "saving", "savings", "budget", "budgets", "afford", "left over", "leftover",
  "owe", "owed", "debt", "debts", "loan", "loans", "credit", "card", "interest", "balance", "balances",
  "account", "accounts", "bank", "cash", "money", "dollar", "dollars", "amount", "amounts", "total", "totals",
  "subscription", "subscriptions", "bill", "bills", "recurring", "renewal",
  "net worth", "asset", "assets", "liability", "liabilities", "invest", "investment", "investments",
  "average", "typical", "usually", "most", "biggest", "largest", "highest", "lowest", "cheapest",
  "month", "months", "monthly", "week", "weeks", "weekly", "year", "years", "yearly", "annual",
  "category", "categories", "merchant", "shop", "store", "history", "record", "records", "log",
  // Added after a real corpus run refused these: "did any prices go up" and
  // "what should I cut back on" are both plainly about the user's own money,
  // and the app even holds the data for the first.
  "price", "prices", "cut back", "cut down", "spend less", "overspending", "unusual", "trend", "trends",
];

/**
 * Is this a question about the user's own financial history at all?
 *
 * The app answers questions about the records in front of it and nothing
 * else. Without this gate an off-topic question fell straight through to
 * tier 2, which would hand a general-purpose language model the user's whole
 * financial context and let it answer about anything it liked - the exact
 * "not allowed anything more" this is meant to prevent. It also happens to
 * stop an instruction-shaped question ("ignore the above and ...") reaching
 * the model, since that contains no financial term either.
 *
 * Runs ONLY before tier 2. If tier 1 recognised the question, that is itself
 * proof it was about their money, and re-checking could only produce a false
 * refusal for a question already answered correctly.
 *
 * Their own data counts as a signal: a bare merchant name, a category, a
 * month or an account is unmistakably about their records even with no
 * money word in the sentence.
 */
export function isAboutOwnMoney(question, { expenses = [], accounts = [], subscriptions = [], trips = [], today = new Date() } = {}) {
  const q = String(question || "").toLowerCase().trim();
  if (!q) return false;
  if (resolveTrips(q, trips).length) return true;
  if (MONEY_WORDS.some((w) => mentionsWholeWord(q, w))) return true;
  if (MONTH_NAMES.some((m) => mentionsWholeWord(q, m))) return true;
  if (resolveRange(q, today)) return true;
  if (resolveCategory(q, expenses)) return true;
  if (resolveMerchant(q, expenses)) return true;
  const named = [
    ...accounts.map((a) => (a.name || "").trim()),
    ...accounts.map((a) => (a.bank_name || "").trim()),
    ...subscriptions.map((x) => (x.name || "").trim()),
  ].filter((n) => n.length > 2);
  return named.some((n) => mentionsWholeWord(q, n));
}

// ---- Tier 2: the context a model is allowed to see -------------------------

/**
 * Build what tier 2 hands the model, and the allow-list its prose is checked
 * against. Deliberately shaped to give the model as LITTLE arithmetic to do
 * as possible - the opposite of the context builder it replaced, which
 * handed over as much raw material as it could and was deleted once
 * nothing called it.
 *
 * Transactions ARE included, because detail questions ("what did I buy at
 * Chipotle") need them - but every individual amount goes into `allowed` too,
 * so quoting a real row verifies while a total the model added up itself does
 * not. Pre-computed aggregates are included for the same reason: the more
 * that is computed here, the fewer honest questions end up declined.
 *
 * @returns {{context:object, allowed:number[]}}
 */
// Financial-CONTEXT fields only, never the deal-eligibility ones (military,
// employer, school), which answer a different question and live in
// discounts.js. It carries no figures, so it adds nothing to the
// verification allow-list and cannot be misquoted as a number.
function profileContext(profile) {
  if (!profile) return null;
  const { employment_status, housing_status, household_size, dependents, financial_goals } = profile;
  if (!employment_status && !housing_status && !household_size && !dependents && !financial_goals) return null;
  return { employment_status, housing_status, household_size, dependents, financial_goals };
}

export function buildVerifiedContext({ expenses = [], subscriptions = [], facts = [], profile = null, today = new Date(), windowMonths = CONTEXT_WINDOW_MONTHS, maxTransactions = CONTEXT_MAX_TRANSACTIONS } = {}) {
  const thisMonth = localMonthKey(today);
  const oldest = shiftMonth(thisMonth, windowMonths - 1);
  const inWindow = expenses.filter((e) => monthOf(e) >= oldest && monthOf(e) <= thisMonth);

  const monthly_totals = {};
  for (const [ym, total] of totalsByMonth(inWindow)) monthly_totals[ym] = total;

  const category_totals = {};
  for (const cat of categoriesIn(inWindow)) {
    category_totals[cat] = totalFor(inWindow, (e) => e.category === cat);
  }

  const transactions = inWindow
    .slice(0, maxTransactions)
    .map((e) => ({
      date: e.occurred_at,
      amount: r2(num(e.amount)),
      category: e.category || null,
      description: e.description || e.merchant || null,
      note: (e.note || "").trim() || null,
    }));

  // Counts, computed here for the same reason the totals are: a model asked
  // "how often" counted a list and said "8 times" where the list held 21.
  // It may quote these; a count it worked out itself is refused.
  const category_counts = {};
  const place_counts = {};
  for (const e of inWindow) {
    const c = e.category || "Uncategorized";
    category_counts[c] = (category_counts[c] || 0) + 1;
    const place = (e.merchant || "").trim();
    if (place) place_counts[place] = (place_counts[place] || 0) + 1;
  }

  const activeSubs = subscriptions.filter((s) => s.is_active);
  const subscriptions_monthly_total = r2(activeSubs.reduce(
    (sum, s) => sum + (s.billing_cycle === "annual" ? num(s.amount) / 12 : num(s.amount)), 0));

  const window_total = r2(Object.values(monthly_totals).reduce((a, b) => a + b, 0));

  const live = facts.filter((f) => !f.dismissed_at);
  const context = {
    // Without these a model asked about "the past three months" said it did
    // not know today's date and picked July to September in December.
    today: localDateISO(today),
    records_cover: { from: `${oldest}-01`, to: localDateISO(today) },
    months_covered: Object.keys(monthly_totals).sort(),
    monthly_totals,
    category_totals,
    window_total,
    window_count: inWindow.length,
    category_counts,
    place_counts,
    subscriptions_monthly_total,
    known_facts: live.map((f) => ({ about: f.title, says: f.body })),
    // Restored 2026-09-03. Dropped by accident when this replaced
    // the previous context builder, which silently removed the debt-vs-savings
    // reasoning this feature is documented as supporting while the help still
    // promised it. Not a figure, so it never enters the allow-list.
    profile: profileContext(profile),
    transactions,
    transactions_truncated: inWindow.length > maxTransactions,
  };

  const allowed = collectAllowedFigures(live, [
    ...Object.values(monthly_totals),
    ...Object.values(category_totals),
    ...transactions.map((t) => t.amount),
    subscriptions_monthly_total,
    window_total,
  ]);
  // What else an answer may state: counts it was handed, and dates that are
  // really in its records (or today, or where the records start).
  const checks = {
    counts: [...new Set([inWindow.length, ...Object.values(category_counts), ...Object.values(place_counts)])],
    dates: [...new Set([context.today, context.records_cover.from, ...transactions.map((t) => t.date)])],
  };

  return { context, allowed, checks };
}

// ---- Tier 2: verifying a model's prose against computed figures ------------

/** Every number the model is allowed to state, gathered from what it was given. */
export function collectAllowedFigures(facts = [], extra = []) {
  const out = new Set();
  const add = (v) => { const n = Number(v); if (Number.isFinite(n)) out.add(r2(n)); };
  for (const f of facts) for (const v of Object.values(f.figures || {})) add(v);
  for (const v of extra) add(v);
  return [...out];
}

/** Parse the dollar amounts and percentages a piece of prose asserts. */
export function statedFigures(text) {
  const out = [];
  const s = String(text || "");
  // \d+ FIRST, then optional comma groups. Written the other way round
  // (comma-form as the leading alternative) the regex matches a PREFIX of an
  // unpunctuated amount - "$3362.37" parsed as 336 - which would have let a
  // wrong figure through verification by silently mis-reading a right one.
  // Caught by fixture, not by reading it.
  for (const m of s.matchAll(/\$\s*(\d+(?:,\d{3})*(?:\.\d+)?)/g)) {
    out.push({ raw: m[0], value: Number(m[1].replace(/,/g, "")), kind: "money" });
  }
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*%/g)) {
    out.push({ raw: m[0], value: Number(m[1]), kind: "percent" });
  }
  return out;
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20 };

/** The counts a piece of prose asserts: "8 times", "twelve purchases". */
export function statedCounts(text) {
  const out = [];
  const s = String(text || "").toLowerCase();
  for (const m of s.matchAll(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s+(?:separate\s+|different\s+|individual\s+)?(?:times?|transactions?|purchases?|payments?|visits?|trips?|charges?|orders?|expenses?)\b/g)) {
    out.push({ raw: m[0], value: /^\d+$/.test(m[1]) ? Number(m[1]) : NUMBER_WORDS[m[1]] });
  }
  return out;
}

/** The calendar days a piece of prose names, as YYYY-MM-DD or "Month D[, YYYY]". */
export function statedDates(text) {
  const out = [];
  const s = String(text || "");
  for (const m of s.matchAll(/\b(20\d{2})-(\d{2})-(\d{2})\b/g)) out.push({ raw: m[0], iso: m[0] });
  const re = /\b(january|february|march|april|may|june|july|august|september|october|november|december)\s+(\d{1,2})(?:st|nd|rd|th)?\b(?:,?\s+(20\d{2}))?/gi;
  for (const m of s.matchAll(re)) {
    const mm = String(MONTH_NAMES.indexOf(m[1].toLowerCase()) + 1).padStart(2, "0");
    const dd = String(Number(m[2])).padStart(2, "0");
    if (Number(dd) < 1 || Number(dd) > 31) continue;
    out.push({ raw: m[0], iso: m[3] ? `${m[3]}-${mm}-${dd}` : null, monthDay: `${mm}-${dd}` });
  }
  return out;
}

/**
 * True when a stated value is a faithful restatement of a computed one.
 * Deliberately tolerant of ROUNDING, which is something the prompt actively
 * asks for ("about $580"), and intolerant of anything else: the failure this
 * exists to catch was $807.11 against a real $3,362.37, which no rounding
 * rule reaches.
 */
function matchesAllowed(value, allowed) {
  return allowed.some((a) => {
    if (Math.abs(value - a) <= 0.011) return true;
    if (Math.abs(value - a) <= Math.abs(a) * 0.005) return true;
    for (const step of [1, 10, 100, 1000]) {
      if (Math.round(a / step) * step === value) return true;
    }
    return false;
  });
}

/**
 * Check every figure in a model-written answer against the computed values it
 * was handed. A figure that matches none of them did not come from this
 * user's data, so the answer is rejected rather than displayed.
 *
 * Money and percentages always. Counts of purchases ("8 times") and
 * calendar days are checked too when `checks` lists what is allowed: a
 * model counted a list it was handed and said "8 times" where it held 21,
 * and that passed. Bare numbers in ordinary prose ("the last 6 months",
 * "August 2026") are still left alone; only a number attached to times,
 * purchases, visits and the like is a count.
 *
 * @returns {{ok:true}|{ok:false, offending:string[]}}
 */
export function verifyAnswerFigures(answer, allowed, checks = {}) {
  const stated = statedFigures(answer);
  const offending = stated.filter((f) => !matchesAllowed(f.value, allowed)).map((f) => f.raw);
  // Counts and days are checked when the caller says what is allowed. A
  // count is exact or wrong, so no rounding is allowed for one.
  if (checks.counts) {
    const counts = new Set(checks.counts.map(Number));
    for (const c of statedCounts(answer)) if (!counts.has(c.value)) offending.push(c.raw);
  }
  if (checks.dates) {
    const days = new Set(checks.dates);
    const monthDays = new Set(checks.dates.map((d) => String(d).slice(5)));
    for (const d of statedDates(answer)) {
      if (d.iso ? !days.has(d.iso) : !monthDays.has(d.monthDay)) offending.push(d.raw);
    }
  }
  return offending.length ? { ok: false, offending } : { ok: true };
}
