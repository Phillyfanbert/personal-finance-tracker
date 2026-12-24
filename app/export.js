// ============================================================================
// CSV export for a month's report (the project notes, Reports & Net Worth #3).
// Pure, unit-testable - same style as networth.js/budgets.js. PDF export
// (window.print() against an isolated print view, not a library) lives in
// app.js instead, since it's inherently DOM/window work, not pure logic.
// ============================================================================

// RFC 4180: a field containing a comma, quote, or newline must be quoted,
// with any internal quotes doubled.
//
// And a text field that starts like a formula (= + - @, or a tab or carriage
// return) gets a leading apostrophe, so a spreadsheet shows it as text rather
// than running it. A description can come from an imported bank file, so
// "=HYPERLINK(...)" is not something only the user would type. A real number
// such as "-30.00" is left alone, and csvImport.js drops the apostrophe again,
// so this app still reads its own exports back unchanged.
const FORMULA_START = /^[=+\-@\t\r]/;
const PLAIN_NUMBER = /^[+-]?\d[\d,]*(\.\d+)?%?$/;
export function csvEscape(value) {
  let s = String(value ?? "");
  if (FORMULA_START.test(s) && !PLAIN_NUMBER.test(s)) s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * @param {object[]} rows expense rows (occurred_at, description/merchant,
 *   category, payment_type, account_id, amount)
 * @param {(id:string)=>string} [accountName] resolves account_id to a
 *   display name - passed in rather than imported, same reasoning sumBy()
 *   (charts.js) already takes one, so this stays decoupled from app.js's
 *   `accounts` global.
 */
export function buildExpensesCsv(rows, accountName = () => "") {
  const header = ["Date", "Description", "Category", "Payment Type", "Account", "Amount"];
  const lines = [header.map(csvEscape).join(",")];
  for (const r of rows) {
    lines.push([
      r.occurred_at,
      r.description || r.merchant || "",
      r.category || "",
      r.payment_type || "",
      accountName(r.account_id) || "",
      Number(r.amount).toFixed(2),
    ].map(csvEscape).join(","));
  }
  return lines.join("\r\n");
}

// ---------------------------------------------------------------------------
// Per-page exports. One CSV per page, built from data the page has already
// computed, so a figure in a file can never disagree with the same figure on
// screen. Still pure: callers pass the numbers in.
//
// Multi-table pages are written as SECTIONS - a titled block, its own header
// row, then its rows, separated by a blank line. Spreadsheets open that fine,
// and the alternative (a file per table) means four downloads for one page.
// ---------------------------------------------------------------------------

const money = (n) => (n == null || !Number.isFinite(Number(n)) ? "" : Number(n).toFixed(2));

/** @param {{title:string, header:string[], rows:Array<Array<any>>}[]} sections */
export function buildSectionedCsv(sections) {
  const out = [];
  for (const s of sections) {
    if (!s || !s.rows) continue;
    if (out.length) out.push("");
    out.push(csvEscape(s.title));
    if (s.header) out.push(s.header.map(csvEscape).join(","));
    if (!s.rows.length) out.push(csvEscape("(nothing recorded)"));
    else for (const r of s.rows) out.push(r.map(csvEscape).join(","));
  }
  return out.join("\r\n");
}

/** Log: what you spent, what charges you on a schedule, and what you hold. */
export function logSections({ expenses = [], activity = [], subscriptions = [], accounts = [], assets = [], debts = [], income = [], netWorth = null, banks = [] }, accountName = () => "") {
  const kind = { asset_adjust: "Balance change", liability_payment: "Payment", transfer: "Transfer", contribution: "Contribution", owed_adjust: "Amount owed changed", holding_sale: "Investment sold" };
  return ([
    { title: "Spending", header: ["Date", "Description", "Category", "Payment Type", "Account", "Amount"],
      rows: expenses.map((r) => [r.occurred_at, r.description || r.merchant || "", r.category || "", r.payment_type || "", accountName(r.account_id) || "", money(r.amount)]) },
    { title: "Money in", header: ["Date", "From", "Account", "Amount"],
      rows: activity.filter((r) => r.kind === "income").map((r) => [r.occurred_at, r.description || "", accountName(r.account_id) || "", money(r.amount)]) },
    { title: "Other money movements", header: ["Date", "What happened", "Type", "Account", "Amount"],
      rows: activity.filter((r) => r.kind !== "income").map((r) => [r.occurred_at, r.description || "", kind[r.kind] || r.kind || "", accountName(r.account_id) || "", money(r.amount)]) },
    { title: "Subscriptions and bills", header: ["Name", "Category", "Amount", "Billing cycle", "Next renewal", "Account", "Active"],
      rows: subscriptions.map((s) => [s.name || "", s.category || "", money(s.amount), s.billing_cycle || "", s.next_renewal || "", accountName(s.account_id) || "", s.is_active ? "yes" : "no"]) },
    { title: "Income sources", header: ["Source", "Amount", "How often", "Next expected", "Account", "Active"],
      rows: income.map((i) => [i.source || "", money(i.amount), i.cadence || "", i.next_expected || "", accountName(i.account_id) || "", i.is_active ? "yes" : "no"]) },
    // Passed in rather than summed from the two sections below it: those
    // hold the DISPLAYED assets and debts, and net worth is taken over the
    // depreciation-adjusted, archived-excluded sets renderNetWorth() uses.
    // Recomputing here would be a second definition of the figure, free to
    // disagree with the card.
    { title: "Net worth", header: ["Measure", "Value"],
      rows: netWorth ? [
        ["What you have", money(netWorth.assetsTotal)],
        ["What you owe", money(netWorth.liabilitiesTotal)],
        ["Net worth", money(netWorth.netWorth)],
      ] : [] },
    ...(banks.length ? [{ title: "Connected accounts", header: ["Bank", "Account at the bank", "Goes into", "Balance at the bank"],
      rows: banks.map((b) => [b.bank || "", b.name || "", b.keeps || accountName(b.account_id) || "", b.balance == null ? "" : money(b.balance)]) }] : []),
    { title: "Accounts", header: ["Bank", "Account", "Type"],
      rows: accounts.map((a) => [a.bank_name || "", a.name || "", a.type || ""]) },
    { title: "Things you have", header: ["Name", "Type", "Value"],
      rows: assets.map((a) => [a.name || "", a.type || "", money(a.value)]) },
    { title: "Things you owe", header: ["Name", "Type", "Balance", "Interest rate", "Minimum payment"],
      rows: debts.map((d) => [d.name || "", d.type || "", money(d.balance), d.interest_rate ?? "", money(d.minimum_payment)]) },
  ]);
}

// Anything outside the three reads as "not tagged" for the same reason
// budgetSplit() counts it into no bucket: both are printed in one file, and a
// row labelled with a value the split beneath it ignores would contradict it.
const CLASS_LABELS = { need: "need", want: "want", savings: "savings" };

/** Plan: what is safe to spend, the limits you set, what you are saving up for, the projected balance. */
export function planSections({ safeToSpend = null, budgets = [], split = null, funds = [], forecast = [], forecastAccount = "" }) {
  return ([
    // First, matching the page: Safe to spend is the Plan page's headline card
    // and the export silently omitted it, so a saved file covered less than
    // the page it claims to save. Its parts are listed rather than just the
    // total, because the subscription commitment it nets off appears nowhere
    // else here - without them the figure could not be checked against the
    // rest of the file, only taken on trust.
    { title: "Safe to spend", header: ["Measure", "Value"],
      rows: safeToSpend ? [
        ["Left across budgeted categories", money(safeToSpend.budgetedRoom)],
        ["Of that, overspent", money(safeToSpend.overspent)],
        ["Bills due before the month ends", money(safeToSpend.upcoming)],
        ["Being set aside this month", money(safeToSpend.funds)],
        ["Safe to spend", money(safeToSpend.available)],
      ] : [] },
    { title: "Budgets (this month)", header: ["Category", "Limit", "Spent", "Percent used", "Status", "Need, want or saving"],
      rows: budgets.map((b) => [b.category, money(b.limit), money(b.spent), `${b.pct}%`, b.over ? "over" : b.warn ? "close to the limit" : "ok", CLASS_LABELS[b.classification] || "not tagged"]) },
    // The card's own budgetSplit() result is passed in rather than re-derived
    // from the rows above: the shares are largest-remainder rounded to sum to
    // exactly 100, so recomputing them here would be a second definition free
    // to disagree with the card. Untagged is a row, not an omission - a share
    // taken over part of a budget means nothing without knowing how much part.
    // Spent is blank rather than 0.00 for savings when a sinking fund is in
    // play: a contribution is not dated, so there is no this-month figure, and
    // a 0 would read as "set nothing aside" for someone who did.
    { title: "Needs, wants and savings", header: ["Bucket", "Budgeted", "Share of tagged budget", "Spent", "Percent of budget used"],
      rows: split ? [
        ["Needs", money(split.need.planned), `${split.need.pct}%`, money(split.need.spent), `${split.need.usedPct}%`],
        ["Wants", money(split.want.planned), `${split.want.pct}%`, money(split.want.spent), `${split.want.usedPct}%`],
        ["Savings", money(split.savings.planned), `${split.savings.pct}%`,
          split.savings.undated ? "" : money(split.savings.spent),
          split.savings.undated ? "" : `${split.savings.usedPct}%`],
        ["Of savings, set aside in Saving up for something", money(split.sinkingFundMonthly), "", "", ""],
        ["Tagged total", money(split.taggedTotal), "100%", money(split.taggedSpent), ""],
        [`Not tagged (${split.untaggedCount} ${split.untaggedCount === 1 ? "category" : "categories"})`, money(split.untaggedTotal), "", money(split.untaggedSpent), ""],
      ] : [] },
    // "Needed each month" is blank rather than 0 for an undated fund: there is
    // no deadline to divide by, and a 0 would read as "nothing more to save".
    { title: "Saving up for something", header: ["Goal", "Target", "Set aside", "Still needed", "Needed by", "Needed each month"],
      rows: funds.map((f) => [f.name, money(f.target), money(f.saved), money(f.remaining), f.targetDate || "", f.monthlyNeeded != null ? money(f.monthlyNeeded) : ""]) },
    { title: `Cash flow forecast${forecastAccount ? ", " + forecastAccount : ""}`, header: ["Date", "Projected balance"],
      rows: forecast.map((p) => [p.date, money(p.balance)]) },
  ]);
}

/** Investments: holdings, limits and targets, never a recommendation. */
export function investmentsSections({ totals = null, holdings = [], snapshots = [], realized = [], limits = [], targets = [], dayRecaps = [] }) {
  return ([
    { title: "Totals", header: ["Measure", "Value"],
      rows: totals ? [["Total value", money(totals.totalValue)], ["Total cost basis", money(totals.totalCostBasis)],
                      ["Gain or loss", money(totals.totalGainLoss)],
                      ["Gain or loss percent", totals.totalGainLossPct != null ? `${totals.totalGainLossPct}%` : ""]] : [] },
    { title: "Holdings", header: ["Account", "Symbol", "Shares", "Cost basis", "Latest price", "Current value", "Gain or loss"],
      rows: holdings.map((h) => [h.accountName ?? h.asset?.name ?? "", h.symbol || "", h.quantity ?? "", money(h.costBasis), money(h.latestPrice), money(h.currentValue), money(h.gainLoss)]) },
    // The one thing on this page a reader cannot reconstruct from the rest
    // of the file: a snapshot is only written on a day the app was opened,
    // so the series is not derivable from today's holdings. Cost basis
    // rides along because it is stored on the same row and is what makes
    // each day's gain checkable.
    { title: "How it's going, value by day", header: ["Date", "Total value", "Total cost basis"],
      rows: snapshots.map((s) => [s.snapshot_date || "", money(s.total_value), money(s.total_cost_basis)]) },
    // The end-of-day notes (portfolio_recaps). Like the snapshots above,
    // these exist only for days the app was opened after the close, so they
    // cannot be reconstructed from anything else in the file. The written
    // paragraph rides along with the figures it was written from, so a
    // reader can check one against the other.
    { title: "Today's note, by day", header: ["Date", "Total value", "Change on the day", "Change percent", "Written note"],
      rows: dayRecaps.map((r) => {
        const t = r.figures?.totals || {};
        return [
          r.trade_date || "", money(t.value), money(t.dayChange),
          t.dayChangePct != null ? `${t.dayChangePct}%` : "",
          r.summary || "",
        ];
      }) },
    { title: "What you made on sales", header: ["Date", "Symbol", "Shares sold", "Proceeds", "Realized gain"],
      rows: realized.map((r) => [r.sold_on || r.sold_at || "", r.symbol || "", r.quantity ?? "", money(r.proceeds), money(r.realized_gain)]) },
    { title: "How much more you can put in this year", header: ["Group", "Contributed", "Limit", "Left", "Status"],
      rows: limits.map((l) => [l.label || "", money(l.contributed), money(l.limit), money(l.remaining), l.overLimit ? "over the limit" : ""]) },
    { title: "Your target mix", header: ["Type", "Current percent", "Target percent", "Dollars from target"],
      rows: targets.map((t) => [t.bucket || "", t.currentPct != null ? `${t.currentPct}%` : "", t.targetPercent != null ? `${t.targetPercent}%` : "", money(t.gapDollars)]) },
  ]);
}

/** Reports: the analysis of a month, not the raw rows (those are on Log). */
export function reportsSections({ monthLabel = "", totals = [], byCategory = [], byAccount = [], byPaymentType = [], budgetVsActual = [], incomeVsExpense = [] }) {
  const pct = (v) => (v == null ? "" : `${Math.round(v * 1000) / 10}%`);
  return ([
    { title: `Summary, ${monthLabel}`, header: ["Measure", "Value"], rows: totals },
    { title: "Where your money went, by category", header: ["Category", "Amount"], rows: byCategory.map((d) => [d.label, money(d.value)]) },
    { title: "Where your money went, by account", header: ["Account", "Amount"], rows: byAccount.map((d) => [d.label, money(d.value)]) },
    { title: "Where your money went, by how you paid", header: ["Payment type", "Amount"], rows: byPaymentType.map((d) => [d.label, money(d.value)]) },
    // The limits are the ones RECORDED for that month, not today's, which is
    // the whole reason budget_periods exists - a file saying August was within
    // budget because the limit was raised in September would be worse than no
    // file. Empty for a year, for a month with no record, and for a user who
    // has never budgeted; the card is absent in exactly those cases too.
    { title: "Against your budget", header: ["Category", "Budgeted", "Spent", "Percent used", "Status", "Need, want or saving"],
      rows: budgetVsActual.map((b) => [b.category, money(b.limit), money(b.spent), `${b.pct}%`,
        b.over ? "over" : b.warn ? "close to the limit" : "ok", CLASS_LABELS[b.classification] || "not tagged"]) },
    // Titled from the months actually present rather than a hardcoded "last 6
    // months": the Reports page can now be scoped to a whole year, where this
    // section carries that year's months instead, and a fixed title would
    // describe the file wrongly.
    { title: incomeVsExpense.length
        ? `Money in and out (${incomeVsExpense[0].month} to ${incomeVsExpense[incomeVsExpense.length - 1].month})`
        : "Money in and out",
      header: ["Month", "Money in", "Money out", "Left over", "Share kept"],
      rows: incomeVsExpense.map((r) => [r.month, money(r.income), money(r.expense), money(r.income - r.expense), pct(r.savingsRate)]) },
  ]);
}

/**
 * One trip's report, from the SAME tripReport() result the sheet on screen is
 * drawn from, so the file and the sheet cannot disagree. Every expense is
 * listed with the local amount where one was entered; nothing is converted.
 */
export function tripSections({ trip, report, rows = [], dateRange = "" }, accountName = () => "") {
  const summary = [
    ["Trip", trip.name],
    ["Dates", dateRange],
    ["Days", report.plannedDays ?? report.daysSoFar],
    ["Spent in all", money(report.total)],
    ["Spent while there", money(report.whileThere)],
    ["Booked ahead, before the first day", money(report.before)],
    ["After the last day", money(report.after)],
    ["Money back included above", money(report.moneyBack)],
    ["Per day while there", report.perDay == null ? "" : money(report.perDay)],
  ];
  if (report.budget != null) {
    summary.push(["Budget", money(report.budget)], ["Left of the budget", money(report.budgetLeft)]);
  }
  const sorted = [...rows].sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)));
  return [
    { title: `Trip, ${trip.name}`, header: ["Measure", "Value"], rows: summary },
    { title: "Day by day, while there", header: ["Date", "Spent"], rows: report.byDay.map((d) => [d.date, money(d.total)]) },
    { title: "By category", header: ["Category", "Amount"], rows: report.byCategory.map((d) => [d.label, money(d.value)]) },
    { title: "By account", header: ["Account", "Amount"], rows: report.byAccount.map((d) => [accountName(d.accountId) || "No account", money(d.value)]) },
    { title: "Paid in other currencies", header: ["Currency", "Amount as paid", "Expenses", "Charged in dollars"],
      rows: report.currencies.map((c) => [c.code, money(c.amount), c.count, money(c.dollars)]) },
    { title: "Every expense", header: ["Date", "Description", "Category", "Account", "Amount", "Paid in local money", "Currency"],
      rows: sorted.map((r) => [r.occurred_at, r.description || r.merchant || "", r.category || "", accountName(r.account_id) || "",
        money(r.amount), r.original_amount == null ? "" : money(r.original_amount), r.original_currency || ""]) },
  ];
}

