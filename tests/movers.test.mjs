// The market-wide movers: which day a list is about, what qualifies when the
// list has no volumes, and how a list that has stopped coming in is noticed.
// Runs the REAL job against made-up data. Every symbol and figure is invented.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP, read, slice, evaluate } from "./source.mjs";

const AGENT = read("tools/price-agent.js");
const DAY = 86400000;

function run(scenario, env = { MOVERS_ONLY: "1" }) {
  const dir = mkdtempSync(join(tmpdir(), "movers-"));
  const scenarioPath = join(dir, "scenario.json");
  const logPath = join(dir, "log.json");
  writeFileSync(scenarioPath, JSON.stringify(scenario));
  const out = spawnSync(process.execPath, ["--import", new URL("./agent-net.mjs", import.meta.url).pathname, "tools/price-agent.js"], {
    encoding: "utf8",
    env: {
      PATH: process.env.PATH, TZ: "UTC",
      SUPABASE_URL: "https://fake.supabase.test", SUPABASE_SERVICE_ROLE_KEY: "fake",
      TAVILY_API_KEY: "fake", GEMINI_API_KEY: "fake", FINNHUB_API_KEY: "fake", ALPHA_VANTAGE_API_KEY: "fake",
      FAKE_NET_SCENARIO: scenarioPath, FAKE_NET_LOG: logPath, ...env,
    },
  });
  const log = JSON.parse(readFileSync(logPath, "utf8"));
  const posted = (table) => log.filter((e) => e.path === `/rest/v1/${table}` && e.method === "POST").flatMap((e) => e.body);
  return { code: out.status, log, posted, text: out.stdout + out.stderr,
    movers: posted("market_movers").map((r) => `${r.trade_date} ${r.category} ${r.rank} ${r.symbol}`) };
}
const calls = (r, host) => r.log.filter((e) => e.host === host).length;

const row = (ticker, pct, volume = "900000", price = "20.0") =>
  ({ ticker, price, change_amount: "1", change_percentage: `${pct}%`, volume });
// 00:20 New York time on Wednesday Dec 23, two hours after Tuesday's list.
const NIGHT = "2026-12-23T05:20:00.000Z";
const list = (stamp, gainers, losers = []) => ({ last_updated: stamp, top_gainers: gainers, top_losers: losers });
const quoteAt = (iso, dp) => ({ c: 20, d: 1, dp, h: 21, l: 19, o: 19, pc: 19, t: Date.parse(iso) / 1000 });
const TUE_CLOSE = "2026-12-22T21:00:00.000Z";

const day = evaluate(
  slice(AGENT, "const nthWeekday = ", "// Minutes after the 16:00 ET close")
  + slice(AGENT, "const dayBefore = ", "// With no volume to go on"),
  {}, ["listTradeDate", "lastClosedSession"]);

test("a list is dated by its own stamp, never by when it was fetched", () => {
  assert.equal(day.listTradeDate("2026-12-21 22:20:39 US/Eastern"), "2026-12-21");
  assert.equal(day.listTradeDate("2026-12-22 09:00:00 US/Eastern"), "2026-12-21", "before the close it is still the session before");
  assert.equal(day.listTradeDate("2026-12-21 08:00:00 US/Eastern"), "2026-12-18", "a Monday morning is still Friday's");
  assert.equal(day.listTradeDate("2026-12-25 22:20:00 US/Eastern"), "2026-12-24", "Christmas is not a trading day");
  for (const bad of ["", null, undefined, "yesterday", "2026-99-99 22:00:00"]) assert.equal(day.listTradeDate(bad), null);
});

test("the last finished session follows New York time, weekends and holidays", () => {
  const at = (iso) => day.lastClosedSession(new Date(iso));
  assert.equal(at("2026-12-22T20:59:00Z"), "2026-12-21");
  assert.equal(at("2026-12-22T21:00:00Z"), "2026-12-22");
  assert.equal(at(NIGHT), "2026-12-22");
  assert.equal(at("2026-12-28T13:00:00Z"), "2026-12-24", "Monday morning after Christmas on a Friday");
});

