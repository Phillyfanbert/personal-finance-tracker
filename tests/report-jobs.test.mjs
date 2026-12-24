// The two server jobs that read every account's purchases: each must read all
// of them, and the monthly report must price a bill the way the app does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

// ---- The monthly report itself ----------------------------------------------

const JOB = slice(REPORT, "const pad2 = ", "// ---- Per-user data") + slice(REPORT, "const lastDayOf = ", "async function loadUserExpenses(")
  + slice(REPORT, "// Every figure the report may use", "async function warmUpGemma") + slice(REPORT, "async function askGemma(", "// ---- What this run did");
const job = (scope = {}) => evaluate(JOB, { console: { warn() {}, log() {} }, ...scope },
  ["priorMonth", "reportDay", "periodFor", "lastDayOf", "summarize", "sameFigures", "changeFrom", "countedReport", "buildSuggestionPrompt", "suggestionProblem", "suggest"]);

test("a month is written on the evening of its last day, and looked at again on every evening after", () => {
  const { reportDay, periodFor, lastDayOf } = job();
  const at = (...a) => periodFor(reportDay(new Date(...a)));
  assert.equal(at(2031, 0, 31, 17, 59), "2030-12", "not before the evening");
  assert.equal(at(2031, 0, 31, 18, 0), "2031-01");
  assert.equal(at(2031, 0, 31, 23, 59), "2031-01");
  assert.equal(at(2031, 1, 1, 6, 0), "2031-01", "the next morning makes up for an evening it was off");
  assert.equal(at(2031, 1, 14, 20, 0), "2031-01");
  assert.equal(at(2031, 1, 28, 18, 0), "2031-02", "a short month");
  assert.equal(at(2032, 1, 28, 18, 0), "2032-01");
  assert.equal(at(2032, 1, 29, 18, 0), "2032-02", "a leap year");
  assert.equal(at(2031, 11, 31, 18, 0), "2031-12");
  assert.equal(at(2032, 0, 1, 8, 0), "2031-12", "over the new year");
  assert.equal(lastDayOf("2032-02"), "2032-02-29");
});

const buy = (occurred_at, amount, category = "Food") => ({ occurred_at, amount: String(amount), category });
test("its figures are counted in code, and a month with nothing before it is not compared", () => {
  const { summarize, sameFigures, countedReport } = job();
  const rows = [buy("2031-03-02", 0.1), buy("2031-03-31", 0.2), buy("2031-03-09", 60, "Housing"), buy("2031-03-10", -10, "Housing"), buy("2031-02-28", 40)];
  const f = summarize(rows, "2031-03", "2031-02", 5.99);
  assert.deepEqual(f, { total: 50.3, prior_total: 40, category_totals: { Food: 0.3, Housing: 50 }, subscriptions_monthly: 5.99 });
  assert.equal(countedReport(f, "2031-03"), "You spent $50.30 in March 2031. The most went on Housing, $50.00, then Food, $0.30. That is $10.30 more than February 2031, when you spent $40.00. Your bills and subscriptions come to $5.99 a month.");
  const first = summarize(rows.slice(0, 4), "2031-03", "2031-02", 0);
  assert.equal(first.prior_total, null);
  assert.equal(countedReport(first, "2031-03"), "You spent $50.30 in March 2031. The most went on Housing, $50.00, then Food, $0.30.");
  // The database gives an object back in its own order.
  assert.ok(sameFigures({ ...f, category_totals: { Housing: 50, Food: 0.3 } }, f));
  assert.ok(!sameFigures({ ...f, category_totals: { Housing: 50, Food: 0.31 } }, f));
  assert.ok(!sameFigures(null, f), "one written before figures were kept is written again");
});

