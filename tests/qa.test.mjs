// The Q&A must never show a wrong answer as exact. These pin the layers that
// stop it: tier 1 answers only questions it understands word for word; the
// reader's query must agree with the app's own reading of the question before
// anything is counted, and is counted from the app's reading; and the written
// path is told the date and has its counts, dates and length checked.
// Every name and figure is made up (tests/qa-fixture.mjs).

import { test } from "node:test";
import assert from "node:assert/strict";
import { answerQuestion, tierOneShape, buildVerifiedContext, verifyAnswerFigures, statedCounts } from "../app/wiki.js";
import { periodValues, querySchema, queryPrompt, queryPromptOpening, appReading, checkQuery, runQuery, declineMessage, ADVICE, ASKS_FOR_FIGURE, MEASURES } from "../app/qaReader.js";
import { askGemma, gemmaJson, QaCutOffError, generatePortfolioRecap } from "../app/gemma.js";
import { APP, read as readFile, slice } from "./source.mjs";
import { DATA, CATEGORIES_PRESENT, NAMES } from "./qa-fixture.mjs";

const ask = (q) => answerQuestion(q, DATA);
const query = (o) => ({ categories: [], places: [], other_places: "", account: "none", period: "none", period2: "none", left_out: "nothing", ...o });
const reading = (q, measure) => appReading(q, { today: DATA.today, accounts: DATA.accounts, placeNames: NAMES, expenses: DATA.expenses, future: measure === "bills_due", measure });
// The reader's path after the model has replied: check, then count.
function read(q, o) {
  const qy = query(o);
  const r = reading(q, qy.measure);
  const why = checkQuery(q, qy, r, DATA);
  if (why) return { decline: why };
  return runQuery(q, qy, r, DATA);
}
const figs = (s) => (String(s).match(/-?\$[\d,]+\.\d\d|\b\d{4}-\d{2}-\d{2}\b|\b\d+ transactions?\b/g) || []).sort().join(" ");

// Each of these was answered, labelled exact, with a figure for a different
// question: a wider span, all spending instead of one place, a count of
// purchases for a question about pay, someone else's spending as yours.
const ONCE_WRONG = [
  "what did I pay Oakview this year",
  "how much did Greenleaf get from me in 2025",
  "how many paychecks did I get this year",
  "how much did my neighbour spend on food",
  "how much did I spend on food and transport combined last month",
  "what did housing and utilities cost me together this year",
  "how much more did I spend on food in November than October",
  "cost of my internet per month",
  "spent anything at Threadline since September?",
  "how much at Metro Fuel since the start of October",
  "how many cinema trips this year",
  "how many times did I grab coffee at Bean Counter in November",
  "biggest single grocery purchase in November",
  "how much did I spend on rent in the first half of the year",
  "how much went on the cinema in the summer",
  "how much did I spend on weekends in November",
  "is my food spending climbing",
  "how much is Tunebox",
  "what percent of my income do I save",
  "average spend per Greenleaf trip this year",
  "spend at the cinema yesterday",
  "did more money come in than go out last month",
  "what's left after bills and spending this month",
  "what were my top spending areas in October",
];

test("tier 1 no longer answers a question it only partly understood", () => {
  for (const q of ONCE_WRONG) assert.equal(ask(q), null, q);
});

test("tier 1 still answers plain questions, and says what it counted", () => {
  const cases = [
    ["how much did I spend on Food last month", /^You spent \$466\.98 on Food in November 2026, across 13 transactions\.$/],
    ["how much did I spend at Greenleaf Market this year", /at Greenleaf Market in 2026 so far/],
    ["what was my average transaction at Bean Counter Cafe", /^Your average transaction at Bean Counter Cafe in the last 24 months was/],
    ["what was my smallest expense on Food last month", /^Your smallest expense on Food in November 2026 was \$3\.51 at Bean Counter Cafe on 2026-11-09\.$/],
    ["what was my biggest expense in september 2026", /\$1,450\.00 at Oakview Rentals \(rent\) on 2026-09-01/],
    ["when did I last pay at Northside Pharmacy", /^You last paid Northside Pharmacy on 2026-12-01, \$41\.38\.$/],
    ["did I spend more in august or september 2026", /in September 2026 against .* in August 2026/],
    ["total debt?", /^You owe \$8,510\.55 in total\.$/],
    ["what is my net worth", /^Your net worth is \$26,770\.05/],
  ];
  for (const [q, want] of cases) {
    const a = ask(q);
    assert.ok(a, `no answer: ${q}`);
    assert.match(a.answer, want, q);
  }
});