test("overnight, the day's list is stored under its own day", () => {
  const r = run({ now: NIGHT, movers: list("2026-12-22 22:20:39 US/Eastern", [row("ZZUP", 40)], [row("ZZDN", -30)]) });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.movers, ["2026-12-22 gainer 1 ZZUP", "2026-12-22 loser 1 ZZDN"]);
  assert.equal(r.posted("agent_run_status").length, 0, "it must not write over another job's status row");
});

test("a list that is not out yet is not stored under today's date, and is tried again", () => {
  const r = run({ now: NIGHT, movers: list("2026-12-21 22:20:39 US/Eastern", [row("ZZOLD", 40)]) });
  assert.equal(r.code, 3);
  assert.deepEqual(r.movers, ["2026-12-21 gainer 1 ZZOLD"], "a day that was missed is still filled in, correctly dated");
  const again = run({ now: NIGHT, movers: list("2026-12-21 22:20:39 US/Eastern", [row("ZZOLD", 40)]), stored: [{ trade_date: "2026-12-21", symbol: "ZZOLD" }] });
  assert.equal(again.code, 3);
  assert.deepEqual(again.movers, []);
  const undated = run({ now: NIGHT, movers: { top_gainers: [row("ZZUP", 40)], top_losers: [] } });
  assert.equal(undated.code, 3);
  assert.deepEqual(undated.movers, [], "a list with no date was stored under a guessed one");
});

test("a day already stored costs no call at all", () => {
  const r = run({ now: NIGHT, stored: [{ trade_date: "2026-12-22", symbol: "ZZUP" }] });
  assert.equal(r.code, 0);
  assert.equal(calls(r, "www.alphavantage.co") + calls(r, "finnhub.io"), 0);
});

test("with volumes given, thin trading is still left out and nothing extra is asked", () => {
  const r = run({ now: NIGHT, movers: list("2026-12-22 22:20:39 US/Eastern", [row("ZZTHN", 90, "60000"), row("ZZUP", 40), row("ZZZERO", 39, "0")]) });
  assert.deepEqual(r.movers, ["2026-12-22 gainer 1 ZZUP"]);
  assert.equal(r.log.filter((e) => e.path.endsWith("/quote")).length, 0);
});

test("a list with no volumes keeps only the moves a second source shows for that day", () => {
  const r = run({
    now: NIGHT,
    movers: list("2026-12-22 22:20:39 US/Eastern",
      [row("ZZREAL", 40, "0"), row("ZZJUNK", 38, "0"), row("ZZSTAL", 37, "0"), row("ZZFLIP", 36, "0"), row("ZZNONE", 35, "0"), row("ZZLOW", 34, "0", "0.4"), row("ZZABW", 33, "0")],
      [row("ZZDN", -30, "0")]),
    quotes: {
      ZZREAL: quoteAt(TUE_CLOSE, 41.5), ZZJUNK: quoteAt(TUE_CLOSE, 0.2), ZZSTAL: quoteAt("2026-12-18T21:00:00.000Z", 37),
      ZZFLIP: quoteAt(TUE_CLOSE, -36), ZZLOW: quoteAt(TUE_CLOSE, 34), ZZABW: quoteAt(TUE_CLOSE, 33), ZZDN: quoteAt(TUE_CLOSE, -29),
    },
  });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.movers, ["2026-12-22 gainer 1 ZZREAL", "2026-12-22 loser 1 ZZDN"]);
  assert.ok(r.posted("market_movers").every((m) => m.volume === null), "an unknown volume was stored as 0");
});

