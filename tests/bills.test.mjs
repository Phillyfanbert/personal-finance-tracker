// Bills on an account a connected bank reports on: the bank's charge is the
// record, and the app writes none of its own. Every name here is made up.
import test from "node:test";
import assert from "node:assert/strict";
import { APP, evaluate, read, slice } from "./source.mjs";
import { findBills, followBill, loanBillFor, namesBill } from "../app/bills.js";
import { sortBankRows, defaultChoice, debtsOnTheirOwn, isLoan, paymentReached } from "../app/bank.js";
import { safeToSpend } from "../app/budgets.js";
import { forecastCashFlow } from "../app/cashflow.js";

const bill = (over = {}) => ({ id: "b", name: "Brightline Electric", amount: 80, billing_cycle: "monthly", next_renewal: "2031-03-10", account_id: "chk", is_active: true, ...over });
const charge = (id, date, amount, text = "BRIGHTLINE ELECTRIC CO") => ({ id, date, amount, text });
const follow = (b, charges, today, ...rest) => followBill(b, charges, today, ...rest);

test("a bill moves on when its real charge is in, and takes that amount", () => {
  assert.deepEqual(follow(bill(), [charge("1", "2031-03-12", 112.4)], "2031-03-13"), { date: "2031-04-10", amount: 112.4 });
  assert.deepEqual(follow(bill(), [charge("1", "2031-03-10", 80)], "2031-03-10"), { date: "2031-04-10", amount: null }, "the same amount is nothing new");
  assert.deepEqual(follow(bill(), [charge("1", "2031-03-07", 90)], "2031-03-07"), { date: "2031-04-10", amount: 90 }, "charged a little early");
});

test("with no charge it waits, and after ten days goes on without one", () => {
  assert.equal(follow(bill(), [], "2031-03-09"), null);
  assert.equal(follow(bill(), [], "2031-03-20"), null, "the tenth day still waits");
  assert.deepEqual(follow(bill(), [], "2031-03-21"), { date: "2031-04-10", amount: null });
  // Last month's charge, already used for last month, is not this month's.
  assert.equal(follow(bill({ next_renewal: "2031-04-10" }), [charge("1", "2031-03-12", 112.4)], "2031-04-12"), null);
});

test("a long-overdue bill catches up through every charge, ending on the newest amount", () => {
  const charges = [charge("1", "2031-01-11", 70), charge("2", "2031-02-10", 95), charge("3", "2031-03-12", 60)];
  assert.deepEqual(follow(bill({ next_renewal: "2031-01-10" }), charges, "2031-03-15"), { date: "2031-04-10", amount: 60 });
});

test("a different purchase is never taken for the bill", () => {
  assert.equal(follow(bill(), [charge("1", "2031-03-11", 85, "GREENLEAF MARKET")], "2031-03-12"), null, "another place");
  assert.equal(follow(bill(), [charge("1", "2031-03-11", 900)], "2031-03-12"), null, "far too much for it");
  assert.equal(follow(bill(), [charge("1", "2031-03-11", -80)], "2031-03-12"), null, "money back");
  const prime = bill({ name: "Rivermart Plus", amount: 14.99 });
  assert.equal(follow(prime, [charge("1", "2031-03-11", 22.1, "RIVERMART MKTPLACE")], "2031-03-12"), null, "shopping at the same company");
  // Under a name of the person's own, the exact amount near the day is enough.
  assert.deepEqual(follow(bill({ name: "Phone plan", amount: 45 }), [charge("1", "2031-03-12", 45, "HORIZON WIRELESS")], "2031-03-13"), { date: "2031-04-10", amount: null });
  assert.equal(follow(bill({ name: "Phone plan", amount: 45 }), [charge("1", "2031-03-16", 45, "HORIZON WIRELESS")], "2031-03-17"), null);
});

test("two bills at one company keep their own charges", () => {
  const small = bill({ id: "s", name: "Pearcloud", amount: 5.99 }), big = bill({ id: "l", name: "Pearcloud", amount: 9.99 });
  const charges = [charge("1", "2031-03-10", 9.99, "PEARCLOUD.COM/BILL"), charge("2", "2031-03-10", 5.99, "PEARCLOUD.COM/BILL")];
  const used = new Set(), both = [small, big];
  assert.deepEqual(both.map((b) => follow(b, charges, "2031-03-11", used, both)), [{ date: "2031-04-10", amount: null }, { date: "2031-04-10", amount: null }]);
  assert.equal(used.size, 2);
  assert.equal(follow(small, charges.slice(0, 1), "2031-03-11", new Set(), both), null, "the bigger one's charge is not the smaller one's");
});

