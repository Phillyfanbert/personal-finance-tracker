// ============================================================================
// Purchases read from a connected bank: what each one is, whether it is
// already in the records, and what to suggest doing with it.
//
// Pure logic only, no DOM and no sb.from(...). app.js draws the list and does
// the writing; server/bank.js does the fetching. Nothing here knows which
// company the data comes through, apart from the category names in
// CATEGORY_FROM_BANK and kindOf().
//
// The rule everything below serves: one purchase is one record. The same money
// can reach this app twice, typed in and from the bank, logged by a bill on its
// due date and from the bank, or from both ends of a card payment, so each row
// is checked against the records before it is offered as new.
// ============================================================================

import { categorize, matchRules, CATEGORIES } from "./categorize.js";
import { localDateISO } from "./dates.js";
import { loanBillFor } from "./bills.js";

const cents = (n) => Math.round(Number(n) * 100);
const dayNumber = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000;
const daysApart = (a, b) => Math.abs(dayNumber(a) - dayNumber(b));

// A typed purchase is dated the day it was made, a bill the day it was due,
// and the bank's row a day or several later.
export const SAME_PURCHASE_DAYS = 4;
// The two ends of one payment can clear further apart than that.
export const SAME_TRANSFER_DAYS = 5;

const CATEGORY_FROM_BANK = {
  FOOD_AND_DRINK: "Food", TRANSPORTATION: "Transport", TRAVEL: "Transport",
  GENERAL_MERCHANDISE: "Shopping", HOME_IMPROVEMENT: "Shopping", ENTERTAINMENT: "Entertainment",
  MEDICAL: "Health", PERSONAL_CARE: "Health", RENT_AND_UTILITIES: "Utilities", GENERAL_SERVICES: "Other",
  RENT_AND_UTILITIES_RENT: "Housing", LOAN_PAYMENTS_MORTGAGE_PAYMENT: "Housing", LOAN_PAYMENTS_CAR_PAYMENT: "Transport",
  GENERAL_SERVICES_AUTOMOTIVE: "Transport",
};

// What the person taught the app comes first. Subscriptions next, because the
// bank has no such category and files Netflix under entertainment. Then the
// bank's own, which knows the shop; the built-in words are the last guess.
export function suggestCategory(row, userRules = {}) {
  const text = [row.merchant, row.name].filter(Boolean).join(" ");
  const learned = matchRules(text, userRules);
  if (learned && CATEGORIES.includes(learned)) return learned;
  const builtIn = categorize(row.merchant || row.name || "");
  if (builtIn === "Subscriptions") return builtIn;
  const code = row.bank_category || "";
  const group = Object.keys(CATEGORY_FROM_BANK).filter((k) => code === k || code.startsWith(`${k}_`)).sort((a, b) => b.length - a.length)[0];
  return CATEGORY_FROM_BANK[group] || builtIn || "Other";
}

// "spent" (or money back on something), "moved" between the person's own
// accounts, "income" or "interest". `side` is asset for an account that holds
// money and debt for a card; a positive amount is money out or charged.
export function kindOf(row, side) {
  const code = row.bank_category || "";
  const out = Number(row.amount) > 0;
  const has = (...starts) => starts.some((s) => code.startsWith(s));
  if (side === "debt") {
    if (out) return code === "BANK_FEES_INTEREST_CHARGE" ? "interest" : "spent";
    // Money onto a card is a payment, or money back from a shop.
    if (has("LOAN_PAYMENTS", "TRANSFER_IN", "TRANSFER_OUT", "LOAN_DISBURSEMENTS")) return "moved";
    return /\b(payment|autopay|pymt)\b/i.test(row.name || "") && !has("GENERAL_MERCHANDISE", "FOOD", "TRAVEL", "TRANSPORTATION") ? "moved" : "spent";
  }
  if (out) {
    return has("LOAN_PAYMENTS_CREDIT_CARD_PAYMENT", "TRANSFER_OUT_ACCOUNT_TRANSFER", "TRANSFER_OUT_SAVINGS",
      "TRANSFER_OUT_INVESTMENT", "TRANSFER_OUT_WITHDRAWAL", "TRANSFER_OUT_CRYPTO") ? "moved" : "spent";
  }
  if (code === "INCOME_INTEREST_EARNED") return "interest";
  if (has("TRANSFER_IN_ACCOUNT_TRANSFER", "TRANSFER_IN_SAVINGS", "TRANSFER_IN_INVESTMENT", "LOAN_DISBURSEMENTS")) return "moved";
  if (!code || has("INCOME", "TRANSFER_IN", "OTHER")) return "income";
  return "spent"; // a shop's category on money coming in is money back
}