test("a skeleton is only answered by the branch of its own shape", () => {
  // Matches no shape: the average-transaction branch would have answered it.
  assert.equal(tierOneShape("what is my average monthly spend", DATA), null);
  assert.equal(ask("what is my average monthly spend"), null);
  // Two dates, a second place, a leftover word: all unaccounted for.
  assert.equal(ask("how much did I spend on Food this month last year"), null);
  assert.equal(ask("how much did I spend at Greenleaf Market and Threadline this year"), null);
  assert.equal(ask("how much did I spend on Food last month on my card"), null);
});

test("the trend compares complete months and names them", () => {
  const a = ask("is my Shopping spending going up");
  assert.ok(a);
  assert.match(a.answer, /from September 2026 to November 2026 against .* from June 2026 to August 2026\.$/);
  assert.doesNotMatch(a.answer, /up 0%|down 0%/);
});

test("last week is said as the days it covers", () => {
  assert.match(ask("how much did I spend last week").answer, /in the week from 6 December to 12 December/);
});

test("the reader counts exactly what tier 1 counts where both answer", () => {
  const pairs = [
    ["how much did I spend on Food last month", { measure: "spent", categories: ["Food"], period: "last_month" }],
    ["how much did I spend at Greenleaf Market this year", { measure: "spent", places: ["Greenleaf Market"], period: "this_year" }],
    ["what was my average transaction at Bean Counter Cafe", { measure: "average", places: ["Bean Counter Cafe"] }],
    ["what was my smallest expense on Food last month", { measure: "smallest", categories: ["Food"], period: "last_month" }],
    ["what was my biggest expense in september 2026", { measure: "biggest", period: "2026-09" }],
    ["when did I last pay at Northside Pharmacy", { measure: "last", places: ["Northside Pharmacy"] }],
    ["did I spend more in august or september 2026", { measure: "compare", period: "2026-08", period2: "2026-09" }],
    ["how many times did I go to Starlight Cinema in 2025", { measure: "count", places: ["Starlight Cinema"], period: "2025" }],
    ["total debt?", { measure: "owed" }],
    ["what is my net worth", { measure: "net_worth" }],
  ];
  for (const [q, o] of pairs) {
    const t1 = ask(q);
    assert.ok(t1, `tier 1 should answer: ${q}`);
    const r = read(q, o);
    assert.ok(r.answer, `reader should answer: ${q} (${r.decline})`);
    assert.equal(figs(r.answer), figs(t1.answer), q);
    assert.ok(r.counted, q);
  }
});

test("the app reads the dates, amounts, way of paying, account, days and places itself", () => {
  const r1 = reading("how much did I spend at Greenleaf on weekends between October 5 and October 20 in cash");
  assert.deepEqual(r1.places, ["Greenleaf Market"]);
  assert.equal(r1.days, "weekends");
  assert.equal(r1.payment, "cash");
  assert.deepEqual(r1.spans.map((s) => [s.from, s.to]), [["2026-10-05", "2026-10-20"]]);
  assert.equal(r1.reason, null);
  const r2 = reading("how many purchases over $200 on my Northstar card in the third quarter");
  assert.equal(r2.min, 200);
  assert.equal(r2.account.label, "Northstar Rewards Credit");
  assert.deepEqual(r2.spans.map((s) => [s.from, s.to]), [["2026-07-01", "2026-09-30"]]);
  // Spans the instant answers know too, read the same way.
  assert.deepEqual(reading("how much did I spend in the past 30 days").spans.map((s) => s.from), ["2026-11-21"]);
  assert.deepEqual(reading("how much did I spend over the summer").spans.map((s) => [s.from, s.to]), [["2026-06-01", "2026-08-31"]]);
  assert.deepEqual(reading("this year compared to last year").spans.map((s) => s.from), ["2026-01-01", "2025-01-01"]);
  // A month named without a year is the most recent one; "may" the verb is not a month.
  assert.deepEqual(reading("how much in March").spans.map((s) => s.from), ["2026-03-01"]);
  assert.deepEqual(reading("how much may I have spent on fuel").spans, []);
  // Bills read forward.
  assert.deepEqual(reading("what bills are due in the next 2 weeks", "bills_due").spans.map((s) => [s.from, s.to]), [["2026-12-20", "2027-01-02"]]);
  // "Saturdays and Sundays" are weekends; "a typical month" asks for an average.
  assert.equal(reading("how much on Saturdays and Sundays").days, "weekends");
  assert.equal(reading("how much on food in a typical month").rate, "month");
  // In a balance question "cash" is the Cash account.
  assert.equal(reading("how much cash do I have", "account_balance").account.label, "Cash");
  assert.equal(reading("how much cash do I have").payment, "cash");
});

