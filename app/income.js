// ============================================================================
// Recurring income date-stepping. Pure, unit-testable - same style as
// subscriptions.js/payoff.js. Deliberately its own small clamped-month-add
// implementation rather than importing payoff.js's addMonthsISO or
// subscriptions.js's advanceRenewal - those two already coexist as
// separate near-duplicates for the same reason (each module stays
// self-contained rather than cross-importing across unrelated domains),
// and income cadences (weekly/biweekly's fixed day-count shape,
// semimonthly's two-fixed-calendar-day shape) don't map cleanly onto
// either existing function's parameters anyway.
// ============================================================================

/** Last real day of the given year/1-indexed-month, for clamping. */
function lastDayOfMonth(year, month) {
  return new Date(year, month, 0).getDate();
}

/**
 * Steps `isoDate` forward one income cadence.
 *  - weekly/biweekly: a plain fixed day-count addition (+7/+14) - no
 *    month-length ambiguity, unlike every other cadence here.
 *  - monthly/annual: clamps the day-of-month to the target month's real
 *    length, the same overflow-safe logic payoff.js's addMonthsISO/
 *    subscriptions.js's advanceRenewal both already use (Jan 31 + 1 month
 *    lands on Feb 28, not Mar 3).
 *  - semimonthly: genuinely different in kind, not just degree - real
 *    semimonthly pay is two FIXED calendar days per month (e.g. the 1st
 *    and 15th), not a ~15-day interval, which would slowly drift off the
 *    real payday over calendar months of different lengths. Steps to
 *    whichever of the two anchors comes next after isoDate, wrapping to
 *    next month's earlier anchor once isoDate is at or past both of this
 *    month's (clamped) anchors. Returns isoDate unchanged if either
 *    anchor is missing - not fully configured yet.
 *  - one_time: never advances (no defined next occurrence) - returned
 *    unchanged, same as advanceRenewal's 'other' handling.
 */
