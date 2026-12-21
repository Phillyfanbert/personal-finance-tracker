// Made-up records for the Q&A tests: no name or figure here comes from real
// data. Today is fixed at Sunday 20 December 2026.
const TODAY = new Date(2026, 11, 20); // Sunday 20 December 2026
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
const pick = (a) => a[Math.floor(rnd() * a.length)];
const r2 = (n) => Math.round(n * 100) / 100;
const iso = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

const expenses = [];
const ACCOUNT_FOR = { debit: "acc-chk", credit: "acc-card", cash: "acc-cash" };
const add = (date, amount, category, merchant, payment_type = "debit", description = "") =>
  expenses.push({ id: String(expenses.length + 1), occurred_at: date, amount: r2(amount), category, merchant, payment_type, account_id: ACCOUNT_FOR[payment_type], description: description || merchant, source: "manual" });

for (let y = 2025; y <= 2026; y++) {
  for (let m = 1; m <= 12; m++) {
    const last = new Date(y, m, 0).getDate();
    const upTo = y === 2026 && m === 12 ? 20 : last;
    const day = (d) => Math.min(d, upTo);
    add(iso(y, m, 1), 1450, "Housing", "Oakview Rentals", "debit", "rent");
    if (upTo >= 12) add(iso(y, m, 12), 65, "Utilities", "Linkup Internet");
    if (upTo >= 18) add(iso(y, m, 18), 60 + rnd() * 70, "Utilities", "Brightwave Power");
    if (upTo >= 3) add(iso(y, m, 3), 15.99, "Subscriptions", "Streamly", "credit");
    if (upTo >= 9) add(iso(y, m, 9), 10.99, "Subscriptions", "Tunebox", "credit");
    if (upTo >= 5) add(iso(y, m, 5), 39, "Health", "Peak Fitness", "credit");
    const groceries = 4 + Math.floor(rnd() * 3);
    for (let i = 0; i < groceries; i++) add(iso(y, m, day(1 + Math.floor(rnd() * upTo))), 35 + rnd() * 90, "Food", "Greenleaf Market", pick(["debit", "credit"]));
    const coffees = 3 + Math.floor(rnd() * 6);
    for (let i = 0; i < coffees; i++) add(iso(y, m, day(1 + Math.floor(rnd() * upTo))), 3.5 + rnd() * 4, "Food", "Bean Counter Cafe", pick(["cash", "debit"]));
    if (rnd() < 0.7) add(iso(y, m, day(6 + Math.floor(rnd() * 20))), 28 + rnd() * 40, "Food", "Pasta Palace", "credit");
    const fills = 2 + Math.floor(rnd() * 3);
    for (let i = 0; i < fills; i++) add(iso(y, m, day(1 + Math.floor(rnd() * upTo))), 40 + rnd() * 25, "Transport", "Metro Fuel", "credit");
    if (rnd() < 0.8) add(iso(y, m, day(2 + Math.floor(rnd() * 25))), 2.75 * (4 + Math.floor(rnd() * 10)), "Transport", "City Transit", "debit");
    if (rnd() < 0.6) add(iso(y, m, day(1 + Math.floor(rnd() * upTo))), 25 + rnd() * 120 + (y === 2026 && m >= 9 ? 60 : 0), "Shopping", "Threadline", "credit");
    if (rnd() < 0.3) add(iso(y, m, day(1 + Math.floor(rnd() * upTo))), 80 + rnd() * 400, "Shopping", "Gadget Barn", "credit");
    if (rnd() < 0.5) add(iso(y, m, day(1 + Math.floor(rnd() * upTo))), 12 + rnd() * 30, "Health", "Northside Pharmacy", "debit");
    if (rnd() < 0.6) add(iso(y, m, day(1 + Math.floor(rnd() * upTo))), 14 + rnd() * 20, "Entertainment", "Starlight Cinema", "credit");
    if (rnd() < 0.4) add(iso(y, m, day(1 + Math.floor(rnd() * upTo))), 10 + rnd() * 25, "Entertainment", "Pixel Arcade", "cash");
  }
}
expenses.sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));

const income = [];
for (let y = 2025; y <= 2026; y++) for (let m = 1; m <= 12; m++) for (const d of [1, 15]) {
  if (y === 2026 && m === 12 && d > 20) continue;
  income.push({ kind: "income", occurred_at: iso(y, m, d), amount: 2100, note: "Acme paycheck" });
}

const subscriptions = [
  { name: "Streamly", amount: 15.99, billing_cycle: "monthly", is_active: true, category: "Subscriptions", next_renewal: "2027-01-03" },
  { name: "Tunebox", amount: 10.99, billing_cycle: "monthly", is_active: true, category: "Subscriptions", next_renewal: "2026-12-22" },
  { name: "CloudBox Storage", amount: 99, billing_cycle: "annual", is_active: true, category: "Subscriptions" },
];