test("words the query cannot express decline the question", () => {
  const cases = [
    ["how much did my sister spend at Greenleaf", "word:sister"],
    ["how much did I spend before December 5", "word:before"],
    ["how much did I spend over Christmas 2025", "date"],
    ["how much will I spend next month", "date"],
    ["did I spend more than $500 on food last month", "amount"],
    ["how much did I spend at Walmart last month", "unknown place"],
    ["how much did I spend on Amazon this year", "unknown place"],
    ["how much did I spend at the stock market", "unknown place"],
    ["how much did I spend on gifts", "word:gifts"],
    // Today in the records is a Sunday: "last weekend" could be either.
    ["how much did I spend last weekend", "date"],
  ];
  for (const [q, why] of cases) assert.equal(reading(q).reason, why, q);
  // A known place is not mistaken for an unknown one beside another.
  assert.equal(reading("how much at Greenleaf versus Bean Counter last month").reason, null);
  assert.equal(reading("what were my top places to spend money this year").reason, null);
});

test("a query that disagrees with the app's reading is declined", () => {
  const cases = [
    ["how much did I spend in October", { measure: "spent", period: "2026-11" }, "date"],
    ["how much did I spend at Greenleaf last month", { measure: "spent", period: "last_month" }, "place"],
    ["how much did I spend on food last month", { measure: "spent", categories: ["Food"], places: ["Pasta Palace"], period: "last_month" }, "place"],
    ["how much did gifts cost me", { measure: "spent", categories: ["Shopping"] }, "category"],
    ["how much did I spend on food and transport last month", { measure: "spent", categories: ["Food"], period: "last_month" }, "category"],
    ["how much cash did I spend in November", { measure: "spent", period: "2026-11", payment: "credit" }, "payment"],
    ["how much did I spend on Fridays in November", { measure: "spent", period: "2026-11", days: "weekdays" }, "days"],
    ["how many purchases over $200 this year", { measure: "count", period: "this_year", min_amount: 100 }, "amount"],
    ["how much did I spend on my Northstar card in November", { measure: "spent", period: "2026-11" }, "account"],
    ["where do I shop the most", { measure: "top_categories" }, "kind"],
    ["which month this year did I spend the most", { measure: "top_categories", period: "this_year" }, "kind"],
    ["where did I spend the most this year", { measure: "top_months", period: "this_year" }, "kind"],
    ["how many times did I go to Pasta Palace this year", { measure: "spent", places: ["Pasta Palace"], period: "this_year" }, "kind"],
    ["how much did I earn last month", { measure: "spent", period: "last_month" }, "income asked"],
    ["how much did I earn on food last month", { measure: "income", categories: ["Food"], period: "last_month" }, "cannot"],
    ["how much did I spend in November", { measure: "spent", period: "2026-11", other_places: "Costco" }, "unknown place"],
    ["how much did I spend in November", { measure: "spent", period: "2026-11", left_out: "a person" }, "left out"],
    ["what was my biggest grocery purchase this month", { measure: "biggest", categories: ["Food"], period: "this_month" }, "narrower"],
  ];
  for (const [q, o, why] of cases) assert.deepEqual(read(q, o), { decline: why }, q);
  // An optional field left out is no opinion; given, it must agree.
  assert.ok(read("how much cash did I spend in November", { measure: "spent", period: "2026-11" }).answer);
  assert.ok(read("how much cash did I spend in November", { measure: "spent", period: "2026-11", payment: "cash" }).answer);
});