test("the model only adds a suggestion, and one that states anything about the month is not used", async () => {
  const { suggestionProblem, summarize, buildSuggestionPrompt } = job();
  for (const s of ["You could plan a few meals at home before the week starts.", "Try checking which subscriptions you still use, and cancel any you don't."]) assert.equal(suggestionProblem(s), null, s);
  for (const s of ["", "Try to keep food under $300.", "Aim to cut shopping by ten percent.", "Shopping was your biggest category, so plan it.", "Your food spending went up, so cook at home.",
    "Put what you save into an index fund.", "Two lines\nof advice.", "Plan ahead. ".repeat(40)]) assert.ok(suggestionProblem(s), s.slice(0, 50));
  const f = summarize([buy("2031-03-02", 582.3)], "2031-03", "2031-02", 25);
  assert.match(buildSuggestionPrompt(f, "2031-03"), /Spent on: Food \(\$582\.30\)/);
  const run = (answer) => job({ GEMMA_ENDPOINT: "x", GEMMA_MODEL: "m", GEMMA_TIMEOUT_MS: 1, fetchWithTimeout: async () => { if (!answer) throw new Error("fetch failed"); return { ok: true, json: async () => ({ done_reason: "stop", ...answer }) }; } }).suggest(f, "2031-03");
  assert.equal(await run({ response: " Plan a few meals ahead. " }), "Plan a few meals ahead.");
  assert.equal(await run({ response: "Plan meals \u2014 it helps." }), "Plan meals, it helps.");
  assert.equal(await run({ response: "Plan a few meals", done_reason: "length" }), "", "cut off part way");
  assert.equal(await run({ response: "Spend $50 less." }), "");
  assert.equal(await run(null), "", "the report stands without it");
});

test("the job writes only the months whose figures moved, and says when it could not finish", async () => {
  const code = slice(REPORT, "async function main() {", "main().catch(");
  const run = async (people, { have = [], broken = [], day = "2031-03-31", max = 20, idea = "Plan ahead.", up = true } = {}) => {
    const wrote = [], status = [], proc = { env: { REPORT_DAY: day }, exitCode: 0 };
    let warmed = 0;
    await evaluate(slice(REPORT, "const pad2 = ", "// ---- Per-user data") + slice(REPORT, "const lastDayOf = ", "async function loadUserExpenses(") + slice(REPORT, "// Every figure the report may use", "// ---- The suggestion") + code, {
      process: proc, console: { log() {}, warn() {} }, requireEnv() {}, MAX_REPORTS_PER_RUN: max, monthlyAmount: (s) => s.amount,
      loadUserIds: async (period) => { assert.equal(period, "2031-03"); return Object.keys(people); },
      loadUserExpenses: async (id) => people[id], loadUserSubscriptions: async () => [],
      sbGetAll: async () => have, warmUpGemma: async () => { warmed++; if (!up) throw new Error("fetch failed"); }, suggest: async () => idea,
      sbUpsert: async (t, rows) => { if (broken.includes(rows[0].figures.total)) throw new Error("HTTP 500"); wrote.push(...rows); }, reportStatus: async (...a) => { status.push(a); },
    }, ["main"]).main();
    return { rows: wrote, wrote: wrote.map((r) => [r.user_id, r.period, r.figures.total]), status: status[0], code: proc.exitCode, warmed };
  };
  const people = { a: [buy("2031-03-02", 10)], b: [buy("2031-03-02", 20)], c: [buy("2031-03-02", 5), buy("2031-03-03", -5)] };
  const kept = { user_id: "a", generated_by: "counted+gemma", figures: { total: 10, prior_total: null, category_totals: { Food: 10 }, subscriptions_monthly: 0 } };
  const r = await run(people, { have: [kept] });
  assert.deepEqual([r.wrote, r.code, r.warmed], [[["b", "2031-03", 20]], 0, 1], "a has not changed, and c came to nothing");
  assert.deepEqual(r.status.slice(0, 2), ["ok", "2031-03 is up to date"]);
  assert.equal((await run({ a: people.a }, { have: [kept], day: "2031-04-12" })).warmed, 0, "nothing to write, so the model is left alone");
  assert.deepEqual([r.rows[0].report, r.rows[0].generated_by], ["You spent $20.00 in March 2031. The most went on Food, $20.00.\n\nPlan ahead.", "counted+gemma"]);
  const alone = await run({ a: people.a }, { up: false });
  assert.deepEqual([alone.rows[0].report, alone.rows[0].generated_by, alone.code], ["You spent $10.00 in March 2031. The most went on Food, $10.00.", "counted", 0], "with the model down it is still there that evening");
  const bare = { ...kept, generated_by: "counted" };
  assert.equal((await run({ a: people.a }, { have: [bare] })).rows[0].generated_by, "counted+gemma", "the next evening adds the suggestion");
  assert.equal((await run({ a: people.a }, { have: [bare], idea: "" })).rows.length, 0);
  const part = await run(people, { broken: [10] });
  assert.deepEqual([part.wrote, part.code, part.status[0]], [[["b", "2031-03", 20]], 3, "degraded"]);
  const full = await run(people, { max: 1 });
  assert.deepEqual([full.wrote.length, full.code], [1, 3], "the rest an hour later");
});

