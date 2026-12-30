// The blue dots beside the page names: what lights one, and what clears it.
import test from "node:test";
import assert from "node:assert/strict";
import { unseenKeys, rememberSeen, budgetKeys, goalKeys, SEEN_KEPT } from "../app/tabDots.js";
import { budgetStatus, sinkingFundStatus } from "../app/budgets.js";
import { APP, read, slice, evaluate } from "./source.mjs";

test("a key is news until its card has been seen, and never again after", () => {
  assert.deepEqual(unseenKeys(["2026-12-21"], []), ["2026-12-21"]);
  const seen = rememberSeen(["2026-12-21"], []);
  assert.deepEqual(unseenKeys(["2026-12-21"], seen), []);
  assert.deepEqual(unseenKeys(["2026-12-22"], seen), ["2026-12-22"]);
  assert.equal(rememberSeen(["2026-12-21"], seen), seen, "nothing new must not write");
});

test("what has been seen cannot grow for ever, and keeps the newest", () => {
  let seen = [];
  for (let i = 0; i < SEEN_KEPT + 20; i++) seen = rememberSeen([`k${i}`, "still here"], seen);
  assert.equal(seen.length, SEEN_KEPT);
  assert.ok(seen.includes("still here") && seen.includes(`k${SEEN_KEPT + 19}`) && !seen.includes("k0"));
});

test("a budget is pointed out once when close and once when over", () => {
  const at = (spent, month = "2026-12") =>
    budgetKeys(budgetStatus([{ category: "Food", monthly_limit: 100 }], [{ label: "Food", value: spent }]), month);
  assert.deepEqual(at(50), []);
  let seen = rememberSeen(at(92), []);
  assert.deepEqual(unseenKeys(at(97), seen), [], "still only close");
  assert.equal(unseenKeys(at(120), seen).length, 1);
  seen = rememberSeen(at(120), []);
  assert.deepEqual(unseenKeys(at(95), seen), [], "money back from over to close is not news");
  assert.ok(unseenKeys(at(120, "2027-01"), seen).length, "a new month starts again");
});

test("a savings goal is pointed out only once its date has passed unfinished", () => {
  const today = new Date(2026, 11, 22);
  const goal = (target_date, saved = 10) => goalKeys(sinkingFundStatus([{ id: "g", name: "Tyres", target_amount: 100, saved, target_date }], today));
  assert.deepEqual(goal("2026-12-22"), []);
  assert.equal(goal("2026-12-21").length, 1);
  assert.deepEqual(goal("2026-12-21", 100), []);
  assert.deepEqual(goal(null), []);
});

// The real renderTabDots() from app.js, over a page made of plain objects.
function page({ ready = true, blocked = false } = {}) {
  const timers = new Map(); let n = 0;
  const store = new Map();
  const nodes = {};
  const $ = (id) => (nodes[id] ??= { hidden: true, classList: { toggle(_c, on) { nodes[id].hidden = on; } } });
  const state = { recap: "2026-12-21", note: null, period: "2026-11", budgets: [], budgetsMonth: "2026-12", month: "2026-12", goals: [], hidden: false };
  const scope = {
    setTimeout: (fn, ms) => { timers.set(++n, [fn, ms]); return n; }, clearTimeout: (id) => timers.delete(id),
    $, setupReady: ready, userId: "u1", unseenKeys, rememberSeen, budgetKeys, monthKey: () => state.month,
    document: { get hidden() { return state.hidden; } },
    prefGet: (k) => (blocked ? null : store.get(k) ?? null), prefSet: (k, v) => { if (!blocked) store.set(k, v); },
    sinkingFunds: [], sinkingFundStatus: () => state.goals, goalKeys,
    dailyRecaps: [], latestRecap: () => (state.recap ? { tradeDate: state.recap } : null),
    shownPortfolioNote: () => (state.note ? { trade_date: state.note } : null),
    monthlyReport: { get period() { return state.period; } },
  };
  Object.defineProperty(globalThis, "budgetWarningsMonth", { configurable: true, get: () => state.budgetsMonth });
  Object.defineProperty(globalThis, "budgetWarnings", { configurable: true, get: () => state.budgets });
  const code = slice(APP, "const TAB_NEWS = [", "// The bottom margin leaves out the strip");
  const { renderTabDots, cardsOnScreen, endDotVisit } = evaluate(code, scope, ["renderTabDots", "cardsOnScreen", "endDotVisit"]);
  const lit = (tab) => { renderTabDots(); return Object.keys(nodes).filter((id) => !nodes[id].hidden && /^(nav|invest)/.test(id) === tab).sort(); };
  return { state, store, cardsOnScreen, leave: endDotVisit, timers, wait() { for (const [id, [fn]] of [...timers]) { timers.delete(id); fn(); } }, dots: () => lit(true), marks: () => lit(false) };
}

