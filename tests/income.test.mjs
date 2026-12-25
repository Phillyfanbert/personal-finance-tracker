// The Income tab: one log of what came in, with nothing to set up. Pay that keeps
// arriving is worked out from it, for the forecast and the Q&A. Made-up figures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, read, slice, evaluate } from "./source.mjs";
import { detectRegularIncome, advanceIncomeDate, yearlyPay, hasAnyIncome } from "../app/income.js";
import { forecastCashFlow } from "../app/cashflow.js";
import { logSections } from "../app/export.js";
import { monthlyTotals } from "../app/charts.js";
import { TOUR_STEPS } from "../app/tour.js";

const got = (description, dates, amount = 1000, over = {}) => dates.map((occurred_at, i) => ({ id: `${description}${i}`, kind: "income", description, occurred_at, amount: typeof amount === "function" ? amount(i) : amount, account_id: "chk", ...over }));
const find = (activity, today = "2031-03-20") => detectRegularIncome(activity, today);

test("pay that keeps arriving is found with its rhythm, usual amount and next day", () => {
  const two = find(got("ACME PAYROLL PPD 8841", ["2031-02-07", "2031-02-21", "2031-03-07"], (i) => 1000 + i));
  assert.deepEqual(two.map((p) => [p.source, p.amount, p.cadence, p.next_expected, p.account_id]), [["ACME PAYROLL PPD", 1001, "biweekly", "2031-03-21", "chk"]]);
  const twice = find(got("Acme pay", ["2031-01-31", "2031-02-14", "2031-02-28", "2031-03-14"]))[0];
  assert.equal(twice.cadence, "biweekly", "every other Friday");
  const month = find(got("Acme pay", ["2031-01-15", "2031-01-31", "2031-02-14", "2031-02-28", "2031-03-14"].map((d) => (d === "2031-03-14" || d === "2031-02-14" ? d.replace("14", "15") : d))))[0];
  assert.deepEqual([month.cadence, month.semimonthly_day_1, month.semimonthly_day_2, month.next_expected], ["semimonthly", 15, 31, "2031-03-31"]);
  assert.equal(advanceIncomeDate(month.next_expected, "semimonthly", 15, 31), "2031-04-15");
  assert.deepEqual(find(got("Lodger rent", ["2031-01-02", "2031-02-01", "2031-03-03"])).map((p) => [p.cadence, p.next_expected]), [["monthly", "2031-04-03"]]);
  assert.equal(find(got("Shift pay", ["2031-03-01", "2031-03-08", "2031-03-15"]))[0].cadence, "weekly");
  // The digits a bank adds to each deposit are not part of the name.
  assert.equal(find(got("ACME 1", ["2031-02-07"]).concat(got("ACME 22", ["2031-02-21"]), got("ACME 333", ["2031-03-07"]))).length, 1);
});

test("nothing counts as regular pay that is not", () => {
  const dates = ["2031-02-07", "2031-02-21", "2031-03-07"];
  assert.deepEqual(find(got("From a friend", ["2031-01-03", "2031-02-20", "2031-03-02"])), []);
  assert.deepEqual(find(got("Acme pay", dates.slice(0, 2)), "2031-02-25"), [], "twice is not a pattern");
  assert.equal(find(got("Acme pay", dates), "2031-03-08").length, 1);
  assert.deepEqual(find(got("Interest from Savings (from your bank)", dates)), []);
  assert.deepEqual(find(got("Dividend", dates, 5, { asset_id: "h1" })), []);
  assert.deepEqual(find(got("Money received", dates)), []);
  assert.deepEqual(find(got("Acme pay", dates), "2031-04-20"), [], "it stopped");
});

test("one bonus does not become the usual pay", () => {
  const [pay] = find(got("Acme pay", ["2031-01-24", "2031-02-07", "2031-02-21", "2031-03-07"], (i) => [1000, 1010, 1005, 6000][i]));
  assert.equal(pay.amount, 1005);
  assert.equal(yearlyPay(pay), 26130);
  assert.equal(yearlyPay({ amount: 1000.1, cadence: "semimonthly" }), 24002.4);
});

