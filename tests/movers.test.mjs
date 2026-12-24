// The day's biggest movers: every large company is priced after the close, the
// biggest moves are kept, and a list that stops coming in is noticed. Runs the
// REAL job against made-up prices.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import { APP, read, slice, evaluate } from "./source.mjs";

const AGENT = read("tools/price-agent.js");
const DAY = 86400000;
const LARGE = createRequire(import.meta.url)("../tools/large-companies.js");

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
      TAVILY_API_KEY: "fake", GEMINI_API_KEY: "fake", FINNHUB_API_KEY: "fake",
      FAKE_NET_SCENARIO: scenarioPath, FAKE_NET_LOG: logPath, ...env,
    },
  });
  const log = JSON.parse(readFileSync(logPath, "utf8"));
  const posted = (table) => log.filter((e) => e.path === `/rest/v1/${table}` && e.method === "POST").flatMap((e) => e.body);
  return { code: out.status, log, posted, text: out.stdout + out.stderr,
    movers: posted("market_movers").map((r) => `${r.trade_date} ${r.category} ${r.rank} ${r.symbol}`) };
}
const calls = (r, host) => r.log.filter((e) => e.host === host).length;

// 17:20 New York time on Tuesday Dec 22, and 00:20 that night.
const EVENING = "2026-12-22T22:20:00.000Z", NIGHT = "2026-12-23T05:20:00.000Z";
const TUE_CLOSE = "2026-12-22T21:00:00.000Z";
const quote = (dp, { at = TUE_CLOSE, pc = 100, o = 100 } = {}) => ({ c: pc * (1 + dp / 100), d: dp, dp, h: 1, l: 1, o, pc, t: Date.parse(at) / 1000 });
// Every company flat, apart from the ones named.
const prices = (named = {}, rest = () => quote(0)) => ({ ...Object.fromEntries(Object.keys(LARGE).map((s) => [s, rest(s)])), ...named });

const day = evaluate(
  slice(AGENT, "const nthWeekday = ", "// Minutes after the 16:00 ET close")
  + slice(AGENT, "const dayBefore = ", "// Finnhub can go on giving"),
  {}, ["lastClosedSession"]);

test("the last finished session follows New York time, weekends and holidays", () => {
  const at = (iso) => day.lastClosedSession(new Date(iso));
  assert.equal(at("2026-12-22T20:59:00Z"), "2026-12-21");
  assert.equal(at("2026-12-22T21:00:00Z"), "2026-12-22");
  assert.equal(at(NIGHT), "2026-12-22");
  assert.equal(at("2026-12-28T13:00:00Z"), "2026-12-24", "Monday morning after Christmas on a Friday");
});

test("the biggest five each way are kept, ranked, under the day they are about", () => {
  const up = { NVDA: 9, WMT: 7.5, KO: 6, HD: 5, DIS: 4, PG: 3 }, down = { TSLA: -8, UNH: -7, NKE: -2 };
  const quotes = prices(Object.fromEntries(Object.entries({ ...up, ...down }).map(([s, dp]) => [s, quote(dp)])));
  for (const now of [EVENING, NIGHT]) {
    const r = run({ now, quotes });
    assert.equal(r.code, 0, r.text);
    assert.deepEqual(r.movers, ["NVDA", "WMT", "KO", "HD", "DIS"].map((s, i) => `2026-12-22 gainer ${i + 1} ${s}`)
      .concat(["TSLA", "UNH", "NKE"].map((s, i) => `2026-12-22 loser ${i + 1} ${s}`)), "a flat day is not a move either way");
    assert.equal(r.posted("agent_run_status").length, 0, "it must not write over another job's status row");
    assert.deepEqual([r.posted("market_movers")[0].company_name, r.posted("market_movers")[0].volume], ["Nvidia", null]);
  }
  const every = run({ now: EVENING, quotes }).log.filter((e) => e.path.endsWith("/quote")).map((e) => new URLSearchParams(e.query).get("symbol"));
  assert.deepEqual(every, Object.keys(LARGE), "one price each, the same list whoever follows what");
});

test("a price that is not about that day, or looks like a split, is not a move", () => {
  const r = run({ now: EVENING, quotes: prices({
    NVDA: quote(5), AMD: quote(40, { at: "2026-12-21T21:00:00.000Z" }), WMT: { c: 0, d: null, dp: null, h: 0, l: 0, o: 0, pc: 0, t: 0 },
    NFLX: quote(-90, { o: 10.1 }), GOOGL: quote(-50.5, { o: 49.8 }), TGT: quote(-34, { o: 67 }), KO: quote(101, { o: 200 }),
  }) });
  assert.equal(r.code, 0, r.text);
  assert.deepEqual(r.movers, ["2026-12-22 gainer 1 NVDA", "2026-12-22 loser 1 TGT"]);
  assert.match(r.text, /No price for 2026-12-22.*AMD, WMT/);
  assert.match(r.text, /likely split: GOOGL, KO, NFLX/);
});

test("too few answers store nothing and are tried again, without hammering a service that is down", () => {
  const names = Object.keys(LARGE);
  const missing = (n) => run({ now: EVENING, quotes: prices({ NVDA: quote(5) }, (s) => (names.indexOf(s) < n && s !== "NVDA" ? { c: 0 } : quote(0))) });
  const many = missing(80);
  assert.deepEqual([many.code, many.movers], [3, []]);
  assert.equal(missing(30).code, 0, "a few that no longer trade are expected");
  const down = run({ now: EVENING, quotesDown: 401 });
  assert.deepEqual([down.code, down.movers], [3, []]);
  assert.equal(calls(down, "finnhub.io"), 5);
});

