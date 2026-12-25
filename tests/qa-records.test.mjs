// Questions about what the app holds (app/qaRecords.js): accounts, debts,
// bills, pay, goals, budgets, investments, net worth over time. Made-up
// records throughout (qa-fixture.mjs, today is 2026-12-20).
import test from "node:test";
import assert from "node:assert/strict";
import { answerRecords, relatedRecords, recordsContext, nextDayOfMonth } from "../app/qaRecords.js";
import { answerQuestion, verifyAnswerFigures } from "../app/wiki.js";
import { slice, APP } from "./source.mjs";
import { DATA, BOOK } from "./qa-fixture.mjs";

const opts = { today: DATA.today };
const ask = (q, book = BOOK) => answerRecords(q, book, DATA, opts);
const related = (q, book = BOOK) => relatedRecords(q, book, DATA, opts);

const ANSWERED = [
  ["How many accounts do I have?", /^You have 5 accounts:\n• Riverbank Everyday Checking \(\$3,210\.40\)/],
  ["how many bank accounts do I have", /^You have 2 bank accounts: Riverbank Everyday Checking .*; Riverbank Savings/],
  ["how many accounts do I have at Riverbank", /^You have 2 accounts at Riverbank:/],
  ["which banks do I use", /^You use 2 banks: Riverbank and Northstar\.$/],
  ["do I have any student loans", /^You have no student loans recorded\.$/],
  ["how much money do I have", /^You have \$15,330\.40 in your bank accounts and cash:[\s\S]*net worth is \$26,770\.05\.$/],
  ["what's my total balance", /^You have \$15,330\.40 in your bank accounts and cash/],
  ["how much is in my savings account", /^Your Riverbank Savings balance is \$12,000\.00\.$/],
  ["how much do I have in checking and savings", /^You have \$15,210\.40 across 2 accounts/],
  ["how much is my car worth", /^Blue hatchback is recorded at \$11,500\.00\.$/],
  ["how much do I owe on my credit card", /^You owe \$2,310\.55 on Northstar Rewards Credit\.$/],
  ["how much do I owe on the car", /^You owe \$6,200\.00 on Lakeside Auto Loan\.$/],
  ["who do I owe money to", /^You owe \$8,510\.55 across 2/],
  ["what's the APR on my Northstar card", /charges 24\.99% a year/],
  ["which debt has the highest interest rate", /^Northstar Rewards Credit, at 24\.99%\.$/],
  ["how much credit do I have left", /^You have \$5,689\.45 left to use/],
  ["how much of my credit limit am I using", /^You are using 28\.9% of the limit/],
  ["what's the minimum payment on my credit card", /is \$65\.00 a month/],
  ["when is my credit card due", /due on 12 January 2027/],
  ["when will I pay off my car loan", /paid off in 28 months \(April 2029\), with \$412\.30 of interest/],
  ["how much have I paid toward my car loan this year", /^You paid \$240\.00 toward Lakeside Auto Loan in 2026 so far, over 1 payment\.$/],
  ["when did I last pay my credit card", /\$450\.00 on 12 December 2026/],
  ["how many subscriptions do I have", /^You have 3 bills and subscriptions/],
  ["when does Tunebox renew", /due on 22 December 2026 \(\$10\.99\)/],
  ["which account pays for Streamly", /is paid from Northstar Rewards Credit/],
  ["what do my bills cost a year", /\$35\.23 a month, which is \$422\.76 a year/],
  ["what's my salary", /^The app keeps no fixed pay, only what has come in: \$[\d,.]+ in December 2026 so far, \$4,200\.00 in November 2026, \$4,200\.00 in October 2026 and \$4,200\.00 in September 2026\.$/],
  ["how much do I make a month", /^The app keeps no fixed pay, only what has come in/],
  ["when do I get paid next", /^The app doesn't guess when pay will arrive\. The latest was \$2,100\.00 on \d+ December 2026 \(Acme paycheck\)\.$/],
  ["what are my income sources", /^The app keeps no list of income sources, only what has come in/],
  ["how much have I saved for my Lisbon trip", /^Lisbon trip: \$900\.00 of \$2,400\.00 saved \(38%\)/],
  ["what's my food budget", /^Food \$450\.00 a month, \$540\.80 spent so far\.$/],
  ["how much is left in my food budget", /^Food: \$540\.80 of \$450\.00 spent, \$90\.80 over\.$/],
  ["how much is safe to spend", /^Nothing is safe to spend .* \$401\.79 short/],
  ["how many shares of Apple do I have", /^You have 20 shares of Apple \(AAPL\), worth \$6,000\.00/],
  ["how much have I made on Apple", /is up \$1,000\.00 \(20\.0%\) on the \$5,000\.00 you paid/],
  ["what's my best performing stock", /^Vanguard Total Stock Market ETF \(VTI\), up \$450\.20/],
  ["how much can I still contribute to my IRA this year", /\$4,500\.00 left/],
  ["how much did I make selling stocks this year", /^You made \$80\.00 from 1 sale/],
  ["how much did I transfer to savings last month", /^You moved \$500\.00 into Riverbank Savings in November 2026/],
  ["has my net worth gone up since June", /^Your net worth was \$23,000\.00 on 30 June 2026 and is \$26,770\.05 now, so it is up \$3,770\.05\.$/],
  ["what was my net worth in June", /^Your net worth was \$23,000\.00 on 30 June 2026/],
  ["how many trips did I take this year", /^You have 1 trip: Quebec 2026/],
];

test("questions about what the app holds are answered from the records", () => {
  for (const [q, want] of ANSWERED) {
    const a = ask(q);
    assert.ok(a?.answer, `no answer: ${q}`);
    assert.match(a.answer, want, q);
    assert.ok(a.counted, `says nothing about what it counted: ${q}`);
    assert.doesNotMatch(a.answer + a.counted, /undefined|NaN|null| - |\u2014/, q);
  }
});

test("one word nobody accounted for means no answer", () => {
  for (const [q] of ANSWERED) {
    const words = q.replace(/\?$/, "").split(" ");
    for (const extra of ["foreign", "husband's"]) {
      const odd = [...words.slice(0, -1), extra, words.at(-1)].join(" ");
      assert.equal(ask(odd)?.answer, undefined, odd);
    }
  }
});

const REFUSED = [
  "how many joint accounts do I have", "how many accounts do I have over $1,000", "how many accounts did I close",
  "how many accounts does my wife have", "how many accounts do I have at Fidelity", "how much is in my Fidelity account",
  "what's the balance on my Lakeside savings", "how much did I spend from my checking account last month",
  "how much did I pay on my Northstar card in November", "how much did I put on my credit card last month",
  "what was my checking balance in June", "how much money did I have last month", "how much will I have in savings next year",
  "how much did I pay for my car", "how much do I owe my brother", "what is a good credit limit", "how many shares of Tesla do I have",
  "what will Apple be worth next year", "how much have I made on Apple this month", "which subscriptions don't I use",
  "what bills did I pay last month", "how much do I owe in taxes", "what's my average account balance", "how much should I have in savings",
  "how much can I spend this week", "how many purchases did I make on my Northstar card", "how much did I have in savings in January",
  "how much did my savings grow this year", "when will I pay off my car loan if I pay $500 a month", "how much did Streamly cost me in 2025",
  "how much more is my car loan than my credit card", "how many bills are over $100",
];

test("a question it cannot answer exactly gets no figure called exact", () => {
  for (const q of REFUSED) assert.equal(ask(q)?.answer, undefined, q);
});

test("a word in a name does not make a question about that record", () => {
  // "Total" is in the fund's name, "Food" is a budget.
  assert.doesNotMatch(ask("what's my total balance").answer, /VTI/);
  assert.equal(ask("how much is Food"), null);
  // Typed in capitals it is the ticker; as a word it is not.
  const book = { ...BOOK, holdings: [{ ...BOOK.holdings[0], symbol: "ALL", company: null, label: "ALL" }] };
  assert.match(ask("how much is ALL worth", book).answer, /shares of ALL/);
  assert.equal(ask("how much is all worth", book), null);
});

test("something typed in without a kind is never denied", () => {
  const loan = { ...BOOK.money.at(-1), type: "loan" };
  const named = (label) => ({ ...BOOK, money: [...BOOK.money.slice(0, -1), { ...loan, label }] });
  assert.match(ask("how much do I owe on my car loan", named("Car loan")).answer, /^You owe \$6,200\.00 on Car loan\.$/);
  assert.match(ask("how much do I owe on my car loan", named("Toyota")).answer, /no car loans recorded\. Recorded without saying what kind: Toyota \(\$6,200\.00 owed\)/);
});

test("a goal called Car is meant when the question is about saving", () => {
  const book = { ...BOOK, goals: [{ ...BOOK.goals[0], name: "Car" }] };
  assert.match(ask("how much have I saved for a car", book).answer, /^Car: \$4,000\.00 of \$10,000\.00 saved/);
  assert.match(ask("how much is my car worth", book).answer, /^Blue hatchback/);
});

test("nothing owed, no records and no net worth history are said plainly", () => {
  const empty = { ...BOOK, money: [], bills: [], goals: [], budgets: [], holdings: [], trips: [], tracked: [], snapshots: [], safe: null };
  assert.match(ask("how many accounts do I have", empty).answer, /^You have no accounts recorded\.$/);
  assert.match(ask("am I in debt", empty).answer, /You owe nothing/);
  assert.match(ask("how is my net worth changing", empty).answer, /No net worth has been recorded yet/);
  assert.match(ask("how much is safe to spend", empty).answer, /needs at least one budget/);
  // The history is only asked for by a question that needs it.
  const { snapshots, ...rest } = BOOK;
  assert.deepEqual(ask("how is my net worth changing", rest), { needs: "snapshots" });
  assert.ok(ask("how many accounts do I have", rest).answer);
});

test("a stand-in from the records is labelled as not the answer, and never given for purchases", () => {
  assert.match(related("how many joint accounts do I have"), /^You have 5 accounts/);
  assert.equal(related("how many shares of Tesla do I have"), null);
  const purchases = new RegExp(APP.match(/const ABOUT_PURCHASES = \/(.*)\/i;/)[1], "i");
  for (const q of ["how much did I put on my card", "what was my biggest purchase on my credit card", "how much did I spend on my car this year"]) assert.match(q, purchases);
  for (const q of ["how many joint accounts do I have", "is my card maxed"]) assert.doesNotMatch(q, purchases);
  const handler = slice(APP, '$("qaAskBtn").onclick = async () => {', "\n};");
  assert.match(handler, /ABOUT_PURCHASES\.test\(question\) \? null : relatedRecords/);
  assert.match(slice(APP, "function showQaAnswer(", "\n}"), /kind === "related"\s*\? "Not an exact answer\./);
  // Exact answers come before anything a model has a hand in.
  assert.ok(handler.indexOf("answerRecords(") < handler.indexOf("answerByReading("));
});

test("the records handed to a written answer check out, and name no stock", () => {
  const holds = recordsContext(BOOK);
  assert.doesNotMatch(JSON.stringify(holds.context), /AAPL|VTI|NVDA|Apple|Vanguard/);
  const checks = { counts: holds.counts, dates: holds.dates };
  assert.ok(verifyAnswerFigures("Your card charges 24.99% on $2,310.55, more than the 4.1% your savings pay, and is due 12 January 2027.", holds.figures, checks).ok);
  assert.equal(verifyAnswerFigures("Your card charges 19.99%.", holds.figures, checks).ok, false);
  assert.match(slice(APP, '$("qaAskBtn").onclick = async () => {', "\n};"), /allowed\.push\(\.\.\.holds\.figures\)/);
});

test("the book is built from the functions the pages use", () => {
  const book = slice(APP, "function qaBook(", "\n}");
  for (const f of ["netWorthAssets()", "countableDebts()", "countableInvestmentAssets()", "pricedAssetFindings()", "safeToSpend(", "sinkingFundStatus(", "yearlyLimits(today)", "payoffProjection(", "monthlyAmount("]) {
    assert.ok(book.includes(f), f);
  }
  assert.match(book, /if \(a\.archived_at \|\| !row\) continue;/);
});

test("a quarterly or half-yearly bill is spread over its months, not charged every one", () => {
  const sub = (name, amount, billing_cycle) => ({ name, amount, billing_cycle, is_active: true });
  const data = { ...DATA, subscriptions: [sub("Quarterly", 90, "quarterly"), sub("Half", 60, "semiannual"), sub("Monthly", 35, "monthly")] };
  assert.match(answerQuestion("what do my subscriptions cost", data).answer, /cost \$75\.00 a month/);
  assert.match(answerQuestion("what is my biggest bill", data).answer, /Monthly, at \$35\.00/);
});

test("the next time a day of the month comes round", () => {
  assert.equal(nextDayOfMonth(20, new Date(2026, 11, 20)), "2026-12-20");
  assert.equal(nextDayOfMonth(19, new Date(2026, 11, 20)), "2027-01-19");
  assert.equal(nextDayOfMonth(31, new Date(2027, 1, 3)), "2027-02-28");
  assert.equal(nextDayOfMonth(null, new Date()), null);
});