export function advanceIncomeDate(isoDate, cadence, semimonthlyDay1 = null, semimonthlyDay2 = null) {
  if (!isoDate) return isoDate;
  const [y, m, day] = isoDate.split("-").map(Number);

  if (cadence === "weekly" || cadence === "biweekly") {
    const days = cadence === "weekly" ? 7 : 14;
    const d = new Date(y, m - 1, day);
    d.setDate(d.getDate() + days);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  if (cadence === "semimonthly") {
    if (!semimonthlyDay1 || !semimonthlyDay2) return isoDate;
    const anchors = [semimonthlyDay1, semimonthlyDay2].sort((a, b) => a - b);
    for (const anchor of anchors) {
      const clamped = Math.min(anchor, lastDayOfMonth(y, m));
      if (clamped > day) return `${y}-${String(m).padStart(2, "0")}-${String(clamped).padStart(2, "0")}`;
    }
    // Past both of this month's anchors - wrap to next month's earlier one.
    let targetMonth = m + 1;
    const targetYear = y + Math.floor((targetMonth - 1) / 12);
    targetMonth = ((targetMonth - 1) % 12) + 1;
    const clamped = Math.min(anchors[0], lastDayOfMonth(targetYear, targetMonth));
    return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(clamped).padStart(2, "0")}`;
  }

  const monthsToAdd = { monthly: 1, annual: 12 }[cadence];
  if (!monthsToAdd) return isoDate; // one_time - never advances
  let targetMonth = m + monthsToAdd;
  const targetYear = y + Math.floor((targetMonth - 1) / 12);
  targetMonth = ((targetMonth - 1) % 12) + 1;
  const clampedDay = Math.min(day, lastDayOfMonth(targetYear, targetMonth));
  return `${targetYear}-${String(targetMonth).padStart(2, "0")}-${String(clampedDay).padStart(2, "0")}`;
}

// What regular pay comes to in a year at its usual amount, for questions like
// "what is my salary". The Income tile on Log is not this: it shows what really
// came in this month.
const CADENCE_PER_YEAR = { weekly: 52, biweekly: 26, semimonthly: 24, monthly: 12 };
export const yearlyPay = ({ amount, cadence }) => Math.round(Number(amount) * (CADENCE_PER_YEAR[cadence] || 0) * 100) / 100;

// Whether any income is on record at all, for the under-21 card rule
// (accountEligibilityWarning, app.js). The real test is "current or reasonably
// expected income", which includes tips, seasonal work and self-employment and
// has no minimum amount, so one deposit is enough.
export const hasAnyIncome = (activity = []) => activity.some((a) => a && Number.isFinite(Number(a.amount)) && Number(a.amount) > 0);

// ---- Pay that keeps arriving ------------------------------------------------
// The same name into the same account on a steady rhythm, three times or more.
// Nobody sets this up: it is what the forecast expects and what the Q&A calls
// income. The amounts may differ, because pay does, so the middle one of the
// last few stands for all of them and a single bonus does not. Interest and
// dividends are not pay, and "Money received" is only what the form writes when
// no name was given.
const payName = (s) => String(s || "").toLowerCase().replace(/[^a-z]+/g, " ").trim();
const dayCount = (iso) => Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86400000;

function payCadence(dates) {
  const gaps = dates.slice(1).map((d, i) => dayCount(d) - dayCount(dates[i]));
  const every = (low, high) => gaps.every((g) => g >= low && g <= high);
  if (every(5, 9)) return { cadence: "weekly", days: 7 };
  if (every(26, 35)) return { cadence: "monthly", days: 31 };
  if (!every(11, 19)) return null;
  // Every two weeks lands on one weekday, give or take a holiday. Twice a month
  // lands on two days of the month instead.
  const weekdays = dates.map((d) => (dayCount(d) + 4) % 7);
  const usual = Math.max(...weekdays.map((w) => weekdays.filter((x) => x === w).length));
  if (usual >= dates.length - 1) return { cadence: "biweekly", days: 14 };
  const dayOf = (iso) => { const [y, m, d] = iso.split("-").map(Number); return d === lastDayOfMonth(y, m) ? 31 : d; };
  return { cadence: "semimonthly", days: 16, pay: dates.slice(-2).map(dayOf).sort((a, b) => a - b) };
}

export function detectRegularIncome(activity, today) {
  const groups = new Map();
  for (const a of activity) {
    const name = payName(a.description);
    if (a.kind !== "income" || a.asset_id || !a.occurred_at || !(Number(a.amount) > 0) || !name || name === "money received" || name.startsWith("interest ")) continue;
    const key = `${name}|${a.account_id || ""}`;
    groups.set(key, [...(groups.get(key) || []), a]);
  }
  const found = [];
  for (const [id, rows] of groups) {
    const recent = [...rows].sort((a, b) => (a.occurred_at < b.occurred_at ? -1 : a.occurred_at > b.occurred_at ? 1 : 0)).slice(-6);
    if (recent.length < 3) continue;
    const last = recent[recent.length - 1];
    const rhythm = payCadence(recent.map((r) => r.occurred_at));
    if (!rhythm || dayCount(today) - dayCount(last.occurred_at) > rhythm.days * 1.5) continue;
    const [day1 = null, day2 = null] = rhythm.pay || [];
    let next = last.occurred_at;
    while (next <= today) {
      const after = advanceIncomeDate(next, rhythm.cadence, day1, day2);
      if (after === next) break;
      next = after;
    }
    // Without the reference number a bank puts on the end of each one.
    const source = last.description.replace(/(\s+[#\d][\d#-]*)+$/, "").trim() || last.description;
    const amounts = recent.map((r) => Number(r.amount)).sort((a, b) => a - b);
    found.push({ id, source, amount: amounts[Math.floor((amounts.length - 1) / 2)], cadence: rhythm.cadence, semimonthly_day_1: day1, semimonthly_day_2: day2, next_expected: next, account_id: last.account_id || null, is_active: true, last: last.occurred_at });
  }
  return found.sort((a, b) => (a.last < b.last ? 1 : -1));
}