const plain = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
// Whether two names are the same place, as far as anyone can tell from
// "NETFLIX.COM 866-579-7172" and "Netflix".
export function sameName(a, b) {
  const wordsOf = (s) => plain(s).split(" ").filter((w) => w.length >= 4 && !/^\d+$/.test(w));
  const x = wordsOf(a), y = wordsOf(b);
  if (!x.length || !y.length) return false;
  const joined = (w) => w.join("");
  return x.some((w) => y.includes(w)) || joined(x).includes(joined(y)) || joined(y).includes(joined(x));
}

// What the bank calls a loan, and what it is here. Its balance is all there is
// to read from one: no purchases, and a payment made from a connected account
// is already read there.
const LOAN_TYPE = {
  mortgage: "mortgage", construction: "mortgage", auto: "auto_loan", student: "student_loan", "home equity": "heloc", "home equity loan": "home_equity_loan",
  "line of credit": "personal_line_of_credit", "commercial line of credit": "personal_line_of_credit", overdraft: "overdraft_line", "buy now pay later": "bnpl",
  loan: "personal_loan", consumer: "personal_loan", business: "personal_loan", commercial: "personal_loan", other: "personal_loan",
};
export const isLoan = (bankAccount) => bankAccount.side === "debt" && Object.hasOwn(LOAN_TYPE, String(bankAccount.subtype || "").toLowerCase());
const LOAN_TYPES = new Set([...Object.values(LOAN_TYPE), "credit_builder_loan", "retirement_plan_loan", "payday_loan", "title_loan"]);

const ACCOUNT_TYPES_FOR = { debt: new Set(["credit", "charge_card", "secured_credit_card", "store_card", "medical_credit_card"]),
  asset: new Set(["debit", "savings", "money_market", "cash_management", "second_chance_checking", "cd", "hsa", "prepaid_card", "payroll_card", "digital_wallet"]) };
// The app's accounts one at the bank could be: the same side, still open, and
// not already matched to another.
export function possibleAccounts(bankAccount, accounts, bankAccounts) {
  const taken = new Set(bankAccounts.filter((b) => b.id !== bankAccount.id && b.account_id).map((b) => b.account_id));
  const fits = isLoan(bankAccount) ? LOAN_TYPES : ACCOUNT_TYPES_FOR[bankAccount.side];
  return accounts.filter((a) => !a.archived_at && !taken.has(a.id) && fits.has(a.type)
    && (bankAccount.side === "debt" ? a.linked_liability_id : a.linked_asset_id));
}
// The account type a new one would be opened as.
export function newAccountType(bankAccount) {
  if (isLoan(bankAccount)) return LOAN_TYPE[bankAccount.subtype.toLowerCase()];
  if (bankAccount.side === "debt") return "credit";
  return { savings: "savings", "money market": "money_market", "cash management": "cash_management", cd: "cd", hsa: "hsa",
    prepaid: "prepaid_card", ebt: "prepaid_card", paypal: "digital_wallet" }[bankAccount.subtype] || "debit";
}
// A debt typed in on its own, with no account, that a loan could be. Offered so
// the same mortgage is not added a second time.
export const possibleDebts = (debts, accounts) => debts.filter((d) => !accounts.some((a) => a.linked_liability_id === d.id)
  && (LOAN_TYPES.has(d.type) || d.type === "loan" || d.type === "other"));
// The one it most likely is, or null: exactly one of the right type at a bank of
// the same name, or none is suggested and a new account is.
export function likelyAccount(bankAccount, institution, options) {
  const type = newAccountType(bankAccount);
  const right = options.filter((a) => (a.type === type || (type === "credit" && a.type !== "debit")) && sameName(a.bank_name, institution));
  return right.length === 1 ? right[0] : null;
}

