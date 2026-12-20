// Trips: an optional second label on an expense ("New York 2026"), and the
// report built from the expenses carrying it. Pure functions only; app.js
// owns the DOM and the database, the same split as every other module here.
//
// All dates are the stored YYYY-MM-DD strings. Day counts are taken on the
// calendar date alone (Date.UTC on the parts), so a daylight-saving change
// inside a trip cannot make a day 23 or 25 hours long and shift a count.

const dayNumber = (iso) => {
  const [y, m, d] = String(iso).split("-").map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
};
const isoOfDay = (n) => new Date(n * 86400000).toISOString().slice(0, 10);
const r2 = (n) => Math.round(n * 100) / 100;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** Calendar days from `from` to `to`, both counted. 0 if `to` is earlier. */
export function daysInclusive(from, to) {
  if (!from || !to) return 0;
  return Math.max(0, dayNumber(to) - dayNumber(from) + 1);
}

/** Every date from `from` to `to`, both included. */
export function datesBetween(from, to) {
  const out = [];
  for (let n = dayNumber(from), last = dayNumber(to); n <= last; n++) out.push(isoOfDay(n));
  return out;
}

/**
 * Where a trip stands on `today`: not started yet, under way, or over. A trip
 * with no end date is under way from its start until an end is set, which is
 * what "still travelling" means.
 */
export function tripStatus(trip, today) {
  if (today < trip.start_date) return "upcoming";
  if (trip.end_date && today > trip.end_date) return "finished";
  return "underway";
}

/** The trips whose dates include `date`. An open-ended trip covers every day from its start. */
export function tripsCovering(trips, date) {
  if (!date) return [];
  return trips.filter((t) => t.start_date <= date && (!t.end_date || date <= t.end_date));
}

/**
 * The trip the Trip field should start on for an expense dated `date`, or
 * null. Only when exactly ONE trip covers that day, and that trip has a last
 * day. With two overlapping trips there is no right guess, and a wrong one
 * tags spending to the wrong trip. An open-ended trip is never guessed:
 * forgetting to give it a last day after getting home would otherwise put
 * every later purchase on it, for months.
 */
export function suggestedTrip(trips, date) {
  const covering = tripsCovering(trips, date);
  return covering.length === 1 && covering[0].end_date ? covering[0] : null;
}

/** The earliest and latest dates a trip may have, also enforced by the database (97). */
export const TRIP_DATE_MIN = "2000-01-01";
export const TRIP_DATE_MAX = "2100-12-31";

/** Newest first: by start date, then by name so the order never shuffles. */
export function sortTrips(trips) {
  return [...trips].sort((a, b) => (b.start_date || "").localeCompare(a.start_date || "") || String(a.name).localeCompare(String(b.name)));
}

/** Trimmed, case-folded: the same key the database's unique index uses. */
export const tripNameKey = (name) => String(name || "").trim().toLowerCase();

/**
 * Everything the trip report shows, worked out from the trip and the expenses
 * tagged to it. `rows` must be ALL of the trip's expenses, not only the ones
 * loaded for the last twelve months, or an older trip would read short.
 *
 * Money spent before the start (flights and hotels booked ahead) or after the
 * end counts in the total and is reported on its own line, but is left out of
 * "spent per day", so one $600 flight does not make every day look $100
 * dearer.
 *
 * Money back is filed on the day of the purchase it came back on, when that
 * purchase is part of the trip. A hotel refund that arrives a week after the
 * trip undoes spending from while there, so it lowers "while there", not
 * "after the trip".
 */