test("each dot goes only when its own card has been on screen", () => {
  const p = page();
  assert.deepEqual(p.dots(), ["investMarketDot", "navInvestDot", "navReportsDot"]);
  p.cardsOnScreen.add("dailyRecapCard");
  assert.deepEqual(p.dots(), ["navReportsDot"]);
  p.cardsOnScreen.clear();
  p.state.note = "2026-12-21";
  assert.deepEqual(p.dots(), ["investPortfolioDot", "navInvestDot", "navReportsDot"], "the other half of Investments is still unread");
  p.cardsOnScreen.add("portfolioRecapCard");
  p.cardsOnScreen.add("insightsCard");
  assert.deepEqual(p.dots(), []);
  p.cardsOnScreen.clear();
  p.state.recap = "2026-12-22";
  p.state.period = "2026-12";
  assert.deepEqual(p.dots(), ["investMarketDot", "navInvestDot", "navReportsDot"], "new ones light it again");
});

test("the section keeps its dot for a few seconds after it is seen, then it goes too", () => {
  const p = page();
  p.state.budgets = [{ category: "Food", warn: true, over: true, pct: 120 }];
  assert.deepEqual(p.marks(), ["budgetsDot", "recapDot", "reportDot"], "each section says it is the one");
  assert.equal(p.timers.size, 0, "no time passes for a section nobody can see");
  p.cardsOnScreen.add("budgetsCard");
  assert.deepEqual([p.dots().includes("navPlanDot"), p.marks().includes("budgetsDot")], [false, true], "seen, and still marked");
  p.marks(); p.marks();
  assert.deepEqual([...p.timers.values()].map(([, ms]) => ms), [5000], "drawing it again does not start the wait again");
  p.wait();
  assert.deepEqual(p.marks(), ["recapDot", "reportDot"], "gone by itself, and the unseen ones stay");
  // Scrolled past before the time was up.
  p.cardsOnScreen.add("dailyRecapCard"); p.marks();
  p.cardsOnScreen.clear(); p.marks();
  assert.equal(p.timers.size, 0);
  assert.ok(p.marks().includes("recapDot"));
  p.leave();
  assert.deepEqual(p.marks(), ["reportDot"], "leaving the page clears what was seen");
  p.state.recap = "2026-12-22";
  p.cardsOnScreen.add("dailyRecapCard");
  assert.deepEqual([p.dots(), p.marks()], [["navReportsDot"], ["recapDot", "reportDot"]], "one arriving while its card is on screen is marked too");
  p.state.hidden = true; p.marks();
  assert.equal(p.timers.size, 0, "time in the background does not count");
  p.state.hidden = false; p.marks(); p.wait();
  assert.deepEqual(p.marks(), ["reportDot"]);
  p.state.period = null;
  assert.deepEqual(p.marks(), [], "nothing left to point at");
  assert.match(slice(APP, "function showView(v) {", "document.body.dataset.view = v;"), /if \(document\.body\.dataset\.view !== v\) endDotVisit\(\);/);
  assert.match(APP, /if \(document\.hidden\) return endDotVisit\(\);/);
  assert.match(APP, /\$\(news\.card\)\.addEventListener\("click", \(\) => \{ if \(marked\.has\(news\.mark\)\) clearMark\(news\.mark\); \}\);/);
});

test("a new month starts clean, and going over in it is still news", () => {
  const p = page();
  p.state.recap = p.state.period = null;
  p.state.budgets = [{ category: "Food", warn: true, over: true, pct: 120 }];
  assert.deepEqual(p.dots(), ["navPlanDot"]);
  p.cardsOnScreen.add("budgetsCard");
  assert.deepEqual(p.dots(), []);
  // Jan 1, app brought back: December's warnings are still the ones on screen
  // until the new month has loaded.
  p.state.month = "2027-01";
  p.cardsOnScreen.clear();
  assert.deepEqual(p.dots(), [], "last month's warning lit a dot for the new month");
  p.cardsOnScreen.add("budgetsCard");
  p.dots();
  p.cardsOnScreen.clear();
  p.state.budgetsMonth = "2027-01";
  assert.deepEqual(p.dots(), ["navPlanDot"], "January really over budget lit nothing");
});