test("checking a list with no volumes is capped", () => {
  const twenty = Array.from({ length: 20 }, (_, i) => row(`ZZ${String.fromCharCode(65 + i)}`, 60 - i, "0"));
  const r = run({ now: NIGHT, movers: list("2026-12-22 22:20:39 US/Eastern", twenty, twenty.map((m) => ({ ...m, change_percentage: "-20%" }))), quotes: {} });
  assert.equal(r.code, 0, "nothing qualified, and asking again would say the same");
  assert.equal(r.log.filter((e) => e.path.endsWith("/quote")).length, 24);
});

test("the evening job fetches no movers, and says so when the list has stopped", () => {
  const evening = (newest) => run({ now: "2026-12-22T22:10:00.000Z", stored: newest ? [{ trade_date: newest, symbol: "ZZUP" }] : [] }, { RECAP_ONLY: "1" });
  const status = (r) => r.posted("agent_run_status")[0];
  const fine = evening("2026-12-21");
  assert.equal(calls(fine, "www.alphavantage.co"), 0);
  assert.doesNotMatch(status(fine).detail || "", /movers/);
  const stopped = evening("2026-12-07");
  assert.notEqual(status(stopped).status, "ok");
  assert.match(status(stopped).detail, /movers list is 11 trading days behind/);
  assert.match(status(evening(null)).detail, /behind/, "a list that has never come in is not fine either");
  const off = run({ now: "2026-12-22T22:10:00.000Z", stored: [] }, { RECAP_ONLY: "1", ALPHA_VANTAGE_API_KEY: "" });
  assert.doesNotMatch(status(off).detail || "", /movers/, "switched off is not broken");
});

test("the server asks overnight only, once a day, and hourly until it works", () => {
  const SYNC = read("tools/sync-server.sh");
  const code = slice(SYNC, 'MOVERS_DONE="$RUN_DIR/.movers-done-on"', "schedules_note() {");
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  writeFileSync(join(dir, ".env.deal-agent"), "");
  const go = (clock, exit) => {
    writeFileSync(join(dir, "run-market-movers.sh"), `echo ran\nexit ${exit}\n`);
    return spawnSync("/bin/bash", ["-uc", `date() { echo "${clock}"; }\nsay() { :; }\nRUN_DIR="${dir}"\n${code}\nrun_movers_if_due`], { encoding: "utf8" }).stdout.trim();
  };
  const hourAgo = () => utimesSync(join(dir, ".movers-tried"), new Date(Date.now() - DAY / 24), new Date(Date.now() - DAY / 24));
  for (const clock of ["1 00 2026-12-21", "7 03 2026-12-27", "3 09 2026-12-23", "2 22 2026-12-22"]) assert.equal(go(clock, 0), "", clock);
  assert.equal(go("3 00 2026-12-23", 3), "ran");
  assert.equal(go("3 00 2026-12-23", 3), "", "asked again within the hour");
  hourAgo();
  assert.equal(go("3 08 2026-12-23", 0), "ran", "08 must be read as a number");
  hourAgo();
  assert.equal(go("3 08 2026-12-23", 0), "", "asked again after it had worked");
  assert.equal(go("4 00 2026-12-24", 0), "ran");
  rmSync(join(dir, ".env.deal-agent"));
  hourAgo();
  assert.equal(go("5 00 2026-12-25", 0), "");
  assert.ok(existsSync(new URL("../tools/run-market-movers.sh", import.meta.url)));
});

test("the card's date line says when the list has fallen behind", () => {
  const { moversDateLine } = evaluate(slice(APP, "const MOVERS_BEHIND_WARN_DAYS = 3;", "function renderMarketMovers() {"),
    { recapDateLabel: (d) => d }, ["moversDateLine"]);
  const recaps = ["2026-12-22", "2026-12-21", "2026-12-18", "2026-12-17"].map((trade_date) => ({ trade_date }));
  assert.equal(moversDateLine("2026-12-22", recaps), "2026-12-22");
  assert.match(moversDateLine("2026-12-21", recaps), /most recent list/);
  assert.match(moversDateLine("2026-12-07", recaps), /No newer list has come in for 4 trading days, so this is out of date/);
});