test("what is counted comes from the app's reading, never from the model's", () => {
  // Even if a query reached the count unchecked, the spans and filters
  // counted are the app's own reading of the question.
  const q = "how much did I spend on Food in October";
  const r = runQuery(q, query({ measure: "spent", categories: ["Food"], period: "2026-11" }), reading(q, "spent"), DATA);
  assert.match(r.answer, /in October 2026/);
  assert.match(r.counted, /in October 2026/);
});

test("the reader answers kinds of question tier 1 has no shape for, from the app's own figures", () => {
  const cases = [
    ["how much is in my savings account", { measure: "account_balance", account: "Riverbank Savings" }, /^Your Riverbank Savings balance is \$12,000\.00\.$/],
    ["how much cash do I have", { measure: "account_balance", account: "Cash" }, /^Your Cash balance is \$120\.00\.$/],
    ["what's the balance on my Northstar card", { measure: "account_balance", account: "Northstar Rewards Credit" }, /^You owe \$2,310\.55 on Northstar Rewards Credit\.$/],
    ["am I over budget on food", { measure: "budget", categories: ["Food"] }, /^Food: \$540\.80 of \$450\.00, over by \$90\.80 in December 2026 so far\.$/],
    ["what bills are due in the next 10 days", { measure: "bills_due" }, /Tunebox \$10\.99 on 22 December\. \$10\.99 in total\. 1 bill has no date set/],
    ["how much interest did I earn on my savings this year", { measure: "interest", account: "Riverbank Savings", period: "this_year" }, /^It recorded \$451\.00 of interest earned on Riverbank Savings in 2026 so far\.$/],
    ["how are my investments doing", { measure: "portfolio" }, /worth \$8,450\.20\. Today they are down \$35\.10 \(0\.41%\)\. Overall they are up \$1,450\.20 on the \$7,000\.00 they cost\./],
    ["where do I spend the most money this year", { measure: "top_places", period: "this_year" }, /^Most at Oakview Rentals \(\$17,400\.00, 12 purchases\), then Greenleaf Market/],
    ["which month this year did I spend the most", { measure: "top_months", period: "this_year" }, /^Highest was October 2026 \(\$2,693\.67\)/],
    ["how many purchases over $200 did I make this year", { measure: "count", period: "this_year", min_amount: 200 }, /^13 transactions, only purchases over \$200\.00 in 2026 so far\.$/],
    ["what percent of my spending was entertainment this year", { measure: "share", categories: ["Entertainment"], period: "this_year" }, /was 0\.5% of everything/],
    ["what's my daily average spend over the past 2 weeks", { measure: "per_day", period: "last_14_days" }, /\$48\.72 a day over the 14 days from 7 December 2026 to 20 December 2026/],
    ["how much do I spend on food in a typical month this year", { measure: "per_month", categories: ["Food"], period: "this_year" }, /11 complete months from January 2026 to November 2026/],
  ];
  for (const [q, o, want] of cases) {
    const r = read(q, o);
    assert.ok(r.answer, `${q}: ${r.decline}`);
    assert.match(r.answer, want, q);
  }
  // Only the app's own interest rows count, never a typed-in correction.
  assert.doesNotMatch(read("how much interest did I pay this year", { measure: "interest", period: "this_year" }).answer, /\$546\.00/);
});

test("gaps found by the live runs stay closed", () => {
  // A landlord is not a shop: a ranking of places is not an answer to "shop".
  assert.deepEqual(read("where do I shop the most", { measure: "top_places" }), { decline: "shops" });
  assert.deepEqual(read("which stores do I spend the most at", { measure: "top_places" }), { decline: "shops" });
  assert.ok(read("what were my top places to spend money this year", { measure: "top_places", period: "this_year" }).answer);
  // A number left unread is a request the query cannot hold.
  assert.equal(reading("what were my 5 biggest purchases this year").reason, "word:5");
  // "at work" narrows a question.
  assert.equal(reading("how much did I spend on lunch at work").reason, "unknown place");
  // A per-month average needs whole months at both ends.
  assert.deepEqual(read("how much did I spend a month between October 1 and November 15", { measure: "per_month", period: "dates" }), { decline: "cannot" });
  // A bill stuck in the past on a schedule with no set gap is said, not dropped.
  const data = { ...DATA, subscriptions: [...DATA.subscriptions, { name: "Odd Club", amount: 5, billing_cycle: "other", is_active: true, next_renewal: "2026-11-02" }] };
  const qy = query({ measure: "bills_due" });
  const r = runQuery("what bills are due in the next 10 days", qy, reading("what bills are due in the next 10 days", "bills_due"), data);
  assert.match(r.answer, /1 bill is past its date on a schedule with no set gap, so is not listed\./);
  // A comparison word inside a date phrase still counts as one.
  assert.ok(read("October vs September spending", { measure: "compare", period: "2026-10", period2: "2026-09" }).answer);
  // A trend uses its own months, whatever spans the model adds.
  assert.match(read("has my food spending gone up lately", { measure: "trend", categories: ["Food"], period: "last_3_months", period2: "this_month" }).answer, /^Food spending is (up|down|level)/);
});