export function tripReport(trip, rows, today, { days = true } = {}) {
  const status = tripStatus(trip, today);
  const start = trip.start_date;
  const end = trip.end_date || null;
  const byId = new Map(rows.map((r) => [r.id, r]));
  const dateOf = (r) => (r.refund_of && byId.has(r.refund_of) ? byId.get(r.refund_of).occurred_at : r.occurred_at) || "";

  // Days the trip lasts, and the days that have happened. Upcoming: nothing
  // has happened yet. Under way: up to and including today. Over: all of it.
  const plannedDays = end ? daysInclusive(start, end) : null;
  const lastDaySoFar = status === "upcoming" ? null : status === "finished" ? end : (end && end < today ? end : today);
  const daysSoFar = lastDaySoFar ? daysInclusive(start, lastDaySoFar) : 0;

  let total = 0, before = 0, after = 0, whileThere = 0, moneyBack = 0;
  const dayTotals = new Map();
  const cats = new Map();
  const accts = new Map();
  const currencies = new Map();
  for (const r of rows) {
    const amt = num(r.amount);
    total += amt;
    if (amt < 0) moneyBack += -amt;
    const d = dateOf(r);
    if (d < start) before += amt;
    else if (end && d > end) after += amt;
    else {
      whileThere += amt;
      dayTotals.set(d, (dayTotals.get(d) || 0) + amt);
    }
    const cat = r.category || "Uncategorized";
    cats.set(cat, (cats.get(cat) || 0) + amt);
    const acct = r.account_id || "";
    accts.set(acct, (accts.get(acct) || 0) + amt);
    if (r.original_currency && r.original_amount != null) {
      const c = currencies.get(r.original_currency) || { code: r.original_currency, amount: 0, count: 0, dollars: 0 };
      c.amount += num(r.original_amount);
      c.count += 1;
      c.dollars += amt;
      currencies.set(r.original_currency, c);
    }
  }

  // One bar per day of the trip that has happened, quiet days included, so a
  // day with nothing spent shows as nothing rather than being skipped. Built
  // only when asked for (the open sheet and its export): the Trips card and
  // the line on Log need totals alone, and are redrawn on every save.
  const byDay = days && lastDaySoFar
    ? datesBetween(start, lastDaySoFar).map((date) => ({ date, total: r2(dayTotals.get(date) || 0) }))
    : [];
  // From the days that had spending, so it does not need byDay, and over the
  // same days the chart covers. Earliest wins a tie.
  let busiestDay = null;
  const sofar = [...dayTotals.entries()].filter(([date]) => lastDaySoFar && date <= lastDaySoFar);
  for (const [date, t] of sofar.sort(([a], [b]) => a.localeCompare(b))) {
    const total = r2(t);
    if (total > (busiestDay ? busiestDay.total : 0)) busiestDay = { date, total };
  }
  const breakdown = (m) => [...m.entries()]
    .map(([label, value]) => ({ label, value: r2(value) }))
    .filter((x) => x.value !== 0)
    .sort((a, b) => b.value - a.value || String(a.label).localeCompare(String(b.label)));

  const budget = trip.budget != null && num(trip.budget) > 0 ? num(trip.budget) : null;
  const budgetLeft = budget == null ? null : r2(budget - total);
  // Left per remaining day only while under way with a known end: today
  // counts as a day still to come, since today's spending is not all in yet.
  const daysToGo = status === "underway" && end ? daysInclusive(today, end) : status === "upcoming" ? plannedDays : null;
  const leftPerDay = budget != null && daysToGo ? r2(budgetLeft / daysToGo) : null;

  return {
    status,
    plannedDays,
    daysSoFar,
    daysToGo,
    total: r2(total),
    whileThere: r2(whileThere),
    before: r2(before),
    after: r2(after),
    moneyBack: r2(moneyBack),
    perDay: daysSoFar ? r2(whileThere / daysSoFar) : null,
    budget,
    budgetLeft,
    budgetUsedPct: budget ? Math.round((total / budget) * 100) : null,
    leftPerDay,
    byDay,
    busiestDay,
    byCategory: breakdown(cats),
    byAccount: breakdown(accts).map((x) => ({ accountId: x.label || null, value: x.value })),
    biggest: rows.filter((r) => num(r.amount) > 0)
      .sort((a, b) => num(b.amount) - num(a.amount) || String(a.occurred_at).localeCompare(String(b.occurred_at)))
      .slice(0, 5),
    currencies: [...currencies.values()]
      .map((c) => ({ ...c, amount: r2(c.amount), dollars: r2(c.dollars) }))
      .sort((a, b) => b.dollars - a.dollars || a.code.localeCompare(b.code)),
    count: rows.length,
  };
}

/**
 * Expenses dated within the trip that carry no trip, for the "these might
 * belong" prompt. Purchases only: money back follows its purchase, and a
 * refund on its own is not something anyone forgot to tag. Days after today
 * cannot hold an expense, so an open-ended or future-ending trip stops there.
 */
export function untaggedInTrip(trip, expenses, today) {
  const last = trip.end_date && trip.end_date < today ? trip.end_date : today;
  if (last < trip.start_date) return [];
  return expenses.filter((e) => !e.trip_id && !e.refund_of && num(e.amount) > 0
    && e.occurred_at >= trip.start_date && e.occurred_at <= last);
}

/** "Jun 3 to Jun 9, 2026", "Dec 28, 2026 to Jan 4, 2027", "From Jun 3, 2026". */
export function tripDateRange(trip) {
  const fmt = (iso, withYear) => {
    const [y, m, d] = iso.split("-").map(Number);
    const s = new Date(Date.UTC(y, m - 1, d)).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
    return withYear ? `${s}, ${y}` : s;
  };
  if (!trip.end_date) return `From ${fmt(trip.start_date, true)}`;
  if (trip.end_date === trip.start_date) return fmt(trip.start_date, true);
  const sameYear = trip.start_date.slice(0, 4) === trip.end_date.slice(0, 4);
  return `${fmt(trip.start_date, !sameYear)} to ${fmt(trip.end_date, true)}`;
}

/** "45.00 EUR": the amount as paid, for the line under an expense. */
export function originalAmountLabel(row) {
  if (!row || row.original_amount == null || !row.original_currency) return "";
  const n = Number(row.original_amount);
  if (!Number.isFinite(n)) return "";
  return `${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${row.original_currency}`;
}

// A short list for the currency box's suggestions. Any three-letter code is
// accepted; these are only the ones most people will reach for.
export const COMMON_CURRENCIES = [
  "EUR", "GBP", "CAD", "MXN", "JPY", "CNY", "KRW", "INR", "AUD", "NZD", "CHF", "SEK",
  "NOK", "DKK", "PLN", "CZK", "HUF", "TRY", "THB", "VND", "PHP", "IDR", "SGD", "HKD",
  "TWD", "BRL", "ARS", "CLP", "COP", "PEN", "ZAR", "EGP", "MAD", "AED", "ILS", "ISK",
];
