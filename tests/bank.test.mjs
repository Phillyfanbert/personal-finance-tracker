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
  newInvestmentType, possibleInvestments, suggestInvestment, typedInOnly, holdingsCheck,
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
  for (const fn of ["autoLogDueSubscriptions", "autoLogDueIncome"]) {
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
  const money = slice(APP, "const cents = (n) =>", "// Taking one cycle of a bill or pay day")
    + slice(APP, "const bankMark = (row, set)", "// Ties each row that is certainly")
    + slice(APP, "const asReported = (steps)", "// Saves every row that has a choice.");
  const scope = {
    accounts, assets, debts, bankRows: rows, allExpenses: expenses, crypto: { randomUUID: () => "new-id" }, localDateISO: () => "2031-03-11",
    overdraftAllowance: () => 0, CREDIT_LIMIT_LIABILITY_TYPES: new Set(["credit_card"]), fmt: (x) => `$${x}`,
    acctLabel: (a) => `${a.bank_name} ${a.name}`, isImported: (r) => r.source === "import",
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
  assert.match(APP, /const BANK_CONNECTION_COLUMNS = "id,environment,kind,status,institution,pending_count,last_synced_at,created_at";/);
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
      $, bankAllowed: true, bankConnections: [], bankSlotsUsed: null, BANK_CONNECTIONS_MAX: 10, loadFailedOutright: () => false,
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
  const run = async (conns, answers = {}) => {
    const asked = [];
    await evaluate(code, {
      bankConnections: conns, BANK_CHECK_EVERY_MS: 3600_000, location: { hostname: "app.example" },
      setTimeout: (fn) => fn(), loadBanks: async () => {}, loadBankHoldings: async () => {}, settleBankMatches: async () => {}, bankConnectOpen: () => false,
      bankApi: async (_, { id }) => { asked.push(id); return { data: { state: answers[id]?.shift() || "done" } }; },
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
});

test("a practice bank only says it works once something came through", () => {
  const code = slice(APP, "const bankPractice =", ";\n") + ";\n" + slice(APP, "function bankConnectionHtml(c, list) {", "\n}\n") + "\n}\n";
  const html = (last_synced_at) => evaluate(code, { bankAccounts: [], location: { hostname: "app.example" }, timeAgo: () => "just now", esc: String, bankAccountHtml: () => "" },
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
    evaluate(code, { $, bankAllowed: true, bankConnections: [{ id: "c", status: "active", environment: "production" }], bankSlotsUsed, BANK_CONNECTIONS_MAX: max,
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
    return evaluate(STILL, { bankAccounts: [...others, b], bankRows: rows, bankConnectionOf: () => ({ last_synced_at: at(synced) }) }, ["bankStillReading"]).bankStillReading(b);
  };
  assert.equal(still({}), true, "just added, nothing in yet");
  assert.equal(still({}, { rows: [{ bank_account_id: "card" }] }), false, "its purchases are in");
  assert.equal(still({}, { synced: 16 }), false, "asked again much later and still none: a card not used lately");
  assert.equal(still({ account_id: "x" }), false, "already matched");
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
      box, bankLinking: { id: "c", had: new Set(["1"]) }, bankConnectOpen: () => true, setTimeout: (fn) => fn(),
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
  assert.equal(typedInOnly({ holdings: [] }, typed).length, 2, "a plan that gives only a total replaces them all");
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
