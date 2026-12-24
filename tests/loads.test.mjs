// A read that fails must never look like a person with nothing. supabase-js
// resolves on an error, so `data || []` made one dropped request into an empty
// list, and what ran next believed it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, slice, evaluate } from "./source.mjs";

const TRACK = slice(APP, "const loadProblems = new Map();", "// True when a load left the automatic work undone.");
const base = (over = {}) => ({ PRICE_FINDINGS_ENABLED: true, dailyPricesLoadError: null, console: { warn() {} }, ...over });
const down = { message: "down" };

test("what is known about a load follows its latest try", () => {
  const t = evaluate(TRACK, base(), ["noteLoad", "loadFailedOutright", "loadsGood", "pricesGood"]);
  assert.equal(t.loadsGood(["assets"]), false, "not loaded yet is not good");
  assert.equal(t.loadFailedOutright("assets"), false, "nor is it a failure");
  assert.equal(t.noteLoad("assets", down), false);
  assert.equal(t.loadFailedOutright("assets"), true);
  assert.equal(t.noteLoad("assets", null), true);
  assert.equal(t.loadsGood(["assets"]), true);
  t.noteLoad("assets", down);
  assert.equal(t.loadsGood(["assets"]), false, "stale is not good enough to write from");
  assert.equal(t.loadFailedOutright("assets"), false, "but it is worth showing");
  assert.equal(t.pricesGood(), false);
  t.noteLoad("prices", null);
  assert.equal(t.pricesGood(), true);
  assert.equal(evaluate(TRACK, base({ PRICE_FINDINGS_ENABLED: false }), ["pricesGood"]).pricesGood(), true);
});

