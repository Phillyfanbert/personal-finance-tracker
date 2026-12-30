// The Income tab: one log of what came in, from the bank or typed in, with nothing
// that repeats and nothing expected in advance. Made-up figures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, read, slice, evaluate } from "./source.mjs";
import { forecastCashFlow } from "../app/cashflow.js";
import { logSections } from "../app/export.js";
import { monthlyTotals } from "../app/charts.js";
import { sortBankRows, defaultChoice } from "../app/bank.js";
import { TOUR_STEPS } from "../app/tour.js";

const got = (description, dates, amount = 1000, over = {}) => dates.map((occurred_at, i) => ({ id: `${description}${i}`, kind: "income", description, occurred_at, amount: typeof amount === "function" ? amount(i) : amount, account_id: "chk", ...over }));

test("pay that has come in on a schedule is still not expected again, anywhere", () => {
  const at = forecastCashFlow({ id: "chk", linked_asset_id: "a" }, 500, [{ is_active: true, next_renewal: "2031-03-25", account_id: "chk", amount: 40, billing_cycle: "monthly" }], 30, new Date(2031, 2, 20));
  assert.deepEqual(at.map((p) => p.balance), [500, 460]);
  assert.equal(forecastCashFlow.length, 4, "it is not given any income to expect");
  assert.equal(APP.split("billsForecast(), 30)").length, 3, "the card and the saved file");
  const html = read("app/index.html");
  assert.doesNotMatch(html + APP + read("app/tour.js") + read("app/qaRecords.js"), /steady schedule|regular pay|usual amount/i);
  assert.equal(html.match(/Income and everyday spending are left out/g).length, 4, "the forecast says so");
});

test("any income can be added by hand, from both tabs, as often as it comes", async () => {
  const html = read("app/index.html");
  assert.match(html, /id="moneyInFromIncomeBtn">\+ Add income</);
  assert.match(html, /id="moneyInFromQuickBtn">Add income</);
  assert.doesNotMatch(html + APP, /Money received/);
  const els = {}, steps = [], $ = (id) => (els[id] ||= { value: "" });
  evaluate(slice(APP, '$("moneyInConfirmBtn").onclick = async () => {', "\n};\n") + "\n};\n", {
    $, accounts: [{ id: "chk", linked_asset_id: "a" }], flagField() {}, toast() {}, futureDateError: () => null, confirmLargeAmount: async () => true,
    moneyTx: async (s) => { steps.push(...s); return {}; }, assetOfAccount: () => ({ id: "a" }), assetMove: (a, delta) => ({ id: a.id, delta }), activityStep: (...row) => ({ row }),
    closeModal() {}, loadAssets: async () => {}, renderRecentTransactions() {},
  }, []);
  for (const [amount, name, date] of [["640.5", "Shift pay", "2031-03-07"], ["512", "Shift pay", "2031-03-19"], ["20", " ", "2031-03-19"]]) {
    Object.assign($("moneyInAmount"), { value: amount }); $("moneyInAccount").value = "chk"; $("moneyInDate").value = date; $("moneyInDesc").value = name;
    await $("moneyInConfirmBtn").onclick();
  }
  assert.deepEqual(steps.filter((s) => s.delta).map((s) => s.delta), [640.5, 512, 20]);
  assert.deepEqual(steps.filter((s) => s.row).map((s) => s.row), [["income", "Shift pay", 640.5, "2031-03-07", "chk"], ["income", "Shift pay", 512, "2031-03-19", "chk"], ["income", "Income", 20, "2031-03-19", "chk"]]);
});

test("there is nothing to set up for income, and nothing writes any down by itself", () => {
  const html = read("app/index.html");
  assert.doesNotMatch(html, /income source/i);
  assert.doesNotMatch(html + APP, /incomeForm|incAccount|autoLogDueIncome|incomeSources/);
  assert.doesNotMatch(APP, /from\("income"\)/);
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
  const $ = (id) => (els[id] ||= { textContent: "", classList: { toggle(name, on) { els[id][name] = on; } }, insertAdjacentHTML() {} });
  const draw = (failed) => evaluate(slice(APP, "const LOG_ROWS = 100;", "$(\"moneyInReviewBtn\").onclick"), {
    $, loadFailedOutright: () => failed, renderLoadError() {}, loadProblems: new Map(), bankAllowed: false, pendingBankRows: () => [], renderExpenseList() {},
    loggedIncomeActivity: () => [...got("Acme pay", ["2031-03-07", "2031-03-21"], 1000.1), ...got("Acme pay", ["2031-02-21"], 900)],
    lastMonths: () => ["2031-02", "2031-03"], monthLabel: (m) => m, monthlyTotals, fmt: (n) => `$${n.toFixed(2)}`,
  }, ["renderMoneyIn"]).renderMoneyIn();
  draw(false);
  assert.deepEqual([els.incomeMonth.textContent, els.moneyInMonth.textContent], ["$2000.20", "$2000.20"]);
  assert.deepEqual([els.incomeMonth["amt-in"], els.moneyInMonth["amt-in"]], [true, true], "green once something came in");
  assert.equal(els.moneyInNote.textContent, "2 deposits so far. 2031-02 was $900.00.");
  draw(true);
  assert.equal(els.incomeMonth.textContent, "-", "a list that did not load is not $0");
  assert.equal(els.incomeMonth["amt-in"], false);
  assert.match(read("app/index.html"), />Income this month<\/div><div class="big" id="incomeMonth">/);
});