// The same account already coming in through another connection, or null: at the
// same company, of the same kind, and with the same last digits, or the same name
// when either gives none. Opened a second time it counts every purchase twice.
export function sameElsewhere(bankAccount, bankAccounts, institutionOf) {
  const could = bankAccounts.filter((b) => b.connection_id !== bankAccount.connection_id && (b.account_id || b.asset_id) && b.side === bankAccount.side
    && isLoan(b) === isLoan(bankAccount) && sameName(institutionOf(b), institutionOf(bankAccount))
    && (b.mask && bankAccount.mask ? b.mask === bankAccount.mask : sameName(b.name, bankAccount.name)));
  return could.length === 1 ? could[0] : null;
}
// One here it could be, when it is about to be added as new: the same type at the
// same company, unless that one is known to be a different card or account.
export function couldBe(bankAccount, institution, accounts, bankAccounts) {
  const type = newAccountType(bankAccount);
  return accounts.find((a) => {
    if (a.archived_at || a.type !== type || !sameName(a.bank_name, institution)) return false;
    const from = bankAccounts.find((b) => b.account_id === a.id);
    return !(from && (from.connection_id === bankAccount.connection_id || (from.mask && bankAccount.mask && from.mask !== bankAccount.mask)));
  }) || null;
}

// A row nobody has dealt with, or one whose record was deleted since: the bank
// still has it and the books no longer do, so it is offered again. Undoing that
// delete brings the record back, and the row is then simply matched to it.
const isWaiting = (row) => row.status === "new"
  || ((row.status === "added" || row.status === "matched") && !row.expense_id && !row.activity_id && !row.taken_back);

// Every row still waiting, as something to show and act on:
//   fresh     since the account was matched up, adding one moves its balance
//   earlier   from before then, already inside the balance, so only spending
//             and income are worth offering
//   already   rows that are certainly a record the app has (same account, same
//             cents, close dates and the same name), to be settled without asking
//   passed    earlier rows with nothing to add (payments, transfers, interest)
//   changes   something already dealt with that the bank has since changed
//   all       every one of the above that is waiting, for expectedBalance()
export function sortBankRows({ rows, bankAccounts, accounts, expenses, activity, userRules = {}, bills = [] }) {
  const bankById = new Map(bankAccounts.map((b) => [b.id, b]));
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const usable = (r) => {
    const b = bankById.get(r.bank_account_id);
    const account = b && !b.left_out ? accountById.get(b.account_id) : null;
    return account && !account.archived_at ? { bank: b, account } : null;
  };
  const items = [];
  for (const row of rows) {
    if (!isWaiting(row)) continue;
    const at = usable(row);
    if (!at) continue;
    items.push({
      id: row.id, rows: [row.id], row, account: at.account, side: at.bank.side, history: !!row.history,
      amount: Number(row.amount), date: row.bought_on, name: row.merchant || row.name || "Bank transaction",
      kind: kindOf(row, at.bank.side), category: suggestCategory(row, userRules), other: null, otherDone: null, match: null, maybe: null, near: [],
    });
  }

  // A record is used up only by an account that is in use: the same card moved
  // to another connection has to find its purchases again, not add them twice.
  matchRecords(items, rows.filter((r) => bankById.has(r.bank_account_id) && !bankById.get(r.bank_account_id).left_out), expenses, activity);

  // Both ends of one payment, when both accounts are connected: one thing to
  // add, not two.
  const loose = items.filter((i) => !i.match && !i.history && i.kind === "moved");
  const joined = new Set();
  for (const from of loose.filter((i) => i.amount > 0 && i.side === "asset")) {
    const to = loose.filter((i) => !joined.has(i) && i.amount < 0 && i.account.id !== from.account.id
      && cents(i.amount) === -cents(from.amount) && daysApart(i.row.posted_on, from.row.posted_on) <= SAME_TRANSFER_DAYS)
      .sort((a, b) => daysApart(a.row.posted_on, from.row.posted_on) - daysApart(b.row.posted_on, from.row.posted_on))[0];
    if (!to) continue;
    joined.add(to);
    from.rows.push(to.id);
    from.other = to.account.id;
  }
  // The other end can already be inside its account's balance, when that
  // account was matched up after it arrived. Only this end is left to count.
  for (const i of loose) {
    if (joined.has(i) || i.other) continue;
    const end = items.find((o) => o.history && o.account.id !== i.account.id && cents(o.amount) === -cents(i.amount)
      && daysApart(o.row.posted_on, i.row.posted_on) <= SAME_TRANSFER_DAYS);
    if (end) i.otherDone = end.account.id;
  }

  // A payment one of the person's bills makes to a loan is that, whatever the
  // bank calls it: filed under housing it would never lower what is owed.
  for (const i of items) {
    if (i.match || i.maybe || i.history || i.other || i.otherDone || joined.has(i) || i.side !== "asset" || !(i.amount > 0)) continue;
    const bill = loanBillFor({ accountId: i.account.id, amount: i.amount, text: `${i.row.merchant || ""} ${i.row.name || ""}`, code: i.row.bank_category }, bills);
    if (!bill) continue;
    i.kind = "moved";
    i.other = accounts.find((a) => !a.archived_at && a.linked_liability_id === bill.pays_liability_id)?.id ?? debtOnItsOwn(bill.pays_liability_id);
  }

  for (const i of items) if (i.kind === "moved" && !i.other && !i.otherDone) i.other = likelyOther(i, accounts);

  const out = { fresh: [], earlier: [], already: [], passed: [], changes: [], all: items };
  for (const i of items) {
    if (joined.has(i)) continue;
    if (i.match?.sure) out.already.push(i);
    else if (!i.history) out.fresh.push(i);
    else if (i.match || i.kind === "spent" || i.kind === "income") out.earlier.push(i);
    else out.passed.push(i);
  }
  for (const row of rows) {
    if (isWaiting(row) || (row.status !== "added" && row.status !== "matched") || (!row.taken_back && row.changed_to == null)) continue;
    const at = usable(row);
    // A bank sometimes takes a transaction back only to send it again under a
    // new id. Once the new one is matched to the same record, nothing is owed
    // an explanation.
    const sentAgain = row.taken_back && (rows.some((r) => r !== row && !r.taken_back && sameRecord(r, row))
      || items.some((i) => i.match && i.match.id === (row.expense_id || row.activity_id)));
    if (!at || sentAgain || (!row.expense_id && !row.activity_id)) continue;
    out.changes.push({ id: row.id, row, account: at.account, name: row.merchant || row.name || "Bank transaction",
      expense: expenses.find((e) => e.id === row.expense_id) || null, from: Number(row.amount), to: row.taken_back ? null : Number(row.changed_to) });
  }
  // Newest first, after the ones that need an answer.
  const newestFirst = (a, b) => !!b.maybe - !!a.maybe || (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);
  out.fresh.sort(newestFirst);
  out.earlier.sort(newestFirst);
  return out;
}