test("the server asks once an evening, makes up one it was off for, and tries hourly until it works", () => {
  const code = slice(read("tools/sync-server.sh"), 'REPORT_DONE="$RUN_DIR/.monthly-report-done-for"', "schedules_note() {");
  const dir = mkdtempSync(join(tmpdir(), "report-"));
  writeFileSync(join(dir, ".env.deal-agent"), "");
  const go = (clock, exit) => {
    writeFileSync(join(dir, "run-monthly-report.sh"), `echo "$REPORT_DAY"\nexit ${exit}\n`);
    const date = `date() { if [ "$1" = "+%H %Y-%m-%d" ]; then echo "${clock}"; else command date "$@"; fi; }`;
    return spawnSync("/bin/bash", ["-uc", `${date}\nsay() { :; }\nRUN_DIR="${dir}"\n${code}\nrun_report_if_due`], { encoding: "utf8" }).stdout.trim();
  };
  const hourAgo = () => utimesSync(join(dir, ".monthly-report-tried"), new Date(Date.now() - 3600_000), new Date(Date.now() - 3600_000));
  assert.equal(go("09 2031-03-01", 3), "2031-02-28", "that morning still belongs to the evening before");
  assert.equal(go("09 2031-03-01", 0), "", "asked again within the hour");
  hourAgo();
  assert.equal(go("08 2031-03-01", 0), "2031-02-28", "08 must be read as a number");
  hourAgo();
  assert.equal(go("17 2031-03-01", 0), "", "asked again after it had worked");
  assert.equal(go("18 2031-03-01", 0), "2031-03-01");
  hourAgo();
  assert.equal(go("02 2031-03-02", 0), "", "after midnight it is the same evening");
  assert.equal(readFileSync(join(dir, ".monthly-report-done-for"), "utf8").trim(), "2031-03-01");
  rmSync(join(dir, ".env.deal-agent"));
  assert.equal(go("19 2031-03-05", 0), "");
  rmSync(dir, { recursive: true });
});

test("nothing the job calls is missing from it", () => {
  const defined = new Set([...REPORT.matchAll(/(?:function\s+|const\s+|let\s+)([A-Za-z_]\w*)/g)].map((m) => m[1]));
  const code = REPORT.replace(/^\s*\/\/.*$/gm, "").replace(/`(?:[^`\\]|\\.)*`|"(?:[^"\\\n]|\\.)*"/g, "");
  const called = new Set([...code.matchAll(/(?<![.\w])([a-z]\w*)\(/g)].map((m) => m[1]));
  const known = new Set(["if", "for", "while", "switch", "catch", "return", "function", "fetch", "setTimeout", "clearTimeout", "async", "of", "in", "await", "typeof"]);
  assert.deepEqual([...called].filter((c) => c.length > 1 && !defined.has(c) && !known.has(c)), []);
});