test("a bill's name is found in what the bank wrote, by its own words", () => {
  assert.ok(namesBill("Streamly", "STREAMLY.COM 866-555-0100 CA"));
  assert.ok(namesBill("Northwind Family Plan Subscription", "Northwind USA"));
  assert.ok(namesBill("Vista Plus", "VISTAPLUS"));
  assert.ok(!namesBill("Rent", "RENTAL CARS"));
  assert.ok(!namesBill("Water", "WATERLOO CAFE"));
  assert.ok(!namesBill("Monthly plan", "MONTHLY PLAN PAYMENT"), "words that fit any bill");
});

const spent = (name, dates, amount, over = {}) => dates.map((occurred_at, i) => ({ id: `${name}${i}`, merchant: name, description: name, occurred_at, amount: typeof amount === "function" ? amount(i) : amount, account_id: "chk", category: "Utilities", ...over }));
const today = new Date(2031, 2, 20);
const seen = (expenses, bills = [], codes) => findBills(expenses, bills, codes, today).map((c) => [c.merchant, c.amount, c.suggestedCycle, c.next, c.varies]);

test("a bill is offered after two charges, whatever they came to", () => {
  assert.deepEqual(seen(spent("Brightline Electric", ["2031-02-10", "2031-03-11"], (i) => 80 + i * 31)), [["Brightline Electric", 111, "monthly", "2031-04-11", true]]);
  assert.deepEqual(seen(spent("Streamly", ["2031-02-05", "2031-03-05"], 11.99, { category: "Subscriptions" })), [["Streamly", 11.99, "monthly", "2031-04-05", false]]);
  assert.deepEqual(seen(spent("Brightline Electric", ["2031-03-11"], 80)), [], "once is not a pattern");
  assert.deepEqual(seen(spent("Brightline Electric", ["2031-01-02", "2031-01-30"], 80)), [], "it has stopped");
});

test("shopping twice in the same place is not a bill", () => {
  assert.deepEqual(seen(spent("Greenleaf Market", ["2031-02-10", "2031-03-11"], (i) => 40 + i, { category: "Food" })), []);
  // The bank's own word for it beats the category it was filed under.
  const store = spent("Hammer House", ["2031-02-10", "2031-03-11"], (i) => 40 + i, { category: "Housing" });
  assert.deepEqual(seen(store, [], new Map(store.map((e) => [e.id, "HOME_IMPROVEMENT_HARDWARE"]))), []);
  const cover = spent("Shelter Mutual", ["2031-02-10", "2031-03-11"], (i) => 90 + i, { category: "Other" });
  assert.equal(seen(cover, [], new Map(cover.map((e) => [e.id, "GENERAL_SERVICES_INSURANCE"]))).length, 1);
  assert.equal(seen(cover).length, 0);
});

test("one already on the bills is not offered again, under its own name or the person's", () => {
  const rows = spent("Horizon Wireless", ["2031-02-10", "2031-03-11"], (i) => 45 + i);
  assert.equal(seen(rows).length, 1);
  assert.equal(seen(rows, [bill({ name: "Horizon" })]).length, 0);
  assert.equal(seen(rows, [bill({ name: "Phone plan", amount: 46 })]).length, 0, "the same amount from the same account");
  assert.equal(seen(rows, [bill({ name: "Phone plan", amount: 46, account_id: "card" })]).length, 1);
});

test("two subscriptions at one place are two bills, and three of the same amount is still found once", () => {
  const two = [...spent("Pearcloud", ["2031-02-03", "2031-03-03"], 2.99, { category: "Subscriptions" }), ...spent("Pearcloud", ["2031-02-17", "2031-03-17"], 9.99, { category: "Subscriptions" }).map((e) => ({ ...e, id: `${e.id}x` }))];
  assert.deepEqual(seen(two).map((c) => c[1]).sort(), [2.99, 9.99]);
  assert.deepEqual(seen(spent("Streamly", ["2031-01-05", "2031-02-05", "2031-03-05"], 11.99, { category: "Subscriptions" })), [["Streamly", 11.99, "monthly", "2031-04-05", false]]);
});

// ---- the app's own code around it ------------------------------------------