// ---- Pending: what the bank has not finished with -----------------------------
// Shown among the purchases so they can be seen coming, and never counted: these
// are not records, and nothing here can turn one into one. They go through the
// same sorting as finished rows, so each lands in the list its final one will, and
// one the person already typed in is left out. Shaped like a record to be drawn
// beside them, with `pending` on it so nothing can take it for one.
const PENDING_SHOWN_DAYS = 21; // a bank that has stopped being read can't take one back
export function pendingRows({ rows, bankAccounts, today, ...rest }) {
  const waiting = bankAccounts.flatMap((b) => (b.pending || [])
    .filter((p) => p.date && Number(p.amount) && dayNumber(today) - dayNumber(p.date) <= PENDING_SHOWN_DAYS)
    .map((p) => ({ id: `pending:${b.id}:${p.ref}`, bank_account_id: b.id, status: "new", posted_on: p.date, bought_on: p.date,
      name: p.name, merchant: p.merchant, amount: p.amount, bank_category: p.category })));
  if (!waiting.length) return [];
  const own = new Set(waiting.map((r) => r.id));
  return sortBankRows({ rows: [...rows, ...waiting], bankAccounts, ...rest }).fresh.filter((i) => own.has(i.id))
    .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
    .map((i) => {
      const income = i.kind === "income" || (i.kind === "interest" && i.side === "asset");
      return { pending: true, id: i.id, connection_id: bankAccounts.find((b) => b.id === i.row.bank_account_id).connection_id,
        description: i.name, occurred_at: i.date, account_id: i.account.id, payment_type: i.account.type, like: (i.match || i.maybe)?.label || null,
        ...(i.kind === "spent" ? { amount: i.amount, category: i.category }
          : income ? { kind: "income", amount: -i.amount } : { kind: i.kind === "moved" ? "transfer" : "owed_adjust", amount: Math.abs(i.amount) }) };
    });
}