test("a note nobody can see lights nothing", () => {
  const held = { rows: [] };
  const row = { trade_date: "2026-12-21", summary: "Made up.", figures: { positions: [{}] } };
  const { shownPortfolioNote } = evaluate(slice(APP, "function shownPortfolioNote() {", "function renderPortfolioRecap()"),
    { allInvestmentAssets: () => held.rows, portfolioRecaps: [row] }, ["shownPortfolioNote"]);
  assert.equal(shownPortfolioNote(), null, "the note's part of the page is hidden with nothing owned");
  held.rows = [{}];
  assert.equal(shownPortfolioNote(), row);
});

test("nothing counts as seen while the app is in the background", () => {
  const p = page();
  p.state.recap = null;
  p.cardsOnScreen.add("insightsCard");
  p.state.hidden = true;
  assert.deepEqual(p.dots(), ["navReportsDot"]);
  p.state.hidden = false;
  assert.deepEqual(p.dots(), []);
});

test("no dot before the data is in, and blocked storage still clears one", () => {
  assert.deepEqual(page({ ready: false }).dots(), []);
  const p = page({ blocked: true });
  p.cardsOnScreen.add("dailyRecapCard");
  p.cardsOnScreen.add("insightsCard");
  p.dots();
  p.cardsOnScreen.clear();
  assert.deepEqual(p.dots(), []);
});

test("a failed load keeps the report on the card, and never says there are none", async () => {
  const els = {};
  const $ = (id) => (els[id] ??= { textContent: "", innerHTML: "", classList: { toggle() {} } });
  let answer, errors = 0;
  const query = { select: () => query, order: () => query, limit: async () => answer };
  const { loadInsights } = evaluate(slice(APP, "let monthlyReport;", "/**\n * The two things app/wiki.js still derives"),
    { $, sb: { from: () => query }, renderLoadError: () => { errors++; }, renderTabDots() {}, renderStandouts() {}, plainDashes: (s) => s,
      monthLabel: (p) => p, allExpenses: [], sumBy: () => [], totalMonthly: () => 0, subscriptions: [], fmt: String, esc: String }, ["loadInsights"]);
  answer = { data: null, error: { message: "down" } };
  await loadInsights();
  assert.equal(errors, 1);
  assert.equal($("insightsBody").textContent, "");
  answer = { data: [{ period: "2026-11", report: "Made up." }], error: null };
  await loadInsights();
  answer = { data: null, error: { message: "down" } };
  await loadInsights();
  assert.equal(errors, 1);
  assert.equal($("insightsBody").textContent, "Made up.");
});

test("every page name has its dot, in blue, with words for a screen reader", () => {
  const html = read("app/index.html");
  for (const id of ["navLogTodo", "navPlanDot", "navInvestDot", "navReportsDot", "investMarketDot", "investPortfolioDot"])
    assert.match(html, new RegExp(`<span id="${id}" class="nav-dot hidden"><span class="sr-only">, [^<]+</span></span></button>`), id);
  for (const [, card, mark] of APP.matchAll(/card: "(\w+)", mark: "(\w+)", dots:/g)) {
    const at = html.indexOf(`id="${card}"`), head = html.slice(at, html.indexOf(`id="${mark}"`, at) + 120);
    assert.match(head, new RegExp(`^id="${card}"[^]{0,140}<(h[23])[^>]*>[^<]+<span id="${mark}" class="nav-dot hidden"><span class="sr-only">, [^<]+</span></span></\\1>`), `${mark} is on its own card's heading`);
  }
  assert.match(html, /<h2 id="setupStripTitle">Finish setting up<span class="nav-dot" aria-hidden="true"><\/span><\/h2>/);
  assert.match(html, /\.nav-dot \{[^}]*background: var\(--notice\)/);
  for (const card of APP.matchAll(/card: "(\w+)", mark:/g)) assert.ok(html.includes(`id="${card[1]}"`), card[1]);
});

test("no page has a back arrow", () => {
  assert.doesNotMatch(read("app/index.html") + APP, /backFrom|Back to Log/);
});
