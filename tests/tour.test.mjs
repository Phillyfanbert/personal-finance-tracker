// The walkthrough describes the pages, and nothing used to check that it still
// did: a card added, renamed or removed left its step behind without an error.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TOUR_STEPS } from "../app/tour.js";

const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const html = read("app/index.html").replace(/<!--[\s\S]*?-->/g, (m) => " ".repeat(m.length));
const VIEW = { log: "logView", plan: "planView", reports: "reportsView", invest: "investView" };
const at = (id) => html.indexOf(`id="${id}"`);
const starts = Object.values(VIEW).map(at).sort((a, b) => a - b);
const page = (view) => { const i = at(VIEW[view]); return html.slice(i, starts.find((s) => s > i) ?? html.indexOf("</main>", i)); };

// Cards with no step of their own, and why. A new card goes here or gets a step.
const NO_STEP = {
  log: {
    budgetWarningNotice: "Plan's budget step says it appears here",
    tripNowCard: "only during a trip; Quick Add and Reports cover trips",
    regularIncomeCard: "an offer that explains itself",
    incomeForm: "a form", subForm: "a form",
    recurringCard: "the Bills step mentions it",
    dealsCard: "explains itself, and Help covers it",
  },
  plan: { fundForm: "a form", forecastCard: "its chart is the target" },
  reports: { rptEmpty: "an empty state" },
  invest: {
    emptyOverview: "an empty state", emptyTracked: "an empty state", emptyMovers: "an empty state",
    trackedCard: "its wrapper is the target", marketMoversCard: "the market step describes it",
    realizedGainCard: "the holdings step describes it", contributionLimitsCard: "the holdings step describes it",
    investTargetCard: "the holdings step describes it",
  },
};

for (const view of Object.keys(VIEW)) {
  test(`every card on ${view} is in its walkthrough, or left out for a reason`, () => {
    const cards = [...page(view).matchAll(/<div (?=[^>]*class="card[ "])(?=[^>]*\bid="(\w+)")[^>]*>/g)].map((m) => m[1]);
    assert.ok(cards.length >= 4, `${cards.length} cards found`);
    const targets = TOUR_STEPS[view].map((s) => s.target);
    for (const id of cards) assert.ok(targets.includes(id) !== (id in NO_STEP[view]), `${id}: give it a step or a reason, not both`);
    for (const id of Object.keys(NO_STEP[view])) assert.ok(cards.includes(id), `${id} is no longer a card here`);
  });

  test(`${view}'s steps point at things that exist, in the order they appear`, () => {
    const own = page(view);
    const inPage = TOUR_STEPS[view].slice(1).filter((s) => !/^nav/.test(s.target) && !/^help/.test(s.target));
    for (const s of TOUR_STEPS[view]) {
      assert.ok(at(s.target) > 0, `${s.target} is missing`);
      if (s.subtab) assert.ok(at(s.subtab) > 0 && at(s.subtab) < at(s.target), `${s.target} is not under ${s.subtab}`);
    }
    const places = inPage.map((s) => own.indexOf(`id="${s.target}"`));
    assert.deepEqual(places, [...places].sort((a, b) => a - b), "out of the page's order");
  });
}

test("the walkthrough names no card or claim that has gone", () => {
  const said = Object.values(TOUR_STEPS).flat().map((s) => `${s.title} ${s.body}`).join("\n");
  for (const gone of [/order to (?:clear|pay off)/i, /these three in more/i, /anywhere in the market/i, /yearly income/i, /earn in a year/i, /Money tab/, /sub-tab/i]) {
    assert.doesNotMatch(said, gone);
    assert.doesNotMatch(page("log") + page("plan"), gone);
  }
  assert.doesNotMatch(said, /\u2014| - /, "no dashes");
});
