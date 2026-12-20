// Trips: the report's arithmetic, the Trip box's guess, trip questions in
// "Ask about your spending", the export, and the database's side of it
// (96_trips.sql). Every trip, name and figure here is made up.

import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, read, slice, evaluate } from "./source.mjs";
import {
  daysInclusive, datesBetween, tripStatus, tripsCovering, suggestedTrip, sortTrips, tripNameKey,
  tripReport, untaggedInTrip, tripDateRange, originalAmountLabel,
} from "../app/trips.js";
import { answerQuestion, isAboutOwnMoney, resolveTrips } from "../app/wiki.js";
import { tripSections } from "../app/export.js";

const trip = (over = {}) => ({ id: "t1", name: "Lisbon 2031", start_date: "2031-06-03", end_date: "2031-06-09", budget: null, ...over });
let n = 0;
const exp = (occurred_at, amount, over = {}) => ({ id: `e${++n}`, occurred_at, amount, category: "Food", account_id: "a1", trip_id: "t1", ...over });

test("days are counted on the calendar date, both ends included, across a clock change and a year end", () => {
  assert.equal(daysInclusive("2031-06-03", "2031-06-09"), 7);
  assert.equal(daysInclusive("2031-06-03", "2031-06-03"), 1);
  assert.equal(daysInclusive("2031-06-09", "2031-06-03"), 0);
  // US clocks go forward on 2031-03-09; a 23-hour day must still be one day.
  assert.equal(daysInclusive("2031-03-08", "2031-03-10"), 3);
  assert.deepEqual(datesBetween("2031-12-30", "2032-01-02"), ["2031-12-30", "2031-12-31", "2032-01-01", "2032-01-02"]);
  assert.deepEqual(datesBetween("2032-02-28", "2032-03-01"), ["2032-02-28", "2032-02-29", "2032-03-01"]);
});

test("a trip is coming up, under way or over, and one with no last day stays under way", () => {
  assert.equal(tripStatus(trip(), "2031-06-02"), "upcoming");
  assert.equal(tripStatus(trip(), "2031-06-03"), "underway");
  assert.equal(tripStatus(trip(), "2031-06-09"), "underway");
  assert.equal(tripStatus(trip(), "2031-06-10"), "finished");
  assert.equal(tripStatus(trip({ end_date: null }), "2031-09-01"), "underway");
});

test("the Trip box guesses only when exactly one trip covers the day", () => {
  const a = trip();
  const b = trip({ id: "t2", name: "Porto 2031", start_date: "2031-06-08", end_date: "2031-06-12" });
  const open = trip({ id: "t3", name: "Road trip", start_date: "2031-07-01", end_date: null });
  const all = [a, b, open];
  assert.equal(suggestedTrip(all, "2031-06-05")?.id, "t1");
  assert.equal(suggestedTrip(all, "2031-06-08"), null, "two overlapping trips: no guess");
  assert.equal(suggestedTrip(all, "2031-06-11")?.id, "t2");
  assert.equal(suggestedTrip(all, "2031-06-20"), null);
  assert.equal(suggestedTrip(all, "2031-07-15")?.id, "t3", "an open-ended trip covers every day from its start");
  assert.equal(suggestedTrip(all, ""), null);
  assert.deepEqual(tripsCovering(all, "2031-06-09").map((t) => t.id), ["t1", "t2"]);
  assert.deepEqual(sortTrips(all).map((t) => t.id), ["t3", "t2", "t1"]);
  assert.equal(tripNameKey("  Lisbon 2031 "), tripNameKey("lisbon 2031"));
});

test("booked ahead and after the trip count in the total and stay out of per day", () => {
  const rows = [
    exp("2031-04-01", 600, { category: "Travel" }),   // flight, booked ahead
    exp("2031-06-03", 100),
    exp("2031-06-05", 250, { category: "Entertainment" }),
    exp("2031-06-09", 50),
    exp("2031-06-11", 40, { category: "Shopping" }),  // after the last day
  ];
  const r = tripReport(trip(), rows, "2031-07-01");
  assert.equal(r.status, "finished");
  assert.equal(r.total, 1040);
  assert.equal(r.before, 600);
  assert.equal(r.after, 40);
  assert.equal(r.whileThere, 400);
  assert.equal(r.daysSoFar, 7);
  assert.equal(r.plannedDays, 7);
  assert.equal(r.perDay, 57.14, "400 over 7 days, not 1,040");
  assert.equal(r.byDay.length, 7, "quiet days still get a bar");
  assert.deepEqual(r.byDay.map((d) => d.total), [100, 0, 250, 0, 0, 0, 50]);
  assert.equal(r.busiestDay.date, "2031-06-05");
  assert.deepEqual(r.byCategory.map((c) => c.label), ["Travel", "Entertainment", "Food", "Shopping"]);
  assert.equal(r.biggest[0].amount, 600);
});

