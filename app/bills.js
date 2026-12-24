// ============================================================================
// Bills on an account a connected bank reports on.
//
// There the bank's own charge IS the record. The app writes nothing of its own
// for such a bill, because what it knows is only what was charged last time:
// an electricity bill written down at last month's amount on its due date, and
// then again from the bank at the real one, was the same bill twice. It finds
// the charge among the records, moves the bill on to its next date and takes
// the amount that was really charged.
//
// Pure, no DOM and no database. app.js supplies the records and does the writes.
// ============================================================================

import { advanceRenewal, detectRecurringExpenses, matchInterval } from "./subscriptions.js";
import { localDateISO } from "./dates.js";

// How far from its date a charge can land and still be that one. Banks bill a
// little early before a weekend and take days to post, and the list from the
// bank is not looked through every day. Past this the bill moves on without a
// charge rather than waiting for ever.
export const BILL_EARLY_DAYS = 7;
export const BILL_LATE_DAYS = 10;
// Without the name to go by, only the same cents close to the day will do.
const SAME_CENTS_DAYS = 4;

const cents = (n) => Math.round(Number(n) * 100);
const dayNumber = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000;

// Words that say what kind of thing it is rather than whose it is.
const VAGUE = new Set(("bill bills plan payment subscription sub membership member monthly yearly annual service services account autopay online "
  + "premium family individual student basic standard my the and for of inc llc co com www").split(" "));