const sameRecord = (a, b) => (a.expense_id && a.expense_id === b.expense_id) || (a.activity_id && a.activity_id === b.activity_id && a.bank_account_id === b.bank_account_id);

// What a history row did to one account, as money out of it (or onto a card):
// the bank's own sign. Null when it did nothing to that account.
function activityOut(a, accountId) {
  const amount = Number(a.amount);
  switch (a.kind) {
    case "income": case "holding_sale": return a.account_id === accountId ? -amount : null;
    case "transfer": case "liability_payment":
      return a.account_id === accountId ? amount : a.related_account_id === accountId ? -amount : null;
    case "asset_adjust": return a.account_id === accountId ? -amount : null;
    case "owed_adjust": return a.account_id === accountId ? amount : null;
    default: return null;
  }
}

// ---- A connected loan -------------------------------------------------------
// It is worth what the bank says, less any payment written down here that has
// not reached the bank yet. What a loan's own figure does tells which are which:
// only a payment ever makes it go down (balance_dropped_at, 100).
const dayOf = (stamp) => localDateISO(new Date(stamp));
const paidOn = (bankAccount, liabilityId) => (a) => a.kind === "liability_payment" && a.occurred_at
  && (a.liability_id === liabilityId || (a.related_account_id && a.related_account_id === bankAccount.account_id));

// Whether a payment is already in the bank's figure. A bill's date, and the day
// it left the other account, can each be a few days after the loan was credited.
// One typed in is dated by the person, so only what came after it counts.
const LOAN_CREDITED_BEFORE_DAYS = 3;
export function paymentReached(bankAccount, payment) {
  if (!bankAccount.balance_dropped_at) return false;
  const day = dayOf(bankAccount.balance_dropped_at);
  if (payment.source === "bank" || payment.source === "bill") return dayNumber(payment.occurred_at) - dayNumber(day) <= LOAN_CREDITED_BEFORE_DAYS;
  return day > payment.occurred_at || (day === payment.occurred_at && !!payment.created_at && Date.parse(bankAccount.balance_dropped_at) > Date.parse(payment.created_at));
}

// What is owed on it, or null when the bank gives no figure. A payment the bank
// had a week to show and never did is not waited for any longer, and that week is
// counted to when the bank was last READ: a connection that has stopped says nothing.
export function loanShouldBe({ bankAccount, liabilityId, activity }) {
  if (bankAccount.bank_balance == null || !bankAccount.balance_at || !isLoan(bankAccount)) return null;
  const read = dayNumber(dayOf(bankAccount.balance_at));
  const waiting = activity.filter(paidOn(bankAccount, liabilityId))
    .filter((a) => read - dayNumber(a.occurred_at) <= NOT_POSTED_DAYS && !paymentReached(bankAccount, a));
  return Math.max(0, cents(bankAccount.bank_balance) - waiting.reduce((sum, a) => sum + cents(a.amount), 0)) / 100;
}

// What to set it to, or null to leave it. A figure corrected by hand stands
// until the bank has been read again.
export function loanFollows({ bankAccount, owed, liabilityId, activity }) {
  const to = loanShouldBe({ bankAccount, liabilityId, activity });
  if (to == null || cents(to) === cents(owed) || cents(Math.max(0, bankAccount.bank_balance)) === cents(owed)) return null;
  const corrected = activity.some((a) => a.kind === "owed_adjust" && a.liability_id === liabilityId && a.source !== "bank"
    && a.created_at && Date.parse(a.created_at) >= Date.parse(bankAccount.balance_at));
  return corrected ? null : to;
}

// The day the bank's figure last went down with no payment here to explain it,
// within the last week: the payment about to be written down is probably that one.
export function unexplainedDrop({ bankAccount, liabilityId, activity, today }) {
  if (bankAccount.bank_balance == null || !bankAccount.balance_dropped_at || !isLoan(bankAccount)) return null;
  const day = dayOf(bankAccount.balance_dropped_at);
  if (daysApart(day, today) > NOT_POSTED_DAYS) return null;
  return activity.some((a) => paidOn(bankAccount, liabilityId)(a) && daysApart(a.occurred_at, day) <= NOT_POSTED_DAYS) ? null : day;
}

