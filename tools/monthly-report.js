#!/usr/bin/env node
// ============================================================================
// Monthly spending report generator (server-machine script, same shape as
// tools/deal-agent.js). Runs alongside Ollama, talks to Gemma over localhost.
//
// Unlike deal-agent.js, this reads REAL personal financial data (per user),
// which is exactly why it has to run self-hosted rather than against any
// third-party API - see the privacy discussion in the project history.
//
// What it does, for each person with spending in the month:
//   1. Reads that month's and the month before's purchases and their active
//      bills (service_role bypasses RLS, so every read names one person; never
//      two people's records in one prompt).
//   2. Works out every figure, and writes every sentence that states one, in
//      code. Gemma was tried for those: it called Shopping the biggest category
//      in a month where Housing was, with both amounts right.
//   3. Asks Gemma for one suggestion to end on, with no figures in it. With no
//      model, or no usable suggestion, the report stands without one.
//   4. Saves one row per (user_id, period), with the figures it was written
//      from. A month whose figures have not changed since is left alone.
//
// When: sync-server.sh runs it once an evening, after 18:00 on this machine's
// clock (run_report_if_due). On the last day of a month it writes that month;
// on every other evening it looks back at the month before, because a bank
// sends the last few purchases days later, and rewrites it only if the figures
// have moved. The older job on the 1st runs the same thing and finds it done.
//
// Setup: same tools/.env.deal-agent file as deal-agent.js (SUPABASE_URL,
// SUPABASE_SERVICE_ROLE_KEY, GEMMA_ENDPOINT, GEMMA_MODEL).
//   node tools/monthly-report.js
//   DRY_RUN=1 node tools/monthly-report.js              # prints, writes nothing
//   REPORT_DAY=2026-11-30 node tools/monthly-report.js  # as if on that evening
// ============================================================================

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const GEMMA_ENDPOINT = process.env.GEMMA_ENDPOINT;
const GEMMA_MODEL = process.env.GEMMA_MODEL || "gemma";
const DRY_RUN = !!process.env.DRY_RUN;

const FETCH_TIMEOUT_MS = 10000;
const GEMMA_TIMEOUT_MS = 60000; // generous - Gemma may need to cold-load, same as deal-agent.js
// At most this many written in one run. The sync job holds its lock meanwhile,
// and the rest are picked up an hour later.
const MAX_REPORTS_PER_RUN = 20;

function requireEnv() {
  const missing = ["SUPABASE_URL", "GEMMA_ENDPOINT"].filter((k) => !process.env[k]);
  if (!DRY_RUN) missing.push(...(!SERVICE_ROLE_KEY ? ["SUPABASE_SERVICE_ROLE_KEY"] : []));
  if (missing.length) {
    console.error(`Missing required env var(s): ${missing.join(", ")}`);
    process.exit(1);
  }
}