function app({ subscriptions, expenses = [], activity = [], connected = ["chk"], day = "2031-03-13" }) {
  const sent = [];
  const code = slice(APP, "const billFromBank = (sub)", "// Exact mirror of autoLogDueSubscriptions() above");
  const got = evaluate(code, {
    subscriptions, allExpenses: expenses, accountActivity: activity, accounts: [{ id: "chk", type: "bank", linked_asset_id: "a" }, { id: "own", type: "bank", linked_asset_id: "b" }],
    bankReports: (id) => connected.includes(id), billAutoLogBlocker: (s) => (!s.is_active ? "inactive" : !s.account_id ? "no_account" : !s.next_renewal ? "no_date" : null),
    localDateISO: () => day, followBill, moneyTx: async (steps) => { sent.push(...steps); return { error: null }; }, loadSubscriptions: async () => {}, toast() {},
    advanceRenewal: (d) => `${d.slice(0, 5)}${String(+d.slice(5, 7) + 1).padStart(2, "0")}${d.slice(7)}`, bankAlreadyHas: () => false, assetDeltaError: () => null, chargeRefusalReason: () => null,
    claimStep: (table, id, column, from, to) => ({ op: "update", table, id, set: { [column]: to }, expect: { [column]: from } }), chargeSteps: (id, amount) => [{ op: "asset", id, delta: -amount }],
    payBillTowardDebt: () => ({ paid: 1, steps: [{ op: "asset", id: "x", delta: -1 }] }), loadAssets: async () => {}, loadDebts: async () => {}, loadExpenses: async () => {}, loadAccountActivity: async () => {},
  }, ["autoLogDueSubscriptions", "billsForecast"]);
  return { ...got, sent };
}

test("the app writes no charge of its own for a bill its bank records, and still does for the rest", async () => {
  const mine = app({ subscriptions: [bill()] });
  await mine.autoLogDueSubscriptions();
  assert.deepEqual(mine.sent, [], "nothing in from the bank yet, so nothing at all");
  const other = app({ subscriptions: [bill({ account_id: "own" })] });
  await other.autoLogDueSubscriptions();
  assert.deepEqual(other.sent.map((s) => s.op), ["update", "insert", "asset"]);
  const loan = app({ subscriptions: [bill({ pays_liability_id: "l" })] });
  await loan.autoLogDueSubscriptions();
  assert.deepEqual(loan.sent, []);
});

test("the real charge moves the bill on without moving any money", async () => {
  const { autoLogDueSubscriptions, sent } = app({ subscriptions: [bill()], expenses: [{ id: "e", account_id: "chk", amount: "112.40", occurred_at: "2031-03-12", merchant: "Brightline Electric", description: "BRIGHTLINE ELECTRIC CO" }] });
  await autoLogDueSubscriptions();
  assert.deepEqual(sent, [{ op: "update", table: "subscriptions", id: "b", set: { next_renewal: "2031-04-10", amount: 112.4 }, expect: { next_renewal: "2031-03-10" } }]);
  const paid = app({ subscriptions: [bill({ name: "House", amount: 900, pays_liability_id: "l" })], activity: [{ id: "p", kind: "liability_payment", account_id: "chk", liability_id: "l", amount: 912.5, occurred_at: "2031-03-11" }, { id: "q", kind: "liability_payment", account_id: "chk", liability_id: "other", amount: 900, occurred_at: "2031-03-10" }] });
  await paid.autoLogDueSubscriptions();
  assert.deepEqual(paid.sent.map((s) => s.set), [{ next_renewal: "2031-04-10", amount: 912.5 }], "the payment to its own loan");
});

test("a bill still waiting for the bank counts in what is left to spend and in the forecast", () => {
  const [waiting] = app({ subscriptions: [bill()] }).billsForecast();
  assert.equal(waiting.awaited, true);
  const now = new Date(2031, 2, 13), limits = [{ limit: 500, spent: 100 }];
  assert.deepEqual([safeToSpend(limits, [waiting], 0, now).upcoming, safeToSpend(limits, [bill()], 0, now).upcoming], [80, 0]);
  const at = (b) => forecastCashFlow({ id: "chk", linked_asset_id: "a" }, 1000, [b], [], 30, now).map((p) => [p.date, p.balance]);
  assert.deepEqual(at(waiting).slice(1), [["2031-03-14", 920], ["2031-04-10", 840]]);
  assert.deepEqual(at(bill()).slice(1), [["2031-04-10", 920]]);
});