test("money back is filed on the day of its purchase, so it lowers the right part of the trip", () => {
  const hotel = exp("2031-06-04", 300, { category: "Travel" });
  const rows = [hotel, exp("2031-06-20", -120, { category: "Travel", refund_of: hotel.id })];
  const r = tripReport(trip(), rows, "2031-07-01");
  assert.equal(r.total, 180);
  assert.equal(r.whileThere, 180, "a refund arriving after the trip undoes spending from during it");
  assert.equal(r.after, 0);
  assert.equal(r.moneyBack, 120);
  assert.deepEqual(r.biggest.map((b) => b.amount), [300], "money back is never a biggest expense");
});

test("while under way, per day uses the days so far and the budget is shared over the days to go", () => {
  const rows = [exp("2031-06-03", 120), exp("2031-06-04", 80), exp("2031-06-05", 100)];
  const r = tripReport(trip({ budget: 1000 }), rows, "2031-06-05");
  assert.equal(r.status, "underway");
  assert.equal(r.daysSoFar, 3);
  assert.equal(r.perDay, 100);
  assert.equal(r.byDay.length, 3, "no bars for days that have not happened");
  assert.equal(r.daysToGo, 5, "June 5 to 9, today included");
  assert.equal(r.budgetLeft, 700);
  assert.equal(r.leftPerDay, 140);
  assert.equal(r.budgetUsedPct, 30);
  const over = tripReport(trip({ budget: 200 }), rows, "2031-06-05");
  assert.equal(over.budgetLeft, -100);
  const open = tripReport(trip({ end_date: null, budget: 1000 }), rows, "2031-06-05");
  assert.equal(open.plannedDays, null);
  assert.equal(open.daysToGo, null);
  assert.equal(open.leftPerDay, null, "no last day, so nothing to share the budget over");
});

test("a trip not started yet has no per day, and its budget is spread over the planned days", () => {
  const r = tripReport(trip({ budget: 1400 }), [exp("2031-05-01", 700)], "2031-05-20");
  assert.equal(r.status, "upcoming");
  assert.equal(r.perDay, null);
  assert.equal(r.before, 700);
  assert.deepEqual(r.byDay, []);
  assert.equal(r.daysToGo, 7);
  assert.equal(r.leftPerDay, 100);
});

test("amounts paid abroad are totalled per currency, beside what was charged in dollars", () => {
  const rows = [
    exp("2031-06-03", 49.1, { original_amount: 45, original_currency: "EUR" }),
    exp("2031-06-04", 21.8, { original_amount: 20, original_currency: "EUR" }),
    exp("2031-06-05", 12, { original_amount: 10, original_currency: "GBP" }),
    exp("2031-06-05", 5),
  ];
  const r = tripReport(trip(), rows, "2031-07-01");
  assert.deepEqual(r.currencies, [
    { code: "EUR", amount: 65, count: 2, dollars: 70.9 },
    { code: "GBP", amount: 10, count: 1, dollars: 12 },
  ]);
  assert.equal(originalAmountLabel(rows[0]), "45.00 EUR");
  assert.equal(originalAmountLabel(rows[3]), "");
  assert.equal(originalAmountLabel({ original_amount: 125000, original_currency: "KRW" }), "125,000.00 KRW");
});

test("which account paid groups by account, with no account as its own line", () => {
  const rows = [exp("2031-06-03", 70, { account_id: "card" }), exp("2031-06-04", 30, { account_id: null }), exp("2031-06-04", 20, { account_id: "card" })];
  assert.deepEqual(tripReport(trip(), rows, "2031-07-01").byAccount, [{ accountId: "card", value: 90 }, { accountId: null, value: 30 }]);
});

test("the untagged prompt lists purchases during the trip with no trip, never money back or later days", () => {
  const rows = [
    exp("2031-06-04", 20, { trip_id: null }),
    exp("2031-06-04", 15, { trip_id: "other" }),
    exp("2031-06-05", -5, { trip_id: null, refund_of: "x" }),
    exp("2031-06-02", 9, { trip_id: null }),
    exp("2031-06-06", 30, { trip_id: null }),
  ];
  assert.deepEqual(untaggedInTrip(trip(), rows, "2031-06-05").map((r) => r.amount), [20], "June 6 has not happened yet");
  assert.deepEqual(untaggedInTrip(trip(), rows, "2031-07-01").map((r) => r.amount), [20, 30]);
  assert.deepEqual(untaggedInTrip(trip(), rows, "2031-05-01"), []);
});