async function fetchWithTimeout(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---- Supabase REST helpers (PostgREST, no SDK dependency) ------------------
async function sbGet(path) {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase GET ${path} -> HTTP ${res.status}`);
  return res.json();
}

// Every row, a page at a time. PostgREST stops at its row limit without saying
// so, and with every account in one table the rows past it belong to whichever
// people happen to sort last. `order` must be unique, so no row repeats or is
// skipped between pages. The same helper is in price-agent.js.
async function sbGetAll(path, order, pageSize = 1000) {
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await sbGet(`${path}${path.includes("?") ? "&" : "?"}order=${order}&limit=${pageSize}&offset=${offset}`);
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

async function sbUpsert(table, rows, conflictCols) {
  if (DRY_RUN) {
    console.log(`[dry-run] would upsert ${rows.length} row(s) into ${table}:`);
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  const res = await fetchWithTimeout(
    `${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflictCols}`,
    {
      method: "POST",
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify(rows),
    }
  );
  if (!res.ok) throw new Error(`Supabase UPSERT ${table} -> HTTP ${res.status}: ${await res.text()}`);
}

// ---- Which month ------------------------------------------------------
// Local dates throughout: the last evening of a month is already the next month
// in UTC, which would have skipped the very month being written.
const pad2 = (n) => String(n).padStart(2, "0");
const localDate = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
function priorMonth(ym) {
  const [y, m] = ym.split("-").map(Number);
  return localDate(new Date(y, m - 2, 1)).slice(0, 7);
}
// The evening a run belongs to: before 18:00 it is still yesterday's.
const REPORT_HOUR = 18;
function reportDay(now) {
  return localDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (now.getHours() < REPORT_HOUR ? 1 : 0)));
}
// The month that evening reports on: its own on the last day, else the one before.
function periodFor(day) {
  const [y, m, d] = day.split("-").map(Number);
  const last = new Date(y, m, 0).getDate();
  return d === last ? day.slice(0, 7) : priorMonth(day.slice(0, 7));
}

// ---- Per-user data + aggregation ----------------------------------------
async function loadUserIds(period) {
  const rows = await sbGetAll(`expenses?select=user_id&occurred_at=gte.${period}-01&occurred_at=lte.${lastDayOf(period)}`, "id");
  return [...new Set(rows.map((r) => r.user_id).filter(Boolean))];
}
const lastDayOf = (ym) => localDate(new Date(Number(ym.slice(0, 4)), Number(ym.slice(5)), 0));

async function loadUserExpenses(userId, fromYm, toYm) {
  return sbGetAll(
    `expenses?select=amount,category,occurred_at&user_id=eq.${userId}&occurred_at=gte.${fromYm}-01&occurred_at=lte.${lastDayOf(toYm)}`, "id"
  );
}

async function loadUserSubscriptions(userId) {
  return sbGet(`subscriptions?select=name,amount,billing_cycle,is_active&user_id=eq.${userId}&is_active=eq.true`);
}

// The same four cycles as monthlyAmount() in app/subscriptions.js, which is
// what the figure beside the report on screen is worked out with. This one
// only knew yearly bills, so a $300 quarterly bill was written up as $300 a
// month next to a tile saying $100. tests/report-jobs.test.mjs compares them.
const MONTHS_PER_CYCLE = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12 };
function monthlyAmount(sub) {
  return Number(sub.amount || 0) / (MONTHS_PER_CYCLE[sub.billing_cycle] ?? 1);
}

// Every figure the report may use, worked out here and stored with it.
// `prior_total` is null when nothing was recorded the month before, which is not
// the same as nothing being spent: compared with $0, an ordinary month was once
// called "a major spike we should monitor closely".
function summarize(expenses, period, prevPeriod, subsMonthlyTotal) {
  const cents = (n) => Math.round(Number(n || 0) * 100);
  const byCategory = {};
  let total = 0, prior = 0, priorRows = 0;
  for (const e of expenses) {
    const ym = (e.occurred_at || "").slice(0, 7);
    if (ym === period) {
      total += cents(e.amount);
      const cat = e.category || "Uncategorized";
      byCategory[cat] = (byCategory[cat] || 0) + cents(e.amount);
    } else if (ym === prevPeriod) {
      prior += cents(e.amount);
      priorRows++;
    }
  }
  return {
    total: total / 100,
    prior_total: priorRows ? prior / 100 : null,
    category_totals: Object.fromEntries(Object.entries(byCategory).map(([k, c]) => [k, c / 100])),
    subscriptions_monthly: subsMonthlyTotal,
  };
}
// The same figures whatever order the database hands them back in.
function sameFigures(a, b) {
  const flat = (f) => JSON.stringify([f.total, f.prior_total ?? null, f.subscriptions_monthly, Object.entries(f.category_totals || {}).sort(([x], [y]) => (x < y ? -1 : 1))]);
  return !!a && !!b && flat(a) === flat(b);
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const monthName = (ym) => `${MONTHS[Number(ym.slice(5)) - 1]} ${ym.slice(0, 4)}`;
const money = (n) => `${n < 0 ? "-" : ""}$${Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const ranked = (f) => Object.entries(f.category_totals).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
function changeFrom(f) {
  if (!(f.prior_total > 0)) return null;
  const by = Math.round((f.total - f.prior_total) * 100) / 100;
  return { by, percent: Math.round((by / f.prior_total) * 1000) / 10 };
}

// Everything the report states as a fact.
function countedReport(f, period) {
  const top = ranked(f).slice(0, 3).map(([name, n]) => `${name}, ${money(n)}`), change = changeFrom(f);
  return [
    `You spent ${money(f.total)} in ${monthName(period)}.`,
    top.length ? `The most went on ${top[0]}${top.length > 1 ? `, then ${top.slice(1).join(", and ")}` : ""}.` : "",
    change ? (change.by ? `That is ${money(Math.abs(change.by))} ${change.by > 0 ? "more" : "less"} than ${monthName(priorMonth(period))}, when you spent ${money(f.prior_total)}.` : `That is the same as ${monthName(priorMonth(period))}.`) : "",
    f.subscriptions_monthly > 0 ? `Your bills and subscriptions come to ${money(f.subscriptions_monthly)} a month.` : "",
  ].filter(Boolean).join(" ");
}

// ---- The suggestion ----------------------------------------------------
// Own copy of app/gemma.js's plainDashes(): a Node script and a browser
// module share no imports in this repo (same reason MARKET_INDEXES is
// duplicated in price-agent.js). Model output must never carry an em or en
// dash - the rule covers what a model writes back, not just what we write,
// and a real report shipped two of them. Applied at the boundary because
// telling a model not to use a character is not the same as it obeying.
function plainDashes(text) {
  if (typeof text !== "string") return "";
  return text
    .replace(/(\d)\s*[\u2013\u2014\u2015]\s*(\d)/g, "$1-$2")
    .replace(/(^|\n)[ \t]*[\u2013\u2014\u2015][ \t]*/g, "$1- ")
    // A comma, not a spaced hyphen: the hyphen version read as machine
    // output in a real shipped report.
    .replace(/\s*[\u2013\u2014\u2015]\s*/g, ", ")
    // A plain spaced HYPHEN does the same job and was not covered, so a model
    // writing "spending - like groceries" put the very punctuation this
    // function exists to remove straight into a stored, displayed string.
    // Spaces and tabs only, never \s: that class includes the newline, which
    // collapsed "- first\n- second" into one line and ate the second marker.
    // Letters on both sides, so a range and a money span are left alone.
    .replace(/([A-Za-z])[ \t]+-[ \t]+(?=[A-Za-z])/g, "$1, ")
    .replace(/,[\s,]*,/g, ",")
    .replace(/\s+,/g, ",");
}
function buildSuggestionPrompt(f, period) {
  return [
    "Below is what one person spent in a month. Write ONE friendly, practical",
    "suggestion for next month, in one or two short sentences of plain words.",
    "It must be about everyday spending: something to plan, check or try.",
    "Never mention an amount, a number or a percentage. Do not say which",
    "category was biggest, or that anything went up or down: they already know.",
    "Never mention investing, loans or credit. Never use an em dash or en dash.",
    "Write only the suggestion.",
    "",
    `Spent on: ${ranked(f).map(([name, n]) => `${name} (${money(n)})`).join(", ")}`,
    `Bills and subscriptions: ${money(f.subscriptions_monthly)} a month`,
  ].join("\n");
}

// Why a suggestion can't be used, or null. It may not state anything about the
// month, because nothing here could check it.
function suggestionProblem(text) {
  if (!text) return "empty";
  if (text.length > 320 || /\n/.test(text)) return "too long";
  if (/[\d$%]|\bpercent\b|\b(half|twice|double[ds]?|triple[ds]?|dozens?|hundreds?|thousands?)\b/i.test(text)) return "states a figure";
  if (/\b(biggest|largest|highest|lowest|most|more than|less than|increased?|decreased?|rose|fell|went (up|down)|higher|lower|spike|surge)\b/i.test(text)) return "compares";
  if (/\b(invest\w*|stocks?|shares?|funds?|crypto\w*|loans?|borrow\w*|credit)\b/i.test(text)) return "off the subject";
  return null;
}

async function warmUpGemma() {
  const start = Date.now();
  const res = await fetchWithTimeout(GEMMA_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: GEMMA_MODEL, prompt: "ping", stream: false, think: false, keep_alive: "10m", options: { num_predict: 1 } }),
  }, GEMMA_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Gemma warm-up HTTP ${res.status}`);
  await res.json();
  console.log(`Gemma warm-up took ${((Date.now() - start) / 1000).toFixed(1)}s`);
}

async function askGemma(prompt) {
  const res = await fetchWithTimeout(GEMMA_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: GEMMA_MODEL,
      prompt,
      stream: false,
      // gemma4:e4b is a reasoning model and thinks by default, which can burn
      // the whole timeout before it writes anything; temperature 0 because a
      // report about real money has one correct set of figures. Both mirror
      // app/gemma.js, measured live 2026-09-03.
      think: false,
      keep_alive: "10m",
      options: { temperature: 0, num_predict: 160 },
    }),
  }, GEMMA_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Gemma HTTP ${res.status}`);
  const data = await res.json();
  // Cut off at the length limit is half a report.
  return typeof data.response === "string" && data.done_reason !== "length" ? plainDashes(data.response.trim()) : "";
}