test("a narrower word counts its whole category only in a sum, and says so", () => {
  const r = read("how much did I spend at restaurants this month", { measure: "spent", categories: ["Food"], period: "this_month" });
  assert.match(r.answer, /on Food \(everything recorded under Food, not only what you named\) in December 2026/);
  assert.match(r.counted, /not only what you named/);
  assert.deepEqual(read("what was my biggest grocery purchase this month", { measure: "biggest", categories: ["Food"], period: "this_month" }), { decline: "narrower" });
  const whole = read("how much did I spend on food this month", { measure: "spent", categories: ["Food"], period: "this_month" });
  assert.doesNotMatch(whole.answer, /not only what you named/);
});

test("the reply format only allows real categories, places, accounts and spans", () => {
  const periods = periodValues(DATA.today);
  const schema = querySchema({ categories: CATEGORIES_PRESENT, names: NAMES, accounts: DATA.accounts.map((a) => a.label), periods });
  assert.deepEqual(schema.properties.measure.enum, Object.keys(MEASURES));
  assert.deepEqual(schema.properties.categories.items.enum, CATEGORIES_PRESENT);
  assert.deepEqual(schema.properties.places.items.enum, NAMES);
  assert.ok(schema.properties.account.enum.includes("Riverbank Savings"));
  assert.ok(periods.all.includes("2026-Q3") && periods.all.includes("2026-summer") && periods.all.includes("dates"));
  assert.ok(!periods.all.includes("2027-01"));
  // Places, categories, account and spans are required, so the model cannot
  // skip one the question named; the rest the app reads itself.
  for (const k of ["measure", "categories", "places", "other_places", "account", "period", "period2", "left_out"]) assert.ok(schema.required.includes(k), k);
  const prompt = queryPrompt("how much on food", { categories: CATEGORIES_PRESENT, names: NAMES, accounts: ["Cash"], today: DATA.today });
  assert.match(prompt, /Today is 2026-12-20, a sunday/);
  assert.match(prompt, /"November" is 2026-11/);
});

test("an open question that asks for a figure is declined, and advice is left to the written answer", () => {
  for (const q of ["how much did I spend on gifts for my mom", "what did I spend at the farmers market", "list my biggest regrets"]) assert.ok(ASKS_FOR_FIGURE.test(q), q);
  for (const q of ["why is my spending so high", "give me tips for saving"]) assert.ok(!ASKS_FOR_FIGURE.test(q), q);
  for (const q of ["should I pay off my card first", "can I afford a new car", "how can I save more"]) assert.ok(ADVICE.test(q), q);
  assert.ok(!ADVICE.test("what bills are due next week"));
  assert.match(declineMessage("figure"), /cannot count exactly/);
});

test("the written path is told today's date and the days its records cover", () => {
  const { context, checks } = buildVerifiedContext({ expenses: DATA.expenses, subscriptions: DATA.subscriptions, today: DATA.today });
  assert.equal(context.today, "2026-12-20");
  assert.deepEqual(context.records_cover, { from: "2026-07-01", to: "2026-12-20" });
  assert.equal(context.window_count, checks.counts[0]);
  assert.ok(context.place_counts["Metro Fuel"] > 0);
  assert.ok(checks.dates.includes("2026-12-20"));
});