test("the forecast expects regular pay by itself, only in the account it lands in", () => {
  const pay = find(got("Acme pay", ["2031-02-07", "2031-02-21", "2031-03-07"]));
  const at = (id) => forecastCashFlow({ id, linked_asset_id: "a" }, 500, [], pay, 30, new Date(2031, 2, 20)).map((p) => [p.date, p.balance]).slice(1);
  assert.deepEqual(at("chk"), [["2031-03-21", 1500], ["2031-04-04", 2500], ["2031-04-18", 3500]]);
  assert.deepEqual(at("sav"), []);
  assert.equal(APP.split("billsForecast(), regularPay(), 30)").length, 3, "the card and the saved file");
  assert.match(slice(APP, "function qaBook(", "\n}"), /income: regularPay\(\)/);
});

test("any deposit at all counts as having an income", () => {
  assert.equal(hasAnyIncome(got("Cash job", ["2031-03-07"], 20)), true);
  assert.equal(hasAnyIncome([]), false);
  assert.equal(hasAnyIncome([{ amount: 0 }, null]), false);
});

test("there is nothing to set up for income, and nothing writes any down by itself", () => {
  const html = read("app/index.html");
  assert.doesNotMatch(html, /income source/i);
  assert.doesNotMatch(html + APP, /incomeForm|incAccount|autoLogDueIncome|incomeSources/);
  assert.doesNotMatch(APP, /from\("income"\)/);
  // By hand, a file, a bank, interest, a dividend: every way income is written.
  assert.match(APP, /activityStep\("income", description, amount, date, accountId\)/);
});

