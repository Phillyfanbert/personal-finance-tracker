// What a purchase read from a bank is, and whether the books already have it
// (app/bank.js), plus the database's side (98_bank_connections.sql) and the
// app's rules for using it. Every place, card and figure here is made up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { investmentHoldings, portfolioTotals } from "../app/investments.js";
import { APP, read, slice, evaluate } from "./source.mjs";
import {
  kindOf, suggestCategory, sameName, possibleAccounts, likelyAccount, newAccountType, sortBankRows,
  otherAccounts, defaultChoice, choicesFor, expectedBalance, bankAlreadyHas,
  newInvestmentType, possibleInvestments, suggestInvestment, typedInOnly, holdingsCheck, isLoan, onlyTotal, listComing, isTypedIn, listSince, paymentReached, loanShouldBe, loanFollows, unexplainedDrop, possibleDebts,
  sameElsewhere, couldBe, pendingRows,
} from "../app/bank.js";

const CHK = { id: "chk", name: "Checking", bank_name: "Oakline Bank", type: "debit", linked_asset_id: "a1" };
const SAV = { id: "sav", name: "Savings", bank_name: "Oakline Bank", type: "savings", linked_asset_id: "a2" };
const CARD = { id: "card", name: "Credit", bank_name: "Oakline Bank", type: "credit", linked_liability_id: "l1" };
const accounts = [CHK, SAV, CARD];
const bankAccounts = [
  { id: "b-chk", side: "asset", account_id: "chk", bank_balance: 1000 },
  { id: "b-card", side: "debt", account_id: "card", bank_balance: 300 },
];
let n = 0;
const row = (over = {}) => ({ id: `r${++n}`, bank_account_id: "b-chk", posted_on: "2031-03-10", bought_on: "2031-03-09", name: "GREENLEAF MARKET 0042", merchant: "Greenleaf Market",
  amount: 25, bank_category: "FOOD_AND_DRINK_GROCERIES", history: false, status: "new", expense_id: null, activity_id: null, changed_to: null, taken_back: false, ...over });
const exp = (over = {}) => ({ id: `e${++n}`, account_id: "chk", amount: 25, occurred_at: "2031-03-09", merchant: "greenleaf", description: "greenleaf groceries", source: "manual", ...over });
const sort = (rows, over = {}) => sortBankRows({ rows, bankAccounts, accounts, expenses: [], activity: [], ...over });

test("what each transaction is, for an account and for a card", () => {
  const k = (amount, bank_category, side, name = "") => kindOf({ amount, bank_category, name }, side);
  assert.equal(k(25, "FOOD_AND_DRINK_COFFEE", "asset"), "spent");
  assert.equal(k(-25, "GENERAL_MERCHANDISE_CLOTHING", "asset"), "spent", "a shop giving money back is not income");
  assert.equal(k(-2000, "INCOME_WAGES", "asset"), "income");
  assert.equal(k(-1.2, "INCOME_INTEREST_EARNED", "asset"), "interest");
  assert.equal(k(300, "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", "asset"), "moved");
  assert.equal(k(900, "LOAN_PAYMENTS_MORTGAGE_PAYMENT", "asset"), "spent");
  assert.equal(k(60, "TRANSFER_OUT_WITHDRAWAL", "asset"), "moved");
  assert.equal(k(-300, "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", "debt"), "moved");
  assert.equal(k(-300, null, "debt", "ONLINE PAYMENT THANK YOU"), "moved");
  assert.equal(k(-40, "GENERAL_MERCHANDISE_OTHER", "debt", "PAYMENT PROCESSING STORE"), "spent");
  assert.equal(k(7.5, "BANK_FEES_INTEREST_CHARGE", "debt"), "interest");
  assert.equal(k(25, "GENERAL_MERCHANDISE_OTHER", "debt"), "spent");
});

test("the category is what the person taught the app, then a subscription, then the bank's own", () => {
  assert.equal(suggestCategory(row(), { greenleaf: "Health" }), "Health");
  assert.equal(suggestCategory(row({ merchant: "Netflix", name: "NETFLIX.COM", bank_category: "ENTERTAINMENT_TV_AND_MOVIES" })), "Subscriptions");
  assert.equal(suggestCategory(row()), "Food");
  assert.equal(suggestCategory(row({ merchant: "Quill Property", name: "QUILL", bank_category: "RENT_AND_UTILITIES_RENT" })), "Housing");
  assert.equal(suggestCategory(row({ merchant: "Zzq", name: "ZZQ", bank_category: null })), "Other");
});

test("two spellings of one place match, and a shared short word does not", () => {
  assert.ok(sameName("Netflix", "NETFLIX.COM 866-579-7172"));
  assert.ok(sameName("Trader Joes", "TRADERJOES #552"));
  assert.ok(!sameName("The Oak Bar", "THE ELM INN"));
  assert.ok(!sameName("", "ANY"));
  assert.ok(!sameName("1234567", "1234567 88"));
});

test("a purchase already typed in is matched, and the second identical one is still new", () => {
  const e = exp();
  const one = sort([row(), row()], { expenses: [e] });
  assert.equal(one.already.length, 1);
  assert.equal(one.already[0].match.id, e.id);
  assert.equal(one.fresh.length, 1);
  assert.equal(one.fresh[0].match, null);
});

test("a record on another account, of another amount, or a week away is not the same purchase", () => {
  for (const e of [exp({ account_id: "card" }), exp({ amount: 25.01, merchant: "quill", description: "quill" }), exp({ occurred_at: "2031-03-02" })]) {
    const s = sort([row()], { expenses: [e] });
    assert.equal(s.already.length, 0);
    assert.equal(defaultChoice(s.fresh[0]), "cat:Food");
  }
});

test("the same money under a different name is shown, never settled without asking", () => {
  const s = sort([row({ name: "ZELLE TO J", merchant: null, bank_category: null })], { expenses: [exp({ merchant: "Rent", description: "Rent" })] });
  assert.equal(s.already.length, 0);
  assert.equal(defaultChoice(s.fresh[0]), "same");
});

test("the same place for a different amount is asked about, and each record is asked about once", () => {
  const s = sort([row({ amount: 47.5 }), row({ amount: 12 })], { expenses: [exp({ amount: 40 })] });
  const asked = s.fresh.filter((i) => i.maybe);
  assert.equal(asked.length, 1);
  assert.equal(defaultChoice(asked[0]), "", "a tip or a second visit: only the person knows");
  assert.ok(choicesFor(asked[0]).some((g) => g.options.some((o) => o.value === "fix")));
  const old = sort([row({ amount: 47.5, history: true })], { expenses: [exp({ amount: 40 })] }).earlier[0];
  assert.ok(!choicesFor(old).some((g) => g.options.some((o) => o.value === "fix")), "correcting an amount already inside the balance would count the difference twice");
});

test("a bill or payment the app wrote down is matched on each side it touched", () => {
  const pay = { id: "p1", kind: "liability_payment", amount: 300, occurred_at: "2031-03-08", account_id: "chk", related_account_id: "card", description: "Paid" };
  const s = sort([
    row({ amount: 300, name: "CARD PMT", merchant: null, bank_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }),
    row({ bank_account_id: "b-card", amount: -300, name: "PAYMENT", merchant: null, bank_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }),
  ], { activity: [pay] });
  assert.equal(s.already.length, 2);
  const wrongWay = sort([row({ amount: -300, bank_category: "TRANSFER_IN_ACCOUNT_TRANSFER" })], { activity: [pay] });
  assert.equal(wrongWay.already.length, 0);
});