test("a written answer's counts and dates are checked against the records", () => {
  const { context, allowed, checks } = buildVerifiedContext({ expenses: DATA.expenses, subscriptions: DATA.subscriptions, today: DATA.today });
  const real = context.place_counts["Metro Fuel"];
  const wrong = real + 3;
  assert.equal(verifyAnswerFigures(`You filled up at Metro Fuel ${real} times.`, allowed, checks).ok, true);
  assert.equal(verifyAnswerFigures(`You filled up at Metro Fuel ${wrong} times.`, allowed, checks).ok, false);
  const day = context.transactions[0].date;
  assert.equal(verifyAnswerFigures(`Your last one was on ${day}.`, allowed, checks).ok, true);
  assert.equal(verifyAnswerFigures("Your last one was on 2026-12-25.", allowed, checks).ok, false);
  assert.equal(verifyAnswerFigures("Your last one was on December 25.", allowed, checks).ok, false);
  // Ordinary prose is not a count.
  assert.deepEqual(statedCounts("once your card is paid off, the last 6 months look better"), []);
  // Old callers that pass no checks behave as before.
  assert.equal(verifyAnswerFigures(`You filled up ${wrong} times.`, allowed).ok, true);
});

function fakeFetch(body) {
  return async () => new Response(JSON.stringify(body) + "\n", { status: 200, headers: { "Content-Type": "application/x-ndjson" } });
}