// Which record each row already is, one record to one row, closest date first.
function matchRecords(items, rows, expenses, activity) {
  const live = rows.filter((r) => !r.taken_back);
  const usedExpenses = new Set(live.map((r) => r.expense_id).filter(Boolean));
  // Both ends of a payment are the same history row, so one is only used up
  // for the account that has claimed it.
  const usedActivity = new Set(live.filter((r) => r.activity_id).map((r) => `${r.bank_account_id}|${r.activity_id}`));
  const pairs = [];
  for (const item of items) {
    const apart = (date) => Math.min(daysApart(date, item.row.bought_on), daysApart(date, item.row.posted_on));
    for (const e of expenses) {
      if (e.account_id !== item.account.id || !e.occurred_at) continue;
      const days = apart(e.occurred_at);
      if (days > SAME_PURCHASE_DAYS) continue;
      const named = sameName(e.merchant || e.description, `${item.row.merchant || ""} ${item.row.name || ""}`) || sameName(e.description, `${item.row.merchant || ""} ${item.row.name || ""}`);
      if (cents(e.amount) === cents(item.amount)) {
        if (!usedExpenses.has(e.id)) pairs.push({ item, days, named, type: "expense", id: e.id, label: e.merchant || e.description || e.category, date: e.occurred_at });
      } else if (named && !usedExpenses.has(e.id) && Math.sign(e.amount) === Math.sign(item.amount)) {
        item.near.push({ id: e.id, amount: Number(e.amount), date: e.occurred_at, label: e.merchant || e.description, days });
      }
    }
    for (const a of activity) {
      const out = a.occurred_at ? activityOut(a, item.account.id) : null;
      if (out == null || cents(out) !== cents(item.amount) || usedActivity.has(`${item.row.bank_account_id}|${a.id}`)) continue;
      const days = apart(a.occurred_at);
      // A payment or transfer between the same two accounts for the same money
      // is the same one. A deposit needs its name, and a balance corrected by
      // hand only might be this, so those are shown rather than assumed.
      const named = a.kind === "transfer" || a.kind === "liability_payment"
        || (a.kind === "income" && sameName(a.description, `${item.row.merchant || ""} ${item.row.name || ""}`));
      if (days <= SAME_TRANSFER_DAYS) pairs.push({ item, days, named, type: "activity", id: a.id, label: a.description, date: a.occurred_at });
    }
  }
  pairs.sort((a, b) => Number(b.named) - Number(a.named) || a.days - b.days);
  const taken = new Set();
  for (const p of pairs) {
    const key = p.type === "expense" ? `e|${p.id}` : `${p.item.row.bank_account_id}|${p.id}`;
    if (p.item.match || taken.has(key)) continue;
    taken.add(key);
    p.item.match = { type: p.type, id: p.id, label: p.label, date: p.date, sure: p.named };
  }
  // The same place, near the same day, for a different amount: a tip added
  // after it was typed in, or simply a second visit. Only the person knows.
  for (const item of items) {
    if (item.match || item.kind !== "spent") continue;
    const near = item.near.filter((n) => !taken.has(`e|${n.id}`)).sort((a, b) => a.days - b.days)[0];
    if (!near) continue;
    taken.add(`e|${near.id}`);
    item.maybe = near;
  }
}

// The other side of a move, only when there is just one it could be. Cash for
// a withdrawal from a machine.
function likelyOther(item, accounts) {
  const open = otherAccounts(item, accounts);
  const code = item.row.bank_category || "";
  if (code === "TRANSFER_OUT_WITHDRAWAL") return open.find((a) => a.type === "cash")?.id ?? null;
  const paysCard = code.startsWith("LOAN_PAYMENTS");
  const could = open.filter((a) => a.type !== "cash" && (item.amount > 0 ? !!(paysCard ? a.linked_liability_id : a.linked_asset_id) : true));
  return could.length === 1 ? could[0].id : null;
}
// Where the money went or came from. It can only come FROM an account that
// holds money, and it can go to one or pay off a debt.
export function otherAccounts(item, accounts) {
  return accounts.filter((a) => !a.archived_at && a.id !== item.account.id
    && (item.amount > 0 ? a.linked_asset_id || a.linked_liability_id : a.linked_asset_id));
}

// A debt with no account of its own (a loan typed in under Things you owe), as
// a place money can go. Its value in the box says it is a debt, not an account.
export const debtOnItsOwn = (id) => `debt:${id}`;
export function debtsOnTheirOwn(item, accounts, debts) {
  if (!(item.amount > 0) || item.side !== "asset") return [];
  const linked = new Set(accounts.map((a) => a.linked_liability_id).filter(Boolean));
  return debts.filter((d) => !linked.has(d.id));
}