test("both ends of one card payment are one thing to add", () => {
  const out = row({ amount: 300, name: "CARD PMT", merchant: null, bank_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" });
  const into = row({ bank_account_id: "b-card", amount: -300, posted_on: "2031-03-12", name: "PAYMENT THANK YOU", merchant: null, bank_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" });
  const s = sort([out, into]);
  assert.equal(s.fresh.length, 1);
  assert.deepEqual(s.fresh[0].rows, [out.id, into.id]);
  assert.equal(s.fresh[0].other, "card");
  // The card was matched up after its end arrived, so it already counts it.
  const half = sort([out, { ...into, history: true }]);
  assert.equal(half.fresh[0].other, null);
  assert.equal(half.fresh[0].otherDone, "card");
});

test("what came before the account was matched only offers spending and pay", () => {
  const s = sort([row({ history: true }), row({ history: true, amount: 300, bank_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", merchant: null, name: "CARD PMT" })]);
  assert.equal(s.earlier.length, 1);
  assert.equal(s.passed.length, 1);
  assert.equal(s.fresh.length, 0);
  const values = choicesFor(s.earlier[0]).flatMap((g) => g.options.map((o) => o.value));
  assert.ok(!values.includes("moved") && !values.includes("interest"));
});

test("an account not matched yet, left out or archived offers nothing", () => {
  assert.equal(sort([row({ bank_account_id: "b-new" })]).all.length, 0);
  assert.equal(sort([row()], { bankAccounts: [{ ...bankAccounts[0], left_out: true }] }).all.length, 0);
  assert.equal(sort([row()], { accounts: [{ ...CHK, archived_at: "2031-01-01" }] }).all.length, 0);
});

test("deleting a purchase offers its row again, and undoing the delete ties it back", () => {
  const gone = row({ status: "added" });
  assert.equal(sort([gone]).fresh.length, 1);
  assert.equal(sort([gone], { expenses: [exp({ source: "bank" })] }).already.length, 1);
  assert.equal(sort([row({ status: "skipped" })]).all.length, 0);
  assert.equal(sort([row({ status: "added", taken_back: true })]).all.length, 0, "the bank took it back as well, so there is nothing to offer");
});

test("a row that needs an answer comes first, then the newest", () => {
  const rows = [row({ bought_on: "2031-03-09", merchant: "Quill", name: "QUILL", amount: 8 }), row({ bought_on: "2031-03-06", amount: 47.5 }), row({ bought_on: "2031-03-10", merchant: "Elm", name: "ELM", amount: 9 })];
  const { fresh } = sort(rows, { expenses: [exp({ amount: 40, occurred_at: "2031-03-06" })] });
  assert.deepEqual(fresh.map((i) => i.name), ["Greenleaf Market", "Elm", "Quill"]);
});

test("a change by the bank is raised, and one sent again under a new id is not", () => {
  const e = exp({ source: "bank" });
  const changed = sort([row({ status: "added", expense_id: e.id, changed_to: 31 })], { expenses: [e] });
  assert.equal(changed.changes.length, 1);
  assert.equal(changed.changes[0].to, 31);
  const back = row({ status: "added", expense_id: e.id, taken_back: true });
  assert.equal(sort([back], { expenses: [e] }).changes[0].to, null);
  const again = sort([back, row({ bought_on: "2031-03-09" })], { expenses: [e] });
  assert.equal(again.already.length, 1, "the new id is the same purchase");
  assert.equal(again.changes.length, 0);
});

test("money can only come from an account that holds it, and a guess needs just one candidate", () => {
  const into = sort([row({ amount: -50, merchant: null, bank_category: "TRANSFER_IN_ACCOUNT_TRANSFER" })]).fresh[0];
  assert.deepEqual(otherAccounts(into, accounts).map((a) => a.id), ["sav"]);
  assert.equal(into.other, "sav");
  const cash = { id: "cash", type: "cash", linked_asset_id: "a0" };
  const atm = sort([row({ amount: 60, merchant: null, bank_category: "TRANSFER_OUT_WITHDRAWAL" })], { accounts: [...accounts, cash] }).fresh[0];
  assert.equal(atm.other, "cash");
  const two = sort([row({ amount: 300, merchant: null, bank_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" })], { accounts: [...accounts, { ...CARD, id: "card2" }] }).fresh[0];
  assert.equal(two.other, null);
});

test("a bank account is offered only accounts of its own kind that nothing else feeds", () => {
  const fresh = { id: "b-x", side: "asset", subtype: "savings" };
  assert.deepEqual(possibleAccounts(fresh, accounts, bankAccounts).map((a) => a.id), ["sav"]);
  assert.equal(newAccountType(fresh), "savings");
  assert.equal(newAccountType({ side: "debt" }), "credit");
  assert.equal(likelyAccount(fresh, "Oakline Bank", [SAV])?.id, "sav");
  assert.equal(likelyAccount(fresh, "Elm Credit Union", [SAV]), null);
  assert.equal(likelyAccount({ side: "debt" }, "Oakline Bank", [CARD, { ...CARD, id: "card2" }]), null, "two cards at one bank: ask");
});

test("the balance to expect allows for what the bank has not seen and what is not added yet", () => {
  const today = "2031-03-11";
  const at = (bankAccount, rows, over = {}) => expectedBalance({ bankAccount, rows, items: sort(rows, over).all, expenses: [], activity: [], today, ...over });
  assert.equal(at(bankAccounts[0], []), 1000);
  // Lunch typed in an hour ago, not at the bank yet.
  assert.equal(at(bankAccounts[0], [], { expenses: [exp({ amount: 14, occurred_at: today, merchant: "Quill Cafe" })] }), 986);
  assert.equal(at(bankAccounts[1], [], { expenses: [exp({ account_id: "card", amount: 14, occurred_at: today })] }), 314);
  // At the bank, still waiting in the list here.
  assert.equal(at(bankAccounts[0], [row({ amount: 40 })]), 1040);
  assert.equal(at(bankAccounts[1], [row({ bank_account_id: "b-card", amount: 40 })]), 260);
  // On both sides already: nothing to allow for.
  assert.equal(at(bankAccounts[0], [row()], { expenses: [exp()] }), 1000);
  // From a file, or older than a week: the balance already has it or never will.
  assert.equal(at(bankAccounts[0], [], { expenses: [exp({ source: "import", occurred_at: today }), exp({ occurred_at: "2031-03-01" })] }), 1000);
  // Before the account was matched: inside the bank's balance and ours.
  assert.equal(at(bankAccounts[0], [row({ history: true })]), 1000);
  // Pay and transfers count in their own direction.
  assert.equal(at(bankAccounts[0], [], { activity: [{ id: "i", kind: "income", amount: 200, account_id: "chk", occurred_at: today }, { id: "t", kind: "transfer", amount: 50, account_id: "chk", related_account_id: "sav", occurred_at: today }] }), 1150);
  assert.equal(at({ ...bankAccounts[0], bank_balance: null }, []), null);
});

test("a bill the bank already reported is not written down again", () => {
  const e = { source: "bank", account_id: "chk", amount: 15.99, occurred_at: "2031-03-10" };
  assert.ok(bankAlreadyHas([e], { accountId: "chk", amount: "15.99", date: "2031-03-12" }));
  assert.ok(!bankAlreadyHas([{ ...e, source: "manual" }], { accountId: "chk", amount: 15.99, date: "2031-03-12" }));
  assert.ok(!bankAlreadyHas([e], { accountId: "chk", amount: 15.99, date: "2031-04-10" }), "next month's is a new one");
  assert.ok(!bankAlreadyHas([e], { accountId: "card", amount: 15.99, date: "2031-03-12" }));
  for (const fn of ["autoLogDueSubscriptions"]) {
    assert.match(slice(APP, `async function ${fn}() {`, "\n}\n"), /bankAlreadyHas\(/, `${fn} would count a bank's charge twice`);
  }
  for (const fn of ["autoLogSavingsInterest", "autoAccrueCardInterest"]) {
    assert.match(slice(APP, `async function ${fn}() {`, "\n}\n"), /bankReports\(account\.id\)/, `${fn} would add interest the bank also reports`);
  }
});

// ---- the steps each choice writes, from the app's own code ----------------------

const assets = [{ id: "a1", name: "Oakline Checking", type: "bank", value: 100 }, { id: "a2", name: "Oakline Savings", type: "savings", value: 500 }];
const debts = [{ id: "l1", name: "Oakline Card", type: "credit_card", balance: 300, credit_limit: 310 }];
function steps(item, pick, { rows = [item.row], expenses = [] } = {}) {
  const money = slice(APP, "const cents = (n) =>", "// Taking one cycle of a bill, so that")
    + slice(APP, "const loanBankOf =", "const bankList =") + slice(APP, "const bankMark = (row, set)", "// Ties each row that is certainly")
    + slice(APP, "const asReported = (steps)", "// Saves every row that has a choice.");
  const scope = {
    accounts, assets, debts, bankRows: rows, allExpenses: expenses, crypto: { randomUUID: () => "new-id" }, localDateISO: () => "2031-03-11",
    overdraftAllowance: () => 0, CREDIT_LIMIT_LIABILITY_TYPES: new Set(["credit_card"]), fmt: (x) => `$${x}`,
    acctLabel: (a) => `${a.bank_name} ${a.name}`, isImported: (r) => r.source === "import",
    bankInUse: () => [], isLoan, paymentReached, bankConnectionOf: () => undefined, debtOnItsOwn: (id) => `debt:${id}`,
  };
  return evaluate(money, scope, ["bankItemSteps"]).bankItemSteps(item, pick)?.filter(Boolean);
}
const effect = (list) => Object.fromEntries(list.filter((s) => s.op === "asset" || s.op === "liability").map((s) => [s.id, s.delta]));
const last = (list) => list.at(-1);

test("saving a purchase writes it, moves the balance and settles the row together", () => {
  const item = sort([row()]).fresh[0];
  const s = steps(item, { choice: "cat:Food", other: "" });
  assert.deepEqual(effect(s), { a1: -25 });
  assert.equal(s[0].row.source, "bank");
  assert.equal(s[0].row.amount, 25);
  assert.equal(s[0].row.occurred_at, "2031-03-09");
  assert.deepEqual(last(s).set, { status: "added", expense_id: "new-id" });
  assert.deepEqual(last(s).expect, { status: "new", expense_id: null, activity_id: null });
});

test("a card charge the bank reported is never refused for its limit", () => {
  const s = steps(sort([row({ bank_account_id: "b-card", amount: 90 })]).fresh[0], { choice: "cat:Food", other: "" });
  assert.deepEqual(effect(s), { l1: 90 });
  assert.ok(s.every((x) => !("ceiling" in x)));
});

test("a row from before the account was matched is recorded and moves nothing", () => {
  for (const [r, choice] of [[row({ history: true }), "cat:Food"], [row({ history: true, amount: -900, bank_category: "INCOME_WAGES" }), "income"]]) {
    const s = steps(sort([r]).earlier[0], { choice, other: "" });
    assert.deepEqual(effect(s), {});
    assert.equal(s[0].row.source, "import");
  }
});

test("money in, money back, interest, payments and moves each go the right way", () => {
  const pick = (over, choice, other = "", more) => steps(sort([row(over)]).fresh[0], { choice, other }, more);
  assert.deepEqual(effect(pick({ amount: -900 }, "income")), { a1: 900 });
  const back = pick({ amount: -25 }, "cat:Food");
  assert.deepEqual(effect(back), { a1: 25 });
  assert.equal(back[0].row.amount, -25);
  assert.deepEqual(effect(pick({ bank_account_id: "b-card", amount: 7 }, "interest")), { l1: 7 });
  assert.deepEqual(effect(pick({ amount: 300 }, "moved", "card")), { a1: -300, l1: -300 });
  assert.deepEqual(effect(pick({ bank_account_id: "b-card", amount: -300 }, "moved", "chk")), { a1: -300, l1: -300 });
  assert.deepEqual(effect(pick({ amount: 50 }, "moved", "sav")), { a1: -50, a2: 50 });
  assert.deepEqual(effect(pick({ amount: -50 }, "moved", "sav")), { a1: 50, a2: -50 });
  // Nothing in the app for the other side: only this one moves, and says why.
  const out = pick({ amount: 50 }, "moved", "");
  assert.deepEqual(effect(out), { a1: -50 });
  assert.deepEqual([out[0].row.kind, out[0].row.amount], ["asset_adjust", -50]);
  const paid = pick({ bank_account_id: "b-card", amount: -80 }, "moved", "");
  assert.deepEqual(effect(paid), { l1: -80 });
  assert.deepEqual([paid[0].row.kind, paid[0].row.amount], ["owed_adjust", -80]);
  assert.deepEqual(effect(pick({}, "skip")), {});
});

test("one card payment seen from both accounts moves the money once and settles both rows", () => {
  const rows = [row({ amount: 300, bank_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", merchant: null, name: "CARD PMT" }),
    row({ bank_account_id: "b-card", amount: -300, bank_category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", merchant: null, name: "PAYMENT" })];
  const item = sort(rows).fresh[0];
  const s = steps(item, { choice: "moved", other: "card" }, { rows });
  assert.deepEqual(effect(s), { a1: -300, l1: -300 });
  assert.deepEqual(s.filter((x) => x.table === "bank_transactions").map((x) => x.id), rows.map((r) => r.id));
  // Said to be something else: only its own row is settled, the other stays.
  assert.equal(steps(item, { choice: "cat:Other", other: "" }, { rows }).filter((x) => x.table === "bank_transactions").length, 1);
});

test("the same purchase with a tip corrects the record by the difference", () => {
  const e = exp({ amount: 40 });
  const item = sort([row({ amount: 47.5 })], { expenses: [e] }).fresh[0];
  const s = steps(item, { choice: "fix", other: "" }, { expenses: [e] });
  assert.deepEqual(effect(s), { a1: -7.5 });
  assert.deepEqual(s[0].expect, { amount: 40, account_id: "chk" });
  assert.deepEqual(last(s).set, { status: "matched", expense_id: e.id, activity_id: null });
  // One from a file never moved the balance, so correcting it does not either.
  const old = { ...e, source: "import" };
  assert.deepEqual(effect(steps(item, { choice: "fix", other: "" }, { expenses: [old] })), {});
});

// ---- the database -----------------------------------------------------------------

test("98's apply_money is 96's with bank rows added to updates, and nothing else", () => {
  const fn = (sql) => sql.slice(sql.indexOf("create or replace function public.apply_money"));
  const before = fn(read("supabase/96_trips.sql"))
    .replace("('expenses', 'subscriptions', 'income', 'assets', 'liabilities') then", "('expenses', 'subscriptions', 'income', 'assets', 'liabilities', 'bank_transactions') then");
  assert.equal(fn(read("supabase/98_bank_connections.sql")).trim(), before.trim());
});

test("98 keeps each person's bank to themselves, and only the server decides who may connect one", () => {
  const sql = read("supabase/98_bank_connections.sql");
  for (const t of ["bank_access", "bank_connections", "bank_accounts", "bank_transactions"]) {
    assert.match(sql, new RegExp(`alter table public\\.${t} enable row level security;`));
    assert.match(sql, new RegExp(`revoke all on public\\.${t} from anon`));
    assert.match(sql, new RegExp(`grant select, insert, update, delete on public\\.${t} to service_role;`));
  }
  assert.match(sql, /grant select on public\.bank_access to authenticated;/);
  assert.doesNotMatch(sql, /grant [a-z, ]*(insert|update|delete)[a-z, ]* on public\.bank_access to authenticated/, "anyone could let themselves in");
  assert.match(sql, /for insert with check \(\(select auth\.uid\(\)\) = user_id\s+and exists \(select 1 from public\.bank_access/);
  assert.doesNotMatch(sql, /^\s*insert into public\.bank_access/m, "this file is public, so it must not name who is on the list");
  assert.match(sql, /create or replace function public\.bank_sync_store\([\s\S]*?language plpgsql\s+set search_path = public/, "bank_sync_store must run as the person asking");
  // Run for real in section J of supabase/tests/money_test.sql.
  assert.match(sql, /if at_cursor is distinct from p_from then\s+raise exception using errcode = 'P0001', message = 'bank_stale'/);
});

test("the app never asks for the locked key, and nothing from a practice bank reaches real records", () => {
  assert.match(APP, /const BANK_CONNECTION_COLUMNS = "id,environment,status,institution,last_synced_at,created_at";/);
  assert.match(APP, /const USER_DATA_COLUMNS = \{ bank_connections: BANK_CONNECTION_COLUMNS \};/);
  assert.doesNotMatch(APP, /sealed["',]/);
  assert.match(APP, /const bankInUse = \(\) => bankAccounts\.filter\(\(b\) => !b\.left_out && [^;]*!bankPractice\(/);
  const practice = (environment, hostname) => evaluate(slice(APP, "const bankPractice =", ";\n"), { location: { hostname } }, ["bankPractice"]).bankPractice({ environment });
  assert.equal(practice("sandbox", "app.example"), true);
  assert.equal(practice("sandbox", "localhost"), false, "a made-up bank has to be usable where the app is being tested");
  assert.equal(practice("production", "app.example"), false);
  const code = read("app/index.html") + APP;
  assert.doesNotMatch(code, /link-initialize|PLAID_SECRET/, "the bank service's own code must not run inside the app");
});

test("there is always exactly one way in to connecting a bank", () => {
  const code = slice(APP, "const bankLive = (c)", ";\n") + ";\n" + slice(APP, "const bankPractice =", ";\n") + ";\n" + slice(APP, "function renderBankCard() {", "\n}\n") + "\n}\n";
  const drawn = (over) => {
    const els = {};
    const $ = (id) => (els[id] ||= { hidden: false, textContent: "", innerHTML: "", classList: { toggle: (_, on) => { els[id].hidden = !!on; } } });
    evaluate(code, {
      $, renderMoneyIn() {}, bankAllowed: true, bankConnections: [], bankSlotsUsed: null, BANK_CONNECTIONS_MAX: 10, loadFailedOutright: () => false,
      bankList: () => ({ fresh: [], changes: [], earlier: [] }), bankConnectionHtml: () => "a bank", location: { hostname: "app.example" }, ...over,
    }, ["renderBankCard"]).renderBankCard();
    const list = !els.banksCard.hidden;
    assert.ok(!(list && !els.bankStartCard.hidden && !els.bankConnectBtn.hidden), "two buttons that do the same thing");
    return { start: !els.bankStartCard.hidden, list };
  };
  const conn = (...status) => ({ bankConnections: status.map((s, i) => ({ id: `c${i}`, status: s, environment: "production" })) });
  const practice = { id: "p", status: "active", environment: "sandbox" };
  assert.deepEqual(drawn({}), { start: true, list: false }, "nothing connected");
  assert.deepEqual(drawn(conn("linking")), { start: true, list: false }, "a sign-in never finished");
  assert.deepEqual(drawn(conn("active")), { start: false, list: true });
  assert.deepEqual(drawn(conn("needs_sign_in")), { start: false, list: true });
  assert.deepEqual(drawn({ bankConnections: [practice] }), { start: true, list: true }, "a practice bank leaves the real one to connect");
  assert.deepEqual(drawn({ bankConnections: [practice, ...conn("active").bankConnections] }), { start: false, list: true });
  assert.deepEqual(drawn({ loadFailedOutright: () => true }), { start: false, list: true }, "a failed load offers its retry, not a second connection");
  assert.deepEqual(drawn({ bankAllowed: false }), { start: false, list: false });
  assert.deepEqual(drawn({ bankAllowed: false, loadFailedOutright: () => true }), { start: false, list: false });
});

test("the way in sits on Log above the tabs, and the list on Spending", () => {
  const html = read("app/index.html");
  const at = (id) => { const i = html.indexOf(`id="${id}"`); assert.ok(i > 0, id); return i; };
  assert.ok(at("logTotals") < at("bankStartCard") && at("bankStartCard") < at("setupStrip") && at("setupStrip") < at("logSubTabs"));
  assert.ok(at("quickAddCard") < at("banksCard") && at("banksCard") < at("recentHistoryCard"));
});

test("banks that could not be read are a failed load, never no banks", async () => {
  const track = slice(APP, "const loadProblems = new Map();", "// True when a load left the automatic work undone.");
  const code = track + slice(APP, "async function loadBanks() {", "\n}\n") + "\n}\n";
  const load = async ({ access, lists, slots = { data: 1 } }) => {
    const shown = [];
    const t = evaluate(code, {
      PRICE_FINDINGS_ENABLED: false, dailyPricesLoadError: null, console: { warn() {} },
      bankAllowed: false, bankConnections: [], bankAccounts: [], bankRows: [], BANK_ROWS_KEPT_DAYS: 1, BANK_CONNECTION_COLUMNS: "id",
      localDateISO: () => "2026-12-01", bankSlotsUsed: null, sb: { from: () => ({ select: () => ({ limit: async () => access }) }), rpc: async () => slots },
      fetchAllPages: async () => { if (lists) throw lists; return []; },
      renderBankCard: () => shown.push("card"), renderBanks: () => shown.push("banks"), renderLoadError: (id) => shown.push(id),
    }, ["loadBanks", "loadFailedOutright", "loadsGood"]);
    await t.loadBanks();
    return { failed: t.loadFailedOutright("banks"), good: t.loadsGood(["banks"]), shown };
  };
  const yes = { data: [{ user_id: "u" }], error: null };
  assert.deepEqual(await load({ access: yes }), { failed: false, good: true, shown: ["banks"] });
  assert.deepEqual(await load({ access: { data: [], error: null } }), { failed: false, good: true, shown: ["banks"] });
  assert.deepEqual(await load({ access: yes, slots: { error: { message: "down" } } }), { failed: false, good: true, shown: ["banks"] }, "the count is only a number to show");
  assert.deepEqual(await load({ access: yes, lists: new Error("down") }), { failed: true, good: false, shown: ["card", "bankList"] });
  assert.deepEqual(await load({ access: { data: null, error: { message: "down" } } }), { failed: true, good: false, shown: [] });
});

test("a connection whose first read was cut short is read on the next load, practice or not", async () => {
  const code = "const bankAccounts = [];\n" + slice(APP, "const bankPractice =", ";\n") + ";\n" + slice(APP, "async function checkBanksIfDue() {", "\n}\n") + "\n}\n"
    + slice(APP, "async function firstBankRead(id) {", "\n}\n") + "\n}\n";
  const hourAgo = new Date(Date.now() - 2 * 3600_000).toISOString();
  const run = async (conns, answers = {}, accts = []) => {
    const asked = [];
    await evaluate(code.replace("const bankAccounts = [];", ""), {
      bankAccounts: accts, bankStillReading: () => false, listComing, BANK_ASK_AGAIN_MS: 300_000,
      bankConnections: conns, BANK_CHECK_EVERY_MS: 3600_000, location: { hostname: "app.example" },
      setTimeout: (fn) => fn(), loadBanks: async () => {}, loadBankHoldings: async () => {}, settleBankMatches: async () => {}, bankConnectOpen: () => false,
      bankApi: async (_, { id }) => { asked.push(id); const next = answers[id]?.shift(); return next === null ? { problem: "busy" } : { data: { state: next || "done" } }; },
    }, ["checkBanksIfDue"]).checkBanksIfDue();
    return asked;
  };
  const c = (id, environment, last_synced_at, status = "active") => ({ id, environment, last_synced_at, status, created_at: hourAgo });
  assert.deepEqual(await run([c("p", "sandbox", null)]), ["p"]);
  assert.deepEqual(await run([c("r", "production", null)]), ["r"], "asked once, not once as due and again as unread");
  assert.deepEqual(await run([c("p", "sandbox", hourAgo)]), [], "a practice bank already read is left alone");
  assert.deepEqual(await run([c("r", "production", hourAgo)]), ["r"]);
  assert.deepEqual(await run([c("r", "production", null, "needs_sign_in")]), []);
  assert.deepEqual(await run([c("p", "sandbox", null)], { p: ["getting_ready", "getting_ready"] }), ["p", "p", "p"], "asked again until it is ready");
  assert.equal((await run([c("p", "sandbox", null)], { p: Array(50).fill("getting_ready") })).length, 12, "but not for ever");
  assert.deepEqual(await run([c("p", "sandbox", null)], { p: [null, "done"] }), ["p", "p"], "a failure that passes is tried again");
  assert.equal((await run([c("p", "sandbox", null)], { p: Array(50).fill(null) })).length, 3, "twice");
  // Investments whose list has not come are asked about again within minutes,
  // not an hour, and one marked not used is not.
  const ago = (min) => new Date(Date.now() - min * 60_000).toISOString();
  const inv = (over) => [{ connection_id: "r", side: "invest", bank_balance: 900, holdings: [], ...over }];
  assert.deepEqual(await run([c("r", "production", ago(6))], {}, inv()), ["r"]);
  assert.deepEqual(await run([c("r", "production", ago(4))], {}, inv()), []);
  assert.deepEqual(await run([c("r", "production", ago(6))], {}, inv({ left_out: true })), []);
  assert.deepEqual(await run([c("r", "production", ago(6))], {}, inv({ holdings: [H()] })), []);
});

test("a practice bank only says it works once something came through", () => {
  const code = slice(APP, "const bankPractice =", ";\n") + ";\n" + slice(APP, "function bankConnectionHtml(c, list) {", "\n}\n") + "\n}\n";
  const html = (last_synced_at) => evaluate(code, { bankAccounts: [], location: { hostname: "app.example" }, timeAgo: () => "just now", esc: String, bankAccountHtml: () => "", pendingBankRows: () => [] },
    ["bankConnectionHtml"]).bankConnectionHtml({ id: "p", environment: "sandbox", status: "active", last_synced_at }, {});
  assert.doesNotMatch(html(null), /It works/);
  assert.match(html("2026-12-23T00:00:00Z"), /It works/);
});

test("a bank problem says why, unless waiting is all it needs", async () => {
  const code = slice(APP, "const BANK_PROBLEMS = {", "\n};\n") + "\n};\n" + slice(APP, "async function bankApi(action, body) {", "\n}\n") + "\n}\n";
  const said = async (status, body) => (await evaluate(code, {
    sb: { auth: { getSession: async () => ({ data: { session: { access_token: "t" } } }) } },
    fetch: async () => new Response(JSON.stringify(body), { status }),
  }, ["bankApi"]).bankApi("start", {})).problem;
  assert.match(await said(503, { error: "setup", reason: "INVALID_API_KEYS" }), /settings need fixing.*\(Reason: INVALID_API_KEYS\)$/);
  assert.match(await said(502, { error: "other", reason: "SOMETHING_NEW" }), /\(Reason: SOMETHING_NEW\)$/);
  assert.doesNotMatch(await said(503, { error: "busy", reason: "HTTP_500" }), /Reason/);
  assert.doesNotMatch(await said(502, { error: "other" }), /Reason|undefined/);
});

test("the card says how many connections are used, and nothing when it does not know", async () => {
  const code = slice(APP, "const bankLive = (c)", ";\n") + ";\n" + slice(APP, "const bankPractice =", ";\n") + ";\n" + slice(APP, "function renderBankCard() {", "\n}\n") + "\n}\n";
  const max = Number(/const BANK_CONNECTIONS_MAX = (\d+);/.exec(APP)[1]);
  assert.equal(max, (await import("../server/plaid.js")).MAX_CONNECTIONS, "the app and the server disagree about the limit");
  const line = (bankSlotsUsed) => {
    const els = {};
    const $ = (id) => (els[id] ||= { textContent: "", innerHTML: "", classList: { toggle() {} } });
    evaluate(code, { $, renderMoneyIn() {}, bankAllowed: true, bankConnections: [{ id: "c", status: "active", environment: "production" }], bankSlotsUsed, BANK_CONNECTIONS_MAX: max,
      loadFailedOutright: () => false, bankList: () => ({ fresh: [], changes: [], earlier: [] }), bankConnectionHtml: () => "", location: { hostname: "app.example" } }, ["renderBankCard"]).renderBankCard();
    return els.bankSlots.textContent;
  };
  assert.match(line(3), /^3 of 10 connections used\./);
  assert.match(line(0), /^0 of 10/);
  assert.equal(line(null), "");
});

const STILL = slice(APP, "const BANK_ADDED_WAIT_MS =", "\n}\n") + "\n}\n";
test("an account added later waits for its purchases before it can be matched", () => {
  const at = (min) => new Date(Date.parse("2026-12-20T12:00:00Z") + min * 60_000).toISOString();
  const old = { id: "chk", connection_id: "c", account_id: "a", created_at: at(-9000) };
  const still = (over, { rows = [], synced = 1, others = [old] } = {}) => {
    const b = { id: "card", connection_id: "c", account_id: null, created_at: at(0), ...over };
    return evaluate(STILL, { isLoan, bankAccounts: [...others, b], bankRows: rows, bankConnectionOf: () => ({ last_synced_at: at(synced) }) }, ["bankStillReading"]).bankStillReading(b);
  };
  assert.equal(still({}), true, "just added, nothing in yet");
  assert.equal(still({}, { rows: [{ bank_account_id: "card" }] }), false, "its purchases are in");
  assert.equal(still({}, { synced: 16 }), false, "asked again much later and still none: a card not used lately");
  assert.equal(still({ account_id: "x" }), false, "already matched");
  assert.equal(still({ unread: "ask" }), false, "it shares none, so there is nothing to wait for");
  assert.equal(still({}, { others: [{ ...old, created_at: at(0) }] }), false, "came with the first read, which waits until everything is in");
  assert.equal(still({}, { others: [] }), false);
  assert.equal(still({}, { others: [{ ...old, created_at: at(-0.2) }] }), true, "added seconds after connecting still waits");
});

test("adding an account finds it, says when there is none, and says when one was dropped", async () => {
  const code = slice(APP, "async function finishBankAdd(say) {", "\n}\n") + "\n}\n";
  const run = async (reads) => {
    const box = { accounts: [{ id: "1", connection_id: "c", bank_ref: "chk", account_id: "a", name: "Checking" }], reads: 0 };
    const seen = { said: "", matched: null, toast: null };
    await evaluate(code.replaceAll("bankAccounts", "box.accounts"), {
      box, bankLinking: { id: "c", had: new Set(["1"]), asking: [] }, bankConnectOpen: () => true, setTimeout: (fn) => fn(),
      bankApi: async () => { const r = reads[Math.min(box.reads++, reads.length - 1)]; box.next = r.accounts; return r.problem ? { problem: r.problem } : { data: { state: r.state || "done", shared: r.shared || null } }; },
      loadBanks: async () => { if (box.next) box.accounts = [box.accounts[0], ...box.next]; }, settleBankMatches: async () => {}, closeModal: () => {},
      bankStillReading: (b) => !!b.still, bankUnmatched: () => box.accounts.filter((b) => !b.account_id && !b.still),
      bankAccountName: (b) => b.name, nameList: (n) => n.join(" and "), openBankMatch: (l) => { seen.matched = l.map((b) => b.id); }, toast: (t) => { seen.toast = t; },
    }, ["finishBankAdd"]).finishBankAdd((t) => { seen.said = t; });
    return { ...seen, reads: box.reads };
  };
  const card = (still) => ({ id: "2", connection_id: "c", bank_ref: "card", account_id: null, name: "Travel Card", still });
  const done = await run([{ accounts: [] }, { accounts: [card(true)] }, { accounts: [card(false)] }]);
  assert.deepEqual([done.matched, done.reads], [["2"], 3], "waited for the card, then for its purchases");
  const slow = await run([{ accounts: [card(true)] }]);
  assert.deepEqual([slow.matched, slow.reads], [null, 12]);
  assert.match(slow.toast, /still being fetched/);
  const none = await run([{ accounts: [] }]);
  assert.match(none.said, /No new account has come through yet/);
  assert.equal(none.reads, 3);
  assert.match((await run([{ accounts: [card(false)], shared: ["card"] }])).said, /Checking was unticked/);
  assert.equal((await run([{ problem: "It broke" }])).said, "It broke");
});

// ---- investment accounts ----------------------------------------------------------

const H = (over = {}) => ({ ref: "s1", symbol: "ZZA", name: "Made Up Co", kind: "stock", quantity: 2, cost: 50, value: 100, currency: "USD", ...over });

test("an investment account goes to one of the same kind at the same company, or a new one", () => {
  const tops = [{ id: "a", type: "brokerage", name: "Fidelity Brokerage" }, { id: "b", type: "roth_ira", name: "Fidelity Roth IRA" }, { id: "c", type: "brokerage", name: "Northstar" }];
  const roth = { id: "x", side: "invest", subtype: "roth" };
  assert.equal(suggestInvestment(roth, "Fidelity", tops), "b");
  assert.equal(suggestInvestment({ subtype: "401k" }, "Fidelity", tops), "new", "none of that kind here");
  assert.equal(suggestInvestment({ subtype: "brokerage" }, "Oakline", tops), "", "it may be one of those under another name, and a second one would count twice");
  assert.equal(suggestInvestment({ subtype: "brokerage" }, "Fidelity", [...tops, { id: "d", type: "brokerage", name: "Fidelity Other" }]), "", "two could be it, so it is asked");
  assert.equal(suggestInvestment(roth, "Fidelity", [{ id: "old", type: "ira", name: "My IRA" }]), "", "an IRA from before the kinds were split");
  assert.deepEqual(possibleInvestments(roth, tops, [{ id: "y", asset_id: "a" }, { id: "x", asset_id: "b" }]).map((a) => a.id), ["b", "c"]);
  for (const [subtype, type] of [["403B", "plan_403b"], ["529", "plan_529"], ["401k", "traditional_401k"], ["something new", "brokerage"], [null, "brokerage"]]) assert.equal(newInvestmentType({ subtype }), type);
  // Every type it can open has to be one the app knows.
  const types = new Set([...slice(APP, "const ACCOUNT_TYPES = {", "\n};\n").matchAll(/^\s+(\w+):\s+\{ label/gm)].map((m) => m[1]));
  for (const type of Object.values(evaluate(slice(read("app/bank.js"), "const INVESTMENT_TYPE = {", "\n};\n") + "\n};\n", {}, ["INVESTMENT_TYPE"]).INVESTMENT_TYPE)) assert.ok(types.has(type), type);
});

test("what someone typed in is named before their own list is replaced", () => {
  const typed = [{ name: "ZZA", price_symbol: "zza" }, { name: "ZZOLD", price_symbol: "ZZOLD" }, { name: "Cash", bank_ref: "s9" }];
  assert.deepEqual(typedInOnly({ holdings: [H()] }, typed).map((a) => a.name), ["ZZOLD"]);
  assert.equal(typedInOnly({ side: "invest", bank_balance: 0, holdings: [] }, typed).length, 2, "it says there is nothing in it");
  assert.equal(typedInOnly({ side: "invest", bank_balance: 900, holdings: [] }, typed).length, 0, "money in it and no list: the list is still coming, so nothing goes");
  assert.equal(typedInOnly({ holdings: null }, typed).length, 0, "nothing came through, so nothing is replaced");
  assert.equal(typedInOnly({ holdings: [H({ currency: "EUR" })] }, typed).length, 0);
});

test("a total the list does not add up to is said, and so is what can't be kept", () => {
  assert.equal(holdingsCheck({ bank_balance: 100.4, holdings: [H()] }).short, null, "pennies apart is the same");
  assert.equal(holdingsCheck({ bank_balance: 350, holdings: [H()] }).short, 250);
  assert.equal(holdingsCheck({ bank_balance: 60, holdings: [H()] }).short, -40);
  assert.equal(holdingsCheck({ bank_balance: 60, holdings: [] }).short, null);
  assert.deepEqual(holdingsCheck({ bank_balance: 100, holdings: [H(), H({ ref: "m", name: "Margin", value: -40 }), H({ ref: "e", name: "Euro", currency: "EUR" })] }).left.map((h) => h.name), ["Margin", "Euro"]);
});

test("a market price that can't be the same share gives way to the institution's own", () => {
  const at = (price, day = "2031-03-10") => ({ symbol: "ZZA", price, found_at: `${day}T18:00:00Z` });
  const row = { id: "h", price_symbol: "ZZA", quantity: 10, value: 1000, purchase_price: 900, bank_ref: "s1" };
  const worth = (asset, ...found) => investmentHoldings([asset], found)[0];
  assert.equal(worth(row, at(104)).currentValue, 1040);
  assert.equal(worth(row, at(49)).currentValue, 1000, "a share that split overnight is not half the money");
  assert.equal(worth(row, at(4100)).currentValue, 1000);
  assert.equal(worth(row, at(50, "2031-03-09"), at(49)).dayChange, null);
  assert.equal(worth({ ...row, bank_ref: null }, at(49)).currentValue, 490, "one typed in has no second figure to trust");
  // Something with no ticker still counts in the gain, and cash has none.
  const list = [row, { id: "b", quantity: 5, value: 475.5, purchase_price: 480, bank_ref: "s2", type: "brokerage" }, { id: "c", value: 350, purchase_price: null, bank_ref: "s3", type: "brokerage" }];
  const t = portfolioTotals(investmentHoldings(list, [at(104)]), list);
  assert.deepEqual([t.totalValue, t.totalGainLoss], [1865.5, 135.5]);
});

test("a connected account's holdings are not the person's to edit, and nothing else is locked", () => {
  const code = ["const bankKeeperOf =", "const bankAssetOf ="].map((s) => slice(APP, s, s.includes("Keeper") ? "\n};\n" : ";\n") + (s.includes("Keeper") ? "\n};\n" : ";\n")).join("");
  const keeper = (over) => evaluate(code, {
    bankInUse: () => [{ side: "invest", asset_id: "top", connection_id: "c" }], bankConnectionOf: () => ({ id: "c" }), hiddenAssetIds: () => new Set(),
    assets: [{ id: "top" }, { id: "kid", parent_asset_id: "top", bank_ref: "s1" }], ...over }, ["bankKeeperOf"]).bankKeeperOf;
  assert.equal(keeper({})("top").id, "c");
  assert.equal(keeper({})("other"), undefined);
  assert.equal(keeper({ assets: [{ id: "top" }, { id: "kid", parent_asset_id: "top" }] })("top"), undefined, "matched, but its list never came through");
  assert.equal(keeper({ bankInUse: () => [] })("top"), undefined, "disconnected");
  assert.match(slice(APP, "function holdingParentAssets() {", "\n}\n"), /!bankKeeperOf\(a\.id\)/);
});

test("a yearly limit is never stated for an account whose payments in are not read", () => {
  const code = slice(APP, "function yearlyLimits(todayISO) {", "\n}\n") + "\n}\n";
  const run = (kept) => evaluate(code, {
    allInvestmentAssets: () => [{ id: "t", name: "Made Up Roth", type: "roth_ira" }], accountActivity: [], CONTRIBUTION_LIMIT_GROUPS: { ira: { types: ["roth_ira"] } },
    contributionLimitUsage: () => [{ groupId: "ira", contributed: 0, limit: 7500 }], bankKeeperOf: () => kept, nameList: (n) => n.join(", ") }, ["yearlyLimits"]).yearlyLimits()[0].unseen;
  assert.equal(run({ id: "c" }), "Made Up Roth");
  assert.equal(run(undefined), null);
  assert.equal(APP.split("contributionLimitUsage(").length - 1, 3 + APP.split("contributionLimitUsage()").length - 1, "one place works it out for showing, two for refusing");
});

test("a window opened again for its next step still closes in one go, and the page works again", () => {
  // Counted twice, it left everything behind it locked until a reload: after
  // connecting an account no button on the page worked.
  const code = "const modalStack = [];\n" + slice(APP, "function openModal(id) {", "\n}\n") + "\n}\n" + slice(APP, "function closeModal(id) {", "\n}\n") + "\n}\n";
  const button = { isConnected: true, focused: 0, focus() { this.focused++; } };
  const locks = [];
  const els = {};
  const $ = (id) => (els[id] ||= { classList: { add() {}, remove() {} }, focus() {}, tabIndex: 0 });
  const document = { activeElement: button };
  const t = evaluate(code, { $, document, modalFocusable: () => [], setBackgroundInert: (on) => locks.push(on) }, ["openModal", "closeModal"]);
  t.openModal("connect");
  document.activeElement = { isConnected: false };
  t.openModal("connect");
  t.openModal("confirm");
  t.closeModal("confirm");
  assert.equal(locks.at(-1), true, "another window is still open");
  t.closeModal("connect");
  assert.equal(locks.at(-1), false, "the page is still locked");
  assert.equal(button.focused, 1, "and focus goes back to the button that started it");
});

test("one sign-in covers every kind of account, and asking for investments alone is only a way out", async () => {
  const start = slice(APP, "async function openBankConnect(", "\n}\n") + "\n}\n";
  const finish = slice(APP, "async function finishBankConnect(asked) {", "\n}\n") + "\n}\n";
  const hidden = {}, els = {};
  const $ = (id) => (els[id] ||= { textContent: "", classList: { add: () => { hidden[id] = true; }, remove: () => { hidden[id] = false; }, toggle: (_, on) => { hidden[id] = !!on; } } });
  const asked = [];
  let state = "waiting";
  const t = evaluate("let bankLinking = null, bankFinishing = false;\n" + start + finish, {
    $, bankConnections: [], bankAccounts: [], bankLive: () => true, bankPractice: () => false, BANK_SERVICE: { name: "Plaid" }, BANK_PROBLEMS: {}, BANK_CONNECTIONS_MAX: 10,
    nameList: String, openModal() {}, safeHref: (u) => u, sb: { rpc: async () => ({ data: 1 }) },
    bankApi: async (action, body) => { asked.push([action, body]); return { data: action === "start" ? { id: "c", url: "https://x" } : { state } }; },
  }, ["openBankConnect", "finishBankConnect"]);
  await t.openBankConnect();
  assert.deepEqual(asked.at(-1), ["start", {}], "nothing to choose first");
  assert.match(els.bankConnectLead.textContent, /of any kind: cards, checking, savings, investments, retirement and loans/);
  assert.equal(hidden.bankConnectOther, true);
  await t.finishBankConnect(false);
  assert.equal(hidden.bankConnectOther, true, "coming back before the sign-in is finished offers nothing yet");
  await t.finishBankConnect(true);
  assert.equal(hidden.bankConnectOther, true, "nor does saying so too early: both could then be finished, and two of the ten used");
  assert.equal(hidden.bankConnectLink, false, "it can still be finished");
  assert.match(els.bankConnectStatus.textContent, /^Nothing has come back/);
  state = "not_connected";
  await t.finishBankConnect(false);
  assert.equal(hidden.bankConnectOther, false);
  await t.openBankConnect(null, false, true);
  assert.deepEqual(asked.at(-1), ["start", { kind: "investments" }]);
  await t.finishBankConnect(true);
  assert.equal(hidden.bankConnectOther, true, "not offered a second time");
  // The button that starts an investment account is the same sign-in.
  assert.match(APP, /\$\("investConnectBtn"\)\.onclick = \(\) => openBankConnect\(\);/);
  assert.doesNotMatch(read("app/index.html") + APP, /bankKindChoice/);
});

const LOAN = (over = {}) => ({ id: "ba", side: "debt", subtype: "auto", bank_balance: 8000, account_id: "car", ...over });

test("a loan is known by its kind, and goes only where a loan can", () => {
  for (const [subtype, type] of [["mortgage", "mortgage"], ["auto", "auto_loan"], ["student", "student_loan"], ["home equity", "heloc"], ["home equity loan", "home_equity_loan"], ["line of credit", "personal_line_of_credit"], ["overdraft", "overdraft_line"], ["loan", "personal_loan"], ["other", "personal_loan"]]) {
    assert.equal(isLoan(LOAN({ subtype })), true, subtype);
    assert.equal(newAccountType(LOAN({ subtype })), type);
  }
  assert.equal(isLoan({ side: "debt", subtype: "credit card" }), false);
  assert.equal(isLoan({ side: "asset", subtype: "other" }), false);
  assert.equal(isLoan({ side: "debt", subtype: "constructor" }), false);
  const here = [{ id: "card", type: "credit", linked_liability_id: "1" }, { id: "home", type: "mortgage", linked_liability_id: "2" }, { id: "gone", type: "auto_loan", linked_liability_id: "3", archived_at: "x" }, CHK];
  assert.deepEqual(possibleAccounts(LOAN(), here, []).map((a) => a.id), ["home"]);
  assert.deepEqual(possibleAccounts({ side: "debt", subtype: "credit card" }, here, []).map((a) => a.id), ["card"]);
  // One typed in on its own is offered too, or the same loan would be added twice.
  const debts = [{ id: "2", type: "mortgage" }, { id: "9", type: "loan" }, { id: "8", type: "student_loan" }, { id: "7", type: "credit_card" }];
  assert.deepEqual(possibleDebts(debts, here).map((d) => d.id), ["9", "8"]);
  // Every kind it can open is one the app has, and is a debt there.
  const all = slice(APP, "const ACCOUNT_TYPES = {", "\n};\n");
  for (const type of ["mortgage", "auto_loan", "student_loan", "heloc", "home_equity_loan", "personal_line_of_credit", "overdraft_line", "bnpl", "personal_loan"]) {
    assert.match(all, new RegExp(`^\\s+${type}:\\s*\\{[^}]*?kind: "liability"`, "m"), type);
  }
  for (const type of ["cd", "hsa", "prepaid_card", "digital_wallet"]) assert.match(all, new RegExp(`^\\s+${type}:\\s*\\{[^}]*kind: "asset"`, "m"), type);
  assert.equal(newAccountType({ side: "asset", subtype: "hsa" }), "hsa");
});

// Midday, so the day is the same wherever the tests run.
const noon = (day) => new Date(`${day}T12:00:00`).toISOString();
const paid = (over = {}) => ({ kind: "liability_payment", occurred_at: "2026-12-20", created_at: noon("2026-12-20"), liability_id: "l", related_account_id: "car", amount: 300, ...over });
const loanRead = (day, over = {}) => LOAN({ balance_at: noon(day), ...over });

test("a payment is in the bank's figure once that has gone down, and never before", () => {
  const drop = (day, time = "12:00") => loanRead("2026-12-23", { balance_dropped_at: day && new Date(`${day}T${time}:00`).toISOString() });
  assert.equal(paymentReached(drop(null), paid()), false);
  assert.equal(paymentReached(drop("2026-12-21"), paid()), true);
  assert.equal(paymentReached(drop("2026-12-19"), paid()), false, "that was an earlier one");
  // On the same day, whichever came last says which it was.
  assert.equal(paymentReached(drop("2026-12-20", "09:00"), paid()), false);
  assert.equal(paymentReached(drop("2026-12-20", "18:00"), paid()), true);
  // A bill is dated the day it is due and a bank's line the day it left, both of
  // which can be after the loan was credited.
  for (const source of ["bank", "bill"]) {
    assert.equal(paymentReached(drop("2026-12-17"), paid({ source })), true, source);
    assert.equal(paymentReached(drop("2026-12-16"), paid({ source })), false, source);
  }
});

test("a loan is what the bank says, less what has not reached it yet", () => {
  const to = (b, activity = []) => loanShouldBe({ bankAccount: b, liabilityId: "l", activity });
  assert.equal(to(loanRead("2026-12-23")), 8000);
  assert.equal(to(loanRead("2026-12-23", { bank_balance: null })), null, "not said is not zero");
  assert.equal(to(loanRead("2026-12-23", { bank_balance: -5 })), 0);
  assert.equal(to(loanRead("2026-12-23", { subtype: "credit card" })), null, "a card is followed by its purchases");
  assert.equal(to(loanRead("2026-12-23"), [paid(), paid({ related_account_id: null, amount: 200 })]), 7500);
  assert.equal(to(loanRead("2026-12-23"), [paid({ liability_id: "other", related_account_id: "else" }), paid({ kind: "owed_adjust" })]), 8000);
  assert.equal(to(loanRead("2026-12-23", { account_id: null }), [paid({ liability_id: "other", related_account_id: null })]), 8000);
  assert.equal(to(loanRead("2026-12-23", { bank_balance: 7700, balance_dropped_at: noon("2026-12-22") }), [paid()]), 7700, "it has it now");
  assert.equal(to(loanRead("2026-12-28"), [paid()]), 8000, "a week of reading it and it never came");
  // Finding: a connection that had stopped was taken as that week passing.
  assert.equal(to(loanRead("2026-12-21"), [paid()]), 7700, "however long ago that was, if it has not been read since");
});

test("a loan follows the bank without undoing what was written down since it was read", () => {
  const to = (b, owed, activity = []) => loanFollows({ bankAccount: b, owed, liabilityId: "l", activity });
  assert.equal(to(loanRead("2026-12-23"), 8300), 8000);
  assert.equal(to(loanRead("2026-12-23"), 8000), null, "nothing to change, so nothing is written down");
  assert.equal(to(loanRead("2026-12-23"), 7700, [paid()]), null, "its figure would undo the payment");
  assert.equal(to(loanRead("2026-12-23", { bank_balance: 7690, balance_dropped_at: noon("2026-12-22") }), 7700, [paid()]), 7690);
  const typed = (day, over = {}) => ({ kind: "owed_adjust", liability_id: "l", created_at: noon(day), amount: 50, ...over });
  assert.equal(to(loanRead("2026-12-23"), 8050, [typed("2026-12-24")]), null, "corrected by hand since");
  assert.equal(to(loanRead("2026-12-25"), 8050, [typed("2026-12-24")]), 8000, "and read again after that");
  assert.equal(to(loanRead("2026-12-23"), 8050, [typed("2026-12-24", { source: "bank" })]), 8000, "its own line is not a correction by hand");
});

test("a drop nobody wrote down is offered when a payment is", () => {
  const b = loanRead("2026-12-23", { balance_dropped_at: noon("2026-12-21") });
  const day = (activity, today = "2026-12-23", bank = b) => unexplainedDrop({ bankAccount: bank, liabilityId: "l", activity, today });
  assert.equal(day([]), "2026-12-21");
  assert.equal(day([paid()]), null, "that is the one");
  assert.equal(day([paid({ occurred_at: "2026-11-20" })]), "2026-12-21");
  assert.equal(day([], "2026-12-30"), null, "too long ago to be this one");
  assert.equal(day([], "2026-12-23", loanRead("2026-12-23")), null);
});

// The real app code that writes a loan down, over a small set of books that does
// what apply_money() does.
function loanBooks({ bank = {}, owed = 8000, activity = [], fresh = null, status = "active" } = {}) {
  const b = loanRead("2026-12-23", bank);
  const books = { debt: { id: "l", name: "Car", balance: owed }, asset: { id: "a1", name: "Checking", value: 5000 }, activity: [...activity] };
  const seen = { debts: [{ ...books.debt }], activity: [...activity] };
  if (fresh) { books.debt.balance = fresh.owed; books.activity = fresh.activity; }
  const wrote = [], tried = [];
  const env = {
    isLoan, paymentReached, loanShouldBe, loanFollows, loadsGood: () => true, fmt: (n) => `$${n}`, acctLabel: () => "Oakline Auto Loan", localDateISO: () => "2026-12-23",
    bankInUse: () => [b, { id: "c", side: "debt", subtype: "credit card", bank_balance: 5, account_id: "card" }], bankConnectionOf: () => ({ institution: "Oakline", status }),
    bankAccountOf: (x) => ({ id: x.account_id }), debtOfAccount: (id) => (id === "car" ? seen.debts[0] : null), cents: (n) => Math.round(Number(n) * 100) / 100,
    renderRecentTransactions() {}, renderBankCard() {},
    loadDebts: async () => { seen.debts = [{ ...books.debt }]; }, loadAccountActivity: async () => { env.setActivity(books.activity); },
    moneyTx: async (steps) => {
      tried.push(steps);
      for (const s of steps.flat().filter(Boolean)) {
        if (s.op === "update") { if (s.expect.balance !== books.debt.balance) return { error: { message: "money_stale" } }; books.debt.balance = s.set.balance; }
        if (s.op === "liability") { books.debt.balance += s.delta; assert.ok(books.debt.balance >= 0, "below zero is refused"); }
        if (s.op === "insert") { books.activity.push({ ...s.row, created_at: noon("2026-12-23") }); wrote.push([s.row.kind, s.row.amount, s.row.description, s.row.source]); }
      }
      return {};
    },
  };
  const code = `let accountActivity = ACT;\nconst setActivity = (x) => { accountActivity = x; };\n`
    + slice(APP, "function debtMove(", "\n}\n") + "\n}\n" + slice(APP, "function activityStep(", "\n}\n") + "\n}\n" + slice(APP, "const loanBankOf =", ";\n") + ";\n"
    + slice(APP, "function payDebtSteps(", "\n}\n") + "\n}\n" + slice(APP, "async function followLoans() {", "\n}\n") + "\n}\n";
  const app = evaluate(code, { ...env, ACT: seen.activity, loadAccountActivity: async () => app.setActivity(books.activity) }, ["followLoans", "payDebtSteps", "activityStep", "setActivity"]);
  const pay = async (size, date, source = null) => {
    const { error } = await env.moneyTx([...app.payDebtSteps(seen.debts[0], size, date, source), app.activityStep("liability_payment", "Paid", size, date, "chk", "car", "l", null, source)]);
    assert.equal(error, undefined);
    await app.followLoans();
  };
  return { ...app, pay, books, wrote, tried };
}

test("a connected loan is set from the bank with a line saying why, and its interest is not added twice", async () => {
  const one = loanBooks({ owed: 8300 });
  await one.followLoans();
  assert.equal(one.books.debt.balance, 8000);
  assert.deepEqual(one.wrote, [["owed_adjust", -300, "Oakline says $8000 is owed on Oakline Auto Loan", "bank"]]);
  const stopped = loanBooks({ owed: 8300, status: "needs_sign_in" });
  await stopped.followLoans();
  assert.equal(stopped.books.debt.balance, 8300, "a connection that has stopped says nothing");
  assert.match(slice(APP, "async function autoAccrueLoanInterest() {", "\n}\n"), /if \(debtAccountId && bankReports\(debtAccountId\)\) \{ payments = \[\]; total = 0; capped = false; \}/);
  const reports = (b) => evaluate(slice(APP, "const bankReports =", ";\n") + ";", { bankInUse: () => [b], isLoan }, ["bankReports"]).bankReports("car");
  assert.equal(reports(LOAN()), true);
  assert.equal(reports(LOAN({ bank_balance: null })), false, "a loan the bank gives no figure for still has its interest worked out here");
  assert.equal(reports({ side: "debt", subtype: "credit card", bank_balance: null, account_id: "car" }), true, "a card's interest comes as one of its purchases");
  assert.equal(reports({ side: "debt", subtype: "credit card", unread: "ask", account_id: "car" }), false, "unless none of those come");
});

test("a payment comes off a connected loan once, whichever side is seen first", async () => {
  // The bank had it already, and the loan had followed.
  const seenFirst = { bank: { bank_balance: 7600, balance_dropped_at: noon("2026-12-22") }, owed: 7600 };
  for (const source of ["bank", "bill"]) {
    const t = loanBooks(seenFirst);
    await t.pay(400, "2026-12-21", source);
    assert.equal(t.books.debt.balance, 7600, source);
    assert.deepEqual(t.wrote.map((w) => [w[0], w[1]]), [["owed_adjust", 400], ["liability_payment", 400]], "every record still adds up to the balance");
  }
  // Paid off: the last payment can still be saved.
  const last = loanBooks({ bank: { bank_balance: 0, balance_dropped_at: noon("2026-12-22") }, owed: 0 });
  await last.pay(400, "2026-12-21", "bank");
  assert.equal(last.books.debt.balance, 0);
  // The bank has not had it yet.
  const early = loanBooks();
  await early.pay(400, "2026-12-23");
  assert.equal(early.books.debt.balance, 7600);
  // Not connected at all: as it always was.
  const plain = loanBooks({ bank: { bank_balance: null } });
  await plain.pay(400, "2026-12-21", "bank");
  assert.equal(plain.books.debt.balance, 7600);
  // Every place that pays a debt down goes through it.
  assert.equal(APP.split("payDebtSteps(").length - 1, 5);
  assert.doesNotMatch(APP, /debtMove\((?:toDebt|debt), -(?:size|pay|amount)\)(?!\];|,\n  \];)/);
});

test("a laptop left open does not undo a payment made on a phone", async () => {
  const t = loanBooks({ owed: 8000, fresh: { owed: 7500, activity: [paid({ amount: 500, occurred_at: "2026-12-23", created_at: noon("2026-12-23") })] } });
  await t.followLoans();
  assert.equal(t.books.debt.balance, 7500);
  assert.deepEqual([t.wrote, t.tried], [[], []], "it read the books again first, so there was nothing to try");
  // And one made in the moment between is refused by the database.
  assert.match(slice(APP, "async function followLoans() {", "\n}\n"), /set: \{ balance: to \}, expect: \{ balance: debt\.balance \}/);
});

test("a loan connected just after paying it keeps the payment", () => {
  const should = (activity) => evaluate(slice(APP, "function bankBalanceShouldBe(", "\n}\n") + "\n}\n", {
    isLoan, loanShouldBe, expectedBalance: () => assert.fail("a loan has no purchases"), debtOfAccount: () => ({ id: "l" }), accountActivity: activity, bankList: () => ({}),
  }, ["bankBalanceShouldBe"]).bankBalanceShouldBe(loanRead("2026-12-23"));
  assert.equal(should([paid({ occurred_at: "2026-12-22", amount: 400 })]), 7600);
  assert.equal(should([]), 8000);
});

test("an account whose list has not come is asked about again, and keeps what was typed in", () => {
  const inv = (over) => ({ side: "invest", bank_balance: 900, holdings: [], ...over });
  assert.equal(onlyTotal(inv()), true);
  assert.equal(onlyTotal(inv({ holdings: null })), true, "never given a list at all: the same");
  assert.equal(onlyTotal(inv({ bank_balance: 0 })), false, "empty and worth nothing is an empty account");
  assert.equal(onlyTotal(inv({ holdings: [H()] })), false);
  assert.deepEqual([inv(), inv({ holdings: null }), inv({ holdings: [H()] }), { side: "debt" }].map(listComing), [true, true, false, false]);
  assert.deepEqual(holdingsCheck({ bank_balance: 100, holdings: [H({ value: null, name: "No price" })] }).left.map((h) => h.name), ["No price"]);
  // The one line a total was kept as is nobody's typing, connected or not.
  const line = { name: "Everything in this account", bank_ref: null, price_symbol: null };
  assert.deepEqual([line, { ...line, bank_ref: "whole" }, { ...line, name: "My fund" }, { ...line, price_symbol: "ZZA" }].map(isTypedIn), [false, false, true, true]);
  assert.deepEqual(typedInOnly(inv({ holdings: [H()] }), [line]), [], "so it is not named as something being taken away");
});

test("a list that has stopped coming is said, with the day it is from", () => {
  const b = { holdings_at: noon("2026-12-16") };
  assert.equal(listSince(b, noon("2026-12-23")), "2026-12-16");
  assert.equal(listSince(b, noon("2026-12-16")), null);
  assert.equal(listSince({ holdings_at: null }, noon("2026-12-23")), null);
  const says = (b, assets) => evaluate(slice(APP, "function bankInvestmentSays(", "\n}\n") + "\n}\n", {
    bankAssetOf: () => ({ id: "p" }), holdingsCheck, onlyTotal, isTypedIn, listSince, esc: String, fmt: String, nameList: String, investLabel: () => "Roth", shortDay: String, assets,
    bankConnectionOf: () => ({ institution: "Oakline", last_synced_at: noon("2026-12-23") }), bankKeeperOf: () => (assets.some((a) => a.bank_ref) ? {} : undefined),
  }, ["bankInvestmentSays"]).bankInvestmentSays({ side: "invest", bank_balance: 900, holdings: [H({ value: 900 })], holdings_at: noon("2026-12-23"), ...b }, () => "");
  const held = [{ parent_asset_id: "p", bank_ref: "s1", name: "ZZA" }], line = [{ parent_asset_id: "p", bank_ref: "whole", name: "Everything in this account" }], typed = [{ parent_asset_id: "p", name: "ZZT", price_symbol: "ZZT" }];
  assert.match(says({}, held).says, /^Keeps Roth up to date/);
  assert.equal(says({}, held).off, "");
  const old = says({ holdings_at: noon("2026-12-16") }, held);
  assert.match(old.says, /^Goes into Roth/);
  assert.match(old.off, /Oakline has not said what is in it since 2026-12-16/);
  assert.match(says({ holdings: null, holdings_at: null, unread: "ask" }, line).off, /needs your OK before it shares what is in it\. Press Add an account/);
  assert.match(says({ holdings: null, holdings_at: null, unread: "none" }, typed).off, /doesn't share what is in it, only what it is worth\. What you typed in stays\./);
  assert.match(says({ holdings: null, holdings_at: null }, line).off, /has only sent the total so far/);
  assert.match(APP, /since \? `last read from /, "and on the Investments page");
});

test("adding an account counts what an account already here now shares", async () => {
  const code = slice(APP, "async function finishBankAdd(say) {", "\n}\n") + "\n}\n";
  const run = async ({ states = ["done"], after = {} }) => {
    const said = [], did = [];
    const box = { accounts: [{ id: "card", connection_id: "c", bank_ref: "card", side: "debt", unread: "ask", account_id: "x" }] };
    let n = 0;
    await evaluate(`let bankLinking = LINK;\n${code.replaceAll("bankAccounts", "box.accounts")}`, {
      LINK: { id: "c", had: new Set(["card"]), asking: ["card"] }, box, bankConnectOpen: () => true, setTimeout: (fn) => fn(), bankStillReading: () => false,
      bankApi: async () => { const state = states[Math.min(n++, states.length - 1)]; if (state === "done") box.accounts = [{ ...box.accounts[0], ...after }]; return { data: { state, shared: ["card"] } }; },
      loadBanks: async () => {}, settleBankMatches: async () => {}, loadBankHoldings: async () => did.push("holdings"), bankAccountOf: () => ({}), setToBankBalance: async (b) => did.push(`balance ${b.id}`),
      loadAssets: async () => {}, loadDebts: async () => {}, renderRecentTransactions() {}, renderBanks() {}, closeModal: () => did.push("closed"), bankUnmatched: () => [], openBankMatch() {}, bankAccountName: (b) => b.id, nameList: String, toast: (x) => said.push(x),
    }, ["finishBankAdd"]).finishBankAdd((x) => said.push(x));
    return { said: said.at(-1), did, asked: n };
  };
  assert.deepEqual(await run({ after: { unread: null } }), { said: "Everything in card can be read now", did: ["holdings", "balance card", "closed"], asked: 1 });
  assert.equal((await run({ states: ["getting_ready", "getting_ready", "getting_ready", "getting_ready", "done"], after: { unread: null } })).asked, 5, "its purchases take a while the first time");
  assert.match((await run({})).said, /^No new account has come through yet/);
});

test("100 changes only what it says in the functions it replaces, and keeps them running as the person", () => {
  const sql = read("supabase/100_connected_loans_and_totals.sql"), before = read("supabase/99_bank_investments.sql");
  const fn = (text, name) => text.slice(text.indexOf(`create or replace function public.${name}(`), text.indexOf(`revoke all on function public.${name}(`));
  const changed = (name, from, to) => { const old = new Set(fn(from, name).split("\n")); return fn(to, name).split("\n").filter((l) => l.trim() && !/^\s*--/.test(l) && !old.has(l)); };
  assert.ok(changed("bank_apply_holdings", before, sql).every((l) => /not found then return 0|coalesce\(src\.holdings|src\.holdings is null|Everything in this account|is distinct from 'whole'|= item\.symbol\)$/.test(l)));
  assert.ok(changed("bank_apply_holdings", sql, before).every((l) => /src\.holdings|src\.bank_balance|<> 'whole'|= item\.symbol\)\)/.test(l)));
  assert.ok(changed("bank_sync_store", before, sql).every((l) => /unread|opened|holdings is null|balance_dropped_at/.test(l)));
  assert.ok(changed("bank_sync_store", sql, before).every((l) => /holdings|b\.started_on - 7/.test(l)), "nothing else went");
  assert.doesNotMatch(sql, /security definer/i);
  assert.equal(sql.match(/^revoke all on function/gm).length, 2);
});

test("99 changes only what it says in the functions it replaces", () => {
  const sql = read("supabase/99_bank_investments.sql");
  const fn = (text, name) => text.slice(text.indexOf(`create or replace function public.${name}(`), text.indexOf(`revoke all on function public.${name}(`));
  const lines = (text) => text.split("\n");
  const added = (name, from) => { const old = new Set(lines(fn(read(from), name))); return lines(fn(sql, name)).filter((l) => l.trim() && !old.has(l)); };
  assert.deepEqual(added("record_history_write", "supabase/95_storage_limits.sql"), ["              or (new_doc ->> 'bank_ref') is not null"]);
  assert.ok(added("bank_sync_store", "supabase/98_bank_connections.sql").every((l) => /holdings|asset_id|Only what this|left as it was|bank_balance = excluded|round\(a\.balance, 2\), now/.test(l)));
  assert.match(sql, /function public\.bank_apply_holdings\(p_bank_account uuid\)\s+returns integer\s+language plpgsql\s+set search_path = public/, "it must run as the person asking");
  assert.match(sql, /revoke all on function public\.bank_apply_holdings\(uuid\) from public, anon;/);
});

// ---- The same card through a second connection -------------------------------

test("a card already coming in through another sign-in at the same company is recognised", () => {
  const here = { id: "2", connection_id: "new", side: "debt", subtype: "credit card", name: "Travel Card", mask: "4321" };
  const at = { old: "Oakline", new: "Oakline Bank", far: "Pinecrest" };
  const other = (over) => ({ id: "1", connection_id: "old", side: "debt", subtype: "credit card", name: "Travel Card", mask: "4321", account_id: "a", ...over });
  const find = (...list) => sameElsewhere(here, list, (b) => at[b.connection_id])?.id ?? null;
  assert.equal(find(other()), "1");
  assert.equal(find(other({ mask: "9999" })), null, "another card of the same name");
  assert.equal(find(other({ mask: null })), "1", "no digits, so the name decides");
  assert.equal(find(other({ mask: null, name: "Grocery Points" })), null);
  assert.equal(find(other({ connection_id: "far" })), null, "the same digits at another company");
  assert.equal(find(other({ account_id: null })), null, "not matched to anything here");
  assert.equal(find(other({ side: "asset" })), null);
  assert.equal(find(other({ connection_id: "new" })), null, "two cards in one sign-in are two cards");
  assert.equal(find(other(), other({ id: "3" })), null, "which of two is not guessed");
  const plan = { ...here, side: "invest" };
  assert.equal(sameElsewhere(plan, [other({ side: "invest", account_id: null, asset_id: "x" })], (b) => at[b.connection_id])?.id, "1");
});

test("adding one as new asks first when it could be an account already here", () => {
  const b = { id: "2", connection_id: "new", side: "debt", subtype: "credit card", mask: "4321" };
  const mine = { id: "a", type: "credit", bank_name: "Oakline Bank" };
  const ask = (accounts, bank = []) => couldBe(b, "Oakline", accounts, bank)?.id ?? null;
  assert.equal(ask([mine]), "a", "left behind by a connection that was removed, or typed in");
  assert.equal(ask([{ ...mine, bank_name: "Pinecrest" }]), null);
  assert.equal(ask([{ ...mine, type: "debit" }]), null);
  assert.equal(ask([{ ...mine, archived_at: "2031-01-01" }]), null);
  assert.equal(ask([mine], [{ account_id: "a", connection_id: "old", mask: "9999" }]), null, "known to be a different card");
  assert.equal(ask([mine], [{ account_id: "a", connection_id: "new", mask: null }]), null, "the other card on the same sign-in");
  assert.equal(ask([mine], [{ account_id: "a", connection_id: "old", mask: null }]), "a");
});

test("moved to another sign-in, a card finds the purchases it already has", () => {
  const before = { ...row(), id: "r1", bank_account_id: "old", status: "added", expense_id: "e1", history: true };
  const again = { ...row(), id: "r2", bank_account_id: "b2", status: "new", expense_id: null, history: true };
  const run = (left_out) => sortBankRows({ rows: [before, again], accounts, expenses: [{ id: "e1", account_id: "chk", amount: before.amount, occurred_at: before.bought_on, merchant: before.merchant, description: before.name, category: "Food", source: "bank" }], activity: [],
    bankAccounts: [...(left_out === "gone" ? [] : [{ id: "old", account_id: left_out ? null : "chk", left_out, side: "asset" }]), { id: "b2", account_id: "chk", side: "asset" }] });
  // The app passes only the accounts in use, so the old one is simply not there.
  for (const how of [true, "gone"]) {
    const moved = run(how);
    assert.deepEqual([moved.already.map((i) => i.match.id), moved.earlier.length], [["e1"], 0], String(how));
  }
  assert.equal(run(false).already.length, 0, "two accounts in use are two purchases");
});

test("a bank account's last digits are said once", () => {
  const { bankAccountName } = evaluate(slice(APP, "const bankAccountName =", ";\n") + ";", {}, ["bankAccountName"]);
  assert.equal(bankAccountName({ name: "Everyday Card", mask: "1234" }), "Everyday Card ending 1234");
  assert.equal(bankAccountName({ name: "Everyday Card 1234", mask: "1234" }), "Everyday Card 1234");
  assert.equal(bankAccountName({ name: null, mask: "1234" }), "Account ending 1234");
  assert.equal(bankAccountName({ name: "Savings", mask: null }), "Savings");
});

test("a card whose bank gives no balance asks for it once, until someone has typed it", () => {
  const card = { id: "b1", side: "debt", bank_balance: null, account_id: "visa", started_on: "2031-03-10" };
  const prefs = {};
  const make = (activity, over = {}) => evaluate(slice(APP, "const bankTypedKey =", "function sameBalanceTyped") + slice(APP, "function sameBalanceTyped", "\n}\n") + "\n}\n", {
    bankInUse: () => [{ ...card, ...over }], bankAccountOf: (b) => ({ id: b.account_id }), accountActivity: activity, prefGet: (k) => prefs[k], prefSet: (k, v) => { prefs[k] = v; }, renderBanks() {},
  }, ["bankNeedsBalance", "sameBalanceTyped"]);
  const asks = (activity, over) => make(activity, over).bankNeedsBalance().length === 1;
  const row = (over) => ({ kind: "owed_adjust", account_id: "visa", occurred_at: "2031-03-10", source: null, ...over });
  assert.equal(asks([]), true);
  assert.equal(asks([row()]), false);
  assert.equal(asks([row({ source: "bank" })]), true, "a payment from the bank is not someone typing");
  assert.equal(asks([row({ occurred_at: "2031-02-01" })]), true, "a figure from before it was matched");
  assert.equal(asks([row({ account_id: "other" })]), true);
  assert.equal(asks([], { bank_balance: 0 }), false, "the bank does say");
  make([]).sameBalanceTyped("visa");
  assert.equal(asks([]), false, "typing the figure already there counts");
  assert.equal(asks([], { started_on: "2031-05-01" }), true, "but not for a later connection");
});

test("a pending purchase is shown beside the records it will join, and is never one of them", () => {
  const p = (ref, over = {}) => ({ ref, date: "2031-03-09", name: "GREENLEAF MARKET 0042", merchant: "Greenleaf Market", amount: 25, category: "FOOD_AND_DRINK_GROCERIES", ...over });
  const show = (chk, over = {}, card = []) => pendingRows({ rows: [], accounts, expenses: [], activity: [], today: "2031-03-12",
    bankAccounts: [{ ...bankAccounts[0], connection_id: "c", pending: chk }, { ...bankAccounts[1], connection_id: "c", pending: card }], ...over });
  assert.deepEqual(show([p("x")]), [{ pending: true, id: "pending:b-chk:x", connection_id: "c", description: "Greenleaf Market", occurred_at: "2031-03-09", account_id: "chk", payment_type: "debit", like: null, amount: 25, category: "Food" }]);
  const kinds = show([p("pay", { amount: -900, category: "INCOME_WAGES" }), p("int", { amount: -2, category: "INCOME_INTEREST_EARNED" }), p("card", { amount: 60, category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" }), p("back", { amount: -8 })]);
  assert.deepEqual(kinds.map((r) => [r.id.split(":")[2], r.kind, r.amount]), [["pay", "income", 900], ["int", "income", 2], ["card", "transfer", 60], ["back", undefined, -8]], "each drawn as what it will be");
  assert.equal(show([p("a", { amount: 60, category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" })], {}, [p("b", { amount: -60, category: "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT" })]).length, 1, "both ends of one payment are one line");
  assert.deepEqual(show([p("old", { date: "2031-02-18" }), p("new", { date: "2031-03-11" }), p("mid")]).map((r) => r.id.split(":")[2]), ["new", "mid"], "newest first, and not for ever");
  // Typed in already: left out when it is certainly that one, said when it might be.
  assert.deepEqual(show([p("x")], { expenses: [exp()] }), []);
  assert.equal(show([p("x")], { expenses: [exp({ merchant: "lunch", description: "lunch" })] })[0].like, "lunch");
  assert.equal(show([p("x", { amount: 31 })], { expenses: [exp()] })[0].like, "greenleaf", "a tip added since");
  // Typed in, and already found to be a different, finished one.
  const e = exp();
  assert.equal(show([p("x")], { expenses: [e], rows: [row({ status: "matched", expense_id: e.id })] }).length, 1);
  assert.deepEqual(show([p("x")], { accounts: [] }), [], "nothing from an account that is not matched up");
  assert.deepEqual(show(undefined), []);
});

test("nothing that counts, saves or exports reads a pending purchase", () => {
  const uses = [...APP.matchAll(/pendingBankRows\(\)/g)].map((m) => APP.slice(APP.lastIndexOf("\n", m.index) + 1, APP.indexOf("\n", m.index)).trim());
  assert.equal(uses.length, 4);
  for (const line of uses) assert.match(line, /^(renderExpenseList\(|const waiting = pendingBankRows\(\)\.filter\(\(r\) => r\.connection_id === c\.id\)\.length;)/, line);
  for (const f of ["export", "wiki", "qaRecords", "qaReader", "budgets", "charts", "networth"]) assert.doesNotMatch(read(`app/${f}.js`), /pendingRows|\.pending\b/, f);
  const el = { querySelectorAll: () => [] };
  const draw = (rows) => { evaluate(slice(APP, "const fmt = (n) => {", "// Same numeric formatting as fmt()") + slice(APP, "function renderExpenseList(", "\n}\n") + "\n}\n", {
    $: () => el, esc: (s) => String(s).replaceAll("<", "&lt;"), acctName: () => "Checking", ACTIVITY_LABEL: { transfer: "Transfer" }, NON_UNDOABLE_ACTIVITY_KINDS: new Set(), selectedTxnIds: new Set(), accountTypeLabel: String, tripName: () => "", originalAmountLabel: () => "",
  }, ["renderExpenseList"]).renderExpenseList("list", rows, "", { selectable: true }); return el.innerHTML; };
  const pend = { pending: true, id: "pending:b:x", description: "<b>Cafe", occurred_at: "2031-03-09", account_id: "chk", amount: 14, category: "Food", like: null };
  const html = draw([pend]);
  assert.match(html, /&lt;b>Cafe <span class="tag-pending">Pending<\/span>/);
  assert.match(html, /<span class="amt amt-pending">-\$14\.00<\/span>/);
  assert.match(html, /isn't in any total/);
  assert.doesNotMatch(html, /data-undo-idx|data-sel-idx|amt-in/, "nothing to undo, tick or edit");
  assert.match(draw([{ ...pend, like: "lunch" }]), /You may already have this as lunch/);
  assert.doesNotMatch(draw([{ id: "e", description: "Cafe", occurred_at: "2031-03-09", amount: 14, category: "Food" }]), /ending/);
  assert.match(slice(APP, "function renderExpenseList(", "\n}\n"), /if \(row\.kind \|\| row\.pending\) return;/);
});

test("the pending list is stored beside the account, and only that is new in 102", () => {
  const sql = read("supabase/102_pending_purchases.sql"), before = read("supabase/100_connected_loans_and_totals.sql");
  const body = (s) => s.slice(s.indexOf("create or replace function public.bank_sync_store(")).split("\n").map((l) => l.trim());
  const now = body(sql), was = new Set(body(before)), kept = new Set(now);
  assert.ok(now.filter((l) => !was.has(l)).every((l) => /pending|could not be read this time|been dropped, so|b\.connection_id = p_connection and/.test(l) || l === "update bank_accounts b"), now.filter((l) => !was.has(l)).join("\n"));
  assert.ok([...was].filter((l) => !kept.has(l)).every((l) => /unread|pending_count|balance_dropped_at/.test(l)), [...was].filter((l) => !kept.has(l)).join("\n"));
  assert.match(sql, /case when b\.left_out then '\[\]'/, "an account left out keeps nothing");
  assert.match(sql, /not p_removed \? \(p ->> 'ref'\)/, "one that has gone through is not left behind when the list can't be read");
  assert.doesNotMatch(sql.replace(/^--.*$/gm, ""), /security definer|insert into expenses|insert into account_activity/i);
});