// What the app's own pages show, as answerByReading() hands it over.
const accounts = [
  { id: "acc-chk", label: "Riverbank Everyday Checking", bank: "Riverbank", name: "Everyday Checking", balance: 3210.4, side: "has" },
  { id: "acc-sav", label: "Riverbank Savings", bank: "Riverbank", name: "Savings", balance: 12000, side: "has" },
  { id: "acc-card", label: "Northstar Rewards Credit", bank: "Northstar", name: "Rewards Credit", balance: 2310.55, side: "owed" },
  { id: "acc-cash", label: "Cash", bank: "", name: "Cash", balance: 120, side: "has" },
];
const decFood = r2(expenses.filter((e) => e.occurred_at.startsWith("2026-12") && e.category === "Food").reduce((s, e) => s + e.amount, 0));
const decShop = r2(expenses.filter((e) => e.occurred_at.startsWith("2026-12") && e.category === "Shopping").reduce((s, e) => s + e.amount, 0));
const budgets = [
  { category: "Food", limit: 450, spent: decFood, pct: Math.round((decFood / 450) * 100), over: decFood > 450 },
  { category: "Shopping", limit: 100, spent: decShop, pct: Math.round((decShop / 100) * 100), over: decShop > 100 },
];
const portfolio = { count: 2, totalValue: 8450.2, totalCostBasis: 7000, totalGainLoss: 1450.2, totalGainLossPct: 20.72, todayChange: -35.1, todayChangePct: -0.41 };
const activity = [{ kind: "owed_adjust", occurred_at: "2026-06-02", amount: 150, account_id: "acc-card", description: "Corrected Northstar Rewards Credit owed to $900.00" }];
for (let m = 1; m <= 11; m++) {
  activity.push({ kind: "owed_adjust", occurred_at: iso(2026, m, 25), amount: r2(30 + m), account_id: "acc-card", description: "Interest on Northstar Rewards Credit (24.99% APR, estimated on $1,500.00 unpaid at the due date)" });
  activity.push({ kind: "income", occurred_at: iso(2026, m, 28), amount: 41, account_id: "acc-sav", description: "Interest from Riverbank Savings (4.1% a year)" });
}

const monthTotals = new Map();
for (const e of expenses) monthTotals.set(e.occurred_at.slice(0, 7), (monthTotals.get(e.occurred_at.slice(0, 7)) || 0) + e.amount);
const last6 = ["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"].map((k) => monthTotals.get(k) || 0);
const spend = r2(last6.reduce((a, b) => a + b, 0) / 6);
const typical = { spend, monthsCounted: 6, hasIncome: true, net: r2(4200 - spend) };
// The four accounts, the Roth IRA (the portfolio) and the car, less the card
// and the car loan, the same records BOOK holds.
const balances = { assets: 35280.6, liabilities: 8510.55, net: 26770.05 };
const history = { from: "2025-01-01", months: 24 };

export const DATA = { expenses, income, subscriptions, balances, typical, history, today: TODAY, accounts, budgets, portfolio, activity, activityFrom: "2025-01-01" };
export const CATEGORIES_PRESENT = [...new Set(expenses.map((e) => e.category))].sort();
export const NAMES = [...new Set([...expenses.map((e) => e.merchant), ...subscriptions.map((s) => s.name)])].sort();