test("a written answer cut off at the length limit is refused", async () => {
  const realFetch = globalThis.fetch;
  try {
    globalThis.fetch = fakeFetch({ response: "| 2026-07-07 | 4.02 |", done: true, done_reason: "length" });
    await assert.rejects(askGemma("how much on food", {}, { endpoint: "http://x" }), QaCutOffError);
    assert.deepEqual(await generatePortfolioRecap("p", [], { endpoint: "http://x" }), { reason: "cut_off" });
    globalThis.fetch = fakeFetch({ response: "You spent about $5 on Food.", done: true, done_reason: "stop" });
    assert.equal(await askGemma("how much on food", {}, { endpoint: "http://x" }), "You spent about $5 on Food.");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("a short model reply comes back as an object, and a cut-off or malformed one is refused", async () => {
  const realFetch = globalThis.fetch;
  const want = query({ measure: "spent", categories: ["Food"], period: "last_month" });
  try {
    globalThis.fetch = async () => Response.json({ response: JSON.stringify(want), done: true, done_reason: "stop" });
    assert.deepEqual(await gemmaJson("p", {}, { endpoint: "http://x" }), want);
    globalThis.fetch = async () => Response.json({ response: '{"measure":"spe', done: true, done_reason: "length" });
    await assert.rejects(gemmaJson("p", {}, { endpoint: "http://x" }));
    globalThis.fetch = async () => Response.json({ response: "not json", done: true, done_reason: "stop" });
    await assert.rejects(gemmaJson("p", {}, { endpoint: "http://x" }));
    globalThis.fetch = async () => Response.json({ response: "[1,2]", done: true, done_reason: "stop" });
    await assert.rejects(gemmaJson("p", {}, { endpoint: "http://x" }));
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("the Ask button reads before it writes, and never writes a figure question", () => {
  const handler = slice(APP, '$("qaAskBtn").onclick = async () => {', "\n};");
  const at = (s) => handler.indexOf(s);
  assert.ok(at("answerQuestion(question") > -1 && at("answerQuestion(question") < at("answerByReading(question"), "tier 1 first");
  assert.ok(at("answerByReading(question") < at("lookupQaCache(question)"), "the reader before any written answer");
  assert.ok(at("answerByReading(question") < at("askGemma(question"));
  assert.match(handler, /if \(GEMMA_ENDPOINT && !ADVICE\.test\(question\)\)/);
  // A failed read stops; it does not fall through to a written answer.
  assert.match(slice(handler, "read = await answerByReading(question, liveFacts);", "if (read.answer)"), /return;/);
  assert.match(handler, /verifyAnswerFigures\(answer, allowed, checks\)/);

  const reader = slice(APP, "async function answerByReading(question, liveFacts) {", "\n}\n");
  const r = (s) => reader.indexOf(s);
  for (const step of ["gemmaJson(", "appReading(question", "checkQuery(question", "qaRowsFor(question", "runQuery(question"]) assert.ok(r(step) > -1, step);
  assert.ok(r("checkQuery(question") < r("qaRowsFor(question") && r("qaRowsFor(question") < r("runQuery(question"), "checked before counting");
  assert.match(reader, /if \(query\.measure === "open_question"\) return ASKS_FOR_FIGURE\.test\(question\) \? \{ decline: declineMessage\("figure"\) \} : \{ open: true \};/);
  assert.match(reader, /if \(why\) return \{ decline: declineMessage\(why\) \};/);
  // The figures the reader may state are the pages' own.
  assert.match(slice(APP, "function qaAccounts() {", "\n}"), /accountCurrentBalance\(a\)/);
  assert.match(slice(APP, "function qaBudgets() {", "\n}"), /budgetStatus\(budgets, sumBy\(allExpenses, "category", monthKey\(\)\)\)/);
  assert.match(slice(APP, "function qaPortfolio() {", "\n}"), /portfolioTotals\(investmentHoldings\(countable, pricedAssetFindings\(\)\), countable\)/);

  // The Q&A's net worth is the card's own.
  assert.match(slice(APP, "function qaBalances() {", "\n}"), /computeNetWorth\(netWorthAssets\(\), countableDebts\(\)\)/);
});

test("getting the model ready early sends nothing of the user's", () => {
  const today = new Date(2026, 11, 20);
  const opening = queryPromptOpening(today);
  const lists = { categories: ["Zebracat"], names: ["Zebraplace"], accounts: ["Zebrabank"], today };
  const prompt = queryPrompt("zebraquestion", lists);
  // The start of the real prompt exactly, or the model reads it all again.
  assert.ok(prompt.startsWith(opening) && opening.length > 1000);
  assert.doesNotMatch(opening, /zebra/i);
  assert.match(prompt.slice(opening.length), /^Their categories: Zebracat\./);
  const ready = slice(APP, "function readyQaModel() {", "\n}");
  assert.match(ready, /prompt: queryPromptOpening\(new Date\(\)\)/);
  assert.match(ready, /Date\.now\(\) - qaReadyAt < QA_READY_MS\) return/);
  assert.match(slice(APP, "async function loadReports() {", "\n}"), /readyQaModel\(\);/);
});

test("the question box offers no browser history, asks on Enter, and follows the monthly report", () => {
  const html = readFile("app/index.html");
  const box = html.match(/<(\w+) id="qaQuestion"[^>]*>/);
  assert.equal(box[1], "textarea");
  assert.match(box[0], /autocomplete="off"/);
  assert.match(slice(APP, '$("qaQuestion").addEventListener("keydown"', "\n});"), /ev\.key !== "Enter" \|\| ev\.isComposing[\s\S]*\$\("qaAskBtn"\)\.click\(\)/);
  const page = slice(html, '<div id="reportsView"', '<div id="investView"');
  const cards = [...page.matchAll(/<div class="card[^"]*" id="(\w+)"/g)].map((m) => m[1]);
  assert.equal(cards.indexOf("qaCard"), cards.indexOf("insightsCard") + 1);
  // The help picture and the tour go in the page's order.
  const diagram = slice(html, 'id="helpDiagramReports"', "</svg>");
  const rows = [...diagram.matchAll(/<text[^>]*>([^<]+)</g)].map((m) => m[1]);
  assert.equal(rows.indexOf("Ask about your money"), rows.indexOf("Monthly report") + 1);
  assert.match(page, /<h2>Ask about your money<\/h2>/);
  const tour = readFile("app/tour.js");
  assert.ok(tour.indexOf('target: "qaCard"') > tour.indexOf('target: "reportTotals"') && tour.indexOf('target: "qaCard"') < tour.indexOf('target: "rptExpListCard"'));
  // The example in the box is about spending, and the app answers it by itself
  // for someone who has written down only a little too.
  const example = html.match(/id="qaQuestion"[^>]*placeholder="([^"]+)"/)[1];
  const food = DATA.expenses.filter((e) => e.category === "Food");
  for (const expenses of [DATA.expenses, food.slice(-1), []]) {
    assert.ok(answerQuestion(example, { ...DATA, expenses })?.answer, `${example} with ${expenses.length} expenses`);
  }
  assert.match(answerQuestion(example, DATA).answer, /^You spent \$[\d,.]+ on Food in November 2026/);
});