// One definition of each page's data, rendered three ways. CSV and JSON are
// built here; XLSX needs a library and is built in app.js, which loads that
// library on demand - see exportPage(). Keeping the SECTIONS as the single
// source is what stops the three formats drifting apart.
export function buildLogCsv(data, accountName) { return buildSectionedCsv(logSections(data, accountName)); }
export function buildPlanCsv(data) { return buildSectionedCsv(planSections(data)); }
export function buildInvestmentsCsv(data) { return buildSectionedCsv(investmentsSections(data)); }
export function buildReportsCsv(data) { return buildSectionedCsv(reportsSections(data)); }

/**
 * Sections as JSON: one key per section, each an array of objects keyed by
 * that section's own column headers. Far easier for another program to read
 * than the sectioned CSV, which needs a human to spot where a table starts.
 */
export function sectionsToJson(sections, meta = {}) {
  const out = { exported_at: new Date().toISOString(), ...meta };
  for (const s of sections) {
    if (!s || !s.rows) continue;
    out[s.title] = s.rows.map((r) => Object.fromEntries((s.header || []).map((h, i) => [h, r[i] ?? ""])));
  }
  return JSON.stringify(out, null, 2);
}

/**
 * Sections as sheet definitions: [{name, aoa}], where aoa is the header row
 * followed by the data rows. `name` is trimmed to Excel's 31-character sheet
 * limit and stripped of the characters Excel rejects in a sheet name, which
 * silently corrupts a workbook rather than erroring.
 */
export function sectionsToSheets(sections) {
  const used = new Set();
  const out = [];
  for (const s of sections) {
    if (!s || !s.rows) continue;
    let name = String(s.title).replace(/[\\/?*\[\]:]/g, " ").trim().slice(0, 31) || "Sheet";
    let n = 2;
    while (used.has(name.toLowerCase())) name = `${name.slice(0, 28)} ${n++}`;
    used.add(name.toLowerCase());
    out.push({ name, aoa: [s.header || [], ...s.rows] });
  }
  return out;
}