// What app.js's qaBook() hands qaRecords.js: every record in one shape.
const money = (o) => ({ side: "has", isAccount: true, investment: false, earns: false, rate: null, hasLimit: false, limit: null, minimum: null, statementDay: null, due: null, payoff: null, maturity: null, bank: "", alias: "", ...o });
export const BOOK = {
  money: [
    money({ id: "acc-chk", assetId: "a-chk", label: "Riverbank Everyday Checking", bank: "Riverbank", type: "bank", value: 3210.4, earns: true }),
    money({ id: "acc-sav", assetId: "a-sav", label: "Riverbank Savings", bank: "Riverbank", type: "savings", value: 12000, earns: true, rate: 4.1 }),
    money({ id: "acc-card", debtId: "d-card", label: "Northstar Rewards Credit", bank: "Northstar", type: "credit_card", side: "owed", value: 2310.55, rate: 24.99, hasLimit: true, limit: 8000, limitNoun: "credit limit", minimum: 65, statementDay: 18, due: "2027-01-12", payoff: { months: 66, totalInterest: 1953.1, payoffDate: "2032-06-20" } }),
    money({ id: "acc-cash", assetId: "a-cash", label: "Cash", type: "cash", value: 120 }),
    money({ id: "a-roth", assetId: "a-roth", label: "Harborview Roth IRA", type: "roth_ira", value: 8450.2, investment: true }),
    money({ id: "a-car", assetId: "a-car", label: "Blue hatchback", type: "vehicle", value: 11500, isAccount: false }),
    money({ id: "d-auto", debtId: "d-auto", label: "Lakeside Auto Loan", type: "auto_loan", side: "owed", value: 6200, rate: 5.5, minimum: 240, isAccount: false, payoff: { months: 28, totalInterest: 412.3, payoffDate: "2029-04-20" } }),
  ],
  bills: [
    { id: "b1", label: "Streamly", amount: 15.99, cycle: "monthly", monthly: 15.99, next: "2027-01-03", account: "Northstar Rewards Credit", accountId: "acc-card" },
    { id: "b2", label: "Tunebox", amount: 10.99, cycle: "monthly", monthly: 10.99, next: "2026-12-22", account: "Riverbank Everyday Checking", accountId: "acc-chk" },
    { id: "b3", label: "CloudBox Storage", amount: 99, cycle: "annual", monthly: 8.25, next: null, account: "", accountId: null },
  ],
  income: [{ id: "i1", label: "Acme", amount: 2100, cadence: "semimonthly", yearly: 50400, next: "2027-01-01", day1: 1, day2: 15, account: "Riverbank Everyday Checking", accountId: "acc-chk" }],
  goals: [
    { id: "g1", name: "Emergency fund", target: 10000, saved: 4000, remaining: 6000, pct: 40, complete: false, targetDate: null, monthsLeft: null, monthlyNeeded: null, overdue: false },
    { id: "g2", name: "Lisbon trip", target: 2400, saved: 900, remaining: 1500, pct: 38, complete: false, targetDate: "2027-05-01", monthsLeft: 5, monthlyNeeded: 300, overdue: false },
  ],
  budgets,
  safe: { budgetedRoom: -90.8, overspent: 90.8, upcoming: 10.99, funds: 300, available: -401.79 },
  holdings: [
    { id: "h1", parentId: "a-roth", symbol: "AAPL", company: "Apple", label: "Apple (AAPL)", quantity: 20, price: 300, value: 6000, cost: 5000, gain: 1000, gainPct: 20, dayChange: -40, dayPct: -0.66 },
    { id: "h2", parentId: "a-roth", symbol: "VTI", company: "Vanguard Total Stock Market ETF", label: "Vanguard Total Stock Market ETF (VTI)", quantity: 7, price: 350.03, value: 2450.2, cost: 2000, gain: 450.2, gainPct: 22.51, dayChange: 4.9, dayPct: 0.2 },
  ],
  tracked: [{ symbol: "AAPL", company: "Apple", price: 300 }, { symbol: "NVDA", company: "NVIDIA", price: 190 }],
  trips: [{ id: "t1", name: "Quebec 2026", range: "3 to 9 Jul 2026", start: "2026-07-03", end: "2026-07-09" }],
  limits: [{ label: "IRA (Traditional + Roth combined)", types: ["traditional_ira", "roth_ira", "ira"], limit: 7500, contributed: 3000, remaining: 4500 }],
  split: [{ bucket: "Stocks", value: 6000, target: 60 }, { bucket: "ETFs", value: 2450.2, target: 40 }],
  sales: [{ symbol: "AAPL", quantity: 2, proceeds: 580, gain: 80, date: "2026-09-14" }],
  activity: [
    ...activity,
    ...income.map((r) => ({ ...r, description: r.note, account_id: "acc-chk" })),
    { kind: "liability_payment", occurred_at: "2026-10-12", amount: 300, account_id: "acc-chk", related_account_id: "acc-card", liability_id: "d-card", description: "Paid $300.00 to Northstar Rewards Credit" },
    { kind: "liability_payment", occurred_at: "2026-12-12", amount: 450, account_id: "acc-chk", related_account_id: "acc-card", liability_id: "d-card", description: "Paid $450.00 to Northstar Rewards Credit" },
    { kind: "liability_payment", occurred_at: "2026-12-05", amount: 240, account_id: "acc-chk", related_account_id: null, liability_id: "d-auto", description: "Paid $240.00 to Lakeside Auto Loan" },
    { kind: "transfer", occurred_at: "2026-11-20", amount: 500, account_id: "acc-chk", related_account_id: "acc-sav", description: "Transferred $500.00" },
    { kind: "income", occurred_at: "2026-11-14", amount: 12.4, account_id: "acc-chk", asset_id: "h1", description: "Dividend from Apple (AAPL)" },
  ],
  activityFrom: "2025-01-01", activityMonths: 24,
  netWorth: 26770.05,
  snapshots: [{ date: "2026-01-02", value: 19000 }, { date: "2026-06-30", value: 23000 }, { date: "2026-11-30", value: 26100.5 }, { date: "2026-12-19", value: 26700 }],
};