test("the Expense log is only purchases, newest first, and never says $0 for a list that did not load", () => {
  const els = {}, drawn = [], failed = [];
  const $ = (id) => (els[id] ||= { textContent: "", more: "", insertAdjacentHTML(_, h) { this.more = h; } });
  const rows = Array.from({ length: 130 }, (_, i) => ({ id: `e${i}`, amount: i === 0 ? -5 : 2, occurred_at: i < 40 ? "2031-03-09" : "2031-02-09" }));
  const draw = (over) => evaluate(slice(APP, "const LOG_ROWS = 100;", "// ---- INCOME LOG"), {
    $, loadFailedOutright: () => false, renderLoadError: (id) => failed.push(id), loadProblems: new Map(), loadExpenses() {}, pendingBankRows: () => [], allExpenses: rows, monthlyTotals,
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

test("income added by hand and then sent by the bank counts once", () => {
  const typed = got("Corner Cafe shift", ["2031-03-07"], 640.5);
  const sorted = (over) => sortBankRows({
    rows: [{ id: "r", bank_account_id: "b", status: "new", amount: -640.5, posted_on: "2031-03-07", bought_on: "2031-03-07", name: "CORNER CAFE PAY 771", merchant: null, bank_category: "INCOME_WAGES", ...over }],
    bankAccounts: [{ id: "b", side: "asset", account_id: "chk" }], accounts: [{ id: "chk", type: "bank", linked_asset_id: "a" }], expenses: [], activity: typed,
  });
  const all = (s) => Object.values(s).filter(Array.isArray).flat();
  const same = all(sorted({})).find((i) => i.row.id === "r");
  assert.deepEqual([same.match?.id, same.match?.sure], [typed[0].id, true], "the same name and amount needs no asking");
  const other = all(sorted({ name: "R LOWE", posted_on: "2031-03-08", bought_on: "2031-03-08" })).find((i) => i.row.id === "r");
  assert.deepEqual([other.match?.id, other.match?.sure, defaultChoice(other)], [typed[0].id, false, "same"], "under another name it is shown as already there");
  const more = all(sorted({ amount: -88 })).find((i) => i.row.id === "r");
  assert.deepEqual([more.match, defaultChoice(more)], [null, "income"], "a different amount is new money");
});

test("income is green with a plus, spending keeps the normal colour with a minus, and money that only moved has neither", () => {
  const el = { querySelectorAll: () => [] };
  const { renderExpenseList, csvFlow, amtText, amtClass } = evaluate(slice(APP, "const fmt = (n) => {", "// Same numeric formatting as fmt()") + slice(APP, "function renderExpenseList(", "\n}\n") + "\n}\n", {
    $: () => el, esc: String, acctName: () => "Checking", ACTIVITY_LABEL: {}, NON_UNDOABLE_ACTIVITY_KINDS: new Set(["account_created"]),
    selectedTxnIds: new Set(), accountTypeLabel: String, tripName: () => "", originalAmountLabel: () => "",
  }, ["renderExpenseList", "csvFlow", "amtText", "amtClass"]);
  const shown = (row) => { renderExpenseList("list", [{ description: "x", occurred_at: "2031-03-07", ...row }], ""); return el.innerHTML.match(/<span class="(amt[^"]*)">([^<]*)</).slice(1); };
  assert.deepEqual(shown({ kind: "income", amount: 500 }), ["amt amt-in", "+$500.00"]);
  assert.deepEqual(shown({ amount: 14, category: "Food" }), ["amt", "-$14.00"]);
  assert.deepEqual(shown({ amount: "-1214.5", category: "Food" }), ["amt amt-in", "+$1,214.50"], "money back on a purchase");
  assert.deepEqual(shown({ amount: 0 }), ["amt", "$0.00"], "nothing is not a gain");
  for (const kind of ["transfer", "liability_payment", "asset_adjust", "owed_adjust", "contribution", "holding_sale"]) {
    assert.deepEqual(shown({ kind, amount: 60 }), ["amt", "$60.00"], kind);
    assert.deepEqual(shown({ kind, amount: -60 }), ["amt", "$60.00"], kind);
  }
  assert.deepEqual(shown({ kind: "account_created", amount: 0 }), ["amt", ""]);
  assert.deepEqual([{ kind: "income", amount: 9 }, { kind: "expense", amount: 9 }].map((n) => [amtClass(csvFlow(n)), amtText(csvFlow(n))]), [["amt amt-in", "+$9.00"], ["amt", "-$9.00"]], "the same before a file is saved");
  assert.match(read("app/index.html"), /\.amt-in \{ color: var\(--ok\); \}/);
});

test("a row from the bank is coloured by what it is set to, not by which way it went", () => {
  const show = (amount, choice) => evaluate(slice(APP, "const fmt = (n) => {", "// Same numeric formatting as fmt()") + slice(APP, "function bankItemHtml(", "\n}\n") + "\n}\n", {
    bankPick: () => ({ choice, other: "" }), shortDay: String, acctName: String, bankRefusals: new Map(), choicesFor: () => [], esc: String, otherAccounts: () => [], debtsOnTheirOwn: () => [],
    countableDebts: () => [], accounts: [], acctLabel: String, debtOnItsOwn: String,
  }, ["bankItemHtml"]).bankItemHtml({ id: "1", name: "x", amount, date: "2031-03-07", account: "a" }).match(/<span class="(amt[^"]*)">([^<]*)</).slice(1);
  assert.deepEqual(show(-500, "income"), ["amt amt-in", "+$500.00"]);
  assert.deepEqual(show(14, "cat:Food"), ["amt", "-$14.00"]);
  assert.deepEqual(show(-14, "cat:Food"), ["amt amt-in", "+$14.00"], "a refund");
  assert.deepEqual(show(-500, "moved"), ["amt", "+$500.00"], "moved in from another account is not income");
  assert.deepEqual(show(500, "moved"), ["amt", "$500.00"]);
  assert.deepEqual(show(9, "interest"), ["amt", "$9.00"]);
});
