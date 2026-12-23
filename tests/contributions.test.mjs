// Yearly limits on retirement accounts: which year's figure applies, and which
// saves count as money put in this year.
import { test } from "node:test";
import assert from "node:assert/strict";
import { contributionLimitUsage, limitForYear } from "../app/investments.js";
import { APP, slice, evaluate } from "./source.mjs";

const { CONTRIBUTION_LIMIT_GROUPS: GROUPS } = evaluate(
  slice(APP, "const CONTRIBUTION_LIMIT_GROUPS = {", "\n};\n") + "\n};", {}, ["CONTRIBUTION_LIMIT_GROUPS"]);

test("each year is measured against its own limit", () => {
  // irs.gov, IR-2025-111 and IR-2026-136.
  const at = (year) => Object.fromEntries(Object.entries(GROUPS).map(([k, g]) => [k, limitForYear(g.limit, year).amount]));
  const flat = { espp: 25000 };
  const k = Object.keys(GROUPS).find((id) => GROUPS[id].types.includes("roth_401k"));
  assert.deepEqual(at(2026), { [k]: 24500, plan_457b: 24500, ira: 7500, simple_ira: 17000, ...flat });
  assert.deepEqual(at(2027), { [k]: 25500, plan_457b: 25500, ira: 7500, simple_ira: 17500, ...flat });
});

test("a year with no figure of its own is never stated as known", () => {
  assert.deepEqual(limitForYear({ 2026: 1, 2027: 2 }, 2029), { amount: 2, year: 2027, known: false });
  assert.deepEqual(limitForYear({ 2026: 1, 2027: 2 }, "2024"), { amount: 1, year: 2026, known: false });
  assert.deepEqual(limitForYear(25000, 2029), { amount: 25000, year: 2029, known: true });
});

// The real refusal and the real question, over one made-up 401(k).
function limits(year, contributed) {
  const today = new Date(year, 0, 15);
  const asked = [];
  class At extends Date { constructor(...a) { super(...(a.length ? a : [today])); } }
  const plan = { id: "p", type: "roth_401k" };
  const scope = {
    assets: [plan], allInvestmentAssets: () => [plan],
    accountActivity: [{ kind: "contribution", asset_id: "p", amount: contributed, occurred_at: `${year}-01-10` }],
    contributionLimitUsage: (a, c, g) => contributionLimitUsage(a, c, g, today),
    CONTRIBUTION_LIMIT_GROUPS: GROUPS, fmt: (n) => `$${n}`, Date: At,
    confirmModal: async (m) => { asked.push(m); return false; },
  };
  const code = slice(APP, "function contributionGroupFor(", "// ---- CONTRIBUTIONS (Investments tab)");
  return { asked, ...evaluate(code, scope, ["contributionRefusalReason", "confirmUnknownLimit"]) };
}

test("in 2027 a 401(k) takes the 2027 limit, and no more", async () => {
  const y = limits(2027, 24500);
  assert.equal(y.contributionRefusalReason("p", 500), null);
  assert.equal(y.contributionRefusalReason("p", 1000), null);
  assert.match(y.contributionRefusalReason("p", 1001), /Only \$1000 can still go into/);
  assert.equal(await y.confirmUnknownLimit("p", 1001), true);
  assert.equal(y.asked.length, 0);
});

test("a year the app has no figure for asks, and never refuses", async () => {
  const y = limits(2030, 25500);
  assert.equal(y.contributionRefusalReason("p", 500), null);
  assert.equal(await y.confirmUnknownLimit("p", 500), false);
  assert.match(y.asked[0], /The 2027 limit was \$25500/);
  assert.equal(await limits(2030, 100).confirmUnknownLimit("p", 500), true, "asked with plenty of room left");
});

test("something already owned is not this year's money unless said so", () => {
  const { moneyPutInNow } = evaluate(slice(APP, "function moneyPutInNow(", "// The box is only a question worth"), {}, ["moneyPutInNow"]);
  const save = (over) => moneyPutInNow({ buying: false, funded: false, ticked: false, changedGroup: false, totalCostBasis: 20000, costBasisDelta: 20000, ...over });
  assert.equal(save(), 0);
  assert.equal(save({ ticked: true }), 20000);
  assert.equal(save({ buying: true }), 20000);
  assert.equal(save({ funded: true }), 20000);
  // Moved in from outside the limit group: nothing was spent, all of it counts.
  assert.equal(save({ changedGroup: true, costBasisDelta: 0 }), 0);
  assert.equal(save({ changedGroup: true, costBasisDelta: 0, ticked: true }), 20000);
  assert.equal(save({ changedGroup: true, costBasisDelta: 0, buying: true }), 20000);
});