test("date ranges read the way people write them", () => {
  assert.equal(tripDateRange(trip()), "Jun 3 to Jun 9, 2031");
  assert.equal(tripDateRange(trip({ start_date: "2031-12-28", end_date: "2032-01-04" })), "Dec 28, 2031 to Jan 4, 2032");
  assert.equal(tripDateRange(trip({ end_date: null })), "From Jun 3, 2031");
  assert.equal(tripDateRange(trip({ end_date: "2031-06-03" })), "Jun 3, 2031");
});

// ---- "Ask about your spending" ----------------------------------------------

const allRows = [
  exp("2031-04-01", 600, { category: "Travel" }),
  exp("2031-06-03", 100),
  exp("2031-06-05", 250, { category: "Entertainment", description: "Fado show" }),
  exp("2031-06-09", 50),
  exp("2031-03-10", 999, { trip_id: null, category: "Food" }),
];
const tripRows = allRows.filter((r) => r.trip_id === "t1");
const summaries = (today = "2031-07-01", over = {}) => {
  const t = trip(over);
  return [{ trip: t, report: tripReport(t, tripRows, today), dateRange: tripDateRange(t) }];
};
const ask = (q, opts = {}) => answerQuestion(q, { expenses: allRows, trips: summaries(), today: new Date(2031, 6, 1), ...opts });

test("a trip question is answered from the trip, never as the year in its name", () => {
  const a = ask("How much did I spend on Lisbon 2031?");
  assert.ok(a, "declined");
  assert.match(a.answer, /^You spent \$1,000\.00 on Lisbon 2031 \(Jun 3 to Jun 9, 2031\)\./);
  assert.match(a.answer, /\$57\.14 a day across the 7 days there, plus \$600\.00 booked ahead\./);
  assert.doesNotMatch(a.answer, /1,999|999/, "the year's other spending leaked into the trip");
  assert.match(ask("what did lisbon 2031 cost per day")?.answer || "", /\$57\.14 a day/);
});

test("a category, the biggest expense and the length of a trip are each answered exactly", () => {
  assert.equal(ask("how much did I spend on entertainment in Lisbon 2031")?.answer, "On Lisbon 2031 (Jun 3 to Jun 9, 2031) you spent $250.00 on Entertainment.");
  assert.equal(ask("how much on shopping in Lisbon 2031")?.answer, "Nothing on Lisbon 2031 (Jun 3 to Jun 9, 2031) was Shopping.");
  assert.match(ask("what was the biggest expense in Lisbon 2031")?.answer || "", /\$600\.00 for .* on 2031-04-01/);
  assert.equal(ask("how long was Lisbon 2031")?.answer, "Lisbon 2031 (Jun 3 to Jun 9, 2031) lasted 7 days.");
});

test("a budget is stated, and a trip under way says so far", () => {
  const t = trip({ budget: 1200 });
  const soFar = tripRows.filter((r) => r.occurred_at <= "2031-06-05");
  const trips = [{ trip: t, report: tripReport(t, soFar, "2031-06-05"), dateRange: tripDateRange(t) }];
  const under = answerQuestion("how much have I spent in Lisbon 2031", { expenses: allRows, trips, today: new Date(2031, 5, 5) });
  assert.match(under.answer, /^You spent \$950\.00 on Lisbon 2031/);
  assert.match(under.answer, /\$116\.67 a day across the 3 days so far, plus \$600\.00 booked ahead\./);
  assert.match(under.answer, /Its budget is \$1,200\.00, so \$250\.00 is left\./);
});

test("trip questions it cannot answer exactly are declined, not answered as something else", () => {
  assert.equal(ask("how much did I earn in Lisbon 2031"), null, "money in is not part of a trip");
  assert.equal(ask("how much did I spend in Lisbon 2031 last week"), null, "a period on top of the trip is a narrower question");
  assert.equal(ask("tell me about Lisbon 2031"), null);
  const report = summaries()[0];
  assert.equal(answerQuestion("how much did I spend on Lisbon 2031", { expenses: allRows, trips: [{ ...report, report: null }] }), null, "no report loaded: no answer");
});

test("two trips named is declined; a name inside a longer one gives way to the longer", () => {
  const japan = { id: "j1", name: "Japan" };
  const japan27 = { id: "j2", name: "Japan 2027" };
  const lisbon = { id: "t1", name: "Lisbon 2031" };
  assert.deepEqual(resolveTrips("what did Japan 2027 cost", [japan, japan27]).map((t) => t.id), ["j2"]);
  assert.deepEqual(resolveTrips("what did Japan cost", [japan, japan27]).map((t) => t.id), ["j1"]);
  assert.equal(resolveTrips("Japan 2027 or Lisbon 2031", [japan27, lisbon]).length, 2);
  assert.equal(resolveTrips("japanese food", [japan]).length, 0, "whole words only");
  const two = [japan27, lisbon].map((t) => ({ trip: { ...trip(), ...t }, report: tripReport(trip(), [], "2031-07-01"), dateRange: "" }));
  assert.equal(answerQuestion("how much did Japan 2027 and Lisbon 2031 cost", { trips: two }), null);
  assert.ok(isAboutOwnMoney("Lisbon 2031?", { trips: [lisbon] }), "a trip's own name is about the person's own money");
});