test("a day already stored asks for no prices", () => {
  const r = run({ now: NIGHT, stored: [{ trade_date: "2026-12-22", symbol: "NVDA" }] });
  assert.equal(r.code, 0);
  assert.equal(calls(r, "finnhub.io"), 0);
});

test("a headline has to be about the company, not a word that is also its ticker", () => {
  const story = (headline, i) => ({ headline, url: `https://news.example/${i}`, source: "news.example", datetime: 100 - i, summary: "" });
  const r = run({ now: EVENING, quotes: prices({ ALL: quote(6), IT: quote(5), NVDA: quote(4), COST: quote(3) }), news: {
    ALL: ["Stocks all fall as rates rise", "Insurers gain", "Banks gain", "Oil gains", "Allstate raises its outlook"].map(story),
    IT: ["Why IT spending is rising"].map((h) => story(h, 20)),
    NVDA: ["NVDA leads chip makers higher"].map((h) => story(h, 30)),
    COST: ["The cost of living is up"].map((h) => story(h, 40)),
  } });
  assert.deepEqual(r.posted("market_movers").map((m) => [m.symbol, m.headline?.title ?? null]), [
    ["ALL", "Allstate raises its outlook"], ["IT", null], ["NVDA", "NVDA leads chip makers higher"], ["COST", null]]);
});

test("the list is large companies only, one each, in a form Finnhub and headlines use", () => {
  const symbols = Object.keys(LARGE), names = Object.values(LARGE);
  assert.ok(symbols.length > 450 && symbols.length < 600);
  for (const s of symbols) assert.match(s, /^[A-Z]{1,5}(\.[A-Z])?$/);
  assert.equal(new Set(names).size, names.length, "one ticker per company");
  for (const n of names) assert.doesNotMatch(n, /\b(Inc\.|Corporation|Corp\.|Holdings|plc)$/i, n);
  assert.deepEqual([...symbols].sort(), symbols);
});

test("the evening job finds no movers itself, and says so when the list has stopped", () => {
  const evening = (newest) => run({ now: "2026-12-22T22:10:00.000Z", stored: newest ? [{ trade_date: newest, symbol: "NVDA" }] : [] }, { RECAP_ONLY: "1" });
  const status = (r) => r.posted("agent_run_status")[0];
  assert.deepEqual(evening("2026-12-22").movers, []);
  assert.doesNotMatch(status(evening("2026-12-21")).detail || "", /movers/, "one evening late is tried again on its own");
  const stopped = evening("2026-12-07");
  assert.notEqual(status(stopped).status, "ok");
  assert.match(status(stopped).detail, /movers list is 11 trading days behind/);
  assert.match(status(evening(null)).detail, /behind/, "a list that has never come in is not fine either");
});

test("the server asks between the close and the next open, once a trading day, and hourly until it works", () => {
  const SYNC = read("tools/sync-server.sh");
  const code = slice(SYNC, 'MOVERS_DONE="$RUN_DIR/.movers-done-for"', "# The monthly report (monthly-report.js)");
  const dir = mkdtempSync(join(tmpdir(), "sync-"));
  writeFileSync(join(dir, ".env.deal-agent"), "");
  const go = (clock, exit) => {
    writeFileSync(join(dir, "run-market-movers.sh"), `echo ran\nexit ${exit}\n`);
    const date = `date() { if [ "$1" = "+%u %H %Y-%m-%d" ]; then echo "${clock}"; else command date "$@"; fi; }`;
    return spawnSync("/bin/bash", ["-uc", `${date}\nsay() { :; }\nRUN_DIR="${dir}"\n${code}\nrun_movers_if_due`], { encoding: "utf8" }).stdout.trim();
  };
  const hourAgo = () => utimesSync(join(dir, ".movers-tried"), new Date(Date.now() - DAY / 24), new Date(Date.now() - DAY / 24));
  for (const clock of ["1 08 2026-12-21", "2 09 2026-12-22", "2 16 2026-12-22", "6 17 2026-12-26", "7 03 2026-12-27", "7 20 2026-12-27"]) assert.equal(go(clock, 0), "", clock);
  assert.equal(go("2 17 2026-12-22", 3), "ran");
  assert.equal(go("2 17 2026-12-22", 3), "", "asked again within the hour");
  hourAgo();
  assert.equal(go("3 08 2026-12-23", 0), "ran", "the morning after is still about the day before, and 08 is a number");
  hourAgo();
  assert.equal(go("3 08 2026-12-23", 0), "", "asked again after it had worked");
  assert.equal(go("3 17 2026-12-23", 0), "ran", "the next evening is a new day");
  hourAgo();
  assert.equal(go("6 02 2026-12-26", 0), "ran", "Saturday morning is still Friday's");
  rmSync(join(dir, ".env.deal-agent"));
  hourAgo();
  assert.equal(go("1 18 2026-12-28", 0), "");
  assert.ok(existsSync(new URL("../tools/run-market-movers.sh", import.meta.url)));
});

test("the card's date line says when the list has fallen behind", () => {
  const { moversDateLine } = evaluate(slice(APP, "const MOVERS_BEHIND_WARN_DAYS = 2;", "function renderMarketMovers() {"),
    { recapDateLabel: (d) => d }, ["moversDateLine"]);
  const recaps = ["2026-12-22", "2026-12-21", "2026-12-18", "2026-12-17"].map((trade_date) => ({ trade_date }));
  assert.equal(moversDateLine("2026-12-22", recaps), "2026-12-22");
  assert.match(moversDateLine("2026-12-21", recaps), /most recent list/);
  assert.match(moversDateLine("2026-12-07", recaps), /No newer list has come in for 4 trading days, so this is out of date/);
});