// ---- payments to a loan -----------------------------------------------------

const accounts = [{ id: "chk", type: "bank", bank_name: "Oakline", name: "Checking", linked_asset_id: "a" }, { id: "car", type: "auto_loan", bank_name: "Oakline", name: "Car", linked_liability_id: "lc" }];
const mortgage = { id: "t", bank_account_id: "b1", status: "new", amount: 1512.3, posted_on: "2031-03-11", bought_on: "2031-03-11", name: "HEARTH HOME LENDING", merchant: null, bank_category: "LOAN_PAYMENTS_MORTGAGE_PAYMENT" };
const list = (row, bills) => sortBankRows({ rows: [row], bankAccounts: [{ id: "b1", side: "asset", account_id: "chk" }], accounts, expenses: [], activity: [], bills }).fresh[0];

test("a payment a bill makes to a loan lowers the loan, whatever the bank calls it", () => {
  const house = bill({ name: "Mortgage", amount: 1500, pays_liability_id: "lm" });
  const plainly = list(mortgage, []);
  assert.deepEqual([plainly.kind, plainly.other], ["spent", null]);
  const item = list(mortgage, [house]);
  assert.deepEqual([defaultChoice(item), item.other], ["moved", "debt:lm"]);
  assert.equal(list(mortgage, [{ ...house, pays_liability_id: "lc" }]).other, "car", "a loan with an account of its own");
  assert.equal(list(mortgage, [{ ...house, is_active: false }]).kind, "spent");
  assert.equal(list({ ...mortgage, bank_category: "FOOD_AND_DRINK_GROCERIES", name: "GREENLEAF" }, [house]).kind, "spent", "near the amount, but shopping");
  assert.equal(list({ ...mortgage, history: true }, [house]), undefined, "from before the account was matched");
  assert.equal(loanBillFor({ accountId: "chk", amount: 1512.3, text: "", code: "LOAN_PAYMENTS_OTHER" }, [house, { ...house, id: "2" }]), null, "it could be either");

  const debts = [{ id: "lm", name: "Mortgage", balance: 200000 }, { id: "lc", name: "Car", balance: 900 }];
  assert.deepEqual(debtsOnTheirOwn(item, accounts, debts).map((d) => d.id), ["lm"]);
  assert.deepEqual(debtsOnTheirOwn({ ...item, amount: -5 }, accounts, debts), []);
  const money = slice(APP, "const cents = (n) =>", "// Taking one cycle of a bill or pay day")
    + slice(APP, "const loanBankOf =", "const bankList =") + slice(APP, "const bankMark = (row, set)", "// Ties each row that is certainly")
    + slice(APP, "const asReported = (steps)", "// Saves every row that has a choice.");
  const { bankItemSteps } = evaluate(money, {
    accounts, assets: [{ id: "a", name: "Checking", value: 5000 }], debts, bankRows: [mortgage], allExpenses: [], crypto: { randomUUID: () => "new" }, localDateISO: () => "2031-03-13",
    overdraftAllowance: () => 0, CREDIT_LIMIT_LIABILITY_TYPES: new Set(), fmt: (n) => `$${n}`, acctLabel: (a) => a.name, isImported: () => false,
    bankInUse: () => [], isLoan, paymentReached, bankConnectionOf: () => undefined, debtOnItsOwn: (id) => `debt:${id}`,
  }, ["bankItemSteps"]);
  const steps = bankItemSteps(item, { choice: "moved", other: "debt:lm" }).filter(Boolean);
  assert.deepEqual(steps.filter((s) => s.delta).map((s) => [s.id, s.delta]), [["a", -1512.3], ["lm", -1512.3]]);
  assert.deepEqual([steps[0].row.kind, steps[0].row.liability_id, steps[0].row.account_id], ["liability_payment", "lm", "chk"]);
  assert.equal(bankItemSteps(item, { choice: "moved", other: "debt:gone" }), null);
});

test("the form never offers to write down a charge the bank will send", () => {
  assert.match(slice(APP, "function openSubForm(sub) {", "function closeSubForm"), /markPaidBtn[^;]*billFromBank\(sub\)/);
  assert.match(slice(APP, "function updateSubAutoLogNote() {", "$(\"subUseNextDateBtn\").onclick"), /bankReports\(accountId\)/);
  assert.match(read("app/sw.js"), /"\.\/bills\.js"/);
});