// The suggestion, or "" when there is no usable one.
async function suggest(f, period) {
  try {
    const text = await askGemma(buildSuggestionPrompt(f, period));
    const problem = suggestionProblem(text);
    if (!problem) return text;
    console.warn(`suggestion not used: ${problem}`);
  } catch (err) {
    console.warn(`no suggestion: ${err.message}`);
  }
  return "";
}

// ---- What this run did, for the row every account can read -----------------
// The kind of failure, never its text: a refused request can quote a row back.
// The same function is in the other jobs (tests/security.test.mjs).
function crashKind(err) {
  const msg = String(err?.message ?? err ?? "");
  const http = /\bHTTP (\d{3})\b/.exec(msg);
  if (http) return `a request was refused (HTTP ${http[1]})`;
  if (err?.name === "AbortError" || /timed? ?out|fetch failed|ECONN[A-Z]+|ENOTFOUND|EAI_AGAIN/i.test(msg)) {
    return "a network request failed or timed out";
  }
  if (typeof err?.code === "string" && /^E[A-Z]+$/.test(err.code)) {
    return "a file on the server could not be read or written";
  }
  return "an unexpected error";
}

// Best effort: failing to report must never fail the report, or the other way.
async function reportStatus(status, detail, attempted, failed) {
  if (DRY_RUN) return console.log(`[dry-run] status ${status}: ${detail}`);
  try {
    await sbUpsert("agent_run_status", [{ agent: "monthly-report", status, detail, queries_attempted: attempted, queries_failed: failed, ran_at: new Date().toISOString() }], "agent");
  } catch (err) {
    console.error("status write failed:", err.message);
  }
}