const wordsOf = (s) => String(s || "").toLowerCase().replace(/[&']/g, "").split(/[^a-z0-9]+/).filter((w) => w.length > 1 && !/^\d+$/.test(w));
const ownWords = (s) => wordsOf(s).filter((w) => !VAGUE.has(w));

/** Whether a charge's text says it is this bill: every word of its own is there. */
export function namesBill(billName, text) {
  const own = ownWords(billName), said = new Set(wordsOf(text));
  if (!own.length) return false;
  const joined = own.join("");
  return own.every((w) => said.has(w)) || (joined.length >= 6 && [...said].join("").includes(joined));
}

// A bill can double in a cold month. A purchase many times its size at the same
// place is something else.
const nearAmount = (charged, expected) => Number(charged) >= Number(expected) * 0.4 && Number(charged) <= Number(expected) * 2.5;

// The charge for the cycle due on `due`, or null. `rivals` are the other bills
// on the same account: a charge that is one of theirs to the cent is theirs.
function chargeFor(bill, due, charges, used, rivals) {
  const fits = [];
  for (const c of charges) {
    if (used.has(c.id) || !(Number(c.amount) > 0) || !c.date) continue;
    const late = dayNumber(c.date) - dayNumber(due);
    if (late < -BILL_EARLY_DAYS || late > BILL_LATE_DAYS) continue;
    const exact = cents(c.amount) === cents(bill.amount);
    const named = c.sure || namesBill(bill.name, c.text);
    if (named ? !nearAmount(c.amount, bill.amount) : !exact || Math.abs(late) > SAME_CENTS_DAYS) continue;
    if (!exact && rivals.some((r) => r.id !== bill.id && cents(r.amount) === cents(c.amount) && namesBill(r.name, c.text))) continue;
    fits.push({ c, named, off: Math.abs(cents(c.amount) - cents(bill.amount)), days: Math.abs(late) });
  }
  fits.sort((a, b) => b.named - a.named || a.off - b.off || a.days - b.days);
  return fits[0] || null;
}

/**
 * Where a bill stands going by its real charges: `{ date, amount }` when it has
 * moved on, amount null when there is no better figure than the one it has, or
 * null when nothing changed. `used` collects the charges taken, so two bills
 * never claim one.
 */
export function followBill(bill, charges, today, used = new Set(), rivals = []) {
  let due = bill.next_renewal, amount = null;
  for (let i = 0; due && i < 600; i++) {
    const found = chargeFor(amount == null ? bill : { ...bill, amount }, due, charges, used, rivals);
    if (!found && dayNumber(today) - dayNumber(due) <= BILL_LATE_DAYS) break;
    const next = advanceRenewal(due, bill.billing_cycle);
    if (!next || next === due) break;
    if (found) {
      used.add(found.c.id);
      if (found.named) amount = cents(found.c.amount) / 100;
    }
    due = next;
  }
  if (due === bill.next_renewal) return null;
  return { date: due, amount: amount != null && cents(amount) !== cents(bill.amount) ? amount : null };
}

// ---- Payments to a loan -----------------------------------------------------
// The bill a payment out of an account is, when that bill pays down a debt.
// Without it a mortgage payment read from a bank looks like money spent on
// housing. Same cents, or near enough for something the bank calls a loan
// payment (a mortgage changes with the tax and insurance in it), and only when
// there is just one it could be.
export function loanBillFor({ accountId, amount, text, code }, bills) {
  const open = bills.filter((b) => b.is_active && b.pays_liability_id && b.account_id === accountId);
  const only = (list) => (list.length === 1 ? list[0] : null);
  return only(open.filter((b) => cents(b.amount) === cents(amount)))
    || only(open.filter((b) => nearAmount(amount, b.amount) && (namesBill(b.name, text) || String(code || "").startsWith("LOAN_PAYMENTS"))));
}

// ---- Bills nobody has added yet ---------------------------------------------
// What the bank says about a charge, when it says it is a kind of bill.
const BILL_CODE = /^(RENT_AND_UTILITIES|GENERAL_SERVICES_INSURANCE|PERSONAL_CARE_GYMS)/;
const looksLikeBill = (e, code) => e.category === "Subscriptions" || (code ? BILL_CODE.test(code) : e.category === "Utilities" || e.category === "Housing");
// Without the reference number a bank puts on the end.
const placeOf = (e) => { const s = (e.merchant || e.description || "").trim(); return s.replace(/(\s+[#\d][\d#-]*)+$/, "").trim() || s; };

/**
 * Charges that look like a bill not added yet. Anything the same to the cent
 * three times over (detectRecurringExpenses), and for the kinds of thing that
 * are bills, twice is enough and the amount may change.
 *
 * @param {object[]} expenses
 * @param {object[]} bills
 * @param {Map<string,string>} [codes] expense id to the bank's own category
 */
export function findBills(expenses, bills, codes = new Map(), today = new Date()) {
  const todayStr = localDateISO(today);
  const nextAfter = (last, cycle) => {
    let date = last;
    while (date <= todayStr) {
      const next = advanceRenewal(date, cycle);
      if (!next || next === date) return null;
      date = next;
    }
    return date;
  };
  const found = detectRecurringExpenses(expenses, bills, today).map((c) => ({ ...c, varies: false, next: nextAfter(c.lastOccurredAt, c.suggestedCycle) }));

  const groups = new Map();
  for (const e of expenses) {
    if (!(Number(e.amount) > 0) || !e.occurred_at || e.refund_of || !looksLikeBill(e, codes.get(e.id))) continue;
    const name = wordsOf(placeOf(e)).join(" ");
    if (!name) continue;
    const key = `${name}|${e.account_id || ""}`;
    groups.set(key, [...(groups.get(key) || []), e]);
  }
  const consider = (rows) => {
    if (rows.length < 2) return false;
    const recent = [...rows].sort((a, b) => (a.occurred_at < b.occurred_at ? -1 : a.occurred_at > b.occurred_at ? 1 : 0)).slice(-6);
    const every = matchInterval(recent.slice(1).map((r, i) => dayNumber(r.occurred_at) - dayNumber(recent[i].occurred_at)));
    const last = recent[recent.length - 1];
    if (!every || every.cycle === "other" || dayNumber(todayStr) - dayNumber(last.occurred_at) > every.days * 1.5) return false;
    const merchant = placeOf(last), account = last.account_id || null;
    const known = (name, amount, on) => namesBill(name, `${last.merchant || ""} ${last.description || ""}`) || namesBill(merchant, name)
      || ((on || null) === account && cents(amount) === cents(last.amount));
    if (bills.some((b) => b.is_active && known(b.name, b.amount, b.account_id))) return true;
    if (found.some((c) => c.accountId === account && (cents(c.amount) === cents(last.amount) || (c.varies && c.merchant === merchant)))) return true;
    found.push({
      merchant, amount: Number(last.amount), category: last.category || null, accountId: account, occurrenceCount: rows.length,
      suggestedCycle: every.cycle, cycleLabel: every.label, lastOccurredAt: last.occurred_at,
      varies: recent.some((r) => cents(r.amount) !== cents(last.amount)), next: nextAfter(last.occurred_at, every.cycle),
    });
    return true;
  };
  for (const rows of groups.values()) {
    // Two subscriptions at one place are told apart by their amounts first.
    const left = [];
    const amounts = new Map();
    for (const r of rows) amounts.set(cents(r.amount), [...(amounts.get(cents(r.amount)) || []), r]);
    for (const same of amounts.values()) if (!consider(same)) left.push(...same);
    if (left.length !== rows.length || amounts.size > 1) consider(left);
  }
  return found.sort((a, b) => b.lastOccurredAt.localeCompare(a.lastOccurredAt));
}
