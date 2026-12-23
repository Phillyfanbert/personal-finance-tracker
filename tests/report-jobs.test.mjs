// The two server jobs that read every account's purchases: each must read all
// of them, and the monthly report must price a bill the way the app does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { read, slice, evaluate } from "./source.mjs";
import { monthlyAmount } from "../app/subscriptions.js";

const REPORT = read("tools/monthly-report.js");
const EMBED = read("tools/embed-expenses.js");

test("the report counts a bill per month exactly as the Bills page does", () => {
  const job = evaluate(slice(REPORT, "const MONTHS_PER_CYCLE = ", "function summarize("), {}, ["monthlyAmount"]);
  for (const billing_cycle of ["monthly", "quarterly", "semiannual", "annual", "other", undefined])
    assert.equal(job.monthlyAmount({ amount: "300", billing_cycle }), monthlyAmount({ amount: "300", billing_cycle }), String(billing_cycle));
  assert.equal(job.monthlyAmount({ amount: 300, billing_cycle: "quarterly" }), 100);
});

for (const [name, src] of [["monthly-report", REPORT], ["embed-expenses", EMBED]]) {
  test(`${name} reads past the server's 1,000 rows`, async () => {
    const table = Array.from({ length: 2350 }, (_, i) => i);
    const asked = [];
    const { sbGetAll } = evaluate(slice(src, "async function sbGetAll(", "\nasync function sbUpsert("), {
      sbGet: async (path) => {
        asked.push(path);
        const p = new URLSearchParams(path.split("?")[1]);
        const from = Number(p.get("offset") || 0);
        return table.slice(from, from + Math.min(Number(p.get("limit") || 1000), 1000));
      },
    }, ["sbGetAll"]);
    assert.deepEqual(await sbGetAll("expenses?select=id", "id"), table);
    assert.equal(asked.length, 3);
    assert.ok(asked.every((p) => p.includes("order=id")));
    // Every read of a table that holds all accounts goes through it.
    assert.doesNotMatch(src, /sbGet\(\s*[`"](expenses|expense_embeddings)\?/);
  });
}