// ---- Main ----------------------------------------------------------------
async function main() {
  requireEnv();

  const period = periodFor(process.env.REPORT_DAY || reportDay(new Date()));
  const prevPeriod = priorMonth(period);
  const userIds = await loadUserIds(period);
  console.log(`Reports for ${period}: ${userIds.length} with spending`);
  const have = new Map((await sbGetAll(`spending_insights?select=user_id,figures,generated_by&period=eq.${period}`, "id")).map((r) => [r.user_id, r]));

  let written = 0, failed = 0, left = 0, gemma = null;
  for (const userId of userIds) {
    try {
      const [expenses, subs] = await Promise.all([loadUserExpenses(userId, prevPeriod, period), loadUserSubscriptions(userId)]);
      const figures = summarize(expenses, period, prevPeriod, Math.round(subs.reduce((s, sub) => s + monthlyAmount(sub), 0) * 100) / 100);
      const before = have.get(userId), same = sameFigures(before?.figures, figures);
      // One left without a suggestion is offered another go the next evening.
      if (figures.total <= 0 || (same && before.generated_by !== "counted")) continue;
      if (written + failed >= MAX_REPORTS_PER_RUN) { left++; continue; }
      if (gemma === null) gemma = await warmUpGemma().then(() => true, (err) => { console.warn(`Gemma is not answering: ${err.message}`); return false; });
      const idea = gemma ? await suggest(figures, period) : "";
      if (same && !idea) continue;
      await sbUpsert("spending_insights", [{
        user_id: userId, period, figures, report: countedReport(figures, period) + (idea ? `\n\n${idea}` : ""),
        generated_by: idea ? "counted+gemma" : "counted", created_at: new Date().toISOString(),
      }], "user_id,period");
      written++;
    } catch (err) {
      failed++;
      console.warn(`[${userId}] failed: ${err.message}`);
    }
  }
  console.log(`${written} written, ${failed} failed, ${left} left for the next run`);
  await reportStatus(failed ? "degraded" : "ok", failed ? `Some reports for ${period} could not be written. They are tried again in an hour.` : `${period} is up to date`, 1, failed ? 1 : 0);
  // Not finished, so sync-server.sh asks again in an hour.
  if (failed || left) process.exitCode = 3;
}

main().catch(async (err) => {
  console.error("Report run failed:", err);
  await reportStatus("failed", `The report run stopped: ${crashKind(err)}. The full error is in the server log.`, 1, 1);
  process.exit(1);
});