test("the Income tab sits beside Spending and holds everything about money coming in", () => {
  const html = read("app/index.html");
  const tabs = [...slice(html, 'id="logSubTabs"', "</div>").matchAll(/data-subtab="(\w+)">(\w+)</g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(tabs, [["logSubSpending", "Spending"], ["logSubIncome", "Income"], ["logSubBills", "Bills"], ["logSubOverview", "Overview"]]);
  const at = (id) => { assert.equal(html.split(`id="${id}"`).length, 2, id); return html.indexOf(`id="${id}"`); };
  const order = ["logSubSpending", "recentHistoryCard", "expenseLogCard", "logSubIncome", "moneyInCard", "logSubBills", "logSubOverview", "netWorthCard", "accountsCard"].map(at);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  for (const step of TOUR_STEPS.log) if (step.subtab) assert.ok(tabs.some(([id]) => id === step.subtab), step.subtab);
  assert.doesNotMatch(APP + html, /logSubMoney|Money tab/);
});

test("the saved file lists what came in on its own, once", () => {
  const activity = [...got("Acme pay", ["2031-03-07"]), { id: "t", kind: "transfer", description: "Moved", occurred_at: "2031-03-08", amount: 5, account_id: "chk" }];
  const rows = (title) => logSections({ activity }, () => "Checking").find((s) => s.title === title).rows;
  assert.deepEqual(rows("Income log"), [["2031-03-07", "Acme pay", "Checking", "1000.00"]]);
  assert.deepEqual(rows("Other money movements").map((r) => r[1]), ["Moved"]);
});

test("taking a bank deposit or purchase out of the records puts it back in the bank's list at once", () => {
  const rows = [{ id: "1", activity_id: "a", expense_id: null }, { id: "2", activity_id: null, expense_id: "e" }, { id: "3", activity_id: "b", expense_id: null }];
  const { letGoOfBankRows, was } = evaluate(slice(APP, "let bankRowsLetGo = false;", "\n}\n") + "\n}\nconst was = () => bankRowsLetGo;", { bankRows: rows }, ["letGoOfBankRows", "was"]);
  letGoOfBankRows([{ op: "insert", table: "expenses", row: { id: "e" } }, { op: "update", table: "expenses", id: "e" }, { op: "delete", table: "trips", id: "a" }]);
  assert.equal(was(), false);
  letGoOfBankRows([{ op: "delete", table: "account_activity", id: "a" }, { op: "delete", table: "expenses", ids: ["e"] }]);
  assert.deepEqual(rows.map((r) => [r.activity_id, r.expense_id]), [[null, null], [null, null], ["b", null]]);
  assert.equal(was(), true);
  assert.match(slice(APP, "async function moneyTx(", "\n}\n"), /letGoOfBankRows\(real\)/);
});

test("the Income tile on top of Log is what came in this month, the same as the Income log", () => {
  const els = {};
  const $ = (id) => (els[id] ||= { textContent: "", classList: { toggle() {} }, insertAdjacentHTML() {} });
  const draw = (failed) => evaluate(slice(APP, "const LOG_ROWS = 100;", "$(\"moneyInReviewBtn\").onclick"), {
    $, loadFailedOutright: () => failed, renderLoadError() {}, loadProblems: new Map(), bankAllowed: false, renderExpenseList() {},
    loggedIncomeActivity: () => [...got("Acme pay", ["2031-03-07", "2031-03-21"], 1000.1), ...got("Acme pay", ["2031-02-21"], 900)],
    lastMonths: () => ["2031-02", "2031-03"], monthLabel: (m) => m, monthlyTotals, fmt: (n) => `$${n.toFixed(2)}`,
  }, ["renderMoneyIn"]).renderMoneyIn();
  draw(false);
  assert.deepEqual([els.incomeMonth.textContent, els.moneyInMonth.textContent], ["$2000.20", "$2000.20"]);
  assert.equal(els.moneyInNote.textContent, "2 deposits so far. 2031-02 was $900.00.");
  draw(true);
  assert.equal(els.incomeMonth.textContent, "-", "a list that did not load is not $0");
  assert.match(read("app/index.html"), />Income this month<\/div><div class="big" id="incomeMonth">/);
});

test("the Expense log is only purchases, newest first, and never says $0 for a list that did not load", () => {
  const els = {}, drawn = [], failed = [];
  const $ = (id) => (els[id] ||= { textContent: "", more: "", insertAdjacentHTML(_, h) { this.more = h; } });
  const rows = Array.from({ length: 130 }, (_, i) => ({ id: `e${i}`, amount: i === 0 ? -5 : 2, occurred_at: i < 40 ? "2031-03-09" : "2031-02-09" }));
  const draw = (over) => evaluate(slice(APP, "const LOG_ROWS = 100;", "// ---- INCOME LOG"), {
    $, loadFailedOutright: () => false, renderLoadError: (id) => failed.push(id), loadProblems: new Map(), loadExpenses() {}, allExpenses: rows, monthlyTotals,
    lastMonths: () => ["2031-02", "2031-03"], monthLabel: (m) => m, fmt: (n) => `$${n.toFixed(2)}`, renderExpenseList: (id, list, _m, options) => drawn.push([id, list.length, list[0].id, options]), ...over,
  }, ["renderExpenseLog"]).renderExpenseLog();
  draw();
  assert.deepEqual(drawn, [["expenseLogList", 100, "e0", undefined]]);
  assert.equal(els.expenseLogNote.textContent, "2031-03 so far: $73.00. 2031-02 was $180.00.");
  assert.match(els.expenseLogList.more, /newest 100 of 130/);
  draw({ loadFailedOutright: () => true });
  assert.deepEqual([failed, els.expenseLogNote.textContent, drawn.length], [["expenseLogList"], "", 1]);
  // Drawn from the same rows as the total on top, whenever they change.
  const load = slice(APP, "async function loadExpenses() {", "\n}\n");
  assert.equal(load.split("renderExpenseLog();").length, 3);
});