// ---- export -----------------------------------------------------------------

test("the trip export carries the same figures as the report, every expense, and the amount as paid", () => {
  const t = trip({ budget: 1500 });
  const rows = [...tripRows, exp("2031-06-04", 21.8, { original_amount: 20, original_currency: "EUR" })];
  const report = tripReport(t, rows, "2031-07-01");
  const sections = tripSections({ trip: t, report, rows, dateRange: tripDateRange(t) }, (id) => (id === "a1" ? "Visa" : ""));
  const summary = Object.fromEntries(sections[0].rows);
  assert.equal(summary["Spent in all"], "1021.80");
  assert.equal(summary["Booked ahead, before the first day"], "600.00");
  assert.equal(summary["Per day while there"], report.perDay.toFixed(2));
  assert.equal(summary["Left of the budget"], "478.20");
  const every = sections.find((s) => s.title === "Every expense");
  assert.equal(every.rows.length, rows.length);
  assert.equal(every.rows[0][0], "2031-04-01", "oldest first");
  assert.deepEqual(every.rows.find((r) => r[6] === "EUR").slice(3), ["Visa", "21.80", "20.00", "EUR"]);
  assert.deepEqual(sections.find((s) => s.title === "By account").rows, [["Visa", "1021.80"]]);
});

// ---- the database, and the app's writes --------------------------------------

test("96's apply_money is 91's with trips added to inserts and deletes, and nothing else", () => {
  const fn = (sql) => sql.slice(sql.indexOf("create or replace function public.apply_money"));
  const before = fn(read("supabase/91_open_account_in_one_transaction.sql"))
    .replace("'assets', 'liabilities', 'accounts') then", "'assets', 'liabilities', 'accounts', 'trips') then")
    .replace("('expenses', 'account_activity', 'holding_sales') then", "('expenses', 'account_activity', 'holding_sales', 'trips') then");
  assert.equal(fn(read("supabase/96_trips.sql")).trim(), before.trim());
});

test("96 gives trips the protections every user table has", () => {
  const sql = read("supabase/96_trips.sql");
  assert.match(sql, /alter table public\.trips enable row level security;/);
  assert.match(sql, /for all using \(auth\.uid\(\) = user_id\) with check \(auth\.uid\(\) = user_id\)/);
  assert.match(sql, /grant select, insert, update, delete on public\.trips to authenticated;/);
  assert.match(sql, /grant select, insert, update, delete on public\.trips to service_role;/);
  assert.match(sql, /revoke all on public\.trips from anon;/);
  assert.match(sql, /create trigger record_history after update or delete on public\.trips/);
  assert.match(sql, /enforce_row_cap\('200'\)/);
  assert.match(sql, /trip_id uuid references public\.trips\(id\) on delete set null/);
  assert.match(sql, /create unique index trips_user_name_unique on public\.trips \(user_id, lower\(btrim\(name\)\)\)/);
  assert.match(sql, /expenses_original_both_or_neither/);
  assert.match(sql, /trips_budget_positive check \(budget is null or budget > 0\)/);
  assert.ok(APP.includes('"trips", "record_history",'), "Download a copy of my data leaves trips out");
});

test("money back carries its purchase's trip, and a restore drops a trip that is gone", () => {
  const refund = slice(APP, "  const refundRow = {", "  };");
  assert.match(refund, /trip_id: original\.trip_id \?\? null/);
  const live = slice(APP, "const withLiveTrip = (row) =>", ";\n") + ";";
  const { withLiveTrip } = evaluate(live, { tripById: (id) => (id === "kept" ? { id } : null) }, ["withLiveTrip"]);
  assert.equal(withLiveTrip({ id: "e", trip_id: "kept" }).trip_id, "kept");
  assert.equal(withLiveTrip({ id: "e", trip_id: "gone" }).trip_id, null);
  assert.equal(withLiveTrip({ id: "e", trip_id: null }).trip_id, null);
  assert.match(APP, /rows: rows\.map\(withLiveTrip\)/);
  assert.match(APP, /row: withLiveTrip\(row\)/);
});

test("a question naming a trip is settled before the model or the period paths can see it", () => {
  const handler = slice(APP, '$("qaAskBtn").onclick = async () => {', "// Tier 2");
  const trip = handler.indexOf("resolveTrips(question, trips)");
  assert.ok(trip > 0, "the Q&A does not look for trips");
  assert.ok(trip < handler.indexOf("qaRowsFor(question"), "trip questions reach the period paths first");
});
