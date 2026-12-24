// The Income tab: what came in this month, pay that keeps arriving but is not a
// source yet, and a source on a connected account. All figures are made up.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, read, slice, evaluate } from "./source.mjs";
import { detectRegularIncome, advanceIncomeDate } from "../app/income.js";
import { logSections } from "../app/export.js";
import { monthlyTotals } from "../app/charts.js";
import { TOUR_STEPS } from "../app/tour.js";

const got = (description, dates, amount = 1000, over = {}) => dates.map((occurred_at, i) => ({ id: `${description}${i}`, kind: "income", description, occurred_at, amount: typeof amount === "function" ? amount(i) : amount, account_id: "chk", ...over }));
const find = (activity, sources = [], today = "2031-03-20") => detectRegularIncome(activity, sources, today);

test("pay that keeps arriving is found with its rhythm, latest amount and next day", () => {
  const two = find(got("ACME PAYROLL PPD 8841", ["2031-02-07", "2031-02-21", "2031-03-07"], (i) => 1000 + i));
  assert.deepEqual(two.map((p) => [p.source, p.amount, p.cadence, p.next, p.accountId, p.count]), [["ACME PAYROLL PPD", 1002, "biweekly", "2031-03-21", "chk", 3]]);
  const twice = find(got("Acme pay", ["2031-01-31", "2031-02-14", "2031-02-28", "2031-03-14"]))[0];
  assert.equal(twice.cadence, "biweekly", "every other Friday");
  const month = find(got("Acme pay", ["2031-01-15", "2031-01-31", "2031-02-14", "2031-02-28", "2031-03-14"].map((d) => (d === "2031-03-14" || d === "2031-02-14" ? d.replace("14", "15") : d))))[0];
  assert.deepEqual([month.cadence, month.day1, month.day2, month.next], ["semimonthly", 15, 31, "2031-03-31"]);
  assert.equal(advanceIncomeDate(month.next, "semimonthly", 15, 31), "2031-04-15");
  assert.deepEqual(find(got("Lodger rent", ["2031-01-02", "2031-02-01", "2031-03-03"])).map((p) => [p.cadence, p.next]), [["monthly", "2031-04-03"]]);
  assert.equal(find(got("Shift pay", ["2031-03-01", "2031-03-08", "2031-03-15"]))[0].cadence, "weekly");
  // The digits a bank adds to each deposit are not part of the name.
  assert.equal(find(got("ACME 1", ["2031-02-07"]).concat(got("ACME 22", ["2031-02-21"]), got("ACME 333", ["2031-03-07"]))).length, 1);
});

test("nothing is offered that is not regular pay, or is a source already", () => {
  const dates = ["2031-02-07", "2031-02-21", "2031-03-07"];
  assert.deepEqual(find(got("From a friend", ["2031-01-03", "2031-02-20", "2031-03-02"])), []);
  assert.deepEqual(find(got("Acme pay", dates.slice(0, 2))), [], "twice is not a pattern");
  assert.deepEqual(find(got("Interest from Savings (from your bank)", dates)), []);
  assert.deepEqual(find(got("Dividend", dates, 5, { asset_id: "h1" })), []);
  assert.deepEqual(find(got("Money received", dates)), []);
  assert.deepEqual(find(got("Acme pay", dates), [], "2031-04-20"), [], "it stopped");
  const source = (over) => ({ source: "Paycheck", cadence: "biweekly", account_id: "chk", ...over });
  assert.deepEqual(find(got("ACME PAYROLL", dates), [source()]), [], "the same rhythm into the same account under another name");
  assert.deepEqual(find(got("ACME PAYROLL", dates), [source({ source: "Acme", cadence: "monthly", account_id: null })]), []);
  assert.equal(find(got("ACME PAYROLL", dates), [source({ account_id: "sav" })]).length, 1);
});

test("on a connected account the pay itself comes from the bank, and only the date moves on", async () => {
  const run = async (connected) => {
    const steps = [], src = { id: "i", source: "Acme", amount: 1000, cadence: "biweekly", next_expected: "2031-03-07", account_id: "chk", is_active: true };
    const once = { id: "o", source: "Bonus", amount: 50, cadence: "one_time", next_expected: "2031-03-01", account_id: "chk", is_active: true };
    const { autoLogDueIncome } = evaluate(slice(APP, "async function autoLogDueIncome() {", "\n}\n") + "\n}\n", {
      localDateISO: () => "2031-03-22", incomeSources: [src, once], incomeAutoLogBlocker: () => null, accounts: [], accountActivity: [], advanceIncomeDate,
      bankReports: () => connected, bankAlreadyHas: () => false, assetOfAccount: () => ({}), claimStep: (...a) => ({ claim: a[4] }), assetMove: () => ({ money: true }), activityStep: () => ({ row: true }),
      moneyTx: async (s) => { steps.push(s); return {}; }, loadAssets() {}, loadIncome() {}, loadAccountActivity() {}, toast() {},
    }, ["autoLogDueIncome"]);
    await autoLogDueIncome();
    return { next: src.next_expected, claims: steps.map((s) => s[0].claim), moved: steps.filter((s) => s.length > 1).length };
  };
  assert.deepEqual(await run(true), { next: "2031-04-04", claims: ["2031-03-21", "2031-04-04", false], moved: 0 });
  assert.deepEqual(await run(false), { next: "2031-04-04", claims: ["2031-03-21", "2031-04-04", false], moved: 3 });
});

test("the Income tab sits beside Spending and holds everything about money coming in", () => {
  const html = read("app/index.html");
  const tabs = [...slice(html, 'id="logSubTabs"', "</div>").matchAll(/data-subtab="(\w+)">(\w+)</g)].map((m) => [m[1], m[2]]);
  assert.deepEqual(tabs, [["logSubSpending", "Spending"], ["logSubIncome", "Income"], ["logSubBills", "Bills"], ["logSubOverview", "Overview"]]);
  const at = (id) => { assert.equal(html.split(`id="${id}"`).length, 2, id); return html.indexOf(`id="${id}"`); };
  const order = ["logSubSpending", "logSubIncome", "moneyInCard", "regularIncomeCard", "incomeSourcesCard", "incomeForm", "logSubBills", "logSubOverview", "netWorthCard", "accountsCard"].map(at);
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  for (const step of TOUR_STEPS.log) if (step.subtab) assert.ok(tabs.some(([id]) => id === step.subtab), step.subtab);
  assert.doesNotMatch(APP + html, /logSubMoney|Money tab/);
});

test("the saved file lists what came in on its own, once", () => {
  const activity = [...got("Acme pay", ["2031-03-07"]), { id: "t", kind: "transfer", description: "Moved", occurred_at: "2031-03-08", amount: 5, account_id: "chk" }];
  const rows = (title) => logSections({ activity }, () => "Checking").find((s) => s.title === title).rows;
  assert.deepEqual(rows("Money in"), [["2031-03-07", "Acme pay", "Checking", "1000.00"]]);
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

test("the Income tile on top of Log is what came in this month, the same as Money in", () => {
  const els = {};
  const $ = (id) => (els[id] ||= { textContent: "", classList: { toggle() {} }, insertAdjacentHTML() {} });
  const draw = (failed) => evaluate(slice(APP, "const MONEY_IN_ROWS = 100;", "\n}\n") + "\n}\n", {
    $, loadFailedOutright: () => failed, renderLoadError() {}, loadProblems: new Map(), bankAllowed: false, renderExpenseList() {}, renderRegularIncome() {},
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