test("no list is replaced by nothing when its read fails", () => {
  // Every loader the automatic work or a total reads from.
  for (const table of ["accounts", "assets", "liabilities", "budgets", "sinking_funds", "holding_sales", "investment_targets", "profiles", "subscriptions", "income"]) {
    const loads = [...APP.matchAll(new RegExp(`const \\{([^}]*)\\} = await sb\\.from\\("${table}"\\)\\.select\\("\\*"\\)[^;]*;\\s*([^\\n]*)`, "g"))];
    assert.ok(loads.length, `no load of ${table} found`);
    for (const [, names, next] of loads) {
      assert.match(names, /error/, `${table}: the error is not looked at`);
      assert.match(next, /noteLoad\(/, `${table}: ${next}`);
    }
  }
});

test("nothing is added automatically, and no day is recorded, from a failed load", () => {
  const init = slice(APP, "async function initInner() {", "\n}\n");
  const gate = init.search(/automaticWorkSkipped = !loadsGood\(MONEY_LOADS\);\s*if \(automaticWorkSkipped\) \{/);
  const work = ["autoLogDueSubscriptions()", "autoLogDueIncome()", "autoLogSavingsInterest()", "autoAccrueLoanInterest()", "autoAccrueCardInterest()"];
  assert.ok(gate > 0);
  const inElse = init.slice(init.indexOf("} else {", gate), init.indexOf("}", init.indexOf("autoAccrueCardInterest()")));
  for (const call of work) {
    assert.ok(inElse.includes(call), `${call} is not behind the check`);
    assert.equal(init.split(call).length, 2, `${call} runs twice`);
  }
  for (const fn of ["async function snapshotNetWorthIfNeeded() {", "async function snapshotPortfolioIfNeeded() {"]) {
    const body = slice(APP, fn, "\n}\n");
    assert.ok(body.indexOf("if (!loadsGood(BALANCE_LOADS) || !pricesGood()) return;") < body.indexOf(".upsert("), fn);
    assert.ok(body.includes("if (!loadsGood(BALANCE_LOADS) || !pricesGood()) return;"), fn);
  }
});

test("the dots and the setup list do not wait for the written note", () => {
  const init = slice(APP, "async function initInner() {", "\n}\n");
  assert.doesNotMatch(init, /await buildPortfolioRecapIfNeeded/);
  assert.ok(init.indexOf("setupReady = true") < init.indexOf("buildPortfolioRecapIfNeeded()"));
});

test("the note is written once however many loads ask for it, and a failure does not block the next", async () => {
  let running = 0, most = 0, runs = 0;
  const { build } = evaluate(slice(APP, "let portfolioRecapRunning = false;", "async function writePortfolioRecap() {") + "const build = buildPortfolioRecapIfNeeded;", {
    writePortfolioRecap: async () => { runs++; most = Math.max(most, ++running); await null; running--; if (runs === 1) throw new Error("model off"); },
  }, ["build"]);
  await assert.rejects(Promise.all([build(), build()]));
  await build();
  assert.deepEqual([runs, most], [2, 1]);
});

test("this month's budget record survives a failed read of the budgets", async () => {
  const calls = [];
  const sb = { from: (t) => { calls.push(t); throw new Error("must not be reached"); } };
  const { syncBudgetPeriod, ensureBudgetPeriodCurrent, noteLoad } = evaluate(
    TRACK + slice(APP, "let budgetPeriodSyncedFor = null;", "async function hasAnyBudgetHistory()"),
    base({ sb, monthKey: () => "2026-12", budgets: [] }), ["syncBudgetPeriod", "ensureBudgetPeriodCurrent", "noteLoad"]);
  noteLoad("budgets", down);
  await assert.rejects(syncBudgetPeriod());
  await ensureBudgetPeriodCurrent();
  assert.deepEqual(calls, []);
});

test("Safe to spend shows no figure when something it takes off never loaded", () => {
  const els = {};
  const $ = (id) => (els[id] ??= { innerHTML: "Set a budget", textContent: "", hidden: false, style: {},
    classList: { add() { els[id].hidden = true; }, remove() { els[id].hidden = false; }, toggle(_c, on) { els[id].hidden = on; } } });
  const { renderSafeToSpend, noteLoad } = evaluate(
    TRACK + slice(APP, "const SAFE_TO_SPEND_EMPTY = ", "// ---- SINKING FUNDS"),
    base({ $, sinkingFundMonthlyTotal: () => 0, sinkingFundStatus: () => [], sinkingFunds: [], subscriptions: [], billsForecast: () => [], fmt: String,
      safeToSpend: () => ({ amount: 200, overspent: 0, subscriptionCommitment: 0, sinkingFundCommitment: 0, categories: 1 }) }),
    ["renderSafeToSpend", "noteLoad"]);
  noteLoad("goals", down);
  renderSafeToSpend([]);
  assert.equal(els.safeToSpendBody.hidden, true);
  assert.match(els.safeToSpendEmpty.innerHTML, /did not load/);
  noteLoad("goals", null);
  renderSafeToSpend([]);
  assert.equal(els.safeToSpendBody.hidden, false);
  assert.equal(els.safeToSpendEmpty.innerHTML, "Set a budget");
});

test("prices and history are read a page at a time, in an order that cannot repeat a row", async () => {
  const rows = Array.from({ length: 1296 }, (_, i) => ({ id: i }));
  const orders = [];
  const query = () => {
    const q = { select: () => q, gt: () => q, gte: () => q, order: (c) => { orders.push(c); return q; },
      range: async (a, b) => ({ data: rows.slice(a, Math.min(b + 1, a + 1000)), error: null }) };
    return q;
  };
  const { fetchFindings } = evaluate(
    slice(APP, "const ROW_PAGE_SIZE = 1000;", "\n}\n") + "\n}\n" + slice(APP, "async function fetchFindings(", "\n}\n") + "\n}\n",
    { sb: { from: query } }, ["fetchFindings"]);
  assert.equal((await fetchFindings("market_index_findings", "id")).length, 1296);
  assert.deepEqual(orders.slice(0, 2), ["found_at", "id"]);
  for (const table of ["expenses", "account_activity"]) {
    assert.match(APP, new RegExp(`fetchAllPages\\(\\(\\) => sb\\.from\\("${table}"\\)\\s*\\.select\\("\\*"\\)\\.?\\s*\\.?gte\\([^;]*order\\("id"`), table);
  }
});

test("a debt payment keeps the account it was going to come from", () => {
  assert.match(APP, /setOptionsKeepingChoice\(\$\("payFromAsset"\)/);
  assert.doesNotMatch(APP, /\$\("payFromAsset"\)\.innerHTML/);
});

test("when the person changes, the page is reloaded rather than hidden", () => {
  const run = (loaded, user) => {
    let reloads = 0, inits = 0;
    const el = { classList: { toggle() {}, add() {}, remove() {} }, textContent: "", style: {}, disabled: false };
    const scope = new Proxy({
      $: () => el, location: { reload() { reloads++; } }, document: { body: { dataset: {} } }, loadedForUser: loaded,
      session: user ? { user: { id: user, email: "x@example.test" } } : null, console,
    }, { has: () => true, get: (t, k) => (k === Symbol.unscopables ? undefined : k in t ? t[k] : k in globalThis ? globalThis[k] : (...a) => { if (k === "init") inits++; return Promise.resolve(a); }), set: (t, k, v) => { t[k] = v; return true; } });
    const code = slice(APP, "function renderAuth(", "\n}\n") + "\n}";
    new Function("scope", `with (scope) { ${code}\n renderAuth(session); }`)(scope);
    return { reloads, inits };
  };
  assert.equal(run("ann", null).reloads, 1, "signed out in another tab");
  assert.deepEqual(run("ann", "ben"), { reloads: 1, inits: 0 }, "someone else signed in");
  assert.deepEqual(run("ann", "ann"), { reloads: 0, inits: 0 });
  assert.deepEqual(run(null, null), { reloads: 0, inits: 0 }, "the sign-in page must not reload itself for ever");
  assert.deepEqual(run(null, "ben"), { reloads: 0, inits: 1 });
});

test("a refresh that gets no answer for a symbol keeps the live price already there", () => {
  const code = slice(APP, "function liveQuoteRows(", "// Best-effort throughout");
  const run = (assetRows, quotes) => {
    const box = { assets: assetRows, market: [] };
    const body = code.replaceAll("assetPriceFindings", "box.assets").replaceAll("marketIndexFindings", "box.market");
    evaluate(body, { box, mergeFindings: (...l) => l.flat(), ownedPriceSymbols: () => ["ZZA", "ZZB"], indexPriceSymbols: () => [] }, ["applyLiveQuotes"]).applyLiveQuotes(quotes);
    return box.assets;
  };
  const stored = { symbol: "ZZA", price: 10, found_at: "2026-12-22T15:00:00.000Z" };
  const live = (symbol, price) => ({ symbol, price, found_at: "2026-12-22T15:10:00.000Z", live: true });
  const busy = run([stored, live("ZZA", 11), live("ZZB", 21)], {});
  assert.deepEqual(busy.filter((r) => r.live).map((r) => r.price), [11, 21], "nothing answered, so nothing went back to an older price");
  const part = run([stored, live("ZZA", 11), live("ZZB", 21)], { ZZA: { price: 12, previousClose: 9 } });
  assert.deepEqual(part.filter((r) => r.live).map((r) => [r.symbol, r.price]), [["ZZB", 21], ["ZZA", 12], ["ZZA", 9]]);
  assert.ok(part.includes(stored), "a stored price is never dropped");
});