// What the list suggests for one row, as the value its box holds. Empty when
// it could as easily be a purchase already typed in: that one is asked about.
export function defaultChoice(item) {
  if (item.match) return "same";
  if (item.maybe) return "";
  return item.kind === "spent" ? `cat:${item.category}` : item.kind;
}

// Everything the box offers for a row, in groups. Kept to what is true of it:
// nothing "moved" out of a card, no income on one, and a row from before the
// account was matched up can only add to the spending history.
export function choicesFor(item) {
  const back = item.amount < 0;
  const groups = [];
  if (item.match) groups.push({ label: null, options: [{ value: "same", label: "Already in your records" }] });
  if (item.maybe) {
    groups.push({ label: null, options: [{ value: "", label: "Choose one" },
      item.history ? { value: "same", label: "The one you already have" } : { value: "fix", label: "The one you already have, correct its amount" }] });
  }
  const other = [];
  if (back && item.side === "asset") other.push({ value: "income", label: "Income" });
  if (!item.history) {
    if (back || item.side === "asset") other.push({ value: "moved", label: item.side === "debt" ? "Payment to this card" : back ? "Moved from another account" : "Moved to another account, or paid a card or loan" });
    if (item.kind === "interest") other.push({ value: "interest", label: "Interest" });
  }
  const cats = CATEGORIES.map((c) => ({ value: `cat:${c}`, label: c }));
  groups.push({ label: back ? "Money back on" : "Spent on", options: cats });
  if (other.length) groups.push({ label: "Not spending", options: other });
  groups.push({ label: "Don't add it", options: [{ value: "skip", label: "Leave it out" }] });
  return groups;
}

// What the app should be holding for an account, going by the bank: its own
// balance, less what is written down here and has not reached the bank yet,
// with anything still waiting in the list put back until it is added. Null when
// the bank gave no balance. Without this, "use the bank's figure" would hand
// back the lunch typed in an hour ago and never take it off again.
export const NOT_POSTED_DAYS = 7;
export function expectedBalance({ bankAccount, rows, items, expenses, activity, today }) {
  if (bankAccount.bank_balance == null || !bankAccount.account_id) return null;
  const here = bankAccount.account_id;
  const mine = items.filter((i) => i.row.bank_account_id === bankAccount.id);
  const known = new Set([
    ...rows.filter((r) => !r.taken_back && r.bank_account_id === bankAccount.id).map((r) => r.expense_id || r.activity_id),
    ...mine.map((i) => i.match?.id || (i.maybe && i.history ? i.maybe.id : null)),
  ].filter(Boolean));
  const recent = (r) => r.occurred_at && r.source !== "import" && !known.has(r.id)
    && r.occurred_at <= today && daysApart(r.occurred_at, today) <= NOT_POSTED_DAYS;
  let out = 0;
  for (const e of expenses) if (e.account_id === here && recent(e)) out += cents(e.amount);
  for (const a of activity) {
    if (a.kind === "asset_adjust" || a.kind === "owed_adjust" || !recent(a)) continue;
    out += cents(activityOut(a, here) ?? 0);
  }
  for (const i of mine) if (!i.history && !i.match) out -= cents(i.amount);
  const signed = bankAccount.side === "debt" ? cents(bankAccount.bank_balance) + out : cents(bankAccount.bank_balance) - out;
  return signed / 100;
}

// Whether the bank's own record of a charge is already here, so a bill or pay
// day coming due does not write the same money down a second time. The other
// order (the bill first, the bank after) is matchRecords() above.
export function bankAlreadyHas(records, { accountId, amount, date }, withinDays = SAME_PURCHASE_DAYS) {
  return records.some((r) => r.source === "bank" && r.account_id === accountId && r.occurred_at
    && cents(r.amount) === cents(amount) && daysApart(r.occurred_at, date) <= withinDays);
}

// ---- Investment accounts ---------------------------------------------------
// One of these feeds an investment account here (an asset with its holdings
// under it), and the database makes the two lists the same (99). Nothing in
// one is ever reviewed: what someone holds is a fact, not a purchase to sort.

