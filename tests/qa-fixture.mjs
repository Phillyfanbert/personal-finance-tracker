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
const balances = { assets: 18450.2, liabilities: 2310.55, net: 16139.65 };
const history = { from: "2025-01-01", months: 24 };

export const DATA = { expenses, income, subscriptions, balances, typical, history, today: TODAY, accounts, budgets, portfolio, activity, activityFrom: "2025-01-01" };
export const CATEGORIES_PRESENT = [...new Set(expenses.map((e) => e.category))].sort();
export const NAMES = [...new Set([...expenses.map((e) => e.merchant), ...subscriptions.map((s) => s.name)])].sort();