const INVESTMENT_TYPE = {
  "401k": "traditional_401k", "roth 401k": "roth_401k", "403b": "plan_403b", "roth 403b": "plan_403b", "457b": "plan_457b", "roth 457b": "plan_457b",
  "401a": "retirement_employer", "profit sharing plan": "retirement_employer", "roth profit sharing plan": "retirement_employer", retirement: "retirement_employer",
  ira: "traditional_ira", roth: "roth_ira", "sep ira": "sep_ira", sarsep: "sep_ira", "simple ira": "simple_ira", keogh: "solo_401k",
  "thrift savings plan": "tsp", "roth thrift savings plan": "tsp", pension: "pension", "roth pension": "pension", 529: "plan_529", ugma: "custodial_utma", utma: "custodial_utma",
  "variable annuity": "annuity", "fixed annuity": "annuity", "other annuity": "annuity", "crypto exchange": "crypto", "non-custodial wallet": "crypto", hsa: "hsa",
};
export const newInvestmentType = (bankAccount) => INVESTMENT_TYPE[String(bankAccount.subtype || "").toLowerCase()] || "brokerage";

// Investment accounts here that nothing else keeps up to date.
export function possibleInvestments(bankAccount, investments, bankAccounts) {
  const taken = new Set(bankAccounts.filter((b) => b.id !== bankAccount.id && b.asset_id).map((b) => b.asset_id));
  return investments.filter((a) => !taken.has(a.id));
}
// Which one to suggest: the only one of the same type whose name says the same
// company, "new" when there is none of that type here, and otherwise "" so the
// person says. Opening a new one beside an account that is really the same
// would count that money twice.
export function suggestInvestment(bankAccount, institution, options) {
  const type = newInvestmentType(bankAccount);
  const same = options.filter((a) => a.type === type || (a.type === "ira" && type.endsWith("_ira")) || (a.type === "investment" && type === "brokerage"));
  const named = same.filter((a) => sameName(a.name, institution));
  return named.length === 1 ? named[0].id : same.length ? "" : "new";
}

const canHold = (h) => h.value != null && Number(h.value) >= 0 && Number(h.quantity ?? 0) >= 0 && (h.currency || "USD") === "USD";
// The institution gives what an account is worth and nothing that is in it: one
// just connected whose list is still coming, or a plan that never gives one.
export const onlyTotal = (bankAccount) => bankAccount.side === "invest" && !bankAccount.holdings?.length && Number(bankAccount.bank_balance) > 0;
// Typed in here by hand. The one line a total is kept as is not, though it loses
// its mark when its connection goes (99, 100).
export const isTypedIn = (holding) => !holding.bank_ref && !(holding.name === "Everything in this account" && !holding.price_symbol);
// Since when the list of what is in it has not come, or null when it is current.
export const listSince = (bankAccount, lastRead) => (bankAccount.holdings_at && lastRead && Date.parse(lastRead) - Date.parse(bankAccount.holdings_at) > 86400000
  ? dayOf(bankAccount.holdings_at) : null);
// Either that, or nothing has been said about its holdings at all yet.
export const listComing = (bankAccount) => bankAccount.side === "invest" && (bankAccount.holdings == null || onlyTotal(bankAccount));
// What matching this one would take away: typed in here, and not on its list.
export function typedInOnly(bankAccount, children) {
  const listed = new Set((bankAccount.holdings || []).filter(canHold).map((h) => h.symbol).filter(Boolean));
  if (listComing(bankAccount) || !bankAccount.holdings || (bankAccount.holdings.length && !bankAccount.holdings.some(canHold))) return [];
  return children.filter((a) => isTypedIn(a) && !listed.has(String(a.price_symbol || "").trim().toUpperCase()));
}
// How the list compares with the total the institution gives for the account.
// `short` is what its total has that the list does not, null when they agree
// closely enough or there is nothing to compare. `left` are the entries that
// can't be kept here: something owed, not in US dollars, or with no value given.
export function holdingsCheck(bankAccount) {
  const list = bankAccount.holdings || [];
  const left = list.filter((h) => !canHold(h));
  if (!list.length || bankAccount.bank_balance == null) return { left, short: null };
  const gap = (cents(bankAccount.bank_balance) - list.filter(canHold).reduce((sum, h) => sum + cents(h.value), 0)) / 100;
  return { left, short: Math.abs(gap) > Math.max(1, Math.abs(Number(bankAccount.bank_balance)) * 0.005) ? gap : null };
}
