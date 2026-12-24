// ============================================================================
// Personal Finance Tracker - Phase 1 app logic (plain ES modules, no build step).
// Adds: editable expenses, the category-correction learning loop,
// richer account management, and monthly charts.
// RLS scopes every query to the signed-in user.
// ============================================================================
import { categorize, quickParse, pickMerchant, CATEGORIES } from "./categorize.js";
import {
  monthKey, monthLabel, lastMonths, sumBy, monthlyTotals, incomeVsExpense, averageMonth,
  renderBreakdownBar, renderTrendBar, renderLineChart, renderDailyBar,
  repaintCharts, SERIES_COUNT,
} from "./charts.js";
import { buildBalanceHistory } from "./accountHistory.js";
import { estimateValue, effectiveAssetValue } from "./depreciation.js";
import { payoffProjection } from "./payoff.js";
import { cycleDates, cycleStatus } from "./creditCycle.js";
import { budgetStatus, budgetSplit, budgetYearStatus, safeToSpend, sinkingFundStatus, sinkingFundMonthlyTotal, WARN_THRESHOLD_PCT } from "./budgets.js";
import { investmentHoldings, portfolioTotals, allocationVsTarget, contributionLimitUsage, portfolioHealthSummary, marketIndexSummary, topMarketMovers, latestNewsDigest, latestFinnhubRefresh, marketBreadth, recapBreadthDetail, marketStatus, latestRecap, priceRangeStats, priceSeries, realizedGainSummary, portfolioRecapFigures, withDailyCloses, recapMovers, ALLOCATION_DRIFT_WARN_PCT } from "./investments.js";
import { ALL_SECURITY_TICKERS, CRYPTO_SYMBOLS, TICKER_NAMES, searchTickers, loadSecTickers, storableName } from "./tickers.js";
import { CREDIT_CARDS, isKnownCard } from "./creditCards.js";
import {
  guessColumnMapping, guessSignConvention, normalizeRow, isLikelyDuplicate, detectNumberConvention,
  looksLikeDataRow,
} from "./csvImport.js";
import {
  buildExpensesCsv, buildSectionedCsv, sectionsToJson, sectionsToSheets,
  logSections, planSections, investmentsSections, reportsSections, tripSections,
} from "./export.js";
import {
  monthlyAmount, totalMonthly, daysUntil, upcomingRenewals, renewalLabel, advanceRenewal,
} from "./subscriptions.js";
import { advanceIncomeDate, annualIncome, hasAnyIncome, detectRegularIncome } from "./income.js";
import { INTEREST_BEARING_ASSET_TYPES, interestEligible, interestPayments, nextInterestEstimate, roundRate } from "./savingsInterest.js";
import { loanInterestEligible, loanInterestAccruals } from "./loanInterest.js";
import { cardInterestEligible, cardInterestCharges, seedCardMarker } from "./cardInterest.js";
import { forecastCashFlow } from "./cashflow.js";
import { followBill, findBills } from "./bills.js";
import { findDeals, studentUpsell, eligibilityUpsells, matchService, bestFindingPerSubscription } from "./discounts.js";
import { parseWithGemma, askGemma, warmUpGemma, embedText, QaAdviceRejectedError, QaCutOffError, gemmaJson, plainDashes, buildPortfolioRecapPrompt, knownRecapFigures, generatePortfolioRecap } from "./gemma.js";
import { ADVICE, ASKS_FOR_FIGURE, periodValues, querySchema, queryPrompt, queryPromptOpening, appReading, checkQuery, runQuery, declineMessage } from "./qaReader.js";
import { answerRecords, relatedRecords, recordsContext, nextDayOfMonth } from "./qaRecords.js";
import { deriveWikiFacts, answerQuestion, buildVerifiedContext, verifyAnswerFigures, statedFigures, isAboutOwnMoney, resolveRange, resolveMonths, resolveTrips, CONTEXT_WINDOW_MONTHS } from "./wiki.js";
import { tripReport, tripStatus, suggestedTrip, tripsCovering, TRIP_DATE_MIN, TRIP_DATE_MAX, sortTrips, tripNameKey, untaggedInTrip, tripDateRange, originalAmountLabel, daysInclusive, COMMON_CURRENCIES } from "./trips.js";
import { computeNetWorth, netWorthCaveats } from "./networth.js";
import { BANK_NAMES } from "./bankNames.js";
import { TOUR_STEPS, visibleSteps, clampStep } from "./tour.js";
import { unseenKeys, rememberSeen, budgetKeys, goalKeys } from "./tabDots.js";
import { localDateISO } from "./dates.js";
import {
  billAutoLogBlocker, incomeAutoLogBlocker, FIXABLE_BLOCKERS, billCatchUp, incomeCatchUp,
  daysBetweenISO, sinceWords, checkinDue, balanceJumpLooksWrong, AUTO_LOG_BILLING_CYCLES,
  billMissing, incomeMissing,
} from "./setup.js";

import {
  sortBankRows, defaultChoice, choicesFor, otherAccounts, possibleAccounts, likelyAccount, newAccountType,
  expectedBalance, bankAlreadyHas, newInvestmentType, possibleInvestments, suggestInvestment, typedInOnly, holdingsCheck,
  isLoan, possibleDebts, paymentReached, loanShouldBe, loanFollows, unexplainedDrop, onlyTotal, listComing, isTypedIn, listSince, sameElsewhere, couldBe,
  debtOnItsOwn, debtsOnTheirOwn,
} from "./bank.js";

const { SUPABASE_URL, SUPABASE_ANON_KEY, GEMMA_ENDPOINT, GEMMA_MODEL, GEMMA_EMBED_MODEL, GEMMA_AUTH_KEY, DEAL_FINDINGS_ENABLED, PRICE_FINDINGS_ENABLED } = window.APP_CONFIG || {};
// Ollama's embeddings endpoint, derived from GEMMA_ENDPOINT (the full
// /api/generate URL) rather than a second config field for a value that's
// mechanically the same host/port - kept in sync with tools/embed-
// expenses.js's identical derivation by hand, same category as
// MARKET_INDEX_ETF_PROXIES. Used only by retrieveRelevantHistory() below.
const GEMMA_EMBED_ENDPOINT = (GEMMA_ENDPOINT || "").replace(/\/api\/generate$/, "/api/embeddings");
if (!SUPABASE_URL || SUPABASE_URL.includes("YOUR-PROJECT")) {
  alert("Set your Supabase URL and anon key in config.js (see SETUP.md §4).");
}
const sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

// ---- tiny helpers ----------------------------------------------------------
const $ = (id) => document.getElementById(id);
// The sign goes OUTSIDE the currency symbol: "-$40.00", not "$-40.00", which
// is what prefixing "$" to a negative produced. Already wrong for an overdrawn
// balance before refunds existed; refunds are simply the first figure that is
// routinely negative, so it stopped being an edge case.
const fmt = (n) => {
  const v = Number(n || 0);
  return (v < 0 ? "-$" : "$") + Math.abs(v).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};
// Same numeric formatting as fmt(), no "$" prefix - a market index level
// (Market overview card) is a points figure, not a dollar amount.
const fmtNum = (n) => Number(n || 0).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
// Every innerHTML template string below interpolates *some* user-typed or
// scraped/LLM-derived text (an expense description, an asset name, the
// Investments tab's price-agent-sourced "why" explanation, ...) - wrap
// exactly those interpolations in esc(), never fixed labels/numbers/dates.
// Applied only at render time; the DB always stores the raw, unescaped
// value - escaping here is about what reaches the DOM as markup, not
// about what gets written to Supabase.
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

// A link to somewhere outside the app, only when the address is a web
// address. esc() keeps an address from breaking out of the attribute, but a
// "javascript:" address is perfectly well-formed and runs when tapped, and
// these come from news feeds, web search and AI extraction, never from us. A
// non-web address renders the same text with no link. Every outside link goes
// through here; tests/security.test.mjs fails on one that does not.
function safeHref(url) {
  try {
    const u = new URL(String(url ?? "").trim());
    return u.protocol === "https:" || u.protocol === "http:" ? u.href : null;
  } catch {
    return null;
  }
}
function extLink(url, innerHtml, style = "") {
  const href = safeHref(url);
  return href
    ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer"${style ? ` style="${style}"` : ""}>${innerHtml}</a>`
    : `<span>${innerHtml}</span>`;
}
// `severity` is "info" (default) or "error". An error switches the region to
// role="alert"/assertive: a denial interrupts what the user was doing and
// needs to be heard now, where a confirmation can wait for a pause.
//
// Two things here are not obvious:
//
// 1. The node is permanent and its text is REPLACED, so firing the same
//    message twice ("Enter a valid amount", twice) is not a change as far as
//    most screen readers are concerned and the second one is never spoken.
//    Clearing the region and setting the text on the next tick is what makes
//    the repeat register.
// 2. The duration was a flat 2200ms for everything. WCAG 2.2.1 expects a
//    message to be readable, and a 79-character sentence on the same timer as
//    "Added" is not. It now scales with length, within bounds.
// ---- Per-device preferences -------------------------------------------------
// localStorage THROWS, it does not return null, when a browser is set to block
// site data (and historically in Safari private mode). Several of these reads
// and writes run at module evaluation time, so an unguarded one does not lose a
// remembered tab - it aborts app.js and the whole app renders nothing. Every
// preference goes through these two, so the failure mode is "forgets your last
// tab" instead of "blank screen". Never call localStorage directly.
function prefGet(key, fallback = null) {
  try { return localStorage.getItem(key) ?? fallback; } catch { return fallback; }
}
function prefSet(key, value) {
  try { localStorage.setItem(key, value); } catch { /* storage blocked; preference is session-only */ }
}

// A chart drawn before the font arrives keeps the fallback until it is redrawn.
if (!document.fonts.check("12px Inter")) document.fonts.load("12px Inter").then(repaintCharts, () => {});

let toastTimer = null;
let toastShowTimer = null;
// ---- "Something is happening" -----------------------------------------------
// One mechanism for the whole app, so a user can always tell a working app
// from a stuck one. Two surfaces with one meaning: a spinner inside the
// button you just pressed, and a bar under the nav for work with no button
// behind it (initial load, a view fetching its data).
//
// Refcounted, because several things overlap constantly at startup - a plain
// boolean would have the first finisher hide the bar while five others are
// still running.
let busyCount = 0;
let busyShowTimer = null;

// The BAR waits 150ms; the BUTTON does not. That asymmetry is deliberate.
// A button is answering "did my tap register?", which has to be immediate or
// the tap gets repeated - and its label is already in the place the user is
// looking. The bar is app chrome appearing in the corner of the eye, so for
// the many actions that finish in under 150ms it would be pure flicker with
// nothing gained. Measured live: button spinner at 100ms, bar at 200ms, both
// cleared by 1200ms.
const BUSY_SHOW_DELAY_MS = 150;

function busyStart() {
  busyCount++;
  if (busyCount === 1 && !busyShowTimer) {
    busyShowTimer = setTimeout(() => {
      busyShowTimer = null;
      if (busyCount > 0) {
        $("appBusy").classList.remove("hidden");
        $("appBusy").textContent = "Working";
      }
    }, BUSY_SHOW_DELAY_MS);
  }
}

function busyEnd() {
  busyCount = Math.max(0, busyCount - 1);
  if (busyCount > 0) return;
  clearTimeout(busyShowTimer);
  busyShowTimer = null;
  $("appBusy").classList.add("hidden");
  $("appBusy").textContent = "";
}

/**
 * Track a promise as app-level work: the bar shows while it runs, and if a
 * button is given, that button spins and goes disabled with it.
 *
 * The spinner is PREPENDED and the label kept. Replacing the label with
 * "Working..." was the first version and it was wrong: the app has plenty of
 * narrow buttons ("Set", "Pay", "CSV", a 36px back arrow), and swapping a
 * three-character label for an eleven-character one stretches the row it
 * sits in. Prepending costs a fixed ~20px instead, and reads better anyway,
 * since the button still says what it is doing.
 *
 * `aria-busy` carries the state for a screen reader rather than the spinner
 * glyph, which is decorative and aria-hidden.
 */
async function trackBusy(promise, btn = null) {
  busyStart();
  let label = null;
  if (btn && !btn.dataset.busy) {
    btn.dataset.busy = "1";
    label = btn.innerHTML;
    btn.setAttribute("aria-busy", "true");
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner" aria-hidden="true"></span>' + label;
  }
  try {
    return await promise;
  } finally {
    busyEnd();
    if (btn && label !== null) {
      btn.innerHTML = label;
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
      delete btn.dataset.busy;
    }
  }
}

/** For work with no button behind it - a load, a refresh, a background fetch. */
const withBusy = (promise) => trackBusy(promise, null);

/**
 * Give EVERY button that runs async work a spinner, without editing 59
 * handlers by hand and without a future one having to remember.
 *
 * Wraps each button's existing onclick once, at startup: if the handler
 * returns a promise it is tracked, and if it returns anything else nothing
 * happens at all. That is why this is safe to apply blindly - a synchronous
 * handler is untouched, so no button that opens a modal or toggles a tab
 * gets a spurious spinner.
 *
 * Same markup-driven shape as wireInfoIcons(): a new button needs no wiring,
 * only to exist by the time this runs.
 */
function wireBusyButtons() {
  for (const btn of document.querySelectorAll("button")) {
    const original = btn.onclick;
    if (typeof original !== "function" || btn.dataset.busyWired) continue;
    btn.dataset.busyWired = "1";
    btn.onclick = function (ev) {
      // A handler that relabels its own button before its first await
      // ("Signing in...") manages that button itself. trackBusy only sees the
      // button after that, so it would remember "Signing in..." as the label
      // and put it back when the work ended: after a wrong password the button
      // read "Signing in..." for good and looked stuck. Such a button gets the
      // busy bar and nothing else.
      const before = btn.innerHTML;
      const result = original.call(this, ev);
      if (result && typeof result.then === "function") return trackBusy(result, btn.innerHTML === before ? btn : null);
      return result;
    };
  }
}

// ---- Toggle-pill groups -----------------------------------------------------
// One mechanism for a row of .subtab-pill toggle buttons: paint the active pill
// (class AND aria-pressed), run the caller's effect, then remember the choice.
// Markup-driven like wireInfoIcons, so a new pill is markup only.
//
// Two details are load-bearing rather than incidental:
//
// The CURRENT value lives here, not in localStorage. A reader like
// reportScope() must see the new value while `apply` is still running -
// populateReportPeriodSelect() asks which scope is active in order to decide
// whether to list months or years, so reading it back from storage would hand
// it the OLD scope and fill the picker with the wrong kind of option.
//
// Persisting happens LAST, and a throwing `apply` rolls the value back. The
// Reports scope effect refills the picker over a network call; persisting
// first meant a failure left "year" stored while the picker still held months,
// and reportPeriod() then silently substituted the current year - reporting a
// period the user never chose.
function wireTogglePills({ attr, storageKey, options, fallback, apply }) {
  const resolve = (v) => (options.includes(v) ? v : fallback);
  const pills = () => document.querySelectorAll(`[${attr}]`);
  let current = resolve(prefGet(storageKey, fallback));
  const paint = (key) => {
    for (const el of pills()) {
      const on = el.getAttribute(attr) === key;
      el.classList.toggle("active", on);
      el.setAttribute("aria-pressed", on ? "true" : "false");
    }
  };
  // Deliberately NOT an async function. An async select returns a promise for
  // every group, and wireBusyButtons tracks any promise a handler returns - so
  // the breakdown pills, whose apply is a classList.toggle on three divs, grew
  // a spinner and a disabled state for work with nothing to wait for
  // (measured). Only a genuinely thenable apply produces a promise here.
  //
  // `seq` settles overlapping clicks. Persisting after an await meant two fast
  // clicks wrote in COMPLETION order, not click order: Year then Month, with a
  // slow year fetch, persisted "year" while the pill read "month". Only the
  // newest click may write or roll back.
  let seq = 0;
  const select = (raw) => {
    const key = resolve(raw);
    const previous = current;
    const mine = ++seq;
    current = key;
    paint(key);
    const commit = () => { if (mine === seq) prefSet(storageKey, key); };
    const rollback = (err) => {
      // A stale click failing must not drag a newer, successful choice back.
      if (mine === seq) { current = previous; paint(previous); }
      throw err;
    };
    let result;
    try {
      result = apply(key);
    } catch (err) {
      rollback(err);
    }
    if (result && typeof result.then === "function") return result.then(commit, rollback);
    commit();
    return null; // sync apply: no promise, so no busy tracking
  };
  for (const el of pills()) {
    // A rejection is caught here rather than left to reject: `apply` can reach
    // the network (the Reports scope refills its picker from a query), and a
    // pill that silently did nothing is the failure this app keeps having.
    el.onclick = () => {
      const pending = select(el.getAttribute(attr));
      return pending && pending.catch((err) => toast(err?.message || "Could not switch that", "error"));
    };
  }
  paint(current); // restore the remembered pill; the caller decides when to apply
  return { select, current: () => current };
}

function hideToast() { $("toast").classList.remove("show"); }

// `action` ({ label, onAction }) puts a real button in the toast, for an
// action that only makes sense in the moment it is offered - undoing an
// archive right where it happened rather than going to find it again.
//
// A timed control is a real accessibility concern (WCAG 2.2.1), so an action
// offered here must ALWAYS have a permanent home as well: Undo Archive is
// also the Unarchive button in the archived-accounts modal, which is where
// this leads if the toast is missed. Do not put an action here that exists
// nowhere else.
//
// Built with textContent + append rather than innerHTML: the message can
// carry a user-typed account name, and there is no markup in it to warrant
// an escaping step that could be forgotten later.
function toast(msg, severity = "info", action = null) {
  const t = $("toast");
  const isError = severity === "error";
  t.setAttribute("role", isError ? "alert" : "status");
  t.setAttribute("aria-live", isError ? "assertive" : "polite");
  clearTimeout(toastTimer);
  clearTimeout(toastShowTimer);
  t.textContent = ""; // also drops any previous toast's action button
  toastShowTimer = setTimeout(() => {
    t.textContent = msg;
    if (action) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "secondary btn-xs";
      btn.style.marginLeft = "12px";
      btn.textContent = action.label;
      btn.onclick = async () => {
        hideToast();
        // Awaited and caught: the action is the whole point of the button, and
        // an undo that quietly failed would look exactly like one that worked.
        try { await action.onAction(); }
        catch (err) { toast(err?.message || "That did not work", "error"); }
      };
      t.append(btn);
    }
    t.classList.add("show");
    // An action needs long enough to read the sentence AND reach the button,
    // so it gets a flat generous window rather than the length-scaled one.
    const ms = action ? 12000 : Math.min(8000, Math.max(2200, 1200 + String(msg).length * 55));
    toastTimer = setTimeout(hideToast, ms);
  }, 60);
}
// Generic red-border flag for a denied action (the project notes' "every denial
// flags its field" rule) - call right before a `return toast(...)` that
// rejects a save/action over one or more specific fields. Self-clearing:
// the border comes off the moment the user next touches that exact field
// (input or change, whichever fires first), no separate per-form tracking
// function needed the way REQUIRED_QUICK_ADD_FIELDS/REQUIRED_HOLDING_
// FIELDS' *live* always-on highlighters are (this is one-shot, not live -
// those two forms already have live coverage for plain emptiness, so this
// is what patches the gap for a non-empty-but-invalid value, a cross-field
// check, or a server-side rejection, everywhere else in the app). Accepts
// one id or an array, for a denial that's jointly about more than one
// field. Silently does nothing for an id with no matching element (a
// field this action isn't clearly about, or a page whose fields aren't
// mounted in a force-unhide test) rather than throwing.
// The optional `message` renders the reason next to the field itself. Without
// it the only statement of what went wrong is the toast, which lives in a
// different part of the DOM, disappears, and is not associated with anything -
// so a screen reader user got a red border they could not see and a sentence
// they could not connect to it. aria-invalid + aria-describedby is what ties
// the two together; the red border alone was also colour-only (WCAG 1.4.1).
function flagField(ids, message) {
  for (const id of Array.isArray(ids) ? ids : [ids]) {
    const el = $(id);
    if (!el) continue;
    el.classList.add("field-required");
    el.setAttribute("aria-invalid", "true");

    let note = null;
    if (message) {
      const noteId = `${id}-error`;
      note = $(noteId);
      if (!note) {
        note = document.createElement("p");
        note.id = noteId;
        note.className = "field-error";
        el.insertAdjacentElement("afterend", note);
      }
      note.textContent = message;
      el.setAttribute("aria-describedby", noteId);
    }

    const clear = () => {
      el.classList.remove("field-required");
      el.removeAttribute("aria-invalid");
      if (note) { el.removeAttribute("aria-describedby"); note.remove(); }
    };
    el.addEventListener("input", clear, { once: true });
    el.addEventListener("change", clear, { once: true });
  }
}
// Promise-based replacement for window.confirm() on destructive actions -
// resolves true/false, same call shape as confirm() (await it, act on the
// result), but rendered as an in-app modal so it matches the rest of the UI
// instead of the browser's native dialog box.

// ---- MODAL FOCUS MANAGEMENT ------------------------------------------------
// Nine modals, none of which used to have dialog semantics, move focus, trap
// Tab, restore focus, or close on Escape. With one open, a keyboard user tabbed
// through the entire page behind it before reaching its content.
//
// A STACK, not a single record: confirmModal legitimately opens on top of
// another modal (Profile's "download my data" is the live example), and the
// background must stay inert until the LAST one closes.
//
// The modals are siblings of .wrap, so marking .wrap, the nav and the update
// notice inert cannot accidentally disable the dialog itself.
const MODAL_FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
const modalStack = [];

function modalFocusable(el) {
  return [...el.querySelectorAll(MODAL_FOCUSABLE)].filter((n) => n.offsetParent !== null || n === document.activeElement);
}

function setBackgroundInert(on) {
  for (const sel of [".wrap", "#nav", "#updateNote"]) {
    const node = document.querySelector(sel);
    if (!node) continue;
    if (on) node.setAttribute("inert", "");
    else node.removeAttribute("inert");
  }
}

function openModal(id) {
  const el = $(id);
  if (!el) return;
  // Opened again while already open (a sheet that redraws itself for its next
  // step) is still one modal. Counted twice, closing it once left the page
  // behind locked until it was reloaded.
  if (!modalStack.some((m) => m.id === id)) modalStack.push({ id, returnFocus: document.activeElement });
  el.classList.remove("hidden");
  setBackgroundInert(true);
  const first = modalFocusable(el)[0];
  if (first) first.focus();
  else { el.tabIndex = -1; el.focus(); }
}

function closeModal(id) {
  const el = $(id);
  if (el) el.classList.add("hidden");
  const i = modalStack.map((m) => m.id).lastIndexOf(id);
  const entry = i >= 0 ? modalStack.splice(i, 1)[0] : null;
  if (!modalStack.length) setBackgroundInert(false);
  // Guard the restore: the trigger may have been re-rendered away by whatever
  // the modal just did (deleting the row it was opened from, for instance).
  const back = entry && entry.returnFocus;
  if (back && back.isConnected && typeof back.focus === "function") back.focus();
}

// One listener for all nine rather than nine listeners. Escape closes the
// TOP modal only, so a confirm over a modal does not take both with it.
document.addEventListener("keydown", (ev) => {
  if (!modalStack.length) return;
  const top = modalStack[modalStack.length - 1];
  const el = $(top.id);
  if (!el) return;
  if (ev.key === "Escape") {
    ev.preventDefault();
    if (top.id === "confirmModal") closeConfirmModal(false);
    else closeModal(top.id);
    return;
  }
  if (ev.key !== "Tab") return;
  const items = modalFocusable(el);
  if (!items.length) return;
  const first = items[0], last = items[items.length - 1];
  if (ev.shiftKey && document.activeElement === first) { ev.preventDefault(); last.focus(); }
  else if (!ev.shiftKey && document.activeElement === last) { ev.preventDefault(); first.focus(); }
});

// Backdrop click closes; a click inside the sheet must not.
for (const el of document.querySelectorAll(".modal")) {
  el.addEventListener("click", (ev) => {
    if (ev.target !== el) return;
    if (el.id === "confirmModal") closeConfirmModal(false);
    else closeModal(el.id);
  });
}

let confirmModalResolve = null;
function confirmModal(message, { title = "Are you sure?", confirmLabel = "Delete", danger = true } = {}) {
  $("confirmModalTitle").textContent = title;
  $("confirmModalMsg").textContent = message;
  const okBtn = $("confirmModalOk");
  okBtn.textContent = confirmLabel;
  // Red is this app's delete colour, and it was hardcoded in the markup, so
  // every confirm wore it - including reversible ones. An Archive button in
  // delete-red contradicts its own message, which says nothing is deleted.
  // `danger` defaults to true so every existing caller looks exactly as it
  // did; a reversible action opts out.
  okBtn.style.color = danger ? "var(--err)" : "";
  okBtn.style.borderColor = danger ? "var(--err)" : "";
  openModal("confirmModal");
  return new Promise((resolve) => { confirmModalResolve = resolve; });
}
function closeConfirmModal(result) {
  closeModal("confirmModal");
  // Resolved synchronously, in the same turn as the button's click handler.
  // Do NOT introduce an await, a timeout or a rAF above this line: the
  // Print/PDF export calls window.open() after awaiting confirmModal(), which
  // only succeeds while that click's transient activation is still live.
  if (confirmModalResolve) { confirmModalResolve(result); confirmModalResolve = null; }
}
$("confirmModalCancel").onclick = () => closeConfirmModal(false);
$("confirmModalOk").onclick = () => closeConfirmModal(true);
// account.name alone is now often generic (Checking, Credit) - bank_name
// is what actually distinguishes two accounts of the same type at
// different banks, so anywhere an account is displayed by itself (not
// already grouped under its bank, like the Accounts card circles are)
// needs both. Cash has no bank_name, so it's unaffected.
// A card product REPLACES "<bank> <type>" rather than appending to it: the
// product name already carries its issuer ("Chase Sapphire Preferred"), so
// appending would read "Chase Chase Sapphire Preferred". This is the whole
// point of storing it - two Chase cards both rendered as "Chase Credit"
// before, in every picker and every history row.
// Display only. selectAccountFromText()'s matching reads a.bank_name
// directly, so free-text account matching is untouched by this.
const acctLabel = (a) =>
  (a ? (a.card_product || (a.bank_name ? `${a.bank_name} ${a.name}` : a.name)) : "");
const acctName = (id) => acctLabel(accounts.find((a) => a.id === id));
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
// "Nov 14" for a stored YYYY-MM-DD, the one chart-label and sentence format.
// Built from the parts rather than handed to new Date() as a string, which
// reads it as UTC midnight and shows the day before for anyone west of
// Greenwich. It was written out inline at five chart sites before this.
function shortDay(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
// The bottom-axis title for a chart whose ticks come from shortDay(). Those
// ticks carry no year ("Nov 12"), so a line that runs from one year into the
// next would print the same day twice with nothing to tell them apart. The
// title carries the year, or the span of years.
function dateAxisTitle(isoDates) {
  const years = isoDates.filter(Boolean).map((d) => d.slice(0, 4)).sort();
  if (!years.length) return "Date";
  const first = years[0];
  const last = years[years.length - 1];
  return first === last ? `Date (${first})` : `Date (${first} to ${last})`;
}
// A stable keyword to learn from (first meaningful token of merchant/
// description). Strips leading/trailing punctuation from each candidate
// word before the length check - categorize.js now matches keywords as
// whole words (\b...\b), and a keyword ending in a trailing comma/period
// picked up from raw typed text ("at walmart, bought milk" -> "walmart,")
// would never match anything again, since \b's behavior right at a
// punctuation edge is unreliable, not a silent no-op.
// Words that are how the transaction was PROCESSED, never what was bought.
// Bank descriptors lead with these constantly, and taking the first long
// token meant correcting one row taught a rule that fired on every unrelated
// transaction through the same processor: "TST* CHIPOTLE" taught "tst",
// which is Toast and would then claim every restaurant; "POS DEBIT WHOLEFDS"
// taught "pos"; "PAYPAL *STEAMGAMES" taught "paypal". Measured against 13
// real descriptors, 7 taught one of these. Learning that makes future
// categorisation worse is worse than not learning at all.
const DESCRIPTOR_NOISE = new Set([
  // processors and networks
  "sq", "tst", "paypal", "pp", "ppd", "ach", "eft", "dda", "visa", "mastercard",
  "mc", "amex", "disc", "discover", "interac", "sumup", "toast", "stripe",
  // transaction types
  "pos", "debit", "credit", "purchase", "payment", "pmt", "checkcard", "ckcd",
  "chkcard", "withdrawal", "deposit", "transfer", "xfer", "recurring", "online",
  "web", "mobile", "card", "chk", "ext", "des", "id", "indn", "co",
]);

function learnKeyword(row) {
  const src = (row.merchant || row.description || "").toLowerCase().trim();
  const tok = src.split(/\s+/)
    .map((w) => w.replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, ""))
    // Strip a leading www. so a URL descriptor teaches the domain, not the
    // whole address.
    .map((w) => w.replace(/^www\./, ""))
    .filter((w) => w.length >= 3
      // All-digit tokens are store and reference numbers - "CHECKCARD 0309
      // TRADER JOE S" must reach "trader", not stop at the date fragment.
      && /[a-z]/.test(w)
      && !DESCRIPTOR_NOISE.has(w))[0];
  return tok || null;
}

// Files the next purchase at the same place under the category picked for this one.
async function rememberCategory(row, category) {
  const kw = learnKeyword(row);
  if (!kw) return;
  await sb.from("category_rules").upsert({ keyword: kw, category }, { onConflict: "user_id,keyword" });
  userRules[kw] = category;
}

let userRules = {};   // keyword -> category
let accounts = [];
// How much history is pulled onto the device. Named for the same reason the
// six-month windows are: it is load-bearing rather than arbitrary. The Q&A's
// vector search over expense_embeddings exists BECAUSE this cache is capped,
// so this number is the boundary beyond which older transactions are
// reachable only by that search. Expenses and account activity must use the
// SAME window - the two are compared against each other constantly (income
// vs expense), and different spans would go quietly wrong at the edges.
const HISTORY_CACHE_MONTHS = 12;

// How many months the Reports month picker offers. Must stay within
// HISTORY_CACHE_MONTHS: offering a month the cache never loaded would show an
// empty report for a month that really has spending.
const MONTH_PICKER_MONTHS = 12;

let allExpenses = []; // cache for reports (last HISTORY_CACHE_MONTHS months)
let subscriptions = []; // cache of the user's subscriptions
let incomeSources = []; // cache of the user's recurring income sources
let catalog = [];     // shared subscription_catalog reference data
let dealFindings = []; // shared, machine-found deals (F6 stretch, the project notes)
let assetPriceFindings = []; // shared, machine-found asset prices (the project notes, Assets #4)
let marketIndexFindings = []; // shared, machine-found market index levels (Investments tab's Market overview)
let marketNewsFindings = []; // shared, machine-found daily market news digest + sentiment (market_news_findings)
let dailyRecaps = []; // stored zero-LLM daily market recaps (daily_recaps, 55_daily_recaps.sql)
let dailyPrices = []; // durable per-symbol daily OHLC history (daily_prices, 54)
// Set when the last load of daily_prices failed. Price history is a sheet now,
// opened from a ticker, so there is no card on the page to show the failure
// in; the sheet shows it instead, rather than a tap reading as "this company
// has no history", which is a different claim.
let dailyPricesLoadError = null;
let symbolFundamentals = []; // P/E, market cap, dividend yield (symbol_fundamentals, 56)
let watchlistSymbols = []; // the user's own editable movers watchlist (watchlist_symbols, 56)
let holdingSales = []; // realized gain/loss from actual sales (holding_sales, 57)
let portfolioRecaps = []; // this user's own end-of-day investment recaps (portfolio_recaps, 75)
let marketMovers = []; // the day's biggest movers among about 500 large companies (market_movers, 58)
let marketMoverSummary = null; // the optional beginner-friendly paragraph for them
let agentRunStatus = {}; // { "deal-agent": {...}, "price-agent": {...} } - last-run freshness/health (agent_run_status)
let budgets = []; // per-category monthly limits (the project notes, Reports & Net Worth #2)
let budgetWarnings = []; // this month's budgetStatus() rows at/over WARN_THRESHOLD_PCT
let budgetWarningsMonth = null; // the month they were worked out for, which stops being "now" on an app left open past the 1st
let sinkingFunds = []; // saving-up-for goals (sinking_funds) - Plan page
let trips = []; // the person's trips (trips, 96), newest first
let tripsLoadError = null;
// Every expense tagged to ANY trip, however old. allExpenses stops at twelve
// months, and a trip report built from it would read short for an older
// trip, or for flights booked more than a year ahead.
let tripExpenses = [];
let tripExpensesError = null;
let investmentTargets = []; // per-bucket allocation targets (Investments tab)
let assets = [];      // net-worth assets (Log page)
let debts = [];        // tracked debts, i.e. rows in the `liabilities` table (Log page)
let accountActivity = []; // non-expense money movements (asset adjust, liability pay) - Recent History
let editing = null;   // expense row currently in the edit modal
let editingSub = null; // subscription row currently in the sub form
let editingFund = null; // sinking_funds row currently in the fund form
let editingIncome = null; // income row currently in the income form
let userId = null;    // signed-in user's uuid
let userEmail = null; // signed-in user's email, shown read-only in Profile
let profile = null;   // the user's profiles row
let entrySource = "manual"; // 'manual' | 'parsed' - set to 'parsed' when Gemma fills fields
let gemmaTimer = null;      // debounce handle for background parsing

// ---- AUTH ------------------------------------------------------------------
// One email carries both a code and a link. The code is the one that works
// everywhere: it is checked by this page, so it signs in whichever window it
// is typed into, the home-screen app included. A link always opens in the
// phone's browser, whose sign-in is kept apart from the app's.
//
// A phone often reloads a home-screen app while someone switches to Mail for
// the code, which would lose the code box and the email typed above it. So a
// sent code is remembered on this device for as long as it can still work
// (Supabase's default code lifetime, an hour) and the box comes back.
const CODE_PENDING_KEY = "signInCodePending";
const CODE_PENDING_MS = 60 * 60 * 1000;
function pendingSignInCode(now = Date.now()) {
  try {
    const p = JSON.parse(prefGet(CODE_PENDING_KEY) || "null");
    return p && typeof p.email === "string" && now - Number(p.at) < CODE_PENDING_MS ? p : null;
  } catch { return null; }
}
function showCodeBox({ focus = false } = {}) {
  $("otpRow").classList.remove("hidden");
  $("signInBtn").textContent = "Email me a new code";
  if (focus) $("otpCode").focus();
}
{
  const pending = pendingSignInCode();
  if (pending) {
    if (!$("email").value) $("email").value = pending.email;
    showCodeBox();
    $("authMsg").textContent = `A code was sent to ${pending.email}. Type it below.`;
  }
}

$("signInBtn").onclick = async () => {
  const email = $("email").value.trim();
  if (!email) { flagField("email", "Enter the email to send the code to."); return toast("Enter your email"); }
  const label = $("signInBtn").textContent;
  $("signInBtn").disabled = true;
  $("signInBtn").textContent = "Sending...";
  $("authMsg").textContent = "Sending...";
  let error = null;
  try {
    ({ error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: window.location.origin } }));
  } catch (e) {
    error = e;
  }
  $("signInBtn").disabled = false;
  $("signInBtn").textContent = label;
  if (error) {
    // The service's own words say how long to wait when codes are asked for
    // too often, which is the refusal people actually meet.
    $("authMsg").textContent = error.message || "Could not send the email. Try again.";
    flagField("email");
    toast("Couldn't send the email", "error");
    return;
  }
  // Anyone may make an account (93 reopened sign-up), so a new address gets
  // an email the same as an existing one.
  prefSet(CODE_PENDING_KEY, JSON.stringify({ email, at: Date.now() }));
  $("otpCode").value = "";
  $("otpMsg").textContent = "";
  showCodeBox({ focus: true });
  $("authMsg").textContent = `Sent to ${email}. Type the code from the email below. It works once, for about an hour.`;
  toast("Code sent ✓");
};

$("otpVerifyBtn").onclick = async () => {
  const email = $("email").value.trim();
  const code = $("otpCode").value.replace(/\s+/g, "");
  if (!email) { flagField("email", "Enter the email the code was sent to."); return toast("Enter your email"); }
  if (!/^\d{6,10}$/.test(code)) { flagField("otpCode", "Type the code from the email: just its digits."); return toast("Type the code from the email", "error"); }
  $("otpMsg").textContent = "Checking...";
  let error = null;
  try {
    ({ error } = await sb.auth.verifyOtp({ email, token: code, type: "email" }));
  } catch (e) {
    error = e;
  }
  if (!error) {
    prefSet(CODE_PENDING_KEY, "");
    $("otpMsg").textContent = "";
    $("otpCode").value = "";
    return;
  }
  // A wrong code and a used or expired one get the same answer from the
  // sign-in service, and the same answer here.
  const bad = error.code === "otp_expired" || /expired|invalid/i.test(error.message || "");
  const offline = !bad && (error.name === "AuthRetryableFetchError" || /fetch|network/i.test(error.message || ""));
  $("otpMsg").textContent = bad ? "That code is not right, or it has been used or has expired. Check it against the newest email, or send a new one."
    : offline ? "Could not reach the sign-in service. Check your connection and try again."
    : error.message || "Could not sign in. Try again.";
  if (bad) { flagField("otpCode"); $("otpCode").value = ""; $("otpCode").focus(); }
  toast(bad ? "That code did not work" : "Couldn't sign in", "error");
};
$("otpCode").addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" || ev.isComposing) return;
  ev.preventDefault();
  $("otpVerifyBtn").click();
});
// Primary sign-in path (see index.html's authView comment) - completes
// entirely in whichever window is open, which is what keeps an installed
// home-screen icon signed in. The emailed code above does the same, and is
// also the way in for setting or resetting this password.
async function passwordSignIn() {
  const email = $("email").value.trim();
  const password = $("password").value;
  if (!email) { flagField("email"); return toast("Enter your email"); }
  if (!password) { flagField("password"); return toast("Enter your password"); }
  $("passwordSignInBtn").disabled = true;
  $("passwordSignInBtn").textContent = "Signing in...";
  $("passwordAuthMsg").textContent = "Signing in...";
  let error = null;
  try {
    ({ error } = await sb.auth.signInWithPassword({ email, password }));
  } catch (e) {
    error = e;
  }
  $("passwordSignInBtn").disabled = false;
  $("passwordSignInBtn").textContent = "Sign in";
  if (!error) { $("passwordAuthMsg").textContent = ""; return; }
  // A wrong email or password is the common case, so it gets plain words and
  // the password box is emptied and focused for the next try. The sign-in
  // service never says which of the two was wrong, and neither does this.
  const wrong = error.code === "invalid_credentials" || /invalid login credentials/i.test(error.message || "");
  const offline = !wrong && (error.name === "AuthRetryableFetchError" || /fetch|network/i.test(error.message || ""));
  const said = wrong ? "That email and password do not match. Check them and try again. Forgot your password? Email yourself a sign-in code below, then set a new one from Profile."
    : offline ? "Could not reach the sign-in service. Check your connection and try again."
    : error.message || "Could not sign in. Try again.";
  $("passwordAuthMsg").textContent = said;
  if (wrong) {
    flagField(["email", "password"]);
    $("password").value = "";
    $("password").focus();
  }
  toast(wrong ? "Email or password did not match" : "Couldn't sign in", "error");
}
// Signing in runs from the form's submit event, never a click handler: a phone
// offers to save the password when its form is submitted, and a plain button
// that signed in on click never submitted anything, so the offer never came.
// The browser's own submit is cancelled (it would only reload the page).
// Sign in is the form's submit button, so Return or Go in either box submits
// it too, and does nothing while the button is disabled mid-sign-in.
$("passwordForm").addEventListener("submit", (ev) => {
  ev.preventDefault();
  if ($("passwordSignInBtn").disabled) return;
  trackBusy(passwordSignIn(), null);
});

// Inside the home-screen app the emailed link cannot help: the phone opens it
// in Safari, whose sign-in is kept apart from the app's. So the screen says
// to use the code there, and the install tip (for the browser) is hidden.
function runningInstalled() {
  return window.matchMedia?.("(display-mode: standalone)").matches || window.navigator.standalone === true;
}
function renderInstalledSignIn() {
  const installed = runningInstalled();
  $("installedLinkNote").classList.toggle("hidden", !installed);
  $("installNote").classList.toggle("hidden", installed);
}
renderInstalledSignIn();
$("signOutBtn").onclick = async () => { await sb.auth.signOut(); location.reload(); };

// Whose data is loaded (or loading). A session announced again for the same
// person is not a reason to load everything again; see renderAuth().
let loadedForUser = null;
sb.auth.onAuthStateChange((_e, session) => renderAuth(session));
sb.auth.getSession().then(({ data }) => renderAuth(data.session));

// Which tab the user was last on, restored after a reload instead of
// always landing on Log - localStorage (per-device UI state, not account
// data, so no RLS/table involved) rather than a URL param, since this is
// a single-page app with no routing. Falls back to "log" for a missing or
// unrecognized value (a fresh browser, or a value from some future build
// this one doesn't know).
// "subs" was a view until 2026-08-26; a device that last had it stored
// simply falls through the includes() check below and lands on "log",
// which is where its content now lives anyway.
const VIEWS = ["log", "plan", "reports", "invest"];
// A device with no remembered page opens on Investments, not Log. That is
// what a brand-new account is: Log on day one is three zeros and an empty
// list, while Investments already has the day's market on it, because a
// price is a public fact that needs nothing typed in first. It is the one
// page that can show a new person something before they have done any work.
// Decided from the device rather than from the account's data on purpose:
// the page has to be chosen before anything has loaded, and switching pages
// a second later, once the data says "this one is established", would move
// the screen under someone who has already started reading it. The cost is
// that a long-standing user on a new phone lands here once, one tap from Log.
// What still needs doing on Log is not lost by landing elsewhere: the dot on
// the Log tab (renderSetupStrip) says so from every page.
const DEFAULT_VIEW = "invest";
const lastView = () => (VIEWS.includes(prefGet("lastView")) ? prefGet("lastView") : DEFAULT_VIEW);

function renderAuth(session) {
  const authed = !!session;
  userId = session?.user?.id ?? null;
  userEmail = session?.user?.email ?? null;
  $("authView").classList.toggle("hidden", authed);
  $("nav").classList.toggle("hidden", !authed);
  // Signed in by any route: a code still waiting is no longer needed, and
  // must not bring the code box back the next time this device signs out.
  if (authed && prefGet(CODE_PENDING_KEY)) prefSet(CODE_PENDING_KEY, "");
  if (authed) {
    // supabase-js announces the SAME session over and over: once through
    // onAuthStateChange and once through getSession() at startup, again every
    // time the tab or the installed icon comes back to the front (as
    // SIGNED_IN), on every hourly token refresh, and after a password change.
    // Each of those used to run the WHOLE load again: every table, every
    // catch-up loop, every snapshot, under whatever form the person had open.
    // A full load now happens once per person signed in. Coming back to the
    // app is handled on purpose, by refreshIfDue() below, rather than by
    // whatever the auth library happens to announce.
    if (session.user.id === loadedForUser) return;
    if (loadedForUser) { location.reload(); return; } // somebody else, see below
    loadedForUser = session.user.id;
    const view = lastView();
    showView(view);
    // The per-tab data each view needs (loadSubscriptions/loadReports/the
    // Investments renders) only exists once init() finishes - Log itself
    // needs no extra call since its own cards already self-render as each
    // of init()'s loadX() calls completes, the same way they always have.
    init().then(() => {
      // Same helper the nav buttons use, so "what does this view need
      // loaded" has exactly one definition. showView() above already ran;
      // calling it again here is harmless and keeps this to one call.
      goToView(view);
      // Deliberately after init() resolves, not inside showView(): a card
      // that has not rendered its data yet measures as zero-height, and
      // visibleSteps() would then drop most of the tour as "not visible".
      maybeStartTour(view);
    });
  }
  else {
    $("logView").classList.add("hidden"); $("planView").classList.add("hidden"); $("reportsView").classList.add("hidden"); $("investView").classList.add("hidden");
    // The session ended with somebody's figures loaded: signed out in another
    // tab, or expired. Hiding the pages left every one of those figures in
    // memory and on them, and the next person to sign in here saw them until
    // each list had been replaced. A reload is the one thing that surely
    // clears all of it. It cannot repeat, since nothing is loaded after it.
    if (loadedForUser) { loadedForUser = null; location.reload(); }
  }
}

// ---- NAVIGATION ------------------------------------------------------------
// Switching to a view and loading what that view needs, in one place. Kept as
// a function rather than repeated per button because a second caller (the
// help sheet's "Replay the guided tour" button) needs exactly the same thing,
// and the first version of that button skipped it - it started a page's tour
// without switching to the page, so every target was still hidden and the
// tour filtered itself down to whichever step happened to point at the
// always-visible nav. It looked like the button did nothing.
function goToView(view) {
  showView(view);
  // Switching pages fetches. Without this the app looks frozen between the
  // tap and the first card painting, which is the exact "is it working?"
  // gap this indicator exists to close.
  // Log owns subscriptions/bills now, so it needs the same load its own tab
  // used to do. renderBudgets already runs off loadExpenses
  // and the liabilities load, so Plan only has to populate the one picker
  // that used to be filled by loadReports.
  if (view === "log") withBusy(loadSubscriptions());
  else if (view === "plan") { populateForecastAccountSelect(); renderCashFlowForecast(); renderSinkingFunds(); }
  else if (view === "reports") withBusy(loadReports());
  else if (view === "invest") {
    renderInvestments(); renderInvestmentsTrend(); renderMarketOverview();
    renderPriceHistory(); renderRealizedGains(); renderWatchlistEditor();
  }
}
$("navLog").onclick = () => { goToView("log"); maybeStartTour("log"); };
$("navPlan").onclick = () => { goToView("plan"); maybeStartTour("plan"); };
$("navReports").onclick = () => { goToView("reports"); maybeStartTour("reports"); };
$("navInvest").onclick = () => { goToView("invest"); maybeStartTour("invest"); };
function showView(v) {
  prefSet("lastView", v);
  // Drives the page's signature colour, which the cards AND the nav read from
  // one place. It has to live on <body> because the nav is a sibling of the
  // views, not inside them, and two mappings would drift.
  document.body.dataset.view = v;
  $("logView").classList.toggle("hidden", v !== "log");
  $("planView").classList.toggle("hidden", v !== "plan");
  $("reportsView").classList.toggle("hidden", v !== "reports");
  $("investView").classList.toggle("hidden", v !== "invest");
  // aria-current, not role="tab": these navigate between pages of the app,
  // which is a different thing from a tab set. The .active class alone was
  // also colour-only, so which page you are on was not stated anywhere a
  // screen reader could reach.
  for (const [id, view] of [["navLog", "log"], ["navPlan", "plan"], ["navReports", "reports"], ["navInvest", "invest"]]) {
    const on = v === view;
    $(id).classList.toggle("active", on);
    if (on) $(id).setAttribute("aria-current", "page");
    else $(id).removeAttribute("aria-current");
  }
}

// ---- INIT ------------------------------------------------------------------
// ONE load at a time, and that is a money rule rather than tidiness.
//
// renderAuth() runs for every announcement of a session, and at startup two or
// three of those arrive within the same few milliseconds. Each used to start
// its own init(), all of them read the same list of bills before any had
// written anything back, and each then logged the same due charge. Measured
// against a stand-in database on 2026-11-12: one $30 bill, due once, was
// written down THREE times on a single page load, and the account behind it
// lost $60, matching neither the one real charge nor the three recorded.
//
// It went unseen in production only because no bill there had ever been given
// an account, so the loop had nothing to log. The Finish setting up strip
// exists to get bills attached to accounts, which is exactly what would have
// set this off.
//
// A later load, once this one has finished, is still allowed and is wanted:
// refreshIfDue() runs one after a real absence or a new day, which is how
// an installed icon picks up what another device changed and logs a bill that
// came due overnight. Those run one after another, each reading what the last
// one wrote. claimStep() below covers the case this cannot, two devices at
// once.
let initRunning = null;
let autoFilledDate = null; // the Quick Add date this app set, as opposed to one the user chose
function init() {
  if (initRunning) return initRunning;
  // The longest wait in the app, and it had no indicator of any kind. Ends
  // in the finally below so a failed load cannot leave the bar spinning
  // forever, which would be worse than no bar.
  busyStart();
  lastFullLoadAt = Date.now();
  lastFullLoadDay = localDateISO();
  initRunning = initInner().finally(() => { busyEnd(); initRunning = null; });
  return initRunning;
}
let lastFullLoadAt = 0;
let lastFullLoadDay = null;

async function initInner() {
  // Fire-and-forget, as early as possible: a genuinely cold model measured
  // ~31s to load (gemma.js's warmUpGemma comment), and Quick Add is often
  // the very first thing used after sign-in - starting this here, not just
  // when the Reports page opens, gives it the longest possible head start.
  // Never awaited and never surfaced to the user, same as loadReports()'s
  // own call below - a genuinely dead endpoint costs nothing extra here.
  if (GEMMA_ENDPOINT) warmUpGemma({ endpoint: GEMMA_ENDPOINT, model: GEMMA_MODEL, key: GEMMA_AUTH_KEY });
  fillCategorySelect($("fCategory"));
  fillCategorySelect($("eCategory"));
  fillCategorySelect($("bulkCategorySelect"));
  fillCategorySelect($("budgetCategory"));
  $("currencyList").innerHTML = COMMON_CURRENCIES.map((c) => `<option value="${c}"></option>`).join("");
  // Today, unless the person has picked a date of their own. init() runs
  // again whenever the app comes back to the front, and resetting this each
  // time threw away a date chosen for something bought last week. A date the
  // app put there itself still rolls forward, so a form left idle overnight
  // does not file tomorrow's lunch under yesterday.
  if (!$("fDate").value || $("fDate").value === autoFilledDate) {
    autoFilledDate = localDateISO();
    $("fDate").value = autoFilledDate;
  }
  capBackwardLookingDates();
  await ensureCashAccount();
  await ensureWatchlistSymbols();
  await loadWatchlistSymbols();
  // loadAccounts before loadDebts: the debts list checks accounts for which
  // liabilities are account-linked (to hide their delete button), so it
  // needs a populated `accounts` to render correctly on first paint.
  await loadAccounts();
  await Promise.all([loadRules(), loadProfile(), loadCatalog(), loadDealFindings(), loadAssetPriceFindings(), loadMarketIndexFindings(), loadMarketNewsFindings(), loadAgentRunStatus(), loadDailyRecaps(), loadPortfolioRecaps(), loadDailyPrices(), loadMarketMovers(), loadSymbolFundamentals(), loadHoldingSales(), loadAssets(), loadDebts(), loadAccountActivity(), loadBudgets(), loadSinkingFunds(), loadInvestmentTargets(), loadTrips()]);
  // Both assets and assetPriceFindings are guaranteed loaded by the
  // Promise.all above (no race) - this is what keeps Net Worth/the Assets
  // card/the net-worth trend chart in sync with live prices on every app
  // open, not just whenever someone happens to manually edit a holding.
  if (pricesGood()) await syncAllParentAssetValues();
  // Runs after loadBudgets in the Promise.all above, so this month's record
  // reflects the live limits on every open. Best effort and self-healing: a
  // failure leaves budgetPeriodSyncedFor null, so the next Plan or Reports
  // render retries rather than silently losing the month.
  await ensureBudgetPeriodCurrent();
  await Promise.all([loadExpenses(), loadSubscriptions(), loadIncome(), loadBanks()]);
  // Only with every list these read freshly loaded. Run on a failed one, a due
  // bill was written down and moved on to its next date while the account it
  // comes out of never changed. Skipped work is not lost: the dates do not
  // move, so the next load that works catches up.
  const hadSkipped = automaticWorkSkipped;
  automaticWorkSkipped = !loadsGood(MONEY_LOADS);
  if (automaticWorkSkipped) {
    if (!hadSkipped) toast("Some of your records did not load, so nothing was added automatically. The app will try again by itself.", "error");
  } else {
    await autoLogDueSubscriptions();
    await autoLogDueIncome();
    await autoLogSavingsInterest();
    await autoAccrueLoanInterest();
    await autoAccrueCardInterest();
  }
  await snapshotNetWorthIfNeeded();
  await snapshotPortfolioIfNeeded();
  // After loadAssets(), since this reads assets.price_symbol.
  await syncHoldingsIntoWatchlist();
  // Not only when Reports is opened: the dot beside it has to know.
  await loadInsights();
  // The two findings loaders above already pulled a headline batch, so the
  // slower headline cadence starts from here rather than firing again on
  // the very first tick.
  lastHeadlineRefresh = Date.now();
  // Only now, with accounts, bills, income, balances and the profile all in
  // memory. Drawn any earlier, the strip would flash "add your first account"
  // at someone whose accounts simply had not arrived yet.
  setupReady = true;
  renderSetupStrip();
  renderTabDots();
  renderCheckinLine();
  startLiveRefresh();
  // Not awaited: the live overlay is a best-effort enhancement on top of
  // data that's already rendered, so app startup shouldn't wait on a
  // round-trip to /api/quotes to finish.
  refreshLivePrices();
  // Not awaited either, and last. A model writes this note and can take up to
  // three minutes, and waiting for it held back every dot, the Finish setting
  // up list and the live prices. It draws its own card and dot when it lands.
  // Only writes once the market has closed, at most once per trading day.
  checkBanksIfDue().catch((err) => console.warn("bank check failed", err));
  buildPortfolioRecapIfNeeded().catch((err) => console.warn("portfolio note failed", err));
}

// Every user gets exactly one Cash account + linked Cash asset, auto-created
// on first load rather than manually added (accounts_one_cash_per_user in
// 09_cash_account.sql is the DB-level backstop against duplicates).
async function ensureCashAccount() {
  const { data, error } = await sb.from("accounts").select("id").eq("type", "cash").limit(1);
  // A failed lookup is not "there is no Cash account". Treating it as one
  // went on to insert a new Cash asset; the account insert after it is then
  // refused by the one-per-user index, leaving a stray $0 "Cash" under Things
  // you have. A reload on a flaky connection is exactly when this ran.
  if (error || (data && data.length)) return;
  // The asset and the account in ONE transaction (91). As two inserts, a
  // second device creating Cash at the same moment had its account refused
  // by the one-per-user index and its asset left behind as a stray $0 Cash.
  // Best effort: a failure leaves nothing and the next load tries again.
  const assetId = crypto.randomUUID();
  await moneyTx([
    { op: "insert", table: "assets", row: { id: assetId, name: "Cash", type: "cash", value: 0 } },
    { op: "insert", table: "accounts", row: { name: "Cash", type: "cash", linked_asset_id: assetId } },
  ], { reloadActivity: false });
}

async function loadCatalog() {
  const { data } = await sb.from("subscription_catalog").select("*");
  catalog = data || [];
}

// F6 stretch - dormant until DEAL_FINDINGS_ENABLED is flipped on (config.js) and
// the home-machine search agent starts writing rows (the project notes).
async function loadDealFindings() {
  if (!DEAL_FINDINGS_ENABLED) { dealFindings = []; return; }
  const { data } = await sb.from("deal_findings").select("*").gt("expires_at", new Date().toISOString());
  dealFindings = data || [];
}

// Last-run health for deal-agent.js/price-agent.js (agent_run_status,
// migration 48) - loaded unconditionally (cheap, at most 2 rows) rather
// than gated by DEAL_FINDINGS_ENABLED/PRICE_FINDINGS_ENABLED, since the
// render functions that use it already check those flags themselves
// before showing anything. Previously a rate-limited or failed agent run
// was completely invisible to anyone without SSH access to the server
// machine's raw log file - this is what actually surfaces that to a
// signed-in user instead. Re-renders both dependent cards on its own
// completion (same "whichever parallel load finishes last wins" pattern
// loadAssetPriceFindings() already documents) since loadDealFindings()/
// loadSubscriptions()/loadMarketIndexFindings() all run in parallel with
// this and each also trigger their own render of the same cards.
async function loadAgentRunStatus() {
  const { data } = await sb.from("agent_run_status").select("*");
  agentRunStatus = {};
  for (const row of data || []) agentRunStatus[row.agent] = row;
  renderDealFindings();
  renderMarketOverview();
}

function timeAgo(dateStr) {
  const diffMs = Date.now() - new Date(dateStr).getTime();
  const mins = Math.floor(diffMs / 60000);
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins} minute${mins === 1 ? "" : "s"} ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${days} day${days === 1 ? "" : "s"} ago`;
}

// Shared by renderDealFindings()/renderMarketOverview() below - both
// cards have an identical freshness-line + warning-banner shape, just
// against a different agent name and pair of element ids.
function renderAgentFreshness(agent, freshnessId, warningId) {
  const status = agentRunStatus[agent];
  const freshnessEl = $(freshnessId);
  const warningEl = $(warningId);
  if (!freshnessEl || !warningEl) return;

  if (!status) {
    freshnessEl.textContent = "";
    warningEl.classList.add("hidden");
    return;
  }
  freshnessEl.textContent = `Last updated ${timeAgo(status.ran_at)}`;

  if (status.status === "ok" || !status.detail) {
    warningEl.classList.add("hidden");
    return;
  }

  // A stale problem is not a current problem. `detail` is written in the
  // present tense ("failed this run"), which read as "right now" even when
  // the run it describes was a week old - and it sits directly above index
  // ETF prices that Finnhub refreshed 15 minutes ago, so a working card
  // looked broken. Past a full cadence the run is simply old news: the
  // "Last updated X ago" line above already says so, and that is the
  // honest signal. Only warn while the failure is still the current state.
  // An agent with no entry falls back to the longest window rather than
  // undefined - `ageMs > undefined` is always false, which would keep the
  // warning forever, and silently at that.
  const maxAge = AGENT_WARNING_MAX_AGE_MS[agent] ?? DEFAULT_AGENT_WARNING_MAX_AGE_MS;
  const ageMs = Date.now() - new Date(status.ran_at).getTime();
  if (Number.isFinite(ageMs) && ageMs > maxAge) {
    warningEl.classList.add("hidden");
    return;
  }

  warningEl.classList.remove("hidden");
  // Muted and short, deliberately NOT amber and NOT the agent's own `detail`.
  // That string is written for a log ("6 of 40 live searches failed this run
  // (rate limits or timeouts)"), and in amber next to prices Finnhub had
  // refreshed 11 minutes earlier it made a working card read as unreliable.
  // A partial run is the normal, expected state of a best-effort background
  // job, not something to alarm anyone about - the reader only needs to know
  // the data might not be complete, and "Last updated X ago" directly above
  // already carries how old it is.
  //
  // This is also not the app's only staleness signal: renderPricesAsOf()
  // colors its own line once real prices actually go stale, which answers
  // "is this data old" from the data itself rather than from a job's status.
  // That is the one worth making visible, so this one stays quiet.
  warningEl.style.color = "var(--muted)";
  warningEl.textContent = status.status === "failed"
    ? "Could not refresh last time, showing the most recent data saved."
    : "Some of this may be incomplete, the last refresh only partly finished.";
}

// How long a failed/degraded run stays worth warning about.
//
// **Deliberately SHORTER than the agent's own cadence, not longer.** The
// first attempt here used 8 days for the weekly agents, reasoning that the
// failure is "current" until the next run replaces it - but that is exactly
// what produced the reported problem: a weekly agent's bad run would keep
// its banner up for the entire week until the next one, so the banner was
// effectively permanent. A fixture against the real production row (7 days
// old, degraded) caught it.
//
// The useful question is not "is this still the newest run" but "is this
// still news." A failure is worth explaining while it is recent; after
// that, "Last updated 7 days ago" is the honest and sufficient signal, and
// repeating a week-old rate-limit message next to prices that refreshed 15
// minutes ago just makes a working card look broken.
const DEFAULT_AGENT_WARNING_MAX_AGE_MS = 2 * 24 * 60 * 60 * 1000;
const AGENT_WARNING_MAX_AGE_MS = {
  "price-agent": DEFAULT_AGENT_WARNING_MAX_AGE_MS,
  "deal-agent": DEFAULT_AGENT_WARNING_MAX_AGE_MS,
  // These two run every 15 minutes and daily, so a failure that still
  // matters is necessarily recent - and if either stops running entirely,
  // renderPricesAsOf()'s own amber "prices as of" line already says so.
  "price-agent-fast": 6 * 60 * 60 * 1000,
  "daily-recap": 6 * 60 * 60 * 1000,
};

// Deliberately separate from renderAgentFreshness above, which reflects
// an AGENT RUN's status (the whole weekly Tavily/Gemini pipeline) - this
// reflects the literal truth of the specific real-ticker prices on
// screen, computed straight from their own found_at timestamps
// (latestFinnhubRefresh, investments.js) rather than a job-level status
// row. Matters once the two cadences diverge: "Prices as of 12 minutes
// ago" (Finnhub, FAST_ONLY) and "Last updated 6 days ago" (indexes,
// Tavily+Gemini) can both be true on the same card at once, and blending
// them into one line would misstate one or the other.
// 2x the slowest thing that refreshes a price on screen. The in-app overlay
// ticks every LIVE_REFRESH_MS (5 min) and the server agent every 15 min, so
// the agent is the one that sets this. Raise it in step with either cadence -
// a warning that fires on a perfectly healthy tick is how a working card
// starts reading as broken.
const PRICE_REFRESH_WARN_MINUTES = 30;
function renderPricesAsOf(elId, foundAt) {
  const el = $(elId);
  if (!el) return;
  if (!foundAt) { el.textContent = ""; return; }
  const { open } = marketStatus();
  const minutesAgo = (Date.now() - new Date(foundAt).getTime()) / 60000;
  // Outside the regular session a price many hours old is the correct,
  // current fact - the last close really is the latest price there is.
  // Warn-coloring it would flag ordinary overnight/weekend behavior as a
  // problem, which is exactly what made this line look broken every
  // evening. Only the CLOSED case is stated out loud; see marketStatus()'s
  // own comment for why a wrong "closed" would be worse than silence.
  const stale = open && minutesAgo > PRICE_REFRESH_WARN_MINUTES;
  // The words carry the staleness, not just the colour: this line read
  // identically in both states and only changed tint, so with colour removed
  // the fact disappeared entirely (WCAG 1.4.1).
  el.textContent = open
    ? (stale ? `Prices may be out of date, last updated ${timeAgo(foundAt)}` : `Prices as of ${timeAgo(foundAt)}`)
    : `Market closed, prices as of ${timeAgo(foundAt)}`;
  el.style.color = stale ? "var(--warn)" : "";
}

// Only the columns something on this page actually reads, never select("*").
// source_query/raw_snippet/confidence/expires_at/id are never touched
// client-side for these two tables, and `headlines` is fetched separately
// by fetchLatestHeadlines() below rather than inline - see its comment for
// why pulling it with the price rows costs far more than it looks.
const PRICE_FINDING_COLS = "symbol,price,found_at,explanation,extracted_by";
// renderAssetPriceFindings() additionally shows a source link and currency.
const ASSET_PRICE_FINDING_COLS = `${PRICE_FINDING_COLS},url,currency`;

// A findings row is uniquely identified by symbol + found_at (each agent run
// writes one row per symbol), so dedup needs no id column of its own -
// which is the point, since id is a 36-byte uuid on every one of ~4,600 rows.
const findingKey = (r) => `${r.symbol}|${r.found_at}`;
// Matches the tables' own `expires_at` default (found_at + 2 days) so a
// session left open for days keeps the in-memory array bounded the same way
// the server-side query already bounds the fetch.
const FINDINGS_RETENTION_MS = 2 * 24 * 60 * 60 * 1000;

// Merges any number of findings lists into one deduped, still-fresh array.
// A row carrying `headlines` wins over the same row without it, since the
// price query deliberately omits that column.
function mergeFindings(...lists) {
  const cutoff = new Date(Date.now() - FINDINGS_RETENTION_MS).toISOString();
  const byKey = new Map();
  for (const list of lists) {
    for (const row of list) {
      if (row.found_at && row.found_at < cutoff) continue;
      const existing = byKey.get(findingKey(row));
      if (!existing || (row.headlines && !existing.headlines)) byKey.set(findingKey(row), row);
    }
  }
  return [...byKey.values()];
}

// `since` is what makes refreshLivePrices() cheap: a tick asks only for
// rows newer than the newest one already in memory (~25 rows) instead of
// re-running the full 2-day query. Narrowing by found_at on the INITIAL
// load would have been a no-op - expires_at (found_at + 2 days) already
// bounds that history, and the row count comes from the FAST_ONLY run
// writing all ~24 symbols every 15 minutes, not from a long tail.
//
// Paged, newest first. One unpaged request stopped at the server's 1,000 rows
// with nothing to say so, and in no particular order: once two days of prices
// passed that, the rows left out were the newest, and after the close the page
// showed the middle of the afternoon as the day's last price. Throws on a
// failed read, so a caller keeps the prices it has.
async function fetchFindings(table, cols, since = null) {
  const now = new Date().toISOString();
  return fetchAllPages(() => {
    const q = sb.from(table).select(cols).gt("expires_at", now);
    return (since ? q.gt("found_at", since) : q)
      .order("found_at", { ascending: false }).order("id", { ascending: false });
  }, "There are more prices than can be loaded at once.");
}

// tools/price-agent.js writes headlines on roughly 1 of every 4 FAST_ONLY
// runs (shouldFetchNewsThisRun()) for every symbol at once, so a 2-day
// window holds ~950 near-duplicate copies of a blob - over half the whole
// payload - when latestHeadlinesForSymbol() only ever displays the newest
// per symbol. Taking the most recent few batches instead gets an identical
// render for a fraction of the bytes.
const HEADLINE_ROW_LIMIT = 60;
async function fetchLatestHeadlines(table, cols) {
  const { data } = await sb.from(table).select(`${cols},headlines`)
    .not("headlines", "is", null)
    .gt("expires_at", new Date().toISOString())
    .order("found_at", { ascending: false })
    .limit(HEADLINE_ROW_LIMIT);
  return data || [];
}

// Dormant until PRICE_FINDINGS_ENABLED is flipped on (config.js) and
// tools/price-agent.js starts writing rows (the project notes, Assets #4).
// Loads in parallel with loadAssets() (init()'s Promise.all), so this also
// re-renders on its own completion - whichever of the two finishes second
// is the one that ends up with a correct render, same pattern
// renderRecurringCandidates() already uses for its own two parallel loads.
async function loadAssetPriceFindings() {
  if (!PRICE_FINDINGS_ENABLED) { assetPriceFindings = []; return; }
  try {
    const [prices, headlines] = await Promise.all([
      fetchFindings("asset_price_findings", ASSET_PRICE_FINDING_COLS),
      fetchLatestHeadlines("asset_price_findings", ASSET_PRICE_FINDING_COLS),
    ]);
    assetPriceFindings = mergeFindings(prices, headlines);
    noteLoad("prices", null);
  } catch (error) {
    noteLoad("prices", error); // the prices already here stay
  }
}

// Same dormant-until-flag shape as loadAssetPriceFindings above, same
// PRICE_FINDINGS_ENABLED flag (one switch for "is the price-agent
// pipeline on," not a second flag for what's fundamentally the same
// pipeline just writing to a different table for a fixed index list).
async function loadMarketIndexFindings() {
  if (!PRICE_FINDINGS_ENABLED) { marketIndexFindings = []; renderMarketOverview(); return; }
  try {
    const [prices, headlines] = await Promise.all([
      fetchFindings("market_index_findings", PRICE_FINDING_COLS),
      fetchLatestHeadlines("market_index_findings", PRICE_FINDING_COLS),
    ]);
    marketIndexFindings = mergeFindings(prices, headlines);
    noteLoad("market prices", null);
  } catch (error) {
    noteLoad("market prices", error); // the prices already here stay
  }
  renderMarketOverview();
}

// Same dormant-until-flag shape as loadMarketIndexFindings above, same
// PRICE_FINDINGS_ENABLED flag - one switch for the whole dormant pipeline.
async function loadMarketNewsFindings() {
  if (!PRICE_FINDINGS_ENABLED) { marketNewsFindings = []; renderMarketOverview(); return; }
  const { data } = await sb.from("market_news_findings").select("*").gt("expires_at", new Date().toISOString());
  marketNewsFindings = data || [];
  renderMarketOverview();
}

// The stored daily recap (daily_recaps). Unlike the findings loaders
// above this is NOT gated by PRICE_FINDINGS_ENABLED: that flag gates the
// live-pricing pipeline, and a recap is a different thing - it is built
// entirely from data already in the database, makes no live call of its
// own, and stays readable even if live pricing were switched off. Only a
// handful of rows, newest first.
const RECAP_HISTORY_DAYS = 30;
// PAGED, not one unbounded select. This table only grows - about 28 rows a
// trading day, retained indefinitely, nothing purges it - and it passed a
// thousand rows on 2026-10-14. PostgREST caps a response silently, which is
// why fetchAllPages() exists and throws at its own cap instead.
//
// The old read was ordered ASCENDING by date, which is what made a cap
// dangerous rather than merely lossy: the rows it would drop are the NEWEST,
// and every reader here wants exactly those. Measured against a 1,000-row
// cap on the real 1,078 rows, recapBreadthDetail() reported 16 of 16
// companies up instead of 24 of 24 - a confidently wrong figure under the
// label "companies you track", not an empty state that admits it knows
// nothing.
//
// Paged on (symbol, trade_date) because that pair is the table's PRIMARY KEY
// and therefore unique: each .range() is a separate query and Postgres does
// not promise a stable order for rows tied on the sort key, so paging on
// trade_date alone could repeat or skip a row at a page boundary. Nothing
// downstream depends on the order it arrives in - priceSeries() and
// priceRangeStats() both sort internally.
//
// A date window is NOT the fix: PRICE_HISTORY_RANGES offers "Max", so any
// cutoff here would silently shorten the one range that promises not to be.
const TOO_MANY_PRICE_ROWS = "There is more recorded price history than can be loaded at once.";
async function loadDailyPrices() {
  try {
    dailyPrices = await fetchAllPages(() => sb.from("daily_prices")
      // previous_close is what makes recapBreadthDetail() agree with the
      // recap's stored counts exactly: it is the first thing buildDailyRecap()
      // compares against, and deriving a prior close here instead would be a
      // second definition of the day's move.
      .select("symbol,trade_date,open,high,low,close,previous_close")
      .order("symbol", { ascending: true })
      .order("trade_date", { ascending: true }), TOO_MANY_PRICE_ROWS);
  } catch (error) {
    // This runs inside init()'s Promise.all, so rejecting would take the
    // whole app load down over one optional card. It must also not read as
    // "no price history yet" - that is a different claim, and the one the
    // empty state already makes.
    dailyPrices = [];
    dailyPricesLoadError = error;
    renderPriceHistory();
    return;
  }
  dailyPricesLoadError = null;
  renderPriceHistory();
}

async function loadSymbolFundamentals() {
  const { data } = await sb.from("symbol_fundamentals")
    .select("symbol,company_name,market_cap,pe_ratio,dividend_yield,industry,fetched_at");
  symbolFundamentals = data || [];
  renderPriceHistory();
}

// The user's own movers watchlist. Seeded with the same 20 defaults on
// first load (ensureWatchlistSymbols) so a new user sees exactly what the
// old hardcoded list showed.
async function loadWatchlistSymbols() {
  // sort_order first, symbol as the tiebreak. Both halves are needed: a row
  // inserted by a path that never set a position (the holdings sync before
  // this existed, a hand-written insert) carries null, and nullsFirst:false
  // sends those to the end rather than the top - the safe direction for a
  // column whose whole job is "where the user put it". The symbol tiebreak is
  // what keeps the order deterministic among them, so the list cannot shuffle
  // between loads.
  const { data } = await sb.from("watchlist_symbols").select("*")
    .order("sort_order", { ascending: true, nullsFirst: false })
    .order("symbol");
  watchlistSymbols = data || [];
  renderWatchlistEditor();
}

// The position a newly added symbol takes: the end of the list. Appending
// rather than inserting is deliberate - adding a stock (or having one added
// for you because you bought it) must never push the order you arranged
// around underneath you.
function nextWatchlistOrder() {
  return watchlistSymbols.reduce((max, w) => Math.max(max, Number(w.sort_order) || 0), 0) + 1;
}

// Market-wide movers for the most recent day we have any. Deliberately
// keyed off whatever the newest trade_date in the table is rather than
// today's calendar date, same reasoning buildDailyRecap uses: a weekend or
// holiday should show the last real trading day, not an empty card.
async function loadMarketMovers() {
  const { data: dates } = await sb.from("market_movers")
    .select("trade_date").order("trade_date", { ascending: false }).limit(1);
  if (!dates || !dates.length) { marketMovers = []; renderMarketMovers(); return; }
  const tradeDate = dates[0].trade_date;
  const [{ data: rows }, { data: summary }] = await Promise.all([
    sb.from("market_movers").select("*").eq("trade_date", tradeDate).order("rank"),
    sb.from("market_mover_summaries").select("summary").eq("trade_date", tradeDate).maybeSingle(),
  ]);
  marketMovers = rows || [];
  marketMoverSummary = summary?.summary || null;
  renderMarketMovers();
}

async function loadHoldingSales() {
  const { data, error } = await sb.from("holding_sales").select("*").order("sold_on", { ascending: false });
  if (noteLoad("sales", error)) holdingSales = data || [];
  renderRealizedGains();
}

// Same shape as ensureCashAccount(): seed real rows once rather than
// treating "empty" as "use the defaults", which would make removing a
// default symbol impossible.
async function ensureWatchlistSymbols() {
  const { data, error } = await sb.from("watchlist_symbols").select("id").limit(1);
  if (error || data?.length) return; // a failed check is not an empty list
  const rows = Object.entries(DEFAULT_WATCHLIST).map(([symbol, company_name]) => ({ symbol, company_name }));
  await sb.from("watchlist_symbols").insert(rows);
}

// Anything you own is automatically something you track - you should never
// have to re-add a ticker to the watchlist that you already hold. The
// dependency runs one way on purpose: holdings feed INTO the watchlist,
// never the reverse, so adding a symbol here never implies owning it.
//
// Removing an auto-added symbol only sticks until the next load while you
// still hold it, which is correct rather than annoying: the movers list,
// breadth count and recap would otherwise silently stop covering a stock
// you actually own. renderWatchlistEditor() labels those rows so the
// reason is visible instead of looking like a bug.
async function syncHoldingsIntoWatchlist() {
  const held = ownedPriceSymbols();
  if (!held.length) return;
  const tracked = new Set(watchlistSymbols.map((w) => (w.symbol || "").trim().toUpperCase()));
  const missing = held.filter((s) => !tracked.has(s));
  if (!missing.length) return;
  // company_name left null: the agent backfills it from the company
  // profile, and a null degrades to ticker-only headline matching rather
  // than breaking anything.
  // Positions continue from the end of the current list rather than being
  // left null, so a symbol added for you lands somewhere stable instead of
  // relying on the reader's null-sorts-last fallback every time.
  let next = nextWatchlistOrder();
  const { error } = await sb.from("watchlist_symbols")
    .insert(missing.map((symbol) => ({ symbol, company_name: null, sort_order: next++ })));
  if (error) return; // best-effort - never block app load over this
  await loadWatchlistSymbols();
}

async function loadDailyRecaps() {
  const { data } = await sb.from("daily_recaps")
    .select("trade_date,movers,breadth,index_moves,summary,generated_by,context_headlines")
    .order("trade_date", { ascending: false })
    .limit(RECAP_HISTORY_DAYS);
  dailyRecaps = data || [];
  await loadRecapHeadlines(latestRecap(dailyRecaps)?.tradeDate);
  renderDailyRecap();
  renderTabDots();
  // The movers card's date line compares against the newest recap, and the two
  // load in parallel, so whichever lands second has to redraw it.
  renderMarketMovers();
}

// The headline the server chose for each of THIS person's stocks on the
// recap's day, stored on this person's own copy of that stock's daily_prices
// row (94), which nobody else can read. A failed load is remembered rather
// than treated as "nothing was published": the card must not state that about
// a company when it simply could not find out.
let recapHeadlines = { date: null, bySymbol: new Map(), loaded: false };
async function loadRecapHeadlines(tradeDate) {
  if (!tradeDate) { recapHeadlines = { date: null, bySymbol: new Map(), loaded: false }; return; }
  const { data, error } = await sb.from("daily_prices")
    .select("symbol,headline")
    .eq("trade_date", tradeDate)
    .not("headline", "is", null);
  const bySymbol = new Map();
  for (const row of (error ? [] : data || [])) {
    const symbol = (row.symbol || "").trim().toUpperCase();
    if (symbol && row.headline && row.headline.title && row.headline.url) bySymbol.set(symbol, row.headline);
  }
  recapHeadlines = { date: tradeDate, bySymbol, loaded: !error };
}

// ---- LIVE PRICE REFRESH ----------------------------------------------------
// tools/price-agent.js's FAST_ONLY run writes real Finnhub prices every 15
// minutes, but init() read those tables exactly ONCE - so an installed
// home-screen icon left open (which is the normal case here, not an edge
// case: an iOS icon keeps its own storage container and a password session
// stays signed in for days) kept showing whatever it fetched at the last
// cold start. The data was never the stale part; the page was.
//
// Cheap by construction rather than by luck: a tick asks only for rows
// newer than the newest already in memory (~25 rows, a few kB), so this
// never re-runs the full initial 2-day query.
//
// FIVE minutes, not the original one. A tick is not just three reads: it ends
// in syncAllParentAssetValues(), which writes every moved asset row, re-runs
// the whole loadAssets() SELECT when anything changed, and then upserts the
// day's net_worth_snapshots row. That is a write path, once per tick, per open
// tab - and an installed icon left open all day is the normal case here. The
// server agent only refreshes every 15 minutes anyway, so a 60-second overlay
// was asking for a number that mostly could not have moved.
const LIVE_REFRESH_MS = 5 * 60 * 1000;
// Headlines land on only ~1 of every 4 agent runs and are much heavier per
// row than a price, so they get their own slower cadence instead of riding
// every tick.
const HEADLINE_REFRESH_MS = 15 * 60 * 1000;
let liveRefreshTimer = null;
let lastHeadlineRefresh = 0;

const newestFoundAt = (rows) =>
  rows.reduce((max, r) => (r.found_at && (!max || r.found_at > max) ? r.found_at : max), null);

function renderPriceDependentCards() {
  renderMarketOverview();
  renderInvestments();
  renderPriceHistory();
  renderMarketMovers();
}

// ---- LIVE QUOTE OVERLAY ----------------------------------------------------
// The findings tables are only ever as fresh as the server machine's
// 15-minute FAST_ONLY run, which is a real dependency on one Mac being
// awake. This asks worker.js's /api/quotes for the same symbols directly,
// so the numbers on screen are current to the minute and keep working even
// when that machine is off. The findings rows stay the fallback, and stay
// the only source of what a live quote doesn't carry - the weekly Gemini
// explanation and the real Finnhub headlines.
//
// Written into the SAME row shape the findings tables use, so every
// existing render path picks a quote up as "today's latest finding" for
// that symbol with no changes of its own. Tagged `live` so each tick
// REPLACES the previous overlay rather than appending to it: the findings
// tables are insert-only history on purpose, but this is a moving snapshot
// of right now, not a series worth keeping. Nothing here is ever written
// back to the database.
const ownedPriceSymbols = () => [...new Set(
  assets.filter((a) => a.price_symbol).map((a) => a.price_symbol.trim().toUpperCase())
)];
const indexPriceSymbols = () => [...new Set(
  [...moverSymbols(), ...Object.values(MARKET_INDEX_ETF_PROXIES)]
)];
// Every symbol THIS user's app has a reason to chart: their own tracked list,
// anything they own, and the four index proxies the Overview card links to.
//
// The database decides who reads what (94): the shared rows for the public
// list and this person's own copies, nothing else. Before that, daily_prices
// held every user's symbols and reading it back unfiltered put symbols only
// SOMEONE ELSE tracks into this user's picker (measured 2026-10-14), which,
// because syncHoldingsIntoWatchlist() adds anything you own, disclosed
// holdings. This narrowing stays as a second line, and because the shared
// public rows are readable by everyone, it also keeps the picker to what this
// person follows.
const chartableSymbols = () => new Set([...indexPriceSymbols(), ...ownedPriceSymbols()]);

// The two price feeds with any missing trading day filled from its close
// (withDailyCloses). Every reader that turns a price into a figure goes
// through these, so a holding, net worth, the export and the market cards
// cannot disagree about whether a weekend has a price. Remembered against the
// arrays they were built from, because one render asks many times.
let pricedFindingsMemo = { asset: null, market: null };
function filledFindings(slot, findings, symbols) {
  const key = symbols.join(",");
  const m = pricedFindingsMemo[slot];
  if (m && m.findings === findings && m.daily === dailyPrices && m.key === key) return m.out;
  const out = withDailyCloses(findings, dailyPrices, symbols);
  pricedFindingsMemo[slot] = { findings, daily: dailyPrices, key, out };
  return out;
}
const pricedAssetFindings = () => filledFindings("asset", assetPriceFindings, ownedPriceSymbols());
const pricedMarketFindings = () => filledFindings("market", marketIndexFindings, indexPriceSymbols());

// In batches of QUOTE_BATCH, the most worker.js takes in one request. An
// account can follow up to 50 companies beyond the 24 starter symbols, and a
// single request over the limit was refused whole, which left every price on
// the page without its live figure. A batch that fails just leaves its own
// symbols to the stored prices.
const QUOTE_BATCH = 40;
async function fetchLiveQuotes(symbols) {
  if (!symbols.length) return null;
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return null;
  const batches = [];
  for (let i = 0; i < symbols.length; i += QUOTE_BATCH) batches.push(symbols.slice(i, i + QUOTE_BATCH));
  const answers = await Promise.all(batches.map(async (batch) => {
    try {
      const res = await fetch(`/api/quotes?symbols=${encodeURIComponent(batch.join(","))}`, {
        headers: { Authorization: `Bearer ${session.access_token}` },
      });
      if (!res.ok) return null;
      const data = await res.json();
      return data.quotes || null;
    } catch {
      return null;
    }
  }));
  if (answers.every((a) => a == null)) return null;
  return Object.assign({}, ...answers.filter(Boolean));
}

// Two rows per symbol, not one. The live price is today's; Finnhub's own
// `previousClose` rides along on the same call and becomes a synthetic
// PRIOR-day row, which is what lets dailyFindingsForSymbol() derive an
// exact day change with no changes to any pure function. Without it the
// prior day would be whatever row the agent last happened to write, so a
// day the server machine was off would silently be presented as "today's"
// change against a two-day-old price.
//
// Stamped at the very end of the previous UTC day. That WAS chosen to win
// the prior day's bucket outright, and no longer does: dateKey() buckets by
// America/New_York now, where 23:59:59.999Z is only 19:59 ET, so a real agent
// row written later that evening sits later in the same ET bucket and wins
// instead. It is harmless because both hold the same frozen close, which is
// why nothing looks wrong - but do not reintroduce a dependency on this row
// outranking the agent's, because it does not. What the stamp still buys is
// landing in the PRIOR day's bucket rather than today's, which is all
// dailyFindingsForSymbol() needs to derive a day change.
function liveQuoteRows(quotes, symbols, stamp) {
  const prev = new Date(Date.parse(stamp) - 24 * 60 * 60 * 1000);
  prev.setUTCHours(23, 59, 59, 999);
  const prevStamp = prev.toISOString();
  const rows = [];
  for (const symbol of symbols) {
    const quote = quotes[symbol];
    if (!quote || quote.price == null) continue;
    rows.push({ symbol, price: quote.price, found_at: stamp, extracted_by: "finnhub", live: true });
    if (quote.previousClose != null) {
      rows.push({ symbol, price: quote.previousClose, found_at: prevStamp, extracted_by: "finnhub", live: true });
    }
  }
  return rows;
}

// Only the symbols that got an answer are replaced. Dropping every live price
// first meant a refresh the price service was too busy to answer put a holding
// back to its last stored price, up to 15 minutes older than the one already
// on screen. A newer stored price still wins, because it is dated later.
function applyLiveQuotes(quotes) {
  const stamp = new Date().toISOString();
  const keep = (r) => !r.live || quotes[r.symbol]?.price == null;
  assetPriceFindings = mergeFindings(
    assetPriceFindings.filter(keep),
    liveQuoteRows(quotes, ownedPriceSymbols(), stamp)
  );
  marketIndexFindings = mergeFindings(
    marketIndexFindings.filter(keep),
    liveQuoteRows(quotes, indexPriceSymbols(), stamp)
  );
}

// Best-effort throughout: a failed refresh leaves the last-known prices on
// screen rather than blanking a card, the same non-fatal shape the loaders
// above and retrieveRelevantHistory() already have.
async function refreshLivePrices() {
  if (!PRICE_FINDINGS_ENABLED || !userId || document.hidden) return;
  // Market shut: no fetch at all, since a price genuinely cannot change
  // between the close and the next open - a tick could only ever re-read
  // the same last-close rows. Still re-renders, so the freshness lines
  // pick up "Market closed" at the bell instead of only at the next
  // navigation, and keep their "X ago" reading current.
  if (!marketStatus().open) { renderPriceDependentCards(); return; }
  try {
    const wantHeadlines = Date.now() - lastHeadlineRefresh > HEADLINE_REFRESH_MS;
    // newestFoundAt() is read BEFORE the overlay is reapplied below, and the
    // overlay's own rows are excluded from it - a synthetic row stamped
    // "now" would otherwise become the incremental cursor and permanently
    // hide every real agent row written after it.
    const assetSince = newestFoundAt(assetPriceFindings.filter((r) => !r.live));
    const indexSince = newestFoundAt(marketIndexFindings.filter((r) => !r.live));
    const [assetRows, indexRows, assetHeads, indexHeads, quotes] = await Promise.all([
      fetchFindings("asset_price_findings", ASSET_PRICE_FINDING_COLS, assetSince),
      fetchFindings("market_index_findings", PRICE_FINDING_COLS, indexSince),
      wantHeadlines ? fetchLatestHeadlines("asset_price_findings", ASSET_PRICE_FINDING_COLS) : [],
      wantHeadlines ? fetchLatestHeadlines("market_index_findings", PRICE_FINDING_COLS) : [],
      fetchLiveQuotes([...new Set([...ownedPriceSymbols(), ...indexPriceSymbols()])]),
    ]);
    if (wantHeadlines) lastHeadlineRefresh = Date.now();
    assetPriceFindings = mergeFindings(assetPriceFindings, assetRows, assetHeads);
    marketIndexFindings = mergeFindings(marketIndexFindings, indexRows, indexHeads);
    // Reapplied after the agent rows land, so the overlay always sits on
    // top of the freshest stored data rather than being merged underneath.
    if (quotes) applyLiveQuotes(quotes);
    renderPriceDependentCards();
    // The prices above are only worth something to net worth if it follows
    // them. Recomputed from the same findings, then written back (and the
    // day's snapshot refreshed) only when a value actually moved.
    renderNetWorth();
    if (pricesGood() && await syncAllParentAssetValues()) await snapshotNetWorthIfNeeded();
  } catch {
    // Leave the existing prices and their honest "as of" reading in place.
  }
}

// Deliberately NOT scoped to the Investments view: the Log page's own
// "Live asset prices" card reads the same rows, and an incremental tick is
// cheap enough that gating it per-view would add branching for no real
// saving. Restarted rather than stacked, since renderAuth() can run init()
// again on a later auth-state change.
function startLiveRefresh() {
  if (liveRefreshTimer) clearInterval(liveRefreshTimer);
  // The same tick also notices a new calendar day on a tab nobody hid. The
  // hourly token refresh used to cover that by accident: without it a tab
  // left in front past midnight kept yesterday in the Quick Add date and did
  // not log a bill that came due today until it was hidden and shown again.
  liveRefreshTimer = setInterval(async () => {
    if (!(await refreshIfDue(false))) refreshLivePrices();
  }, LIVE_REFRESH_MS);
}

// A background tab has its timers throttled hard, so returning to the app
// after hours away needs its own immediate catch-up - this is the path that
// actually matters for an installed icon, where "reopening" never reloads
// the page.
// Coming back to the app after a while runs the full load again, which is
// how an installed icon picks up what another device changed and logs a bill
// that came due while it was in the background. Only after a real absence or
// a new calendar day, not on every glance: this used to happen by accident on
// every return, through the auth library's own announcements.
const REFRESH_AFTER_AWAY_MS = 30 * 60 * 1000;
let refreshChecking = false;
// The day's recap is written after the close, when nothing else on an open page
// asks for anything, so its dot would have waited for the next day. Each recap
// is acted on once, so one that will not load cannot reload the page all night.
let recapPickedUp = null;
async function newRecapOut() {
  if (document.hidden || marketStatus().open) return false;
  const { data, error } = await sb.from("daily_recaps")
    .select("trade_date").order("trade_date", { ascending: false }).limit(1);
  const newest = data?.[0]?.trade_date;
  if (error || !newest || newest === recapPickedUp || newest <= (dailyRecaps[0]?.trade_date ?? "")) return false;
  recapPickedUp = newest;
  return true;
}
// Runs the full load again when it is due, and resolves true if it did.
// Due means a new calendar day (dates roll over and bills come due), a new
// daily recap, or, when `returning`, half an hour since the last one. The
// timer above passes false, so a tab in use is not reloaded every half hour
// under a form.
async function refreshIfDue(returning) {
  if (!loadedForUser || initRunning || refreshChecking) return false;
  const newDay = localDateISO() !== lastFullLoadDay;
  refreshChecking = true;
  try {
    // Something the automatic work or the day's figures need failed to load,
    // when the app opened or after a save since.
    const retry = automaticWorkSkipped || MONEY_LOADS.some((n) => loadProblems.has(n)) || !pricesGood();
    if (!newDay && !retry && !(returning && Date.now() - lastFullLoadAt >= REFRESH_AFTER_AWAY_MS) && !(await newRecapOut())) return false;
    // One small read first. A phone often comes to the front before its
    // connection does, and several loaders replace their list with nothing
    // when a request fails, so a load started then blanked the page and was
    // counted as done for the next half hour. With no connection, what is on
    // screen stays and this is tried again on the next return, the next tick,
    // or when the browser reports being back online.
    const { error } = await sb.from("accounts").select("id").limit(1);
    if (error) return false;
    await init();
    // The page being looked at has loads of its own (Reports, the Plan
    // forecast, the Investments renders) that init() does not run.
    goToView(document.body.dataset.view || lastView());
    return true;
  } catch (err) {
    console.warn("refresh on return failed", err);
    return false;
  } finally {
    refreshChecking = false;
  }
}
document.addEventListener("visibilitychange", async () => {
  if (document.hidden) return;
  renderTabDots(); // a card already on screen has only now been seen
  // init() refreshes prices at its end, so only one of the two is needed.
  if (!(await refreshIfDue(true))) refreshLivePrices();
});
window.addEventListener("online", () => { refreshIfDue(true); });

// A blank "None" first option, not just the real categories - so a select
// that's never been explicitly set (fCategory on a fresh Quick Add) starts
// genuinely empty rather than silently defaulting to CATEGORIES[0] ("Food")
// the way an <select> with no blank option always does. That default was
// masking category as a de-facto optional field: the saveBtn/editSave
// validation already checked `if (!category) return toast(...)`, but the
// check could never actually fire since the select could never BE empty.
// Every caller (fCategory, eCategory, bulkCategorySelect, budgetCategory)
// already has that same guard, so this one change makes "required" real
// everywhere at once rather than needing a per-caller fix. eCategory's own
// `.value = row.category ?? CATEGORIES[0]` (openEdit, below) still
// explicitly selects a real category for an existing expense regardless -
// an already-saved expense always has one, so it never lands on "None".
// How often money moves, in words rather than the stored enum. "Semiannual"
// and "Biweekly" are finance-form words, not ones a first-timer reads quickly,
// and "Semimonthly" is genuinely ambiguous (twice a month, or every two
// weeks?) - it is the one people most often get wrong.
//
// ONE map per enum, read by BOTH the picker and the list, for the reason
// fillCategorySelect exists: the option labels used to live in index.html
// while the list rendered cap(billing_cycle), so the form said one word and
// the row beneath it said another. The stored VALUES are untouched - renaming
// those would mean migrating live financial data for a label change.
const BILLING_CYCLE_LABEL = {
  monthly: "Every month", quarterly: "Every 3 months", semiannual: "Every 6 months",
  annual: "Once a year", other: "Something else",
};
const INCOME_CADENCE_LABEL = {
  weekly: "Every week", biweekly: "Every 2 weeks", semimonthly: "Twice a month",
  monthly: "Every month", annual: "Once a year", one_time: "Just once",
};
const fillEnumSelect = (sel, labels) => {
  const keep = sel.value;
  sel.innerHTML = Object.entries(labels).map(([v, t]) => `<option value="${v}">${t}</option>`).join("");
  if (keep) sel.value = keep;
};

function fillCategorySelect(sel) {
  // Keeps the current choice: init() refills these every time the app comes
  // back to the front, which used to blank a category already picked.
  setOptionsKeepingChoice(sel, `<option value="">None</option>` + CATEGORIES.map((c) => `<option>${c}</option>`).join(""));
}

async function loadRules() {
  const { data } = await sb.from("category_rules").select("keyword,category");
  userRules = {};
  (data || []).forEach((r) => { userRules[r.keyword] = r.category; });
}

// ---- ACCOUNTS --------------------------------------------------------------
// Every account type from docs/bank-account-types-research.md, as a single
// data-driven config instead of one hardcoded map per concern - adding a
// new type later means adding one entry here, not touching five different
// functions. `kind` decides whether saving this type auto-creates+links a
// row in `assets` (money you have) or `liabilities` (money you owe);
// `linkType` is that row's own `type` value. `category` groups the account
// type picker (see setAcctType/index.html) and decides the bank-name
// validation strictness (see isKnownBank below) - a checking account is
// realistically at an FDIC bank, a brokerage or crypto exchange is not.
// Business accounts and escrow accounts are deliberately excluded - see
// 17_expand_account_types.sql for why.
// 'cash' is deliberately absent - there's exactly one Cash account per
// user, auto-managed by ensureCashAccount(), never created through this
// form, and the only type exempt from needing a bank (accounts_bank_name_
// required, 14_account_bank_name.sql). 'other'/'checking' stay valid at
// the database level for backward compatibility but aren't offered here.
const ACCOUNT_TYPES = {
  debit:                  { label: "Checking",                    category: "Deposit accounts",         kind: "asset",     linkType: "bank" },
  savings:                { label: "Savings",                     category: "Deposit accounts",         kind: "asset",     linkType: "savings" },
  money_market:           { label: "Money Market",                category: "Deposit accounts",         kind: "asset",     linkType: "money_market" },
  cash_management:        { label: "Cash Management",             category: "Deposit accounts",         kind: "asset",     linkType: "cash_management" },
  cd:                     { label: "Certificate of Deposit",      category: "Deposit accounts",         kind: "asset",     linkType: "cd" },

  credit:                 { label: "Credit Card",                 category: "Credit accounts",          kind: "liability", linkType: "credit_card" },
  charge_card:            { label: "Charge Card",                 category: "Credit accounts",          kind: "liability", linkType: "charge_card" },
  secured_credit_card:    { label: "Secured Credit Card",         category: "Credit accounts",          kind: "liability", linkType: "secured_credit_card" },
  store_card:             { label: "Store / Retail Card",         category: "Credit accounts",          kind: "liability", linkType: "store_card" },
  personal_line_of_credit:{ label: "Personal Line of Credit",     category: "Credit accounts",          kind: "liability", linkType: "personal_line_of_credit" },
  heloc:                  { label: "HELOC",                       category: "Credit accounts",          kind: "liability", linkType: "heloc" },
  overdraft_line:         { label: "Overdraft Line of Credit",    category: "Credit accounts",          kind: "liability", linkType: "overdraft_line" },
  bnpl:                   { label: "Buy Now, Pay Later",          category: "Credit accounts",          kind: "liability", linkType: "bnpl" },

  medical_credit_card:    { label: "Medical / Deferred-Interest Card", category: "Credit accounts",     kind: "liability", linkType: "medical_credit_card" },

  personal_loan:          { label: "Personal Loan",               category: "Loans",                    kind: "liability", linkType: "personal_loan" },
  auto_loan:              { label: "Auto Loan",                   category: "Loans",                    kind: "liability", linkType: "auto_loan" },
  mortgage:               { label: "Mortgage",                    category: "Loans",                    kind: "liability", linkType: "mortgage" },
  home_equity_loan:       { label: "Home Equity Loan",            category: "Loans",                    kind: "liability", linkType: "home_equity_loan" },
  student_loan:           { label: "Student Loan",                category: "Loans",                    kind: "liability", linkType: "student_loan" },
  payday_loan:            { label: "Payday Loan",                 category: "Loans",                    kind: "liability", linkType: "payday_loan" },
  title_loan:             { label: "Title Loan",                  category: "Loans",                    kind: "liability", linkType: "title_loan" },
  credit_builder_loan:    { label: "Credit-Builder Loan",         category: "Loans",                    kind: "liability", linkType: "credit_builder_loan" },
  retirement_plan_loan:   { label: "Retirement Plan Loan",        category: "Loans",                    kind: "liability", linkType: "retirement_plan_loan" },

  // Traditional vs. Roth is the single most consequential split in this
  // whole table and it is NOT cosmetic: a traditional balance is pre-tax
  // (a future withdrawal owes income tax, so the number shown overstates
  // what the money is actually worth) while a Roth balance is post-tax
  // (qualified withdrawals owe nothing, so the number is what you keep).
  // Both still count into net worth at face value here - see
  // docs/bank-account-types-research.md for why that is the honest default
  // rather than applying a guessed tax haircut.
  traditional_401k:       { label: "401(k) (Traditional)",        category: "Retirement & investment",  kind: "asset",     linkType: "traditional_401k" },
  roth_401k:              { label: "401(k) (Roth)",               category: "Retirement & investment",  kind: "asset",     linkType: "roth_401k" },
  plan_403b:              { label: "403(b)",                      category: "Retirement & investment",  kind: "asset",     linkType: "plan_403b" },
  plan_457b:              { label: "457(b)",                      category: "Retirement & investment",  kind: "asset",     linkType: "plan_457b" },
  traditional_ira:        { label: "Traditional IRA",             category: "Retirement & investment",  kind: "asset",     linkType: "traditional_ira" },
  roth_ira:               { label: "Roth IRA",                    category: "Retirement & investment",  kind: "asset",     linkType: "roth_ira" },
  sep_ira:                { label: "SEP IRA",                     category: "Retirement & investment",  kind: "asset",     linkType: "sep_ira" },
  simple_ira:             { label: "SIMPLE IRA",                  category: "Retirement & investment",  kind: "asset",     linkType: "simple_ira" },
  brokerage:              { label: "Brokerage",                   category: "Retirement & investment",  kind: "asset",     linkType: "brokerage" },
  espp:                   { label: "Employee Stock Purchase Plan",category: "Retirement & investment",  kind: "asset",     linkType: "espp" },
  pension:                { label: "Pension (Defined Benefit)",   category: "Retirement & investment",  kind: "asset",     linkType: "pension" },
  custodial_utma:         { label: "UTMA / UGMA Custodial",       category: "Retirement & investment",  kind: "asset",     linkType: "custodial_utma" },
  plan_529:               { label: "529 Plan",                    category: "Retirement & investment",  kind: "asset",     linkType: "plan_529" },
  tsp:                    { label: "Thrift Savings Plan (TSP)",   category: "Retirement & investment",  kind: "asset",     linkType: "tsp" },
  solo_401k:              { label: "Solo 401(k)",                 category: "Retirement & investment",  kind: "asset",     linkType: "solo_401k" },
  rollover_inherited_ira: { label: "Rollover / Inherited IRA",    category: "Retirement & investment",  kind: "asset",     linkType: "rollover_inherited_ira" },
  annuity:                { label: "Annuity",                     category: "Retirement & investment",  kind: "asset",     linkType: "annuity" },
  // Superseded by the split-out types above, kept so existing rows still
  // resolve to a readable label - see LEGACY_ACCOUNT_TYPES.
  retirement_employer:    { label: "401(k) / 403(b) / 457",       category: "Retirement & investment",  kind: "asset",     linkType: "retirement_employer" },
  ira:                    { label: "IRA (unspecified)",           category: "Retirement & investment",  kind: "asset",     linkType: "ira" },

  hsa:                    { label: "HSA",                         category: "Specialty",                kind: "asset",     linkType: "hsa" },
  fsa:                    { label: "FSA",                         category: "Specialty",                kind: "asset",     linkType: "fsa" },
  hra:                    { label: "HRA",                         category: "Specialty",                kind: "asset",     linkType: "hra" },
  dependent_care_fsa:     { label: "Dependent Care FSA",          category: "Specialty",                kind: "asset",     linkType: "dependent_care_fsa" },
  coverdell_esa:          { label: "Coverdell ESA",               category: "Specialty",                kind: "asset",     linkType: "coverdell_esa" },
  able_account:           { label: "ABLE Account",                category: "Specialty",                kind: "asset",     linkType: "able_account" },
  prepaid_card:           { label: "Prepaid Card",                category: "Specialty",                kind: "asset",     linkType: "prepaid_card" },
  payroll_card:           { label: "Payroll Card",                category: "Specialty",                kind: "asset",     linkType: "payroll_card" },
  second_chance_checking: { label: "Second-Chance Checking",      category: "Specialty",                kind: "asset",     linkType: "second_chance_checking" },
  digital_wallet:         { label: "Digital Wallet",              category: "Specialty",                kind: "asset",     linkType: "digital_wallet" },
  treasury_direct:        { label: "Treasury Direct",             category: "Specialty",                kind: "asset",     linkType: "treasury_direct" },
  crypto:                 { label: "Cryptocurrency",              category: "Specialty",                kind: "asset",     linkType: "crypto" },
  multi_currency:         { label: "Multi-Currency Account",      category: "Specialty",                kind: "asset",     linkType: "multi_currency" },
  life_insurance_cash_value: { label: "Life Insurance Cash Value",category: "Specialty",                kind: "asset",     linkType: "life_insurance_cash_value" },
  trust_account:          { label: "Trust Account",               category: "Specialty",                kind: "asset",     linkType: "trust_account" },
};
// Types that predate a finer-grained split and are no longer offered when
// creating something new, but must stay in ACCOUNT_TYPES so rows already
// stored against them still render a real label instead of a raw enum
// value. 'ira' and 'retirement_employer' were single buckets before
// Traditional/Roth/SEP/SIMPLE and 401(k)/403(b)/457 were split out above -
// the distinction is a genuine tax difference, not a naming preference, so
// new accounts should always pick the specific one. Hidden from the
// pickers only (populateAcctTypeSelect / populateAssetTypeSelect); every
// other code path treats them normally.
const LEGACY_ACCOUNT_TYPES = new Set(["ira", "retirement_employer"]);

// Types hidden from the pickers because almost nobody adding an account
// needs them, NOT because a finer type replaced them - which is why this is
// a separate set from LEGACY_ACCOUNT_TYPES above rather than more entries in
// it. Same mechanism, genuinely different reason, and this repo names a
// thing after the question it answers.
//
// The cost being cut is real: 55 selectable types meant someone adding a
// checking account scrolled past a Coverdell ESA and a title loan to find
// it. Every entry here stays fully valid in ACCOUNT_TYPES, so an account
// already stored against one keeps rendering its real label, keeps its
// grace-period and credit-limit behaviour, and keeps working everywhere -
// only the "add an account" dropdown stops offering it.
//
// Reversible in one line if someone in this household turns out to have one.
// Verified before hiding any of these that no live account uses them.
const UNCOMMON_ACCOUNT_TYPES = new Set([
  // Credit: a real ceiling and grace period apply to all of these, they are
  // just products almost nobody adding an account is holding.
  "secured_credit_card", "personal_line_of_credit", "overdraft_line",
  "medical_credit_card",
  // Loans. home_equity_loan overlaps heloc closely enough that offering both
  // is a decision without a real difference for most people.
  "home_equity_loan", "payday_loan", "title_loan", "credit_builder_loan",
  "retirement_plan_loan",
  // Retirement and investment. The 401(k)/IRA pairs, brokerage and 529 cover
  // what a household actually holds; the rest need a specific employer or a
  // specific life event.
  "plan_403b", "plan_457b", "sep_ira", "simple_ira", "espp", "pension",
  "custodial_utma", "tsp", "solo_401k", "rollover_inherited_ira", "annuity",
  // Specialty. HSA, FSA, a digital wallet and crypto are ordinary; the rest
  // are genuinely specialist.
  "hra", "dependent_care_fsa", "coverdell_esa", "able_account",
  "prepaid_card", "payroll_card", "second_chance_checking", "treasury_direct",
  "multi_currency", "life_insurance_cash_value", "trust_account",
]);
const ACCOUNT_CATEGORIES = ["Deposit accounts", "Credit accounts", "Loans", "Retirement & investment", "Specialty"];
// Per-type, not per-category - "is this realistically an FDIC/NCUA bank or
// credit union" doesn't follow category lines cleanly. Every Deposit
// account is bank-issued, but Credit accounts and Loans are a mix: a
// mortgage or HELOC is bank-issued, but BNPL (Affirm, Klarna) and payday/
// title loans are not, and even ordinary loans are routinely issued by
// non-bank lenders (Sallie Mae for student loans, a dealership's captive
// finance arm for auto loans). Retirement/Specialty institutions
// (brokerages, crypto exchanges, insurers, plan administrators) are never
// banks. Requiring one of ~3,750 real bank names anywhere on this list
// would incorrectly reject real institution names like "Affirm" or
// "Fidelity" - those get a plain non-empty-name check instead.
const BANK_VALIDATED_TYPES = new Set([
  "debit", "savings", "money_market", "cash_management", "cd",
  "credit", "charge_card", "secured_credit_card", "personal_line_of_credit", "heloc", "overdraft_line",
]);
// Derived rather than hand-maintained, so ACCOUNT_TYPES above stays the
// single source of truth - see AUTO_ASSET_TYPE/AUTO_LIABILITY_TYPE below.
function accountTypesOfKind(kind) {
  const out = {};
  for (const [type, cfg] of Object.entries(ACCOUNT_TYPES)) {
    if (cfg.kind === kind) out[type] = cfg.linkType;
  }
  return out;
}
// Age and income eligibility per account type. Separate from ACCOUNT_TYPES
// for the same reason BANK_VALIDATED_TYPES/NON_SPENDABLE_ACCOUNT_TYPES are:
// this is a per-type gate whose rules do not follow category lines, and
// folding four more fields into ACCOUNT_TYPES' already-wide rows would make
// that table unreadable. A fixture asserts every ACCOUNT_TYPES key has an
// entry here, so the two cannot drift apart.
//
// **These WARN, they never block** (accountEligibilityWarning below). This
// app records accounts you already have; it does not open them. A hard
// block would be wrong for a parent tracking a custodial account, a joint
// account, an account opened years ago, or a non-US account - and
// profiles.birth_year gives an age accurate only to within a year anyway,
// which is not a sound basis for refusing an action outright. Same
// confirm-to-override shape isKnownBank/isKnownTicker already use.
//
// Fields:
//   minAge  - typical minimum age to OPEN this in your own name; null means
//             there is genuinely no age rule, which is not the same as 18.
//   note    - the real reason, shown to the user. Plain language, no jargon.
//   earnedIncome    - contributions are capped by earned income (IRAs).
//   under21NeedsIncome - CARD Act: under 21 needs independent income or a
//             cosigner. This is the one place income is legally load-bearing.
//   forMinor - inverted rule: the BENEFICIARY must be a minor.
//   planSet  - the minimum is set by an employer/plan, not by law, so the
//             number is typical rather than universal.
const ACCOUNT_AGE_RULES = {
  // Deposit accounts. A minor can be on one, but as a joint owner with an
  // adult rather than as sole owner, which is what this number describes.
  debit:                  { minAge: 18, note: "Banks generally require you to be 18 to open a checking account in your own name. Under 18, it is normally a joint account with an adult." },
  savings:                { minAge: 18, note: "Generally 18 to open in your own name. Many banks offer minor savings accounts held jointly with an adult." },
  money_market:           { minAge: 18, note: "Generally 18 to open in your own name." },
  cash_management:        { minAge: 18, note: "These are brokerage-issued, so the same 18 minimum as a brokerage account applies." },
  cd:                     { minAge: 18, note: "Generally 18 to open in your own name, or jointly with an adult under 18." },

  // Credit. The CARD Act rule is the one genuinely income-dependent gate.
  credit:                 { minAge: 18, under21NeedsIncome: true, note: "18 to hold a card in your own name. Under 21, US law also requires you to show independent income or have a cosigner." },
  charge_card:            { minAge: 18, under21NeedsIncome: true, note: "18 to open, and under 21 the same independent-income or cosigner rule applies as for a credit card." },
  secured_credit_card:    { minAge: 18, under21NeedsIncome: true, note: "18 to open. The security deposit does not remove the under-21 income or cosigner requirement." },
  store_card:             { minAge: 18, under21NeedsIncome: true, note: "18 to open, with the same under-21 income or cosigner rule as any other credit card." },
  personal_line_of_credit:{ minAge: 18, note: "18 to enter a credit agreement in your own name." },
  heloc:                  { minAge: 18, note: "18 to enter a credit agreement, and you must own the home it is secured against." },
  overdraft_line:         { minAge: 18, note: "18, since it is a credit line attached to a checking account." },
  bnpl:                   { minAge: 18, note: "Most pay-in-4 providers require you to be 18." },
  medical_credit_card:    { minAge: 18, under21NeedsIncome: true, note: "18 to open, with the same under-21 income or cosigner rule as any other credit card." },

  // Loans. All contracts, so all 18 - a contract signed by a minor is
  // generally voidable, which is why lenders will not write one.
  personal_loan:          { minAge: 18, note: "18 to sign a loan agreement." },
  auto_loan:              { minAge: 18, note: "18 to sign a loan agreement. Under 21 a lender often still wants a cosigner." },
  mortgage:               { minAge: 18, note: "18 to sign a mortgage." },
  home_equity_loan:       { minAge: 18, note: "18 to sign, and you must own the home." },
  student_loan:           { minAge: 18, note: "18 to sign. Younger borrowers normally need a cosigner." },
  payday_loan:            { minAge: 18, note: "18 to borrow." },
  title_loan:             { minAge: 18, note: "18 to borrow, and you must own the vehicle outright." },
  credit_builder_loan:    { minAge: 18, note: "18 to sign a loan agreement." },
  retirement_plan_loan:   { minAge: null, note: "No age rule of its own. It depends entirely on being in a retirement plan that allows loans." },

  // Retirement and investment. Several of these are widely misunderstood.
  traditional_401k:       { minAge: null, planSet: true, note: "No legal minimum age. Federal law only caps how much a plan can REQUIRE, at most 21 and one year of service. Many employers set a lower bar or none at all." },
  roth_401k:              { minAge: null, planSet: true, note: "Same rule as a traditional 401(k): no legal minimum age. The law only caps what a plan can require, at most 21 and one year of service." },
  plan_403b:              { minAge: null, planSet: true, note: "No age minimum, and it usually cannot have one. The IRS's universal availability rule requires most employers to let every employee join immediately, with only narrow exceptions (nonresident aliens, certain students, under 20 hours/week)." },
  plan_457b:              { minAge: null, planSet: true, note: "No legal age minimum. Your employer's plan sets who can join." },
  // NOT 18. This is the most commonly assumed-wrong rule in the whole table.
  traditional_ira:        { minAge: null, earnedIncome: true, note: "There is no minimum age for an IRA. What it actually requires is earned income, you cannot contribute more than you earned that year. A minor with a job can hold one as a custodial IRA." },
  roth_ira:               { minAge: null, earnedIncome: true, note: "There is no minimum age for a Roth IRA. It requires earned income instead, you cannot contribute more than you earned that year. A minor with a job can hold one as a custodial Roth IRA." },
  sep_ira:                { minAge: 21, earnedIncome: true, planSet: true, note: "The IRS lets an employer require at most age 21, 3 of the last 5 years worked there, and a small minimum compensation, an employer can be more generous than all three, never stricter." },
  simple_ira:             { minAge: null, earnedIncome: true, planSet: true, note: "No age minimum in law. It is an employer plan, so eligibility follows the employer's rules and your earnings there." },
  brokerage:              { minAge: 18, note: "18 in most states to open one in your own name, 19 in Alabama and Nebraska and 21 in Mississippi, since it follows each state's legal age of majority. Under that age, the equivalent is a custodial account an adult controls." },
  espp:                   { minAge: null, planSet: true, note: "No age rule. It depends on being employed somewhere that offers the plan." },
  pension:                { minAge: null, planSet: true, note: "No age rule of its own. Eligibility comes from your employment and the plan's own vesting rules." },
  // Inverted: the age limit applies to the beneficiary, not the opener.
  custodial_utma:         { minAge: null, forMinor: true, note: "This one works the other way around: an adult opens and controls it, and the beneficiary must be a minor. Control transfers permanently at an age set by state law: 21 in most UTMA states, though it can be as low as 18 or as high as 25 (30 in Wyoming) depending on the state and what the custodian chose when opening it." },
  plan_529:               { minAge: 18, note: "18 to open one as the account owner. There is no age limit on the beneficiary." },
  tsp:                    { minAge: null, planSet: true, note: "No age minimum. It requires federal employment or uniformed service." },
  solo_401k:              { minAge: 18, earnedIncome: true, note: "18 to establish it, and it requires self-employment income with no employees other than a spouse." },
  rollover_inherited_ira: { minAge: null, note: "No age minimum. An inherited IRA can be held by a beneficiary of any age." },
  annuity:                { minAge: 18, note: "18 to sign an annuity contract." },
  retirement_employer:    { minAge: null, planSet: true, note: "Eligibility is set by whichever employer plan this represents." },
  ira:                    { minAge: null, earnedIncome: true, note: "No age minimum. Like any IRA, what it requires is earned income." },

  // Specialty.
  hsa:                    { minAge: 18, note: "18 to open one yourself, and it also requires a high-deductible health plan and that nobody claims you as a dependent." },
  fsa:                    { minAge: null, planSet: true, note: "No age rule. It requires an employer that offers one." },
  hra:                    { minAge: null, planSet: true, note: "No age rule. It is funded and offered entirely by an employer." },
  dependent_care_fsa:     { minAge: null, planSet: true, note: "No age rule. It requires an employer plan and a qualifying dependent." },
  // Contribution age limit is on the beneficiary, not the contributor.
  coverdell_esa:          { minAge: null, forMinor: true, note: "Contributions can normally only be made while the beneficiary is under 18, and the money generally has to be used by the time they turn 30. Both limits are waived entirely for a beneficiary with special needs." },
  // SECURE 2.0's ABLE Age Adjustment Act raised onset from 26 to 46,
  // effective 2026 - the higher figure is the one that applies now.
  able_account:           { minAge: 18, note: "18 to open one in your own name. Eligibility depends on a disability that began before age 46, not on your age today." },
  prepaid_card:           { minAge: 18, note: "Generally 18, though some teen cards are available earlier with an adult attached." },
  payroll_card:           { minAge: null, planSet: true, note: "No age rule of its own. It comes from an employer as a way to pay you." },
  second_chance_checking: { minAge: 18, note: "18, the same as any checking account in your own name." },
  digital_wallet:         { minAge: 18, note: "Generally 18 for a full account. Some offer teen accounts from 13 with an adult attached." },
  treasury_direct:        { minAge: 18, note: "18 to open an account and buy Treasury securities directly." },
  crypto:                 { minAge: 18, note: "Exchanges generally require you to be 18." },
  multi_currency:         { minAge: 18, note: "Generally 18, the same as any deposit account in your own name." },
  life_insurance_cash_value: { minAge: 18, note: "18 to be the owner of the policy. A policy can insure a minor, but an adult owns it." },
  trust_account:          { minAge: null, note: "No age rule of its own. It depends on the trust document and who the trustee is." },
};

// Age from birth_year alone is accurate only to within a year, since the
// profile has no birth date. Everything downstream treats this as
// approximate and warns rather than blocks, so that imprecision is
// acceptable - but do not build anything on this that needs an exact age.
function approxAge(profile) {
  const year = Number(profile?.birth_year);
  if (!Number.isFinite(year) || year < 1900) return null;
  const age = new Date().getFullYear() - year;
  return age >= 0 && age < 130 ? age : null;
}

// Returns a plain-language reason this account type may not be openable by
// this user, or null if there is nothing worth saying. Never blocks - the
// caller turns this into a confirm-to-override, the same shape isKnownBank
// and isKnownTicker already use.
//
// Returns null when the profile has no birth year rather than nagging: an
// unanswered profile field is not evidence of anything, and this app has a
// standing rule against stating a number it does not actually know.
// Income the app has actually watched land, as opposed to a recurring
// definition that may never have paid out yet. Money received writes only
// these, so the eligibility check would otherwise not see a cash side job at
// all - see hasAnyIncome() in income.js.
const loggedIncomeActivity = () => accountActivity.filter((a) => a.kind === "income");

function accountEligibilityWarning(type, profile, sources, incomeActivity = []) {
  const rule = ACCOUNT_AGE_RULES[type];
  if (!rule) return null;
  const age = approxAge(profile);
  const label = ACCOUNT_TYPES[type]?.label ?? type;

  // The inverted rules: these are about the beneficiary being young enough,
  // so an adult opening one is correct rather than a problem. Only worth
  // saying anything if we know the user is themselves a minor.
  if (rule.forMinor) {
    if (age != null && age >= 18) return null;
    return null;
  }

  if (age != null && rule.minAge != null && age < rule.minAge) {
    return `You are around ${age}. ${label} accounts normally require you to be ${rule.minAge}. ${rule.note}`;
  }

  // The CARD Act rule is the one place income genuinely decides eligibility
  // rather than merely informing it. Uses hasAnyIncome(), not annualIncome() -
  // a real issuer evaluates "current or reasonably expected income," a
  // self-reported figure that explicitly includes one-off/irregular
  // earnings, not a derived annual rate. hasAnyIncome() counts a one_time
  // source too for exactly that reason, so this stays fully automatic:
  // nothing here is ever manually typed, it just reflects whatever the
  // user has already logged on the Income sources form.
  if (rule.under21NeedsIncome && age != null && age < 21 && age >= 18) {
    if (!hasAnyIncome(sources, incomeActivity)) {
      return `You are around ${age}, and no income is recorded. Under 21, US law requires you to show independent income or have a cosigner for a ${label.toLowerCase()}. ${rule.note}`;
    }
  }
  return null;
}

const AUTO_ASSET_TYPE = accountTypesOfKind("asset");
const AUTO_LIABILITY_TYPE = accountTypesOfKind("liability");
// No free-text "account name" field - in practice it was always just the
// type anyway (Checking, Savings, Credit), so the account's name is
// derived from whichever type is selected instead of typed twice.
const ACCOUNT_TYPE_NAME = Object.fromEntries(
  Object.entries(ACCOUNT_TYPES).map(([type, cfg]) => [type, cfg.label])
);
// 'cash' (and legacy DB-only values 'checking'/'other') aren't in
// ACCOUNT_TYPES, so ACCOUNT_TYPE_NAME has no entry for them - cap() is a
// safety net so a raw type ever shown to the user (the type filter, a
// transaction's meta line) reads "Cash", not the lowercase enum value.
const accountTypeLabel = (type) => ACCOUNT_TYPE_NAME[type] || cap(type);
// Every liability-linked account type, in one place - anywhere that used
// to special-case the literal string 'credit' (Monthly liabilities math,
// the "Owed" balance-line prefix) now checks this instead, so a HELOC or
// mortgage account behaves the same way a credit card always has.
const LIABILITY_ACCOUNT_TYPES = new Set(Object.keys(AUTO_LIABILITY_TYPE));
// Every account type CAN be created and its balance manually tracked
// (tap its circle in the Accounts card), but not every type is something
// you'd actually select as "how did you pay for this" - you can't swipe a
// 401(k) at Chipotle. This set is what's excluded from the expense
// payment-method pickers (quick-add, edit modal, subscriptions) - found by
// live-testing (a mock 401(k) account sat in the same dropdown as
// checking, with zero distinction) and confirmed as a real gap, not just
// a bug, so this was an explicit decision, not a default.
//
// Grounded in whether the real-world product actually has a debit card /
// check-writing capability, not category membership - Specialty is a
// deliberate mix (HSA/FSA/ABLE genuinely have cards; Coverdell/Treasury
// Direct/crypto/life insurance cash value do not), same lesson as
// BANK_VALIDATED_TYPES not following category lines cleanly either. All
// of Deposit accounts (except CD, which is locked until maturity) and all
// of Credit accounts remain spendable - a credit card, HELOC, or even
// BNPL is still something you'd genuinely select at checkout.
// A medical/deferred-interest card (CareCredit and friends) is deliberately
// NOT here - it is a real card you hand over at a clinic or vet, so it
// belongs in the payment-method pickers exactly like a store card does.
// Every Retirement & investment type is excluded (you cannot swipe a Roth
// IRA), as is a trust account - a trustee may well have checkbook access in
// real life, but it is not this app's user's personal payment method.
const NON_SPENDABLE_ACCOUNT_TYPES = new Set([
  "cd",
  "personal_loan", "auto_loan", "mortgage", "home_equity_loan", "student_loan", "payday_loan", "title_loan",
  "credit_builder_loan", "retirement_plan_loan",
  "retirement_employer", "ira", "traditional_401k", "roth_401k", "plan_403b", "plan_457b",
  "traditional_ira", "roth_ira", "sep_ira", "simple_ira", "espp", "pension", "custodial_utma",
  "brokerage", "plan_529", "tsp", "solo_401k", "rollover_inherited_ira", "annuity",
  "coverdell_esa", "treasury_direct", "crypto", "life_insurance_cash_value", "trust_account",
]);
// Which asset types populate the Investments tab. Derived from
// ACCOUNT_TYPES' own category grouping (every "Retirement & investment"
// type), plus 'crypto' added explicitly - it's category Specialty, not
// Retirement & investment, same "decide per-type, don't assume category
// decides it" rule BANK_VALIDATED_TYPES/NON_SPENDABLE_ACCOUNT_TYPES above
// already document. Broader than "has a price_symbol set" on purpose - a
// plain 401(k) with no individual tickers should still show up as a
// value-only line, just with no gain/loss or day-change math to show.
const INVESTMENT_ASSET_TYPES = new Set([
  ...Object.entries(ACCOUNT_TYPES).filter(([, cfg]) => cfg.category === "Retirement & investment").map(([type]) => type),
  "crypto",
]);
// A fixed set, not free text - the allocation calculator (allocationVsTarget,
// investments.js) groups an asset/holding's investment_bucket against a
// investment_targets.bucket by exact string match, so a typo used to create
// a second, orphaned bucket a target could never match ("Stock" vs
// "Stocks"). Every picker that sets one of these values (the standalone
// Assets-card form, a holding, and the Target-allocation form itself) reads
// from this single list via populateInvestBucketSelects() below, so the
// three can never drift out of sync with each other. "Other" is the
// deliberate catch-all for anything not covered by the rest, rather than
// leaving no option for it.
const INVESTMENT_BUCKETS = ["Stocks", "Bonds", "Cash", "Crypto", "Real Estate", "Other"];
// The four major US indexes, each followed through a widely-held fund that
// tracks it. Genuinely not derived from anything a user owns, unlike every
// other Investments config above. Confirmed live 2026-08-16 that the raw
// index tickers (^GSPC/^DJI/^IXIC/^RUT) require a paid Finnhub subscription
// ("Market data subscription required for CFD indices", a real API response
// rather than an assumption), while these four work on the free tier.
//
// THE FUND IS THE CARD NOW, not a stand-in underneath an index level. There
// used to be a separate MARKET_INDEXES list searched by Tavily and read by
// Gemini for the exact index point value, and it is retired: measured against
// production 2026-10-06, market_index_findings had never held a single row
// written by anything but Finnhub, so in its whole existence that pipeline
// produced nothing while the card announced "index level not available yet"
// directly above a correct live number.
//
// The label is the INDEX and the figure is the FUND's, which is why the row
// states the ticker and leads with the percentage: a fund's share price and
// its index's point value differ by roughly 10x, so a bare dollar figure
// under "S&P 500" would be read as the index. The percentage is the honest
// part, since tracking a fund to its index is the fund's entire job.
// "NASDAQ 100" rather than Composite because QQQ tracks the 100; naming the
// Composite while pricing QQQ was a mismatch the help text had to excuse.
// Must match tools/price-agent.js's own copy, kept in sync by hand.
const MARKET_INDEX_ETF_PROXIES = { "S&P 500": "SPY", "Dow Jones Industrial Average": "DIA", "NASDAQ 100": "QQQ", "Russell 2000": "IWM" };
// (An INDEX_SHORT_NAMES map used to live here, for the recap's own one-line
// "The wider market: ..." summary. That line was removed when Daily recap
// merged into Overview - the full index list it now sits above states the
// same moves with more detail - so the map had no callers left. The fuller
// plain-English phrasing still lives in price-agent.js's INDEX_PLAIN_NAMES,
// where the written summary has room for it.)
//
// This is also why daily_recaps.index_moves is stored but never DRAWN, which
// reads like dead data and is not: it is INPUT TO THE PROMPT, listed in
// buildRecapSummaryPrompt so the written summary can open with how the wider
// market did. Re-rendering it on the recap card would restore exactly the
// duplication deleted above, since Market overview sits directly beneath it
// on the same sub-tab. Checked and rejected again 2026-09-22.
// A fixed, curated watchlist of well-known large-cap stocks (not each
// user's own holdings) so the Investments tab can surface "today's biggest
// movers" even for a user who holds nothing at all - same "public market
// data, not tied to any user" category as MARKET_INDEX_ETF_PROXIES above,
// and
// deliberately written to the SAME market_index_findings table rather than
// a new one, since that table's real meaning was always "public market
// data," not literally "indexes only." Must match tools/price-agent.js's
// own default constant. This list is now only a SEED: the live watchlist is
// user-editable and lives in watchlist_symbols (56_watchlist_and_
// fundamentals.sql), which is what retired the old requirement to keep this
// array, price-agent.js's copy, and a third company-name map in sync by
// hand. ensureWatchlistSymbols() writes these rows once for a new user.
//
// Still comprehensive-but-not-exhaustive by design - the same honesty
// caveat as tickers.js/BANK_NAMES: even user-editable, this is a watchlist
// someone curates, not a live scan of "every stock," since there's no $0
// feed that could do that.
//
// The company name is lowercase and exists for one job: deciding whether a
// stored headline is actually ABOUT that symbol. See price-agent.js's
// pickRelevantHeadline().
const DEFAULT_WATCHLIST = {
  AAPL: "apple", MSFT: "microsoft", GOOGL: "alphabet", AMZN: "amazon", NVDA: "nvidia",
  META: "meta", TSLA: "tesla", JPM: "jpmorgan", V: "visa", UNH: "unitedhealth",
  XOM: "exxon", JNJ: "johnson", WMT: "walmart", PG: "procter", MA: "mastercard",
  HD: "home depot", DIS: "disney", NFLX: "netflix", AMD: "amd", KO: "coca-cola",
};
// The live list. Falls back to the seed only in the window before
// loadWatchlistSymbols() has resolved, so a render that fires early still
// shows something real rather than an empty market-overview card.
const moverSymbols = () => (watchlistSymbols.length
  ? [...new Set(watchlistSymbols.map((w) => (w.symbol || "").trim().toUpperCase()).filter(Boolean))]
  : Object.keys(DEFAULT_WATCHLIST));
// A plain flat list with no dependency on fetched data, unlike
// populateAcctTypeSelect/populateAssetTypeSelect/populateDebtTypeSelect
// (which lazily populate on first form-open) - safe to populate once,
// eagerly, at module load instead of needing a trigger per select.
// assetInvestBucket/holdingBucket get a blank "Not set" first option since
// a bucket is optional there (an investment asset can exist outside the
// allocation calculator entirely); investTargetBucket does not, since
// setting a target with no bucket chosen isn't a meaningful action.
function populateInvestBucketSelects() {
  const opts = INVESTMENT_BUCKETS.map((b) => `<option value="${b}">${b}</option>`).join("");
  $("assetInvestBucket").innerHTML = `<option value="">Not set</option>${opts}`;
  $("holdingBucket").innerHTML = `<option value="">Not set</option>${opts}`;
  $("investTargetBucket").innerHTML = opts;
}
populateInvestBucketSelects();
// BANK_NAMES (bankNames.js) is ~3,570 real FDIC-insured banks plus a few
// well-known credit unions/brands FDIC doesn't cover - not a hardcoded
// seed list anymore. isKnownBank() is a soft gate (saveAcctBtn below): a
// no-match asks for confirmation rather than blocking outright, since the
// list is comprehensive but not exhaustive - see saveAcctBtn's override.
// The datalist (rankBankMatches(), just below) is this same source made
// pickable and ranked instead of typed blind.
//
// Matching is deliberately loose, not exact-equals: official FDIC names
// are legal-entity names ("JPMorgan Chase Bank, National Association"),
// not brand names ("Chase") - a strict match would reject the name
// everyone actually uses. Both sides are reduced to the same normalized
// key first (bankKey), so the legal-entity noise that differs between what
// FDIC stores and what a person types stops mattering at all.
//
// Matching runs in BOTH directions, which the pre-dedup version could not
// safely do. Forward ("a real bank's name contains what was typed") catches
// "Chase". Reverse ("what was typed contains a real bank's name") is what
// keeps the deduplicated list from rejecting real input - BANK_NAMES now
// holds one canonical spelling per bank, so a charter-specific name typed
// verbatim ("Wells Fargo Bank South Central") only matches by finding the
// canonical "Wells Fargo Bank" inside it. The reverse direction was unsafe
// before purely because FDIC charters an institution literally named
// "BANK", which matched any made-up name containing that word; those
// generic-only entries are now dropped from the list outright, and the
// reverse direction additionally ignores any key that is nothing but
// generic banking words. Re-tested against real brands, full legal names,
// small community banks, and constructed gibberish ("Made Up Savings
// Bank", "Community Bank of Fakeville") before shipping - not just the
// happy path, which is what caught the original one-direction bug too.
const BANK_GENERIC_WORDS = new Set([
  "bank", "banks", "savings", "trust", "national", "first", "state",
  "community", "federal", "credit", "union", "financial", "of", "and",
  "the", "company", "co",
]);
const bankKey = (s) =>
  String(s ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^the\b/, " ")
    .replace(/\b(national association|n a|inc|incorporated|ssb|fsb|llc|ltd|co|company|corporation|corp)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const bankGenericOnly = (key) => {
  const tokens = key.split(" ").filter(Boolean);
  return tokens.length > 0 && tokens.every((t) => BANK_GENERIC_WORDS.has(t));
};
// Word-boundary containment, not raw substring - so "American Bank" can't
// match inside "Pan American Bankers" on a partial word.
const containsWords = (haystack, needle) => ` ${haystack} `.includes(` ${needle} `);
const BANK_KEYS = BANK_NAMES.map(bankKey);
// Only keys distinctive enough to identify a bank on their own are allowed
// to match in the reverse direction.
const BANK_REVERSE_KEYS = BANK_KEYS.filter(
  (k) => k.length >= 8 && k.split(" ").length >= 2 && !bankGenericOnly(k)
);
// All ~3,570 FDIC-insured banks plus every bank_name a real account of
// this user's has ever used - kept as a plain array, not written to the
// DOM, since dumping all of it into the datalist at once produced the
// unusable wall of "Capital Bank" / "Capital Bank, National Association" /
// "Capital City Bank" / ... seen live when typing "capital" (native
// datalist shows every match, alphabetically, with no ranking or cap).
// Updated in loadAccounts(); read by rankBankMatches() below.
let knownBankNames = BANK_NAMES;

// Ranked, capped suggestions for the acctBank datalist - recomputed on
// every keystroke (see acctBank.oninput) rather than shown as one static
// list. A match whose normalized key STARTS WITH what was typed ("Chase"
// typing "chase") ranks above one where a later WORD starts with it
// ("JPMorgan Chase Bank" typing "chase"), which in turn ranks above a
// mid-word substring match; ties break toward the shorter, more
// brand-like spelling. Capped at 25 so the dropdown stays scannable
// instead of scrolling for a screen and a half.
function rankBankMatches(query, limit = 25) {
  const typed = bankKey(query);
  if (typed.length < 2) return [];
  const scored = [];
  for (const name of knownBankNames) {
    const key = bankKey(name);
    if (!key.includes(typed)) continue;
    const words = key.split(" ");
    const score = key.startsWith(typed) ? 0 : words.some((w) => w.startsWith(typed)) ? 1 : 2;
    scored.push({ name, score });
  }
  scored.sort((a, b) => a.score - b.score || a.name.length - b.name.length || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map((s) => s.name);
}
$("acctBank").oninput = () => {
  const matches = rankBankMatches($("acctBank").value);
  $("bankSuggestions").innerHTML = matches.map((b) => `<option value="${esc(b)}"></option>`).join("");
};

function isKnownBank(name) {
  const typed = bankKey(name);
  if (typed.length < 3) return false; // too short to mean anything either way
  const tokens = typed.split(" ").filter(Boolean);
  // A lone generic word ("bank") or a very short single token is not a name.
  if (tokens.length === 1 && (bankGenericOnly(typed) || typed.length < 5)) return false;
  if (BANK_KEYS.some((k) => containsWords(k, typed))) return true;
  return BANK_REVERSE_KEYS.some((k) => containsWords(typed, k));
}

// Exact match, not fuzzy - a ticker is a precise, case-sensitive-in-reality
// (normalized to uppercase here) code, unlike a bank's legal name, which is
// why this doesn't need isKnownBank's word-containment logic. Checks
// CRYPTO_SYMBOLS instead of the security lists specifically for a holding
// whose parent account is type 'crypto' (tickers.js's header comment
// explains why a crypto "ticker" isn't a market-issued security symbol and
// so isn't in the same list). See tickers.js's own header for the honesty
// caveat this function inherits: a false negative here does not mean the
// ticker isn't real, only that this hand-curated list doesn't have it -
// that's exactly why the caller (saveHoldingBtn) always offers a confirm-
// to-override path rather than a hard block, the same pattern isKnownBank's
// caller (saveAcctBtn) already established.
function isKnownTicker(symbol, parentType) {
  const typed = symbol.trim().toUpperCase();
  if (!typed) return false;
  const list = parentType === "crypto" ? CRYPTO_SYMBOLS : ALL_SECURITY_TICKERS;
  return list.includes(typed);
}

// With 24 selectable types across 5 categories, a 3-button toggle (the original
// design, chosen specifically so a selection couldn't be glanced past - a
// dropdown's silent default once shipped a real "Credit-named account
// saved as Checking" bug) doesn't fit on screen. A <select> is unavoidable
// at this scale, so the regression is mitigated a different way instead:
// a bold, always-visible "Adding: <type>" label next to it, updated on
// every change, so the current selection stays impossible to miss even
// without three physically separate buttons.
function populateAcctTypeSelect() {
  const sel = $("acctType");
  sel.innerHTML = ACCOUNT_CATEGORIES.map((cat) => {
    const opts = Object.entries(ACCOUNT_TYPES)
      .filter(([type, cfg]) => cfg.category === cat && !LEGACY_ACCOUNT_TYPES.has(type)
        && !UNCOMMON_ACCOUNT_TYPES.has(type))
      .map(([type, cfg]) => `<option value="${type}">${cfg.label}</option>`)
      .join("");
    return `<optgroup label="${cat}">${opts}</optgroup>`;
  }).join("");
}

// A card product is a real thing for exactly these three. Decided per TYPE,
// not per category, the same rule BANK_VALIDATED_TYPES and
// NON_SPENDABLE_ACCOUNT_TYPES follow: bnpl sits in the same Credit accounts
// group, but Klarna and Affirm issue no card, so asking which card would be
// asking for something that does not exist. A SECURED card is included: it is
// a real card product with a real name (Discover it Secured, Capital One
// Platinum Secured), and the security deposit changes how it was approved,
// not what it is to use.
const CARD_PRODUCT_ACCOUNT_TYPES = new Set(["credit", "charge_card", "secured_credit_card", "store_card"]);

function setAcctType(type) {
  $("acctType").value = type;
  const cfg = ACCOUNT_TYPES[type];
  $("acctTypeSummary").textContent = `Adding: ${cfg.label}`;
  const isLiability = cfg.kind === "liability";
  $("acctAssetLink").classList.toggle("hidden", isLiability);
  $("acctLiabilityLink").classList.toggle("hidden", !isLiability);
  $("acctBankLabel").textContent = BANK_VALIDATED_TYPES.has(type) ? "Bank" : "Institution";
  $("acctBank").placeholder = BANK_VALIDATED_TYPES.has(type)
    ? "Start typing a bank..."
    : "Institution name (e.g. Fidelity, Affirm, Coinbase)";
  const wantsCard = CARD_PRODUCT_ACCOUNT_TYPES.has(type);
  $("acctCardRow").classList.toggle("hidden", !wantsCard);
  // 115 static entries, seeded once - the browser filters a datalist itself,
  // so unlike bankSuggestions (~3,570 names, ranked per keystroke) this needs
  // no per-input rebuild.
  if (wantsCard && !$("cardSuggestions").children.length) {
    $("cardSuggestions").innerHTML = CREDIT_CARDS
      .map((c) => `<option value="${esc(c.name)}">${esc(c.issuer)}</option>`)
      .join("");
  }
  if (!wantsCard) $("acctCard").value = "";
  renderAccountTypeRequirement(type);
}

// Shows the selected type's real-world opening requirement up front, rather
// than only surfacing it as a confirm at save time. Deliberately worded as a
// fact about the account type, not a judgment about this user - a type with
// no age rule at all says so plainly instead of staying blank, since "no
// minimum age" is genuinely useful information for an IRA, which is widely
// assumed to have one.
function renderAccountTypeRequirement(type) {
  const el = $("acctTypeRequirement");
  if (!el) return;
  const rule = ACCOUNT_AGE_RULES[type];
  if (!rule) { el.textContent = ""; return; }
  // Amber only when this specific user looks short of the requirement, so
  // the line is informational by default and never scolds by simply existing.
  // The "Check this" prefix is what carries that in words - the note itself
  // is identical in both states, so the tint alone stated nothing reachable.
  const warn = accountEligibilityWarning(type, profile, incomeSources, loggedIncomeActivity());
  el.textContent = warn ? `Check this: ${rule.note}` : rule.note;
  el.style.color = warn ? "var(--warn)" : "";
}
$("acctType").onchange = () => setAcctType($("acctType").value);

// The Accounts card has one "add" panel and three "edit an existing account"
// panels (adjust an asset balance, adjust what's owed, edit liability
// details), all of which render inline in the same card. Letting two sit
// open at once was genuinely confusing: tapping an account circle while the
// add form was open dropped its edit panel *below* the add form, so the
// screen showed a half-filled "Adding: Checking" form directly above an
// unrelated account's balance editor, with no indication which one a tap on
// Save would act on. Opening any one of them now closes the others, so the
// card only ever shows a single active form.
function closeAcctForm() {
  $("acctForm").classList.add("hidden");
}
function closeTransferForm() {
  $("transferForm").classList.add("hidden");
  $("transferAmount").value = "";
}
function closeAccountEditPanels() {
  closeAssetAdjust();
  closeDebtBalanceForm();
  closeDebtDetailsForm();
  closeTransferForm();
}
$("addAcctBtn").onclick = () => {
  const opening = $("acctForm").classList.contains("hidden");
  if (opening) closeAccountEditPanels();
  $("acctForm").classList.toggle("hidden");
  populateAcctTypeSelect();
  setAcctType("debit"); // every fresh open starts from the same visible state
};
$("transferBtn").onclick = () => {
  const opening = $("transferForm").classList.contains("hidden");
  if (opening) { closeAcctForm(); closeAccountEditPanels(); }
  $("transferForm").classList.toggle("hidden");
};
$("transferCancelBtn").onclick = closeTransferForm;
// Asset-to-asset only (see transferForm's own comment in index.html). Both
// legs and the history row are ONE transaction: if either leg fails, the
// money neither leaves one account nor arrives in the other.
$("transferConfirmBtn").onclick = async () => {
  const amount = parseFloat($("transferAmount").value);
  if (!amount || amount <= 0) { flagField("transferAmount"); return toast("Enter a valid amount"); }
  const fromId = $("transferFrom").value;
  const toId = $("transferTo").value;
  if (!fromId) { flagField("transferFrom"); return toast("Choose an account to transfer from"); }
  if (!toId) { flagField("transferTo"); return toast("Choose an account to transfer to"); }
  const fromAccount = accounts.find((a) => a.id === fromId);
  const toAccount = accounts.find((a) => a.id === toId);
  if (!fromAccount || !toAccount) { flagField(["transferFrom", "transferTo"]); return toast("Choose valid accounts"); }
  // Compares the underlying ASSET, not just the account id - two accounts
  // could in principle point at the same asset, and two moves against the
  // same asset would net to zero silently instead of erroring.
  if (fromAccount.linked_asset_id === toAccount.linked_asset_id) {
    flagField(["transferFrom", "transferTo"]);
    return toast("Choose two different accounts");
  }
  const err = assetDeltaError([{ accountId: fromId, amount, sign: -1 }]);
  if (err) { flagField("transferFrom"); return toast(err); }
  const fromAsset = assetOfAccount(fromId);
  const toAsset = assetOfAccount(toId);
  if (!fromAsset || !toAsset) { flagField(["transferFrom", "transferTo"]); return toast("Both accounts need a balance this app tracks", "error"); }

  const { message } = await moneyTx([
    assetMove(fromAsset, -amount, { floor: spendFloor(fromAsset) }),
    assetMove(toAsset, amount),
    activityStep("transfer", `Transferred ${fmt(amount)} from ${acctName(fromId)} to ${acctName(toId)}`,
      amount, undefined, fromId, toId),
  ]);
  if (message) { flagField(["transferFrom", "transferAmount"]); return toast(message, "error"); }
  closeTransferForm();
  await loadAssets();
  renderRecentTransactions();
  toast("Transfer recorded");
};

// ---- MONEY RECEIVED: a one-off deposit, not a recurring source ------------
// Reachable from two buttons (Quick Add on the Spending sub-tab, Income
// sources on Money) because both cards raise the question. They open this ONE
// modal rather than growing a second entry path, which would drift the first
// time either was tuned - the same reason budgetRowHtml() is shared.
//
// Writes the SAME account_activity row autoLogDueIncome() writes when a
// source falls due. See the modal's own comment in index.html for why a
// one-off deliberately never becomes an `income` row.
const REQUIRED_MONEY_IN_FIELDS = ["moneyInAmount", "moneyInAccount", "moneyInDate"];
// Fourth instance of the live red-border pattern, reused rather than
// reinvented (after quick add, holdings and income).
function updateMoneyInFieldHighlighting() {
  for (const id of REQUIRED_MONEY_IN_FIELDS) {
    const el = $(id);
    if (el) el.classList.toggle("field-required", !el.value);
  }
}
for (const id of REQUIRED_MONEY_IN_FIELDS) {
  const el = $(id);
  if (!el) continue;
  el.addEventListener("input", updateMoneyInFieldHighlighting);
  el.addEventListener("change", updateMoneyInFieldHighlighting);
}

function openMoneyInModal() {
  $("moneyInAmount").value = "";
  $("moneyInDesc").value = "";
  $("moneyInAccount").value = "";
  $("moneyInDate").value = localDateISO();
  // Re-capped on open as well as at load: an app left open past midnight
  // would otherwise still be capped to yesterday.
  capBackwardLookingDates();
  updateMoneyInFieldHighlighting();
  openModal("moneyInModal");
}
$("moneyInFromQuickBtn").onclick = openMoneyInModal;
$("moneyInFromIncomeBtn").onclick = openMoneyInModal;
$("moneyInClose").onclick = () => closeModal("moneyInModal");

$("moneyInConfirmBtn").onclick = async () => {
  const amount = parseFloat($("moneyInAmount").value);
  if (!amount || amount <= 0) {
    flagField("moneyInAmount", "Enter how much came in.");
    return toast("Enter a valid amount");
  }
  const accountId = $("moneyInAccount").value;
  if (!accountId) {
    flagField("moneyInAccount", "Pick where the money landed.");
    return toast("Choose an account");
  }
  // Resolved before use. The picker goes stale whenever an account is deleted
  // or archived in another tab or on another device, and an unguarded
  // .linked_asset_id would throw where the user sees only a Save that quietly
  // did nothing - the silent-no-op class this repo has already shipped twice.
  const account = accounts.find((a) => a.id === accountId);
  if (!account || !account.linked_asset_id || account.archived_at) {
    flagField("moneyInAccount", "That account is no longer available.");
    return toast("Choose a valid account");
  }
  const date = $("moneyInDate").value;
  if (!date) {
    flagField("moneyInDate", "Pick the date it came in.");
    return toast("Choose a date");
  }
  const dateErr = futureDateError(date, "Money received");
  if (dateErr) { flagField("moneyInDate", dateErr); return toast(dateErr); }
  // The confirmation is the LAST gate, after every cheap rejection: asking
  // whether $150,000 is right and then refusing for a missing date wastes
  // the answer.
  if (!(await confirmLargeAmount(amount, "money received"))) return;

  const description = $("moneyInDesc").value.trim() || "Money received";
  const { message } = await moneyTx([
    assetMove(assetOfAccount(accountId), amount),
    activityStep("income", description, amount, date, accountId),
  ]);
  if (message) { flagField("moneyInAmount"); return toast(message, "error"); }
  closeModal("moneyInModal");
  await loadAssets();
  renderRecentTransactions();
  toast("Money received recorded");
};

// bank_name is separate from linked_asset_id/linked_liability_id - it's
// which institution the account is at (Chase, Discover), purely a
// display/grouping label; the linked asset/liability is what tracks the
// actual dollar value. There's no picker to reuse an existing asset/
// liability anymore (there was, briefly) - every account now always gets
// its own fresh one, named after the bank, since two accounts at the same
// bank (a Checking and a Savings, say) still need separate balances.
$("saveAcctBtn").onclick = async () => {
  const bank_name = $("acctBank").value.trim();
  const type = $("acctType").value;
  const name = ACCOUNT_TYPE_NAME[type];
  const bankLabel = BANK_VALIDATED_TYPES.has(type) ? "Bank" : "Institution";
  if (!bank_name) { flagField("acctBank"); return toast(`${bankLabel} name required`); }
  // isKnownBank() checks against ~3,570 real FDIC-insured banks plus a
  // handful of well-known non-FDIC brands - comprehensive, but genuinely
  // not exhaustive (a small credit union, a newer neobank, a foreign
  // bank). A no-match is no longer a hard stop: it's a confirmation, the
  // same "are you sure" bar as any other deliberate override in this app,
  // rather than a wall with no way through for someone who typed a real
  // name we just don't carry.
  if (BANK_VALIDATED_TYPES.has(type) && !isKnownBank(bank_name)) {
    const ok = await confirmModal(
      `"${bank_name}" isn't in our list of FDIC-insured banks and well-known credit unions. If this is a real bank or credit union we're just missing, you can add it as typed.`,
      { title: "Bank not recognized", confirmLabel: "Add anyway" }
    );
    if (!ok) return;
  }

  // Age/income eligibility. Deliberately a confirmation rather than a
  // refusal - see ACCOUNT_AGE_RULES for why this app must never block here.
  // Soft gate, exactly like isKnownBank above: no public registry of card
  // products exists, so a miss means "not in our list", never "not real".
  const card_product = CARD_PRODUCT_ACCOUNT_TYPES.has(type) ? $("acctCard").value.trim() : "";
  if (card_product && !isKnownCard(card_product)) {
    const ok = await confirmModal(
      `"${card_product}" isn't in our list of known cards. The list covers the major US issuers but isn't exhaustive, so if this is a real card we're just missing, you can add it as typed.`,
      { title: "Card not recognized", confirmLabel: "Add as typed" }
    );
    if (!ok) { flagField("acctCard"); return; }
  }

  const eligibility = accountEligibilityWarning(type, profile, incomeSources, loggedIncomeActivity());
  if (eligibility) {
    const ok = await confirmModal(eligibility, {
      title: "Check this account type",
      confirmLabel: "Add anyway",
    });
    if (!ok) { flagField("acctType"); return; }
  }

  // The $0 asset or debt, the account that points at it, and the history row
  // are ONE transaction (91). As three requests, a failure after the first
  // left a stray $0 item under Things you have or Things you owe with no
  // account behind it. The ids are made here so the account can name its
  // asset or debt inside the same call.
  let linked_asset_id = null;
  let linked_liability_id = null;
  let autoMsg = null;
  const accountId = crypto.randomUUID();
  const steps = [];
  if (AUTO_LIABILITY_TYPE[type]) {
    linked_liability_id = crypto.randomUUID();
    steps.push({ op: "insert", table: "liabilities", row: { id: linked_liability_id, name: bank_name, type: AUTO_LIABILITY_TYPE[type], balance: 0 } });
    autoMsg = "Account added, linked to a new $0 balance liability";
  } else if (AUTO_ASSET_TYPE[type]) {
    linked_asset_id = crypto.randomUUID();
    steps.push({ op: "insert", table: "assets", row: { id: linked_asset_id, name: bank_name, type: AUTO_ASSET_TYPE[type], value: 0 } });
    autoMsg = "Account added, linked to a new $0 asset, edit its value below";
  }
  steps.push({ op: "insert", table: "accounts", row: { id: accountId, name, bank_name, type, linked_asset_id, linked_liability_id, card_product: card_product || null } });
  // Opening an account is the one history entry that moves no money - it's
  // there so the log can explain where an account came from, rather than a
  // balance appearing to materialise from nowhere. Amount 0, no undo (see
  // NON_UNDOABLE_ACTIVITY_KINDS).
  steps.push(activityStep("account_created", `Opened ${bank_name} ${name}`, 0, undefined, accountId));
  const { message } = await moneyTx(steps);
  if (message) { flagField("acctBank"); return toast(message, "error"); }
  $("acctBank").value = ""; $("acctCard").value = ""; $("acctForm").classList.add("hidden");
  // loadAccounts first - loadDebts reads `accounts` to know which
  // liabilities are now account-linked (hides their delete button).
  await loadAccounts(); await loadAssets(); await loadDebts();
  renderRecentTransactions(); // surface the account_created row straight away
  toast(autoMsg || "Account added");
};

// A fat-finger guard, NOT a limit. There is no real ceiling on what a
// transaction can be worth, so this never refuses - it asks once, the same
// confirm-to-override shape isKnownBank() and accountEligibilityWarning()
// already use for "this looks unusual, but you would know". An extra couple
// of zeros otherwise sails straight through and wrecks every average, chart
// and budget it touches, with nothing on screen suggesting anything is odd.
const LARGE_AMOUNT_CONFIRM_THRESHOLD = 100000;

async function confirmLargeAmount(amount, what = "this") {
  if (!Number.isFinite(amount) || amount < LARGE_AMOUNT_CONFIRM_THRESHOLD) return true;
  return confirmModal(
    `${fmt(amount)} is a lot larger than usual. If that is right, carry on, this is only here to catch an extra zero.`,
    { title: `Check the amount for ${what}`, confirmLabel: "Yes, that is correct" }
  );
}

// Records of things that have ALREADY happened cannot be dated in the
// future. A future-dated expense is not harmless: monthKey() puts it in the
// current month the moment the date lands in it, so a mistyped year or a
// date three weeks out immediately counts against this month's budget and
// drags safe-to-spend negative for money nobody has spent.
//
// Only the backward-looking fields go through this. A subscription's next
// renewal, a paycheck's next expected date, a payment due date, a HELOC draw
// end and a savings target date are all SUPPOSED to be in the future.
function futureDateError(dateStr, label) {
  if (!dateStr) return null;
  return dateStr > localDateISO() ? `${label} can't be in the future.` : null;
}

// Stops the picker offering a future day at all. The save handlers still
// re-check, because a max attribute is a browser hint that is not enforced
// on a typed or pasted value - the same lesson as min/max on a number.
const BACKWARD_LOOKING_DATE_FIELDS = [
  "fDate", "eDate", "sellDate", "contributionDate",
  "assetPurchaseDate", "debtDetailsStatementDate", "moneyInDate",
  "refundDate", "dividendDate",
];
function capBackwardLookingDates() {
  const today = localDateISO();
  for (const id of BACKWARD_LOOKING_DATE_FIELDS) {
    const el = $(id);
    if (el) el.max = today;
  }
}
// Once at load as well as on each form open. The per-form calls sit in code
// paths that only run after sign-in, so without this the pickers would still
// offer future days to anyone looking at the app before init() finishes.
capBackwardLookingDates();

// Renders the account circles from the current accounts/assets/debts globals
// (no fetch) - called after any of the three load, since a circle's balance
// line depends on whichever one of assets/debts is linked to it, and those
// load in parallel with accounts (see init()), not strictly after it.
function renderAccountsList() {
  // Grouped by bank so a Checking and a Savings at the same bank sit next
  // to each other, rather than wherever creation order happened to put
  // them. Cash has no bank_name, so it's pinned first explicitly instead
  // of relying on null/empty-string sorting first. Archived accounts are
  // excluded entirely (not sorted last and dimmed, as they used to be) -
  // see the archived modal below.
  const sorted = accounts.filter((a) => !a.archived_at).sort((a, b) => {
    if (a.type === "cash") return -1;
    if (b.type === "cash") return 1;
    return (a.bank_name || "").localeCompare(b.bank_name || "") || a.name.localeCompare(b.name);
  });
  renderArchivedAccounts();
  $("acctList").innerHTML = sorted.length
    ? sorted.map((a, i) => {
        // Bank/cash-type accounts link to an asset (tap opens the asset-adjust
        // panel); credit accounts link to a liability instead (tap opens the
        // Pay form - see openDebtBalanceForm below). 'other' accounts with
        // no link get no click affordance. Still tappable when archived -
        // archiving only hides an account from "how did you pay for this"
        // pickers, it stays fully visible/adjustable here, same treatment
        // NON_SPENDABLE_ACCOUNT_TYPES already gets for a different reason.
        const clickAttr = a.linked_asset_id
          ? `data-adjust-acct="${a.id}"`
          : a.linked_liability_id
          ? `data-adjust-liability="${a.linked_liability_id}"`
          : "";
        // Credit shows what's owed (the liability balance); Cash/Checking
        // show what's there (the linked asset's value) - same "amount below
        // the circle" idea, just sourced from whichever table the account
        // actually links to.
        const balance = a.linked_asset_id
          ? assets.find((x) => x.id === a.linked_asset_id)?.value
          : a.linked_liability_id
          ? debts.find((x) => x.id === a.linked_liability_id)?.balance
          : null;
        // Cash has no bank_name, so it plays both roles (matches its
        // existing "Cash" / "Cash" double line, unchanged).
        const bankLabel = a.bank_name || a.name;
        // A single combined style attribute - two `style="..."` attributes
        // on one element isn't valid HTML, and the browser silently drops
        // the second one, so a clickable *and* archived account would
        // otherwise never actually render dimmed.
        const styleAttr = clickAttr ? ` style="cursor:pointer"` : "";
        return `
      <div class="acct-circle-item" ${clickAttr}${styleAttr}>
        <div class="acct-circle" style="background:var(--series-${(i % SERIES_COUNT) + 1})">${a.type === "cash" ? "💵" : esc((bankLabel.trim()[0] || "?").toUpperCase())}</div>
        ${a.type === "cash" ? "" : `<button type="button" class="x" data-del-acct="${a.id}" aria-label="Delete ${esc(acctLabel(a))}">✕</button>`}
        <div class="name">${esc(bankLabel)}</div>
        <div class="type">${esc(a.name)}</div>
        ${balance != null ? `<div class="balance"${!a.linked_liability_id && balance < 0 ? ` style="color:var(--err)"` : ""}>${a.linked_liability_id ? "Owed " : ""}${fmt(balance)}</div>` : ""}
        ${!a.linked_liability_id && balance != null && balance < 0
          ? `<div class="type" style="color:var(--err)">Overdrawn</div>` : ""}
        ${a.type === "cash" ? "" : `<button type="button" class="link-action muted" data-archive-acct="${a.id}" aria-label="Archive ${esc(acctLabel(a))}">Archive</button>`}
      </div>`;
      }).join("")
    : `<p class="muted">No accounts yet. Use + Add to put in the first one.</p>`;
  // Archive - reversible, unlike deleteAccount above. The DB row (archived_
  // at timestamp only) is all that changes here; the linked asset/liability
  // itself is left completely untouched (22_account_archive.sql) so
  // Unarchive can bring back the exact same balance. It DOES change what's
  // DISPLAYED, though: net worth and every asset/liability listing treat an
  // archived account as if deleted (topLevelAssets/countableDebts) - see
  // hiddenAssetIds' comment for the reasoning. Only one direction
  // here now: this list holds active accounts only, so unarchiving lives in
  // the archived modal instead (renderArchivedAccounts).
  document.querySelectorAll("[data-archive-acct]").forEach((el) => {
    el.onclick = async (ev) => {
      ev.stopPropagation();
      const acctId = el.dataset.archiveAcct;
      const acct = accounts.find((a) => a.id === acctId);
      const label = acct ? acctLabel(acct) : "this account";
      // Archiving is reversible, so this is not the delete flow's "are you
      // sure" - it is here because the CONSEQUENCE is invisible and immediate.
      // The account and its balance drop out of net worth and every listing
      // the moment it happens, and its bills stop being logged, which reads
      // like money disappeared if you did not mean to press it. Say what
      // actually changes, then offer the way back.
      const ok = await confirmModal(
        "It stops counting toward your net worth, disappears from your lists, and its bills stop being logged automatically. " +
        "Nothing is deleted: the balance and history are kept, and you can bring it back at any time.",
        { title: `Archive ${label}?`, confirmLabel: "Archive", danger: false }
      );
      if (!ok) return;
      const { error } = await sb.from("accounts")
        .update({ archived_at: new Date().toISOString() })
        .eq("id", acctId);
      if (error) return toast(dbMessage(error), "error");
      await loadAccounts();
      // The same Unarchive the archived-accounts modal offers, put where the
      // action just happened. That modal is still the permanent route, which
      // is what makes a timed button acceptable here at all.
      toast(`Archived ${label}`, "info", { label: "Undo", onAction: () => unarchiveAccount(acctId) });
    };
  });
  // delete handlers - expenses keep their history (account_id -> null on delete, per schema)
  // Cash has no delete affordance - it's auto-managed (ensureCashAccount), use
  // the +/- adjust form instead of removing it.
  document.querySelectorAll("[data-del-acct]").forEach((el) => {
    el.onclick = async (ev) => { ev.stopPropagation(); await deleteAccount(el.dataset.delAcct); };
  });
  document.querySelectorAll("[data-adjust-acct]").forEach((el) => {
    el.onclick = () => openAssetAdjust(el.dataset.adjustAcct);
  });
  document.querySelectorAll("[data-adjust-liability]").forEach((el) => {
    el.onclick = () => openDebtBalanceForm(el.dataset.adjustLiability, "paying");
  });
}

// Shared by the archived-accounts modal's Unarchive button and the Undo on
// the toast shown right after archiving - one path, so the two can never
// disagree about what bringing an account back does. Clearing archived_at is
// the whole operation: archiving never touched the linked asset/liability or
// any expense row (22_account_archive.sql), so the exact balance and history
// come back with it.
async function unarchiveAccount(acctId) {
  const { error } = await sb.from("accounts").update({ archived_at: null }).eq("id", acctId);
  if (error) return toast(dbMessage(error), "error");
  await loadAccounts();
  toast("Account unarchived");
}

// ---- Deferred delete for a row hidden by a CHOKEPOINT ----------------------
// Assets and liabilities are not leaves: deleting an asset nulls
// account_activity.asset_id, accounts.linked_asset_id and holding_sales.asset_id,
// and CASCADES to every holding under it; a liability nulls
// account_activity.liability_id and accounts.linked_liability_id. So the same
// reasoning as deleteAccount() applies - delay the destruction rather than try
// to rebuild it.
//
// What makes this cheap is that the app ALREADY has one place per side that
// decides what is hidden from every listing and total: hiddenAssetIds() and
// hiddenLiabilityIds(). Adding a pending id there hides the row from net
// worth, the cards, the Investments tab and the pickers at once, with no new
// filtering to write - and the asset one's existing parent loop hides a
// pending parent's HOLDINGS along with it, for free.
//
// Unlike an account there is no archived_at to fall back on, so the pending
// state is purely in memory. A tab closed inside the window therefore leaves
// the row completely untouched and it reappears, which is the safest possible
// failure: nothing happened at all.
const pendingAssetDeletes = new Map();      // assetId -> timer
const pendingLiabilityDeletes = new Map();  // liabilityId -> timer

function deferRowDelete({ pending, id, table, label, restoredMsg, reload }) {
  pending.set(id, setTimeout(async () => {
    pending.delete(id);
    const { error } = await sb.from(table).delete().eq("id", id);
    if (error) toast(dbMessage(error), "error");
    // loadAccounts too: the delete nulls accounts.linked_asset_id /
    // linked_liability_id, and a stale cache would leave an account pointing
    // at a row that no longer exists.
    await loadAccounts();
    await reload();
  }, DELETE_UNDO_MS));
  toast(`Deleted ${label}`, "info", {
    label: "Undo",
    onAction: async () => {
      const timer = pending.get(id);
      if (!timer) { toast("That delete has already gone through", "error"); return; }
      clearTimeout(timer);
      pending.delete(id);
      // Nothing was ever removed, so this only has to stop hiding it.
      await reload();
      toast(restoredMsg);
    },
  });
}

// ---- Delete with undo, for a LEAF row -------------------------------------
// A leaf row is one nothing points at. Confirmed against the live schema that
// no foreign key anywhere references subscriptions, income or sinking_funds,
// which is what makes putting the row back a COMPLETE restore rather than an
// approximation - so these get a real undo, where an account instead needs its
// destruction delayed (see deleteAccount below for why).
//
// The original row is re-inserted verbatim, id included, so nothing downstream
// can tell that it ever left. Do not reach for this for a row with children or
// inbound references: re-creating those is the half-restore this app must not
// do to real financial data.
async function deleteLeafRowWithUndo({ table, row, label, restoredMsg, after }) {
  const { error } = await sb.from(table).delete().eq("id", row.id);
  if (error) { toast(dbMessage(error), "error"); return false; }
  await after();
  toast(`Deleted ${label}`, "info", {
    label: "Undo",
    onAction: async () => {
      const { error: err } = await sb.from(table).insert(row);
      if (err) { toast(err.message, "error"); return; }
      await after();
      toast(restoredMsg);
    },
  });
  return true;
}

// ---- Deferred delete, so Delete can offer the same Undo as Archive ---------
// A deleted account CANNOT be restored afterwards, which is why the undo is
// built by delaying the destruction rather than by trying to rebuild it. The
// row removal nulls the account link in six columns across five tables
// (expenses, account_activity's three, holding_sales, income, subscriptions),
// the DB triggers take the linked asset or liability with it, and
// assets.parent_asset_id is ON DELETE CASCADE - so a brokerage account takes
// every holding under it too. Re-creating that would mean new ids across seven
// tables with no client-side transaction available, and a failure halfway
// leaves a half-restored portfolio. Waiting cannot corrupt anything.
//
// ARCHIVING is what makes the account act deleted in the meantime: every
// listing and total in this app already filters an archived account, so the
// moment it is archived it is gone from net worth, the cards, the pickers, the
// Investments tab and autoLogDueSubscriptions, with no new filtering to write.
// The only extra rule is that the archived-accounts modal hides one too, since
// something the user just deleted must not reappear under "View archived".
//
// If the tab closes inside the window the timer never fires and the account
// stays ARCHIVED rather than deleted. That is the safe direction to fail:
// nothing is lost and it is sitting in View archived where Delete can be
// pressed again, instead of a half-finished removal nobody can see.
const DELETE_UNDO_MS = 15000; // longer than the toast's own 12s action window,
                              // so the Undo button is gone before it stops working
const pendingAccountDeletes = new Map(); // acctId -> { timer, wasArchived }
const isPendingDelete = (id) => pendingAccountDeletes.has(id);

async function commitAccountDelete(acctId) {
  const pending = pendingAccountDeletes.get(acctId);
  if (!pending) return;
  pendingAccountDeletes.delete(acctId);
  const { error } = await sb.from("accounts").delete().eq("id", acctId);
  // Nothing is lost on a failure: the row is still archived, so it simply
  // reappears under View archived where Delete can be pressed again.
  if (error) toast(dbMessage(error), "error");
  // loadAssets/loadDebts refresh so a deleted linked asset or liability
  // disappears from its own card too, not just the account from its own;
  // loadAccounts refreshes both the main circle list and the archived
  // modal (renderAccountsList calls renderArchivedAccounts).
  await loadAccounts(); await loadExpenses(); await loadAssets(); await loadDebts();
}

async function undoAccountDelete(acctId) {
  const pending = pendingAccountDeletes.get(acctId);
  if (!pending) { toast("That delete has already gone through", "error"); return; }
  clearTimeout(pending.timer);
  pendingAccountDeletes.delete(acctId);
  // An account that was ALREADY archived before Delete was pressed goes back to
  // archived, not to the main list - undo returns things to where they were.
  if (!pending.wasArchived) {
    const { error } = await sb.from("accounts").update({ archived_at: null }).eq("id", acctId);
    if (error) { toast(dbMessage(error), "error"); return; }
  }
  await loadAccounts();
  toast("Account restored");
}

// Shared by the main Accounts card's "✕" and the Archived-accounts modal's
// Delete button below - same cascading DB-trigger delete (12_delete_
// liability_with_account.sql / 13_delete_asset_with_account.sql), same
// confirmation, same refresh. Unlike archiving, this is permanent ONCE THE
// UNDO WINDOW CLOSES: a linked liability or asset is deleted along with the
// account, its holdings go with the asset, and its past expenses are
// unassigned (account_id -> null on delete, per schema), not preserved the way
// an archived account's history stays intact. Returns whether the delete was
// STARTED, so a caller can tell a cancel apart from a failure - the row itself
// is still there until commitAccountDelete() runs.
async function deleteAccount(acctId) {
  const acct = accounts.find((a) => a.id === acctId);
  // Holdings are CASCADE-deleted along with the parent asset, and the old
  // message never said so - deleting a brokerage account silently destroyed
  // every position under it. Count them and name the number.
  const holdingCount = acct?.linked_asset_id
    ? assets.filter((a) => a.parent_asset_id === acct.linked_asset_id).length
    : 0;
  const holdingNote = holdingCount
    ? ` Its ${holdingCount} holding${holdingCount === 1 ? "" : "s"} go with it.`
    : "";
  const msg = (acct?.linked_liability_id
    ? "Its linked liability and tracked balance are deleted too, and existing expenses become unassigned."
    : acct?.linked_asset_id
    ? "Its linked asset and balance are deleted too, and existing expenses become unassigned."
    : "Existing expenses become unassigned.")
    + holdingNote
    + " You get a few seconds to undo, then it is permanent.";
  const label = acct ? acctLabel(acct) : "this account";
  if (!(await confirmModal(msg, { title: `Delete ${label}?` }))) return false;

  const wasArchived = !!acct?.archived_at;
  if (!wasArchived) {
    const { error } = await sb.from("accounts")
      .update({ archived_at: new Date().toISOString() }).eq("id", acctId);
    if (error) { toast(dbMessage(error), "error"); return false; }
  }
  pendingAccountDeletes.set(acctId, {
    wasArchived,
    timer: setTimeout(() => commitAccountDelete(acctId), DELETE_UNDO_MS),
  });
  await loadAccounts();
  toast(`Deleted ${label}`, "info", { label: "Undo", onAction: () => undoAccountDelete(acctId) });
  return true;
}

// Archived accounts live only here, behind the Accounts card's "View
// archived" link - keeping them in the main circle list crowded out the
// accounts actually in use, since a closed account is never deleted (it's
// still fully recoverable via Unarchive). Listed as plain rows rather than
// circles: this is a recovery/cleanup screen, not something to browse, and
// the actions are Unarchive (bring it back exactly as it was) or Delete
// (permanent - deleteAccount above).
//
// While archived, its linked asset/liability is excluded from every
// listing and total (Assets/Liabilities cards, net worth, Investments tab -
// see hiddenAssetIds/hiddenLiabilityIds) even though the row itself, and
// every past expense/account_activity referencing this
// account, stays fully intact - that's the "acts deleted, but recoverable
// and history-preserving" behavior this whole feature is for. The balance
// shown here is read directly, bypassing that exclusion, since a recovery
// screen is exactly where you'd want to see what unarchiving would bring
// back.
function renderArchivedAccounts() {
  // A pending delete IS archived (that is what makes it act deleted), so this
  // one listing needs the extra filter - something just deleted must not
  // reappear here as if it had only been archived.
  const archived = accounts.filter((a) => a.archived_at && !isPendingDelete(a.id));
  const toggle = $("archivedAcctToggle");
  toggle.classList.toggle("hidden", archived.length === 0);
  toggle.textContent = `View archived (${archived.length})`;
  if (!archived.length) {
    closeModal("archivedAcctModal"); // last one unarchived while open
    return;
  }
  $("archivedAcctList").innerHTML = archived
    .sort((a, b) => (a.bank_name || "").localeCompare(b.bank_name || "") || a.name.localeCompare(b.name))
    .map((a) => {
      const balance = a.linked_asset_id
        ? assets.find((x) => x.id === a.linked_asset_id)?.value
        : a.linked_liability_id
        ? debts.find((x) => x.id === a.linked_liability_id)?.balance
        : null;
      return `
      <div class="exp" style="cursor:default">
        <div>
          <div>${esc(a.bank_name || a.name)}</div>
          <div class="meta">${esc(a.name)}${balance != null ? ` · ${a.linked_liability_id ? "Owed " : ""}${fmt(balance)}` : ""}</div>
        </div>
        <span class="amt">
          <button class="secondary" data-unarchive-acct="${a.id}" style="width:auto;padding:4px 10px;font-size:12px;margin-right:8px">Unarchive</button>
          <button class="secondary" data-delete-archived-acct="${a.id}" style="width:auto;padding:4px 10px;font-size:12px;color:var(--err);border-color:var(--err)">Delete</button>
        </span>
      </div>`;
    }).join("");
  document.querySelectorAll("[data-unarchive-acct]").forEach((el) => {
    el.onclick = () => unarchiveAccount(el.dataset.unarchiveAcct);
  });
  // deleteAccount() already refreshes and re-renders this list (via
  // loadAccounts -> renderAccountsList -> renderArchivedAccounts), and
  // closes the modal itself once the archived list is empty - no extra
  // handling needed here beyond triggering the shared delete.
  document.querySelectorAll("[data-delete-archived-acct]").forEach((el) => {
    el.onclick = async () => { await deleteAccount(el.dataset.deleteArchivedAcct); };
  });
}
$("archivedAcctToggle").onclick = () => openModal("archivedAcctModal");
$("archivedAcctClose").onclick = () => closeModal("archivedAcctModal");

async function loadAccounts() {
  const { data, error } = await sb.from("accounts").select("*").order("created_at");
  if (!noteLoad("accounts", error)) {
    if (loadFailedOutright("accounts")) renderLoadError("acctList", error, retryFullLoad);
    return;
  }
  accounts = data || [];
  renderAccountsList();
  // Payment-method pickers (quick-add, edit, subscriptions) only offer
  // accounts you'd actually pay with in real life - see
  // NON_SPENDABLE_ACCOUNT_TYPES. A 401(k) or CD still exists as an
  // account (tap its circle in the Accounts card to adjust its balance),
  // it just never shows up as "how did you pay for this." An archived
  // (closed) account is excluded the same way, for a different reason -
  // see 22_account_archive.sql.
  const spendable = accounts.filter((a) => !NON_SPENDABLE_ACCOUNT_TYPES.has(a.type) && !a.archived_at);
  const opts = `<option value="">None</option>` + spendable.map((a) => `<option value="${a.id}">${esc(acctLabel(a))}</option>`).join("");
  for (const id of ["fAccount", "eAccount", "sAccount"]) setOptionsKeepingChoice($(id), opts);
  // NOT the spendable list, for the same reason Transfer's pickers below
  // aren't: that list counts a credit account as spendable (you do pay
  // WITH a card), but chargeSteps()/assetDeltaError are silent no-ops
  // for anything with no linked_asset_id. Funding a stock purchase from a
  // card therefore deducted nothing at all - the holding appeared, its
  // cost basis was recorded, and no money left any account. Asset-backed
  // only, which also matches reality: brokerages don't settle securities
  // purchases on a credit card.
  const assetBacked = accounts.filter((a) => a.linked_asset_id && !a.archived_at);
  setOptionsKeepingChoice($("holdingFundingAccount"), `<option value="">None</option>` +
    assetBacked.map((a) => `<option value="${a.id}">${esc(acctLabel(a))}</option>`).join(""));
  // Deliberately NOT the spendable list above - Transfer needs an
  // asset-backed account specifically (chargeSteps()/assetDeltaError
  // are silent no-ops for a credit/liability-linked one, which the
  // spendable list above intentionally includes) - see transferForm's
  // own comment in index.html for why this would otherwise be a real,
  // silent balance-not-actually-changing bug.
  // ASSET-BACKED ONLY, and every picker below shares that one filter and one
  // reason: chargeSteps()/assetDeltaError are silent no-ops for an account
  // with no linked_asset_id, which every credit-type account is, so offering
  // one here would toast success and move no money at all. The spendable list
  // used by the expense pickers deliberately DOES include a card, because a
  // card really is a way to pay for something; none of these are.
  //
  // Filled through one helper rather than five near-identical assignments,
  // which is what they had drifted into: a change to acctLabel or to the
  // filter had to be made in five places.
  const transferable = accounts.filter((a) => a.linked_asset_id && !a.archived_at);
  const fillAssetBackedSelect = (id, placeholder) => {
    setOptionsKeepingChoice($(id), `<option value="">${placeholder}</option>`
      + transferable.map((a) => `<option value="${a.id}">${esc(acctLabel(a))}</option>`).join(""));
  };
  fillAssetBackedSelect("transferFrom", "Choose an account");
  fillAssetBackedSelect("transferTo", "Choose an account");
  // "None" rather than "Choose an account": an income source with no deposit
  // account is a legitimate thing to record, it just never auto-logs.
  fillAssetBackedSelect("incAccount", "None");
  fillAssetBackedSelect("moneyInAccount", "Choose an account");
  fillAssetBackedSelect("dividendAccount", "Choose an account");
  // A previously-typed bank_name (including one added via the "not
  // recognized, add anyway" override in saveAcctBtn) becomes just as
  // suggestable as a seeded FDIC name next time - rankBankMatches reads
  // this, the datalist itself is populated per-keystroke, not here.
  knownBankNames = [...new Set([...BANK_NAMES, ...accounts.map((a) => a.bank_name).filter(Boolean)])];
  $("bankSuggestions").innerHTML = "";
  populateTxnTypeFilter();
  populateTxnAccountFilter();
  renderSetupStrip();
}

// Shared by all four Recent History filters below - rebuilds a
// <select>'s options and restores whatever was selected before, if it's
// still a valid choice, rather than silently resetting the filter back to
// "All ..." every time the underlying data reloads (e.g. after adding an
// account or logging an expense).
// Escapes both value and label unconditionally - some callers pass a
// fixed label (safe either way), others pass acctLabel()/category text
// that traces back to a free-typed field, so escaping once here is safer
// than trusting every call site to remember to.
// The same promise for a picker on a FORM, where losing the choice costs
// more than a filter resetting: loadAccounts() runs again every time the app
// comes back to the front, and rebuilding the options put every account
// picker back on its first one. Someone who chose an account on the bill
// form, switched to their bank's app to check a figure, and came back, found
// the form on "None" again with nothing to say it had changed, and saved a
// bill with no account. Caught by doing exactly that in a browser.
function setOptionsKeepingChoice(sel, html) {
  const prev = sel.value;
  sel.innerHTML = html;
  // Only when the old choice is still offered. An account archived on another
  // device has to fall back to the blank option, not linger as a ghost value.
  if (prev && [...sel.options].some((o) => o.value === prev)) sel.value = prev;
}
function repopulateFilter(sel, allLabel, entries) {
  const prev = sel.value;
  sel.innerHTML = `<option value="">${esc(allLabel)}</option>` +
    entries.map(([value, label]) => `<option value="${esc(value)}">${esc(label)}</option>`).join("");
  if (entries.some(([value]) => value === prev)) sel.value = prev;
}

// Options are whatever payment types this user's own accounts actually
// use, not the full ~42-type list from ACCOUNT_TYPES (most people only
// ever touch a handful).
function populateTxnTypeFilter() {
  const types = [...new Set(accounts.map((a) => a.type))];
  repopulateFilter($("txnTypeFilter"), "All", types.map((t) => [t, accountTypeLabel(t)]));
}
$("txnTypeFilter").onchange = renderRecentTransactions;

function populateTxnAccountFilter() {
  repopulateFilter($("txnAccountFilter"), "All", accounts.map((a) => [a.id, acctLabel(a)]));
}
$("txnAccountFilter").onchange = renderRecentTransactions;
$("txnCategoryFilter").onchange = renderRecentTransactions;
$("txnKindFilter").onchange = renderRecentTransactions;
$("txnSearch").oninput = renderRecentTransactions;
$("txnMinAmount").oninput = renderRecentTransactions;
$("txnMaxAmount").oninput = renderRecentTransactions;

// ---- ASSETS ------------------------------------------------------------
// Retirement/investment and specialty account types are almost always
// tracked as a plain value rather than something you'd ever select to pay
// for an expense, so they're offered here too, not just in the Accounts
// card - giving a way to add e.g. a Roth IRA without it cluttering the
// "how did you pay for this" picker. Excludes the handful in Specialty
// that only make sense as a spendable account (prepaid/payroll cards,
// digital wallet, second-chance checking - all just Checking variants).
const STANDALONE_ONLY_ASSET_CATEGORIES = ["Retirement & investment", "Specialty"];
const ACCOUNT_ONLY_SPECIALTY_TYPES = new Set(["prepaid_card", "payroll_card", "second_chance_checking", "digital_wallet"]);
// cap() alone is fine for the original single-word asset types (investment,
// property, cash, bank, savings, vehicle, other) but turns a multi-word
// type like "retirement_employer" into "Retirement_employer" - this maps
// every asset-kind ACCOUNT_TYPES entry's linkType back to its proper label
// so the Assets card shows "401(k) / 403(b) / 457", not a raw enum value.
const ASSET_TYPE_LABEL = {};
for (const cfg of Object.values(ACCOUNT_TYPES)) {
  if (cfg.kind === "asset") ASSET_TYPE_LABEL[cfg.linkType] = cfg.label;
}
const assetTypeLabel = (type) => ASSET_TYPE_LABEL[type] || cap(type);
function populateAssetTypeSelect() {
  const sel = $("assetType");
  if (sel.dataset.populated) return; // static "General" group is in the HTML; only append once
  sel.dataset.populated = "1";
  for (const cat of STANDALONE_ONLY_ASSET_CATEGORIES) {
    const opts = Object.entries(ACCOUNT_TYPES)
      .filter(([type, cfg]) => cfg.category === cat && cfg.kind === "asset" &&
        !ACCOUNT_ONLY_SPECIALTY_TYPES.has(type) && !LEGACY_ACCOUNT_TYPES.has(type)
        && !UNCOMMON_ACCOUNT_TYPES.has(type))
      .map(([type, cfg]) => `<option value="${cfg.linkType}">${cfg.label}</option>`)
      .join("");
    sel.insertAdjacentHTML("beforeend", `<optgroup label="${cat}">${opts}</optgroup>`);
  }
}
// Add-or-edit, same shape as openSubForm/editingSub (subscriptions) -
// standalone assets only (a linked asset's value comes from the account
// circle's assetAdjustForm instead, never from here).
let editingAsset = null;
function openAssetForm(asset) {
  editingAsset = asset || null;
  populateAssetTypeSelect();
  $("assetName").value = asset?.name ?? "";
  $("assetType").value = asset?.type ?? "investment";
  $("assetValue").value = asset?.value ?? "";
  $("assetPurchasePrice").value = asset?.purchase_price ?? "";
  $("assetPurchaseDate").value = asset?.purchase_date ?? "";
  capBackwardLookingDates();
  $("assetDepRate").value = asset?.depreciation_rate != null ? Number(asset.depreciation_rate) * 100 : "";
  $("assetPriceSymbol").value = asset?.price_symbol ?? "";
  $("assetQuantity").value = asset?.quantity ?? "";
  $("assetCostBasis").value = asset?.purchase_price ?? "";
  $("assetInvestBucket").value = asset?.investment_bucket ?? "";
  updateAssetTypeUI();
  $("assetForm").classList.remove("hidden");
}
function closeAssetForm() {
  $("assetForm").classList.add("hidden");
  editingAsset = null;
}
$("addAssetBtn").onclick = () => {
  if (editingAsset === null && !$("assetForm").classList.contains("hidden")) { closeAssetForm(); return; }
  openAssetForm(null);
};
$("cancelAssetBtn").onclick = closeAssetForm;

// Depreciation fields only make sense for a vehicle, cost-basis/bucket
// only for an investment - shown/hidden per type, same pattern
// acctLiabilityLink (Accounts card) already uses.
function updateAssetTypeUI() {
  $("assetDepreciationSection").classList.toggle("hidden", $("assetType").value !== "vehicle");
  $("assetInvestmentSection").classList.toggle("hidden", !INVESTMENT_ASSET_TYPES.has($("assetType").value));
  updateAssetDepPreview();
}
$("assetType").onchange = updateAssetTypeUI;

function updateAssetDepPreview() {
  const price = parseFloat($("assetPurchasePrice").value);
  const date = $("assetPurchaseDate").value;
  const ratePct = parseFloat($("assetDepRate").value);
  // Same 0-100 bound the save handler enforces. Without it the preview
  // happily rendered a rate the app will then refuse: typing -50 showed
  // "estimated current value $45,020" for a $30,000 car, because a negative
  // rate compounds upward. Showing a number the save will reject is worse
  // than showing nothing, and an APPRECIATING car is exactly the wrong thing
  // to put in front of someone entering their own net worth.
  if (!Number.isFinite(price) || !date || !Number.isFinite(ratePct)
      || ratePct < 0 || ratePct > 100) {
    $("assetDepPreview").textContent = "";
    return;
  }
  const est = estimateValue(price, date, ratePct / 100);
  $("assetDepPreview").textContent = est !== null ? `Estimated current value: ${fmt(est)}, used instead of Value above` : "";
}
$("assetPurchasePrice").oninput = updateAssetDepPreview;
$("assetPurchaseDate").oninput = updateAssetDepPreview;
$("assetDepRate").oninput = updateAssetDepPreview;

$("saveAssetBtn").onclick = async () => {
  const name = $("assetName").value.trim();
  const type = $("assetType").value;
  const value = parseFloat($("assetValue").value);
  if (!name) { flagField("assetName"); return toast("Give it a name first"); }
  if (!Number.isFinite(value)) { flagField("assetValue"); return toast("Enter a value"); }
  // Only a deposit account with an overdraft can go below zero, and those come
  // from the Accounts card, never this form (which refuses "bank" below).
  if (value < 0) { flagField("assetValue", "A value can't be below $0."); return toast("A value can't be below $0", "error"); }
  if (type === "cash") { flagField("assetType"); return toast("Cash is automatic, use the Cash account's +/- panel instead."); }
  if (type === "bank") { flagField("assetType"); return toast("Bank assets come from a Checking account, add one in the Accounts card instead."); }

  const isVehicle = type === "vehicle";
  const isInvestment = INVESTMENT_ASSET_TYPES.has(type);
  // purchase_price doubles as a vehicle's purchase price (depreciation
  // math) and an investment's cost basis (Investments tab gain/loss) -
  // two different form fields writing the same column, mutually exclusive
  // by type, since a holding has no depreciation date/rate to pair with it.
  const purchase_price = isVehicle && $("assetPurchasePrice").value !== "" ? parseFloat($("assetPurchasePrice").value)
    : isInvestment && $("assetCostBasis").value !== "" ? parseFloat($("assetCostBasis").value)
    : null;
  const purchaseFutureErr = futureDateError(isVehicle ? $("assetPurchaseDate").value : "", "The purchase date");
  if (purchaseFutureErr) { flagField("assetPurchaseDate", purchaseFutureErr); return toast(purchaseFutureErr, "error"); }
  const purchase_date = isVehicle && $("assetPurchaseDate").value ? $("assetPurchaseDate").value : null;
  // min="0" max="100" on the input is a browser hint only: it is never
  // enforced on a typed or pasted value, and nothing here called
  // checkValidity(), so a rate of -50 stored -0.5 and made the asset
  // APPRECIATE - a $30,000 car came out at $44,987 after one year, silently
  // inflating net worth. Validated for real now, like every other number on
  // this form.
  const depRateRaw = $("assetDepRate").value;
  if (isVehicle && depRateRaw !== "") {
    const pct = parseFloat(depRateRaw);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
      flagField("assetDepRate", "Enter a depreciation rate from 0 to 100 percent.");
      return toast("How much it loses a year must be between 0 and 100 percent", "error");
    }
  }
  const depreciation_rate = isVehicle && depRateRaw !== "" ? parseFloat(depRateRaw) / 100 : null;
  // Uppercased, which this field alone did not do. ownedPriceSymbols() already
  // uppercases on read, so a lowercase save still matched downstream by luck -
  // but it is the value written to the row, and "aapl" beside "AAPL" reads as
  // two different holdings in any listing that shows it raw.
  const price_symbol = $("assetPriceSymbol").value.trim().toUpperCase() || null;
  const quantity = $("assetQuantity").value !== "" ? parseFloat($("assetQuantity").value) : null;
  const investment_bucket = isInvestment ? ($("assetInvestBucket").value.trim() || null) : null;
  const row = { name, type, value, purchase_price, purchase_date, depreciation_rate, price_symbol, quantity, investment_bucket };

  const wasEditing = !!editingAsset;
  if (!wasEditing) {
    const { error } = await sb.from("assets").insert(row);
    if (error) { flagField("assetName"); return toast(dbMessage(error)); }
  } else {
    // A value changed by hand is recorded like any other correction, so it is
    // dated, shows in Recent History and can be undone. Skipped where the
    // typed value is not what counts: a priced investment (the price sync owns
    // it) and a car the app works out the value of.
    //
    // The value is only sent when it was CHANGED in this form. Sending it
    // always meant that renaming a house on a device with an old copy wrote the
    // old value back over a correction made elsewhere. And the change, its
    // history row and the other fields are one transaction, with the row's
    // amount taken from what the database really changed.
    const valueChanged = !!cents(value - Number(editingAsset.value));
    const worksItOut = isVehicle && estimateValue(purchase_price, purchase_date, depreciation_rate) !== null;
    const typedCounts = valueChanged && !worksItOut && !investmentLiveValues().has(editingAsset.id);
    const { value: _typedValue, ...otherFields } = row;
    const acctId = accounts.find((a) => a.linked_asset_id === editingAsset.id)?.id ?? null;
    const { message } = await moneyTx([
      { op: "update", table: "assets", id: editingAsset.id, set: valueChanged && !typedCounts ? row : otherFields },
      typedCounts ? { op: "asset_set", id: editingAsset.id, value, ref: "set" } : null,
      typedCounts ? { op: "insert", table: "account_activity", amount_from: "set", skip_if_zero: true,
        row: { kind: "asset_adjust", description: `Set ${name} value to ${fmt(value)}`, occurred_at: localDateISO(),
          account_id: acctId, asset_id: acctId ? null : editingAsset.id } } : null,
    ]);
    if (message) { flagField("assetValue"); return toast(message, "error"); }
  }
  closeAssetForm();
  await loadAssets(); renderRecentTransactions(); toast(wasEditing ? "Asset updated" : "Added");
};

// CD is the only asset type with a maturity date today - reuses
// subscriptions.js's daysUntil/renewalLabel rather than duplicating date
// math; those two are generic day-delta helpers, not actually
// subscription-specific despite living in that file.
function upcomingMaturities(withinDays = 30, today = new Date()) {
  const hidden = hiddenAssetIds();
  return assets
    .filter((a) => a.type === "cd" && a.maturity_date && !hidden.has(a.id))
    .map((a) => ({ ...a, days: daysUntil(a.maturity_date, today) }))
    .filter((a) => a.days !== null && a.days <= withinDays)
    .sort((a, b) => a.days - b.days);
}

// Excludes cash/bank - those get touched by chargeSteps() on every
// expense against them, so they're never realistically stale - and a
// vehicle with full depreciation info, which is always fresh by
// construction (effectiveAssetValue recomputes it live, so "when was this
// last edited" doesn't mean anything for it). Everything else (investment,
// property, a plain vehicle, retirement/specialty types, other) only ever
// changes when the user manually edits it, which is exactly what this is
// meant to catch. updated_at only reflects real edits as of
// 25_touch_updated_at_trigger.sql - before that migration it was
// permanently stuck at creation time regardless of later edits.
function staleAssets(monthsThreshold = 6, today = new Date()) {
  const hidden = hiddenAssetIds();
  return assets
    .filter((a) => a.type !== "cash" && a.type !== "bank" && a.updated_at && !hidden.has(a.id))
    .filter((a) => !(a.type === "vehicle" && estimateValue(a.purchase_price, a.purchase_date, a.depreciation_rate) !== null))
    .map((a) => ({ ...a, monthsSince: Math.floor((today - new Date(a.updated_at)) / (30.44 * 86400000)) }))
    .filter((a) => a.monthsSince >= monthsThreshold)
    .sort((a, b) => b.monthsSince - a.monthsSince);
}

// An archived account is treated as functionally deleted everywhere assets
// or liabilities are LISTED or SUMMED (Assets/Liabilities cards, net worth,
// Investments tab), while its linked asset/liability row - and every
// expense/account_activity row that references the account - stays in the
// database exactly as it was. That's the difference from an actual delete:
// archiving is reversible (Unarchive brings back the same balance, unlike a
// real delete's DB-trigger cascade), and history stays fully resolvable
// (acctName() etc. read the raw `accounts` array, unfiltered by archived
// status, on purpose). Reversed 2026-08-12 at explicit user request - see
// 22_account_archive.sql's original "archiving never changes net worth"
// comment, which this supersedes.
//
// A lookup by a specific known id (undo, editing a history row's label,
// Pay/Edit-details reached from a form already open on that row)
// deliberately does NOT filter through these - those operate on a row the
// user is already looking at or a past transaction that must stay
// resolvable regardless of the account's current archived state. Only the
// listing/summing call sites below do.
// The ONE place that decides which assets are hidden from every listing and
// total. Named for what it answers rather than for one of its two reasons:
// an asset is hidden either because its account is archived, or because it has
// a delete pending its undo window. Every summing/listing call site goes
// through this, which is what makes adding a second reason a one-line change
// rather than a sweep.
function hiddenAssetIds() {
  const hiddenParents = new Set(
    accounts.filter((a) => a.archived_at && a.linked_asset_id).map((a) => a.linked_asset_id)
  );
  for (const id of pendingAssetDeletes.keys()) hiddenParents.add(id);
  // A holding nested inside a hidden parent (40_asset_holdings.sql) has
  // no linked_asset_id of its own - hidden via its parent's id here, not a
  // separate check, so hiding a parent hides the whole position list at once,
  // not just the summary line. A pending delete gets that for free, which
  // matters because deleting the parent really does CASCADE to its holdings.
  const ids = new Set(hiddenParents);
  for (const a of assets) if (a.parent_asset_id && hiddenParents.has(a.parent_asset_id)) ids.add(a.id);
  return ids;
}
// The liabilities counterpart, same two reasons.
function hiddenLiabilityIds() {
  const ids = new Set(accounts.filter((a) => a.archived_at && a.linked_liability_id).map((a) => a.linked_liability_id));
  for (const id of pendingLiabilityDeletes.keys()) ids.add(id);
  return ids;
}
// The liabilities-table counterpart to topLevelAssets, below - every
// summing/listing call site (net worth, the Liabilities card) goes through
// this.
function countableDebts() {
  const hidden = hiddenLiabilityIds();
  return debts.filter((d) => !hidden.has(d.id));
}

// Assets that stand on their own, i.e. everything except per-ticker holdings
// nested inside an investment account (40_asset_holdings.sql). A holding's
// value belongs to its parent account and is counted there, so anywhere that
// totals or lists "your assets" must go through this rather than the raw
// `assets` array - net worth, the Assets card, and the snapshot writer all
// do. The Investments tab is the deliberate exception: it wants the
// individual positions, which is the entire point of the tab. Also drops
// anything currently hidden - an archived account's asset, or one with a
// delete pending - see hiddenAssetIds above.
function topLevelAssets() {
  const hidden = hiddenAssetIds();
  return assets.filter((a) => !a.parent_asset_id && !hidden.has(a.id));
}
// Holdings roll up: an investment account is worth the sum of the positions
// inside it. Written back to the parent's own `value` rather than computed
// on the fly so that every existing reader (the account circle's balance
// line, net worth, the trend snapshots, the Assets card) keeps working off
// the same single column it always has, with no idea holdings exist.
// What an investment account is worth from the positions inside it, priced off
// the findings currently in memory. Null when it holds nothing, in which case
// its own stored value is all there is (a plain 401(k)). The ONE definition:
// the writer below, the bulk sync and the net worth figure all read it, so they
// cannot disagree about what a portfolio is worth.
function parentRollupValue(parentAssetId) {
  const holdings = assets.filter((a) => a.parent_asset_id === parentAssetId);
  if (!holdings.length) return null;
  const priced = investmentHoldings(holdings, pricedAssetFindings());
  const total = holdings.reduce((sum, h) => {
    const live = priced.find((p) => p.asset.id === h.id);
    return sum + (live ? live.currentValue : Number(h.value || 0));
  }, 0);
  return Math.round(total * 100) / 100;
}

// Every priced investment's value right now, keyed by asset id: parents rolled
// up from their holdings, plus STANDALONE priced assets (a price_symbol and
// quantity with no holdings under it and no parent above it), which have no
// parent to roll into. Computed from the live findings, NOT from the stored
// column - the stored value is only as fresh as the last time it was written,
// and net worth was reading it, so a price moving after the app opened never
// reached the headline figure.
function investmentLiveValues() {
  const values = new Map();
  const parentIds = new Set(assets.filter((a) => a.parent_asset_id).map((a) => a.parent_asset_id));
  for (const id of parentIds) {
    const v = parentRollupValue(id);
    if (v != null) values.set(id, v);
  }
  const standalone = assets.filter((a) =>
    a.price_symbol && a.quantity && !a.parent_asset_id && !parentIds.has(a.id));
  for (const h of investmentHoldings(standalone, pricedAssetFindings())) {
    if (h.currentValue != null) values.set(h.asset.id, Math.round(h.currentValue * 100) / 100);
  }
  return values;
}

// The asset list net worth and its snapshot are computed from: top-level assets
// only (holdings are inside their parent), vehicles at their depreciated
// estimate, priced investments at what the latest prices say. Net worth, the
// daily snapshot and the Log export all call this, so the card, the trend and
// the file cannot show three different totals.
function netWorthAssets() {
  const live = investmentLiveValues();
  return topLevelAssets().map((a) => ({
    ...a, value: live.has(a.id) ? live.get(a.id) : effectiveAssetValue(a),
  }));
}

async function syncParentAssetValue(parentAssetId) {
  if (!parentAssetId) return;
  const total = parentRollupValue(parentAssetId);
  if (total == null) return; // last holding removed - leave the manual value alone
  // supabase-js RESOLVES on a query error rather than rejecting, so an
  // unchecked write here failed silently and left the stored value stale.
  const { error } = await sb.from("assets").update({ value: total }).eq("id", parentAssetId);
  if (error) toast(`Could not save the latest value of an investment account: ${error.message}`, "error");
}

// Writes the live values back so the stored column, the Assets card, the
// account balances and the trend all follow a price change - on load AND on
// every live tick, which is what keeps an installed icon that is never
// reloaded from showing yesterday's portfolio. Only rows that actually moved
// are written, so a quiet tick costs no writes. Returns whether anything
// changed, so a caller can skip work when nothing did.
async function syncAllParentAssetValues() {
  const writes = [];
  for (const [id, value] of investmentLiveValues()) {
    const row = assets.find((a) => a.id === id);
    if (!row || Math.abs(value - Number(row.value || 0)) <= 0.005) continue;
    writes.push(sb.from("assets").update({ value }).eq("id", id).then(({ error }) => error));
  }
  if (!writes.length) return false;
  const errors = (await Promise.all(writes)).filter(Boolean);
  if (errors.length) toast(`Could not save the latest value of ${errors.length} investment account${errors.length === 1 ? "" : "s"}: ${errors[0].message}`, "error");
  await loadAssets();
  return true;
}

async function loadAssets() {
  const { data, error } = await sb.from("assets").select("*").order("created_at");
  if (!noteLoad("assets", error)) {
    if (loadFailedOutright("assets")) renderLoadError("assetsList", error, retryFullLoad);
    return;
  }
  assets = data || [];
  // An asset a Checking/Cash account points at (linked_asset_id) only
  // exists to track that account's balance - deleting it here would orphan
  // the account (linked_asset_id -> null on delete, per schema), the exact
  // "icon does nothing" bug already fixed once for accounts pointing
  // nowhere. Deleting the account (DB trigger, 13_delete_asset_with_
  // account.sql) is the only way to remove it now; a standalone asset
  // with no account (investment, property, manually added) still can.
  const linkedAssetIds = new Set(accounts.map((a) => a.linked_asset_id).filter(Boolean));
  // Standalone assets (not linked to an account) are click-to-edit here -
  // a linked one is edited from its account circle's assetAdjustForm
  // instead, same split the delete "✕" below already uses. The displayed
  // amount is the live depreciation estimate for a vehicle with full
  // purchase info (effectiveAssetValue, depreciation.js), not the stored
  // value - every other asset type is unaffected.
  const listedAssets = topLevelAssets(); // holdings show on the Investments tab, not here
  // Investments collapse to ONE line here rather than one row per account.
  // They have a whole page of their own, and listing each brokerage and
  // retirement account again on Log just split the same information across
  // two places. The figure is computed the same way the Investments page's
  // own "Total value" is - same countableInvestmentAssets() and
  // portfolioTotals() - so the two cannot drift apart or disagree.
  const investmentRows = listedAssets.filter((a) => INVESTMENT_ASSET_TYPES.has(a.type));
  const otherRows = listedAssets.filter((a) => !INVESTMENT_ASSET_TYPES.has(a.type));
  const countable = countableInvestmentAssets();
  const investTotal = portfolioTotals(investmentHoldings(countable, pricedAssetFindings()), countable).totalValue;

  // A negative value here is an overdraft, and it is labelled in WORDS as
  // well as coloured - a bare red "-$120.00" in a list of positive balances
  // reads as a rendering fault rather than as a real state of the account.
  const rowFor = (a) => {
    const v = effectiveAssetValue(a);
    const overdrawn = v < 0;
    return `
      <div class="exp" ${linkedAssetIds.has(a.id) ? "" : `data-edit-asset="${a.id}" style="cursor:pointer"`}>
        <div>${a.type === "cash" ? "" : `<div class="meta">${assetTypeLabel(a.type)}${overdrawn ? ", overdrawn" : ""}</div>`}${esc(a.name)}</div>
        <span class="amt"${overdrawn ? ` style="color:var(--err)"` : ""}>${fmt(v)}${linkedAssetIds.has(a.id) ? "" : `<button type="button" class="x" data-del-asset="${a.id}" style="margin-left:8px" aria-label="Delete ${esc(a.name)}">✕</button>`}</span>
      </div>`;
  };
  // Tapping it goes to the Investments page rather than opening an edit
  // form: there is no single asset behind this line to edit.
  const investmentRow = investmentRows.length ? `
      <div class="exp" id="assetsInvestmentRow" style="cursor:pointer">
        <div><div class="meta">${investmentRows.length} account${investmentRows.length === 1 ? "" : "s"}</div>Investments</div>
        <span class="amt">${fmt(investTotal)}</span>
      </div>` : "";

  $("assetsList").innerHTML = listedAssets.length
    ? otherRows.map(rowFor).join("") + investmentRow
    : `<p class="muted">Nothing added yet. Use + Add for anything you own that is worth money.</p>`;
  const investRow = $("assetsInvestmentRow");
  if (investRow) investRow.onclick = () => { goToView("invest"); };
  document.querySelectorAll("[data-edit-asset]").forEach((el) => {
    el.onclick = () => openAssetForm(assets.find((a) => a.id === el.dataset.editAsset));
  });
  // Paying down a liability must draw from an actual linked account, not
  // any asset value (a standalone Investment/Property/Vehicle/retirement
  // asset with no account behind it) - every transaction links to a
  // specific account, this form included. If that leaves nothing to pick,
  // the Pay button below still catches it with an explicit error.
  // listedAssets already excludes an archived account's asset (topLevelAssets)
  // - you can't pay a liability down from an account that's been archived.
  const payableAssets = listedAssets.filter((a) => linkedAssetIds.has(a.id));
  // Keeps the choice: this runs on every reload, a price update included, and
  // rebuilding the list used to move an open payment to the first account.
  setOptionsKeepingChoice($("payFromAsset"), payableAssets.length
    ? payableAssets.map((a) => `<option value="${a.id}">${esc(a.name)} (${fmt(a.value)})</option>`).join("")
    : `<option value="">No linked account available</option>`);
  document.querySelectorAll("[data-del-asset]").forEach((el) => {
    el.onclick = async (ev) => {
      ev.stopPropagation();
      const id = el.dataset.delAsset;
      const target = assets.find((a) => a.id === id);
      // Holdings CASCADE with the parent asset and the old message never said
      // so, the same gap the account confirm had - deleting an investment
      // account's asset silently destroyed every position under it.
      const holdings = assets.filter((a) => a.parent_asset_id === id).length;
      const note = holdings
        ? ` Its ${holdings} holding${holdings === 1 ? "" : "s"} go with it.`
        : "";
      if (!(await confirmModal(`It stops counting toward your net worth.${note} You can undo this straight afterwards.`,
          { title: `Delete ${target?.name || "this asset"}?` }))) return;
      deferRowDelete({
        pending: pendingAssetDeletes, id, table: "assets",
        label: target?.name || "that asset", restoredMsg: "Asset restored",
        reload: async () => { await loadAssets(); renderNetWorth(); },
      });
      await loadAssets(); renderNetWorth();
    };
  });
  const maturing = upcomingMaturities();
  $("assetMaturityNotice").classList.toggle("hidden", !maturing.length);
  $("assetMaturityNotice").textContent = maturing
    .map((a) => `${a.name} matures ${renewalLabel(a.days)}`).join(" · ");
  const stale = staleAssets();
  $("assetStaleNotice").classList.toggle("hidden", !stale.length);
  $("assetStaleNotice").textContent = stale
    .map((a) => `${a.name} last updated ${a.monthsSince} month${a.monthsSince === 1 ? "" : "s"} ago`).join(" · ");
  renderNetWorth();
  renderAccountsList(); // a changed asset value may be a linked account's balance line
  renderInvestments();
  renderSetupStrip();
}

// Matches findings to the user's own assets by symbol, exact
// (case-insensitive) rather than the loose substring matching
// matchService (discounts.js) uses for service names - a ticker should
// match exactly, since a loose match risks a false positive ("A" inside
// "AAPL"). Applying a finding requires quantity to be set first (see
// 27_asset_quantity.sql) - refuses rather than guessing 1, since silently
// setting a multi-share holding's value to a single share's price would
// be a real, wrong financial number.
// The Log page's "Live asset prices" card was REMOVED (2026-08-26). It
// listed every row in asset_price_findings for a symbol the user held, and
// that table gets one row per symbol every 15 minutes, so a single AAPL
// holding produced a wall of near-identical rows - the same price over and
// over with an Apply link beside each.
//
// Deduping it to one row per symbol would have fixed the wall but left an
// investments card sitting on the Log page, which is not where investments
// live. The Assets card now shows investments as one combined line instead,
// and the per-symbol detail stays on the Investments page where the rest of
// it already is.
//
// Its only unique function was the manual "Apply", which wrote live price x
// quantity into an asset's value. That is now automatic for every priced
// asset - see syncAllParentAssetValues(), which covers standalone priced
// assets as well as parents with holdings - so nothing was lost with it.

// No linked asset (Checking or Cash) may ever go negative, on any path -
// manual adjust panel (see adjustSubtractBtn/adjustSetBtn above) or expense
// logging here. Call this BEFORE writing an expense to find out whether its
// asset-side effect(s) would push a balance below $0; if so, block the
// whole expense (don't insert it) rather than logging it and flooring the
// asset, so the user gets an explicit error instead of a silently
// corrected number. `deltas` lets a caller check multiple effects on the
// same asset together (editSave reverses one expense and applies another
// in the same action - they can land on the same asset or different ones).
//
// Which account types draw down an asset vs. accrue a liability is decided
// purely by whether the account has a linked_asset_id or linked_liability_id
// (never both, see saveAcctBtn), not by comparing `paymentType` against a
// hardcoded string. This is what makes every account type in ACCOUNT_TYPES
// work correctly here automatically, including ones added after this was
// written - `paymentType` is still accepted for signature stability with
// existing call sites but is no longer used for this decision.
// Deposit types where a real bank genuinely lets the balance go below zero.
// Per type, not per category, the same rule BANK_VALIDATED_TYPES and
// NON_SPENDABLE_ACCOUNT_TYPES follow - Specialty is a deliberate mix, and
// most of it cannot be overdrawn at all.
//
// Excluded on purpose: `cash` (there is no minus forty dollars in a pocket),
// `cd` (a term deposit you cannot draw from at will), every investment and
// retirement type, and the stored-value products - a prepaid or payroll card
// declines rather than going negative, which is the whole point of them.
// `second_chance_checking` is included because it is still a checking
// account; real second-chance products often have overdraft switched off,
// which is exactly what leaving the limit blank expresses.
const OVERDRAFT_ELIGIBLE_ASSET_TYPES = new Set([
  "bank", "savings", "money_market", "cash_management",
  "second_chance_checking", "digital_wallet", "multi_currency",
]);

// The allowance is stored POSITIVE (500 means the balance may reach -500).
// Null, blank or an ineligible type all mean the old behaviour: floor at 0.
function overdraftAllowance(asset) {
  if (!asset || !OVERDRAFT_ELIGIBLE_ASSET_TYPES.has(asset.type)) return 0;
  const limit = Number(asset.overdraft_limit);
  return Number.isFinite(limit) && limit > 0 ? limit : 0;
}

function assetDeltaError(deltas) {
  const netByAsset = new Map(); // assetId -> { asset, net }
  for (const { accountId, amount, sign } of deltas) {
    if (!accountId) continue;
    const account = accounts.find((a) => a.id === accountId);
    if (!account || !account.linked_asset_id) continue;
    const asset = assets.find((a) => a.id === account.linked_asset_id);
    if (!asset) continue;
    const entry = netByAsset.get(asset.id) || { asset, net: 0 };
    entry.net += sign * Number(amount);
    netByAsset.set(asset.id, entry);
  }
  for (const { asset, net } of netByAsset.values()) {
    const newValue = Math.round((Number(asset.value) + net) * 100) / 100;
    // The floor is -allowance, not 0. A real checking account with an
    // overdraft goes negative and keeps working until the allowance is used
    // up, at which point the bank declines - which is what this refusal is.
    const allowance = overdraftAllowance(asset);
    if (newValue < -allowance) {
      return allowance > 0
        ? `${asset.name} only has ${fmt(Number(asset.value) + allowance)} available, including its ${fmt(allowance)} overdraft.`
        : `${asset.name} can't go below $0, so there is not enough to cover this.`;
    }
  }
  return null;
}

// ---- ONE TRANSACTION PER MONEY ACTION --------------------------------------
// Every money action goes to the database as ONE call to apply_money()
// (86_apply_money.sql), which runs all of its steps as a single transaction:
// the record and every balance it moves land together, or none of them do.
//
// This replaced applyAssetDelta()/applyLiabilityDelta(), and both of the ways
// they lost money were reproduced against the stand-in database before the
// change:
// - A balance was written as a FINISHED FIGURE worked out from this device's
//   copy. With a phone and a laptop both open, the second to save wrote its
//   stale figure over the first: $100 and $20 off $2,500 left $2,480.
// - An action was several requests and the later ones were never checked. A
//   failed balance write left the expense saved, the balance unmoved and
//   "Saved" on screen. None of the 30 call sites looked at the result.
//
// A balance step now carries an AMOUNT, applied by the database to the row as
// it really is. The account's floor and the card's limit travel with the step
// so they are judged against that real balance; assetDeltaError() and
// creditLimitError() still run first, against this device's copy, because
// they can say WHY in the user's terms, but they are no longer what makes the
// refusal correct.

const cents = (n) => Math.round(Number(n) * 100) / 100;

function assetOfAccount(accountId) {
  const account = accountId ? accounts.find((a) => a.id === accountId) : null;
  return account?.linked_asset_id ? assets.find((a) => a.id === account.linked_asset_id) || null : null;
}
function debtOfAccount(accountId) {
  const account = accountId ? accounts.find((a) => a.id === accountId) : null;
  return account?.linked_liability_id ? debts.find((d) => d.id === account.linked_liability_id) || null : null;
}

// The lowest a spend may take an asset: zero, or minus its overdraft.
const spendFloor = (asset) => -overdraftAllowance(asset);

// The card's limit when it has one this app enforces, else null. The same
// rule creditLimitError() applies, so the two cannot disagree.
function creditCeiling(debt) {
  if (!debt || !CREDIT_LIMIT_LIABILITY_TYPES.has(debt.type)) return null;
  const limit = Number(debt.credit_limit);
  return Number.isFinite(limit) && limit > 0 ? limit : null;
}

// Move an asset by a signed amount. A floor is only ever checked on money
// going OUT; putting money back is never refused.
function assetMove(asset, delta, { floor } = {}) {
  const d = cents(delta);
  if (!asset || !d) return null;
  const step = { op: "asset", id: asset.id, delta: d };
  if (d < 0 && Number.isFinite(floor)) step.floor = floor;
  return step;
}

// Move what is owed by a signed amount. Anything that lowers it is refused,
// never floored, when the result would be below zero: flooring is how $484
// once vanished on an overpayment, and how taking back a charge on a card
// already paid off made the difference disappear. The database refuses it
// either way (90); strict is still sent so a database without 90 does too.
function debtMove(debt, delta, { ceiling } = {}) {
  const d = cents(delta);
  if (!debt || !d) return null;
  const step = { op: "liability", id: debt.id, delta: d };
  if (d > 0 && Number.isFinite(ceiling)) step.ceiling = ceiling;
  if (d < 0) step.strict = true;
  return step;
}

// What an expense does to the account it was paid from, as steps. dir +1 is
// the purchase happening, -1 is it being taken back. A real purchase carries
// the card's limit; taking one back never does, so deleting a charge can never
// be refused for lack of room on the card. It CAN be refused for taking what
// is owed below zero, when the card has been paid down since (debtMove).
//
// Money LEAVING an asset always carries its floor, whichever way round. For an
// ordinary purchase that is the spend; taking one back puts money in, so the
// floor never applies. The case it exists for is a refund (a negative amount):
// deleting one takes that money back out, and the database refuses a balance
// below its floor outright (89), so the floor travels with the step and the
// refusal comes back in words instead of as a broken rule.
function chargeSteps(accountId, amount, dir) {
  const spend = dir > 0;
  const asset = assetOfAccount(accountId);
  const debt = debtOfAccount(accountId);
  return [
    assetMove(asset, -dir * Number(amount), { floor: spendFloor(asset) }),
    debtMove(debt, dir * Number(amount), { ceiling: spend ? creditCeiling(debt) ?? undefined : undefined }),
  ];
}

// What editing an expense does to the accounts, as ONE step per account. The
// old amount comes off and the new one goes on, netted first: done as two
// steps on the same card, the first could take what is owed below zero on its
// way to a perfectly good end state. $100 edited to $120 on a card owing $50
// ends at $70, and changing only the description moves nothing at all.
function editChargeSteps(prevAccountId, prevAmount, accountId, amount) {
  const net = new Map();
  if (prevAccountId) net.set(prevAccountId, -Number(prevAmount));
  if (accountId) net.set(accountId, (net.get(accountId) || 0) + Number(amount));
  return [...net].flatMap(([id, change]) => chargeSteps(id, change, +1));
}

// A history row, written inside the same transaction as the money it
// records. A zero amount means nothing changed, so it gets no row, except
// opening an account, which moves no money and is still worth recording.
function activityStep(kind, description, amount, occurred_at, accountId, relatedAccountId = null, liabilityId = null, assetId = null, source = null) {
  const rounded = cents(amount);
  if (!rounded && kind !== "account_created") return null;
  return {
    op: "insert", table: "account_activity",
    row: {
      kind, description, amount: rounded, occurred_at: occurred_at || localDateISO(),
      account_id: accountId ?? null, related_account_id: relatedAccountId, liability_id: liabilityId,
      asset_id: assetId, source,
    },
  };
}

// Taking one cycle of a bill or pay day, so that it is logged ONCE however many
// things try at the same moment: the date moves only while it is still the one
// this run read. Two devices opening together would otherwise both read "due",
// both log, and nothing afterwards could tell the same charge had been written
// twice. In the same transaction as the charge, so a charge that cannot be
// written leaves the cycle untaken with no separate release.
const claimStep = (table, id, column, from, to) =>
  ({ op: "update", table, id, set: { [column]: to }, expect: { [column]: from } });

// The plain-words reason an action was refused or failed. A refusal from the
// database can only mean the figures moved since this screen loaded (the
// checks above already passed on this device's copy), so it says so.
// The limits that keep one account from filling the shared database or the
// price job's budget (94, 95), in plain words, or null for anything else.
function limitRefusal(error) {
  if (!error) return null;
  const said = `${error.message || ""} ${error.details || ""}`;
  switch (error.message) {
    case "symbol_limit":
      return "You can follow up to 50 companies outside the starter list, counting holdings and tracked companies together. Remove one first. Nothing was saved.";
    case "row_limit":
      return "This account holds as many of these as the app allows, so nothing was saved. Use Feedback if you need more room.";
    case "history_limit":
      return "This account has made more changes than the app can keep earlier versions of, so nothing was changed. Use Feedback if you need more room.";
  }
  if (error.code === "23514" && /_length\b/.test(said)) return "Some of that text is longer than the app keeps, so nothing was saved. Shorten it and try again.";
  if (error.code === "23514" && /_symbol_shape\b/.test(said)) return "A ticker can only use letters, numbers, dots and dashes, up to 15 characters. Nothing was saved.";
  if (error.code === "23514" && /trips_dates_in_range\b/.test(said)) return "A trip's dates have to fall between 2000 and 2100. Check the year. Nothing was saved.";
  return null;
}
// What a refused write says on screen: the limit in words when it is one,
// otherwise the database's own message.
function dbMessage(error) {
  return limitRefusal(error) || error.message;
}

function moneyRefusal(error) {
  if (!error) return null;
  // No status at all means no answer came back, so whether it was saved is
  // NOT known. "Nothing was saved" could be untrue, and someone who believed
  // it would enter the same purchase twice.
  if (!error.code) return "The connection dropped, so it is not certain this was saved. Check Recent History before trying again.";
  const limit = limitRefusal(error);
  if (limit) return limit;
  let detail = {};
  try { detail = JSON.parse(error.details || "{}"); } catch { detail = {}; }
  const asset = detail.id ? assets.find((a) => a.id === detail.id) : null;
  const debt = detail.id ? debts.find((d) => d.id === detail.id) : null;
  switch (error.message) {
    case "money_floor":
      return `${asset?.name || "That account"} has ${fmt(detail.value)} now, which is not enough for this. It changed since this screen loaded, so nothing was saved.`;
    case "money_ceiling":
      return `${debt?.name || "That card"} owes ${fmt(detail.balance)} now, and this would take it past its ${creditLimitNoun(debt?.type)}. Nothing was saved.`;
    case "money_below_zero":
      return `${debt?.name || "That debt"} only owes ${fmt(detail.balance)} now, so this is more than is owed. Nothing was saved.`;
    case "money_stale":
      return "This changed on another device since this screen loaded, so nothing was saved. Close it and try again.";
    case "money_not_found":
      return "Something this needs is no longer there, so nothing was saved.";
    case "money_refund_too_large":
      return "That is more than is left of the purchase to come back, so nothing was saved.";
    case "money_refund_of_refund":
      return "That row is already money back on something else, so it cannot be refunded. Nothing was saved.";
    case "money_not_yours":
      // Only reachable by a request the app never makes (92): a row may only
      // point at the same person's accounts, assets, debts and purchases.
      return "That refers to something that is not in your records, so nothing was saved.";
  }
  // The rules the database holds itself (89). The checks above run first on
  // this device's copy and say why in the user's terms, so reaching one of
  // these means a figure moved elsewhere or a path missed a check; either
  // way the database said no, and nothing was kept.
  const said = `${error.message || ""} ${error.details || ""}`;
  if (error.code === "23514") {
    if (said.includes("assets_value_floor")) return "This would take an account below what it can hold (below $0, or past its overdraft), so nothing was saved.";
    if (said.includes("liabilities_balance_check")) return "This would take what is owed below $0, so nothing was saved.";
    if (said.includes("expenses_amount_check")) return "An amount has to be more than $0, and money back is recorded from the purchase it came back on. Nothing was saved.";
    return "Nothing was saved, because it would break one of the rules that keep the books adding up.";
  }
  if (error.code === "23503" && said.includes("refund_of")) return REFUNDED_PURCHASE_MESSAGE;
  if (error.code === "23503" && said.includes("trip_id")) return "That trip is no longer there, so nothing was saved. Pick another one, or No trip.";
  if (error.code === "23505" && said.includes("trips_user_name_unique")) return "You already have a trip with that name, so nothing was saved.";
  return `Nothing was saved. ${error.message}`;
}

// Taking expenses back puts their money back, except money back itself: a
// refund is negative, so deleting one takes that money out again, and the
// account has to still hold it. On a card it runs the other way: taking a
// charge back lowers what is owed, which cannot go below zero. Checked on this
// device's copy first so the refusal can say which account and why; the
// steps' floor and the database (90) are what make it hold.
function takeBackError(rows) {
  const counted = rows.filter((r) => !isImported(r) && r.account_id);
  if (!counted.length) return null;
  // Taking a charge back puts the money back on an account (asset sign +1)
  // and takes it off what a card owes (debt sign -1).
  const err = assetDeltaError(counted.map((r) => ({ accountId: r.account_id, paymentType: r.payment_type, amount: Number(r.amount), sign: +1 })))
    || owedFloorError(counted.map((r) => ({ accountId: r.account_id, amount: Number(r.amount), sign: -1 })));
  return err ? `Can't take this back. ${err}` : null;
}

// Why these expenses cannot be removed right now, or null. Asked BEFORE the
// confirmation, so nobody is asked "are you sure?" about something that is
// then refused; the removal paths ask again as a backstop.
function expenseRemovalRefusal(rows) {
  if (refundedPurchasesIn(rows).size) return REFUNDED_PURCHASE_MESSAGE;
  return takeBackError(rows);
}

const REFUNDED_PURCHASE_MESSAGE =
  "Money back is recorded against this purchase. Delete that first, or select both and delete them together. Nothing was deleted.";

// The purchases among `rows` that have money back recorded against them which
// is NOT also being deleted. Deleting one of those on its own would put its
// whole amount back while the refund stayed counted, so the database refuses
// it (89); this says so before trying. The database is still what makes it
// hold: a refund outside the loaded months is not in allExpenses.
function refundedPurchasesIn(rows) {
  const deleting = new Set(rows.map((r) => r.id));
  const kept = allExpenses.filter((e) => e.refund_of && deleting.has(e.refund_of) && !deleting.has(e.id));
  return new Set(kept.map((e) => e.refund_of));
}

// Runs one money action. Returns { data, error, message }: message is the
// plain-words reason to show when it did not happen. On success the cached
// balances take the figures the database actually wrote, so the next action
// on this device starts from the truth. After a refusal they are reloaded,
// because a refusal means this device's copy was out of date.
async function moneyTx(steps, { reloadActivity = true } = {}) {
  const real = steps.flat().filter(Boolean);
  if (!real.length) return { data: [], error: null, message: null };
  const { data, error } = await sb.rpc("apply_money", { steps: real });
  if (error) {
    if (error.code) await Promise.all([loadAssets(), loadDebts()]);
    return { data: null, error, message: moneyRefusal(error) };
  }
  real.forEach((step, i) => {
    const r = Array.isArray(data) ? data[i] : null;
    if (!r || r.after == null) return;
    if (step.op === "asset" || step.op === "asset_set") {
      const a = assets.find((x) => x.id === step.id);
      if (a) a.value = Number(r.after);
    } else if (step.op === "liability" || step.op === "liability_set") {
      const d = debts.find((x) => x.id === step.id);
      if (d) d.balance = Number(r.after);
    }
  });
  letGoOfBankRows(real);
  if (reloadActivity && real.some((st) => st.table === "account_activity")) await loadAccountActivity();
  return { data, error: null, message: null };
}
// Deleting a record hands the bank's row behind it back to the list (the link is
// "on delete set null", 98). This device's copy has to do the same, or the row
// stays out of the list until the next reload.
let bankRowsLetGo = false;
function letGoOfBankRows(steps) {
  for (const s of steps) {
    const link = s.op !== "delete" ? null : s.table === "expenses" ? "expense_id" : s.table === "account_activity" ? "activity_id" : null;
    if (!link) continue;
    const ids = new Set(s.ids || [s.id]);
    for (const r of bankRows) if (r[link] && ids.has(r[link])) { r[link] = null; bankRowsLetGo = true; }
  }
}

// Each debt the deltas touch, with how much MORE is owed on it once they are
// all netted (negative means less). Shared by the floor and the limit
// below, so both judge the same end state.
function netByLiability(deltas) {
  const byDebt = new Map();
  for (const { accountId, amount, sign } of deltas) {
    const debt = debtOfAccount(accountId);
    if (!debt) continue;
    const entry = byDebt.get(debt.id) || { debt, net: 0 };
    entry.net += sign * Number(amount);
    byDebt.set(debt.id, entry);
  }
  return [...byDebt.values()];
}

// The floor on what is owed, the mirror of the limit: nothing can take a debt
// below zero, because a card owing YOU money (a credit balance) is something
// this app has no way to record. Taking a charge back after the card was paid
// down is how this is reached: charge $100, pay the card off, then delete the
// charge as a mistake. The database refuses it regardless (90); this says why
// and what to do about it.
function owedFloorError(deltas) {
  for (const { debt, net } of netByLiability(deltas)) {
    const after = cents(Number(debt.balance) + net);
    if (net < 0 && after < 0) {
      return `${debt.name} only owes ${fmt(debt.balance)} now, and taking off ${fmt(-net)} would leave it owing less than nothing, which this app can't record. If a payment covered this, undo that payment first.`;
    }
  }
  return null;
}

// The credit-limit ceiling, mirroring assetDeltaError's "can't go below $0"
// floor on the asset side. Until this existed, credit_limit was purely
// decorative - it drew a utilization line on the Liabilities card and was
// never checked, so a card with a $1,000 limit would happily accept a
// $50,000 charge.
//
// Sign convention follows debtMove(), NOT assetDeltaError: +1 is
// MORE owed. An expense on a credit account is +1 here and -1 there, so
// don't copy a caller's asset sign across.
//
// Nets multiple deltas per liability first, so an edit that moves a charge
// between two cards (or just changes its amount on one) is judged on the
// real end state rather than on an intermediate one.
function creditLimitError(deltas) {
  for (const { debt, net } of netByLiability(deltas)) {
    // Only types that genuinely have a ceiling a cardholder can hit. See
    // CREDIT_LIMIT_LIABILITY_TYPES for which, and why charge cards and BNPL
    // are in that set rather than exempt from it.
    if (!CREDIT_LIMIT_LIABILITY_TYPES.has(debt.type)) continue;
    const limit = Number(debt.credit_limit);
    // No limit recorded means no limit is KNOWN, not that it's zero.
    if (!Number.isFinite(limit) || limit <= 0) continue;
    // Only a charge can be refused. A reversal, a payment or a correction
    // that happens to leave the balance over an already-exceeded limit must
    // still go through, or a real over-limit balance could never be fixed.
    if (net <= 0) continue;
    const newBalance = Math.round((Number(debt.balance) + net) * 100) / 100;
    if (newBalance > limit) {
      const available = Math.max(0, Math.round((limit - Number(debt.balance)) * 100) / 100);
      return `${debt.name} only has ${fmt(available)} left of its ${fmt(limit)} ${creditLimitNoun(debt.type)}. Pay the balance down before charging more.`;
    }
  }
  return null;
}

// Everything that must refuse a genuinely NEW charge, in one place: the
// credit-limit ceiling above, plus rules where real life does not permit the
// borrowing at all. Called by the four spending paths (quick add, expense
// edit, subscription auto-log, mark as paid).
//
// The deliberate exemptions are unchanged and must stay: correcting an owed
// balance by hand, a logged interest charge and CSV import all bypass this,
// because a real balance genuinely does move past a limit through an
// over-limit fee, interest, or the lender cutting the line - and a balance
// that reality produced has to remain recordable. This refuses new SPENDING,
// never the recording of something that already happened.
function chargeRefusalReason(deltas) {
  const drawn = helocDrawPeriodError(deltas);
  return drawn || creditLimitError(deltas);
}

// A HELOC stops being borrowable the day its draw period ends - the balance
// then only amortises down. The app offered no ceiling on this at all, so a
// line whose draw window closed years ago still accepted new charges up to
// its limit, which no lender permits.
function helocDrawPeriodError(deltas) {
  const todayStr = localDateISO();
  for (const { accountId, amount, sign } of deltas) {
    if (!accountId || sign * Number(amount) <= 0) continue;
    const account = accounts.find((a) => a.id === accountId);
    if (!account || !account.linked_liability_id) continue;
    const debt = debts.find((d) => d.id === account.linked_liability_id);
    // No draw_period_end recorded means the phase is unknown, not ended -
    // same omit-rather-than-assert rule the rest of this app holds.
    if (!debt || debt.type !== "heloc" || !debt.draw_period_end) continue;
    if (debt.draw_period_end < todayStr) {
      return `${debt.name}'s draw period ended ${debt.draw_period_end}, so it can't be borrowed against any more, only paid down. Interest and a correction to what's owed still go through.`;
    }
  }
  return null;
}


// ---- ACCOUNT ACTIVITY (non-expense money movements) ---------------------
// Expenses already show up in Recent History since they're rows in
// `expenses`. Everything else that moves money around - a manual asset
// balance adjustment, paying down a liability - has no row anywhere, so it
// never appeared there. This is a separate, append-only log just for that,
// merged with `expenses` client-side for display (see recentTransactions
// below); the Reports "Monthly Expense Log" deliberately reads `expenses`
// only and must stay that way. `amount` is a SIGNED delta for asset_adjust
// (positive = balance went up, negative = went down) so undoActivity()
// below can reverse it correctly regardless of whether it was an add, a
// subtract, or a direct "set" - a set's sign used to get discarded
// (always stored positive), which made a "Set balance to $X" row
// impossible to undo correctly. liability_payment's amount is always
// positive - a payment only ever moves money one direction (out of the
// asset, off the liability), so there's no sign to lose there.
const ACTIVITY_LABEL = {
  asset_adjust: "Balance update",
  liability_payment: "Debt payment",
  owed_adjust: "Owed correction",
  account_created: "Account opened",
  contribution: "Contribution",
  transfer: "Transfer",
  income: "Income received",
};
// The one activity kind that moves no money and so has nothing to reverse -
// "undoing" it would mean deleting the account, which is what the Accounts
// card's own delete button is for. renderExpenseList checks this to decide
// whether a row gets an undo affordance at all.
const NON_UNDOABLE_ACTIVITY_KINDS = new Set(["account_created"]);

async function loadAccountActivity() {
  // Same window as loadExpenses, deliberately - see HISTORY_CACHE_MONTHS.
  const since = lastMonths(HISTORY_CACHE_MONTHS)[0] + "-01";
  try {
    accountActivity = await fetchAllPages(() => sb.from("account_activity").select("*")
      .gte("occurred_at", since)
      .order("occurred_at", { ascending: false }).order("created_at", { ascending: false })
      .order("id", { ascending: false }), TOO_MANY_HISTORY_ROWS);
    noteLoad("activity", null);
  } catch (error) {
    noteLoad("activity", error);
  }
}

// ---- ADJUST AN ACCOUNT'S LINKED ASSET -----------------------------------
// Tapping any account circle with a linked asset opens this - every type
// (Checking, Cash) gets both a direct "set the full balance" field (look
// up and type the real number) and +/- adjustment (when you know the
// change, not the total). Balances can never go negative here - blocked
// with an error rather than floored, so the user knows the edit didn't
// go through.
let adjustingAssetId = null;
let adjustingAccountId = null; // tracked alongside the asset so its history row can name the account

function findLinkedAsset(accountId) {
  const acct = accounts.find((a) => a.id === accountId);
  if (!acct || !acct.linked_asset_id) return null;
  return assets.find((a) => a.id === acct.linked_asset_id) || null;
}

// Closes the panel once a change has actually gone through - a confirmed
// balance change is done, not something to keep tweaking in place, and
// closing it is itself the confirmation to the user that it took effect
// (on top of the toast) rather than leaving the form sitting open as if
// nothing happened.
function closeAssetAdjust() {
  $("assetAdjustForm").classList.add("hidden");
  adjustingAssetId = null;
  adjustingAccountId = null;
}

function openAssetAdjust(accountId) {
  const asset = findLinkedAsset(accountId);
  if (!asset) return;
  const panel = $("assetAdjustForm");
  // Tapping the same account again while its panel is already open closes it.
  if (adjustingAssetId === asset.id && !panel.classList.contains("hidden")) {
    panel.classList.add("hidden");
    adjustingAssetId = null;
    adjustingAccountId = null;
    return;
  }
  closeAcctForm(); closeTransferForm(); // never leave the add-account/transfer panels stacked behind this
  adjustingAssetId = asset.id;
  adjustingAccountId = accountId;
  $("adjustAssetLabel").textContent = asset.name;
  $("adjustCurrentValue").textContent = fmt(asset.value);
  $("adjustAmount").value = "";
  $("adjustNewBalance").value = String(asset.value);
  // CD-only - see 23_asset_maturity_date.sql.
  const showMaturity = asset.type === "cd";
  $("adjustMaturitySection").classList.toggle("hidden", !showMaturity);
  if (showMaturity) $("adjustMaturityDate").value = asset.maturity_date ?? "";
  // Deposit types only - see 62_asset_overdraft_limit.sql. Hidden entirely
  // rather than shown disabled: an overdraft on a CD or a prepaid card is not
  // a thing, so offering the field would suggest it were.
  const showOverdraft = OVERDRAFT_ELIGIBLE_ASSET_TYPES.has(asset.type);
  $("adjustOverdraftSection").classList.toggle("hidden", !showOverdraft);
  if (showOverdraft) $("adjustOverdraftLimit").value = asset.overdraft_limit ?? "";
  // Same per-type gating and the same hidden-not-disabled reasoning: a
  // brokerage does not pay a stated rate, so offering the field would imply
  // it did.
  const showInterest = INTEREST_BEARING_ASSET_TYPES.has(asset.type);
  $("adjustInterestSection").classList.toggle("hidden", !showInterest);
  if (showInterest) {
    $("adjustInterestRate").value = asset.interest_rate ?? "";
    renderInterestNote(asset);
  }
  panel.classList.remove("hidden");
}

$("adjustOverdraftSaveBtn").onclick = async () => {
  const asset = assets.find((a) => a.id === adjustingAssetId);
  if (!asset) return;
  const raw = $("adjustOverdraftLimit").value.trim();
  // Blank clears it back to "no overdraft", which is the honest way to say
  // this account does not have one. Zero is refused for the same reason a
  // zero credit limit is: it stores a number that does nothing at all.
  let limit = null;
  if (raw !== "") {
    limit = parseFloat(raw);
    if (!Number.isFinite(limit) || limit < 0) {
      flagField("adjustOverdraftLimit", "Enter an amount of 0 or more, or leave it blank.");
      return toast("Overdraft allowance can't be negative", "error");
    }
    if (limit === 0) {
      flagField("adjustOverdraftLimit", "An allowance of 0 is the same as having none. Leave it blank instead.");
      return toast("Leave it blank rather than entering 0", "error");
    }
  }
  // Lowering an allowance below what is already overdrawn would leave the
  // account past a limit it can no longer reach - a real bank does cut an
  // overdraft, but the balance it already advanced does not vanish, so this
  // refuses rather than silently leaving an unreachable state.
  if (limit !== null && Number(asset.value) < -limit) {
    flagField("adjustOverdraftLimit", `${asset.name} is already overdrawn by ${fmt(-Number(asset.value))}. Pay some back before lowering the allowance.`);
    return toast(`Already overdrawn by more than ${fmt(limit)}`, "error");
  }
  if (limit === null && Number(asset.value) < 0) {
    flagField("adjustOverdraftLimit", `${asset.name} is overdrawn by ${fmt(-Number(asset.value))}. Bring it back to $0 before removing the overdraft.`);
    return toast("Can't remove the overdraft while the account is overdrawn", "error");
  }
  const { error } = await sb.from("assets").update({ overdraft_limit: limit }).eq("id", asset.id);
  if (error) { flagField("adjustOverdraftLimit", dbMessage(error)); return toast(dbMessage(error), "error"); }
  await loadAssets();
  toast(limit === null ? "Overdraft removed" : `Overdraft allowance set to ${fmt(limit)}`);
}

$("adjustInterestSaveBtn").onclick = async () => {
  const asset = assets.find((a) => a.id === adjustingAssetId);
  if (!asset) return;
  const raw = $("adjustInterestRate").value.trim();
  // Blank clears the rate back to "this account pays none", which is the
  // honest way to say so. Zero is refused for the same reason a zero credit
  // limit and a zero overdraft are: it stores a number that does nothing.
  let rate = null;
  if (raw !== "") {
    rate = parseFloat(raw);
    // min/max on a number input is a browser hint, not enforced on a typed or
    // pasted value, so the real bounds are checked here.
    if (!Number.isFinite(rate) || rate < 0) {
      flagField("adjustInterestRate", "Enter a rate of 0 or more, or leave it blank.");
      return toast("An interest rate can't be negative", "error");
    }
    if (rate > 100) {
      flagField("adjustInterestRate", "That is above 100% a year. Check the figure on your statement.");
      return toast("That rate looks too high", "error");
    }
    // Rounded to what the column can actually hold BEFORE judging it, because
    // assets.interest_rate is numeric(5,2). Anything under 0.005 is stored as
    // 0.00 by the database, which interestEligible() then rejects forever - so
    // a rate like 0.001 was accepted, seeded a marker, showed a saved rate and
    // silently never paid a cent. Refused for the same reason a zero credit
    // limit and a zero overdraft are: it stores a number that does nothing.
    rate = roundRate(rate);
    if (rate === 0) {
      flagField("adjustInterestRate", "That rounds to 0% a year, which is the same as having none. Enter at least 0.01, or leave it blank.");
      return toast("Leave it blank rather than entering 0", "error");
    }
  }
  // Seeded to TODAY the first time a rate is set, never left null for a
  // catch-up to find. This app holds no record of what the balance was in past
  // months, so back-paying would invent interest on balances it never knew.
  // Clearing the rate clears the marker with it, so re-adding one later starts
  // fresh rather than paying for the gap it was switched off for.
  const patch = rate === null
    ? { interest_rate: null, interest_last_paid: null }
    : { interest_rate: rate, interest_last_paid: asset.interest_last_paid || localDateISO() };
  const { error } = await sb.from("assets").update(patch).eq("id", asset.id);
  if (error) { flagField("adjustInterestRate", dbMessage(error)); return toast(dbMessage(error), "error"); }
  await loadAssets();
  const updated = assets.find((a) => a.id === adjustingAssetId);
  if (updated) renderInterestNote(updated);
  toast(rate === null ? "Interest rate removed" : `Interest set to ${rate}% a year`);
};

// One definition, read when the panel opens and again after a save, so the
// "about $X a month" line can never describe a rate other than the stored one.
// States the consequence in this account's own numbers rather than in the
// abstract, the same way the credit-limit field says that filling it in starts
// refusing charges.
function renderInterestNote(asset) {
  const note = $("adjustInterestNote");
  const estimate = nextInterestEstimate(asset);
  note.classList.toggle("hidden", !estimate);
  if (!estimate) return;
  note.textContent = `At ${asset.interest_rate}% on ${fmt(asset.value)}, that is about ${fmt(estimate)} a month.`
    + (asset.interest_last_paid ? ` Last added ${asset.interest_last_paid}.` : "");
}

$("adjustAddBtn").onclick = async () => {
  const amount = parseFloat($("adjustAmount").value);
  if (!amount || amount <= 0) { flagField("adjustAmount"); return toast("Enter a valid amount"); }
  const asset = assets.find((a) => a.id === adjustingAssetId);
  if (!asset) return;
  const { message } = await moneyTx([
    assetMove(asset, amount),
    activityStep("asset_adjust", `Added ${fmt(amount)} to ${asset.name}`, amount, undefined, adjustingAccountId),
  ]);
  if (message) { flagField("adjustAmount"); return toast(message, "error"); }
  $("adjustAmount").value = "";
  await loadAssets(); renderRecentTransactions(); closeAssetAdjust(); toast("Added");
};

$("adjustSubtractBtn").onclick = async () => {
  const amount = parseFloat($("adjustAmount").value);
  if (!amount || amount <= 0) { flagField("adjustAmount"); return toast("Enter a valid amount"); }
  const asset = assets.find((a) => a.id === adjustingAssetId);
  if (!asset) return;
  const subAllowance = overdraftAllowance(asset);
  if (amount > Number(asset.value) + subAllowance) {
    flagField("adjustAmount");
    return toast(subAllowance > 0
      ? `${asset.name} only has ${fmt(Number(asset.value) + subAllowance)} available, including its ${fmt(subAllowance)} overdraft.`
      : "Balance can't go negative, not enough in " + asset.name);
  }
  const { message } = await moneyTx([
    assetMove(asset, -amount, { floor: -subAllowance }),
    activityStep("asset_adjust", `Subtracted ${fmt(amount)} from ${asset.name}`, -amount, undefined, adjustingAccountId),
  ]);
  if (message) { flagField("adjustAmount"); return toast(message, "error"); }
  $("adjustAmount").value = "";
  await loadAssets(); renderRecentTransactions(); closeAssetAdjust(); toast("Subtracted");
};

// Setting a balance to a figure read off a statement, in ONE place. The
// account panel's Set button and the monthly check-in sheet both come through
// here, so the floor, the rounding and the history row cannot differ between
// them. Share the function, not the formula.
//
// Why a balance may be refused, or null. The asset is resolved BEFORE the
// floor is known, because the floor is that account's own overdraft allowance
// rather than a flat zero (overdraftAllowance() is 0 for every type that
// cannot go negative, so a house or a CD floors at $0 through the same line).
function assetBalanceRefusal(asset, newValue) {
  if (!Number.isFinite(newValue)) return "Enter a valid balance";
  const allowance = overdraftAllowance(asset);
  if (newValue < -allowance) {
    return allowance > 0
      ? `${asset.name} can only go down to ${fmt(-allowance)} with its ${fmt(allowance)} overdraft.`
      : `${asset.name} can't go below $0`;
  }
  return null;
}

// Writes the new balance. Returns { error } or { changed }.
//
// Every change leaves an asset_adjust row carrying the SIGNED difference,
// which is what makes the correction show in Recent History and be undoable
// there. An account's row is tied to the account; something with no account
// (a house, a car) is tied to the asset itself through asset_id, the column
// contributions already use, and undoActivity() resolves it either way. That
// second half is what makes "every balance changes only through a real,
// dated, undoable entry" true for the things with no account as well.
//
// A figure equal to the one already held writes nothing at all. A zero-amount
// history row is noise, and "I checked and it was right" is what
// profiles.balances_checked_at records.
async function setAssetBalance(asset, newValue, accountId) {
  const rounded = Math.round(newValue * 100) / 100;
  if (!cents(rounded - Number(asset.value))) return { changed: false };
  const acctId = accountId ?? accounts.find((a) => a.linked_asset_id === asset.id)?.id ?? null;
  // The figure is set and its history row written in ONE transaction, and the
  // row's amount is the change the DATABASE made (amount_from), not the one
  // this device worked out. Measured from a stale copy it was wrong whenever
  // another device had moved the balance first, and undoing it would then
  // take the balance somewhere it never was. moneyTx() also brings the cached
  // row into step, which is what lets the check-in sheet stop half way and
  // retry without logging a correction twice.
  const { data, message } = await moneyTx([
    { op: "asset_set", id: asset.id, value: rounded, ref: "set" },
    { op: "insert", table: "account_activity", amount_from: "set", skip_if_zero: true,
      row: { kind: "asset_adjust", description: `Set ${asset.name} ${acctId ? "balance" : "value"} to ${fmt(rounded)}`,
        occurred_at: localDateISO(), account_id: acctId, asset_id: acctId ? null : asset.id } },
  ]);
  if (message) return { error: message };
  return { changed: Number(data?.[0]?.before) !== Number(data?.[0]?.after) };
}

$("adjustSetBtn").onclick = async () => {
  const newValue = parseFloat($("adjustNewBalance").value);
  const asset = assets.find((a) => a.id === adjustingAssetId);
  if (!asset) return;
  const refusal = assetBalanceRefusal(asset, newValue);
  if (refusal) { flagField("adjustNewBalance"); return toast(refusal, "error"); }
  const result = await setAssetBalance(asset, newValue, adjustingAccountId);
  if (result.error) { flagField("adjustNewBalance"); return toast(result.error, "error"); }
  if (!result.changed) { sameBalanceTyped(adjustingAccountId); closeAssetAdjust(); return toast("That is already the balance"); }
  await loadAssets(); renderRecentTransactions(); closeAssetAdjust(); toast("Balance updated");
};

// A date the user sees and acts on manually, not something that auto-
// converts or auto-reminds beyond the notice in loadAssets() below -
// consistent with this app's general preference for explicit user action
// over automatic mutation of financial data (see CD in the project notes).
$("adjustMaturitySaveBtn").onclick = async () => {
  if (!adjustingAssetId) return;
  const maturity_date = $("adjustMaturityDate").value || null;
  const { error } = await sb.from("assets").update({ maturity_date }).eq("id", adjustingAssetId);
  if (error) { flagField("adjustMaturityDate"); return toast(dbMessage(error)); }
  await loadAssets();
  toast("Date saved");
};

// ---- LIABILITIES (tracked debts) ---------------------------------------
// The specific loan types (auto, student, personal, home equity) are almost
// always tracked standalone - you don't "spend against" a mortgage the way
// you do a credit card - so they're appended here from ACCOUNT_TYPES' Loans
// category. Credit-category types (credit card, HELOC, BNPL, ...) stay
// Accounts-card-only, matching how 'credit' already worked before this.
function populateDebtTypeSelect() {
  const sel = $("debtType");
  if (sel.dataset.populated) return;
  sel.dataset.populated = "1";
  const opts = Object.entries(ACCOUNT_TYPES)
    .filter(([, cfg]) => cfg.category === "Loans" && cfg.linkType !== "mortgage")
    .map(([, cfg]) => `<option value="${cfg.linkType}">${cfg.label}</option>`)
    .join("");
  sel.insertAdjacentHTML("beforeend", opts);
}
// A rate or a minimum payment below zero is not a real thing, and the
// database refuses one (89), so both debt forms say so first. Null means not
// stated and is fine.
function debtFiguresError(rate, minimum, rateId, minimumId) {
  if (rate !== null && (!Number.isFinite(rate) || rate < 0 || rate > 999.99)) {
    flagField(rateId, "Enter a yearly rate from 0 to 999.99 percent.");
    return "The interest rate must be between 0 and 999.99 percent";
  }
  if (minimum !== null && (!Number.isFinite(minimum) || minimum < 0)) {
    flagField(minimumId, "The minimum payment can't be below $0.");
    return "The minimum payment can't be below $0";
  }
  return null;
}
$("addDebtBtn").onclick = () => { $("debtForm").classList.toggle("hidden"); populateDebtTypeSelect(); };
$("saveDebtBtn").onclick = async () => {
  const name = $("debtName").value.trim();
  const type = $("debtType").value;
  const balance = parseFloat($("debtBalance").value);
  if (!name) { flagField("debtName"); return toast("Give it a name first"); }
  if (!Number.isFinite(balance)) { flagField("debtBalance"); return toast("Enter a balance"); }
  if (balance < 0) { flagField("debtBalance", "What you owe can't be below $0."); return toast("What you owe can't be below $0", "error"); }
  const row = {
    name, type, balance,
    interest_rate: $("debtRate").value ? parseFloat($("debtRate").value) : null,
    minimum_payment: $("debtMinPay").value ? parseFloat($("debtMinPay").value) : null,
    due_date: $("debtDue").value || null,
  };
  const debtFigureErr = debtFiguresError(row.interest_rate, row.minimum_payment, "debtRate", "debtMinPay");
  if (debtFigureErr) return toast(debtFigureErr, "error");
  const { error } = await sb.from("liabilities").insert(row);
  if (error) { flagField("debtName"); return toast(dbMessage(error)); }
  $("debtName").value = ""; $("debtBalance").value = ""; $("debtRate").value = "";
  $("debtMinPay").value = ""; $("debtDue").value = ""; $("debtForm").classList.add("hidden");
  await loadDebts(); toast("Added");
};

// Derived from ACCOUNT_TYPES (every liability-kind entry's linkType ->
// label) plus the two standalone-only values ('loan', a generic bucket
// predating the more specific loan types; 'other') that have no
// account-type counterpart at all.
const DEBT_TYPE_LABEL = { loan: "Loan", other: "Other" };
for (const cfg of Object.values(ACCOUNT_TYPES)) {
  if (cfg.kind === "liability") DEBT_TYPE_LABEL[cfg.linkType] = cfg.label;
}
DEBT_TYPE_LABEL.credit_card = "Credit"; // shorter than ACCOUNT_TYPES' "Credit Card" - fits the existing card layout better

// Liability types with a real grace period - the ones where paying the
// statement balance in full by the due date means no interest at all, which
// is what creditCycle.js's math assumes. A HELOC, personal line of credit or
// overdraft line is deliberately excluded: those accrue interest from the day
// they are drawn, with no grace period to lose, so showing a "pay in full to
// avoid interest" status against them would state something untrue. BNPL is
// excluded for the same reason from the other direction - a typical pay-in-4
// plan has its own fixed instalment schedule rather than a revolving cycle.
// Per-type, not per-category, same rule as BANK_VALIDATED_TYPES.
const GRACE_PERIOD_LIABILITY_TYPES = new Set([
  "credit_card", "charge_card", "secured_credit_card", "store_card", "medical_credit_card",
]);

// Liability types where an optional real-world spending ceiling can be
// entered and enforced, powering both credit utilization (balance / limit)
// below and the charge-refusal check in chargeRefusalReason(). NOT the same
// set as GRACE_PERIOD_LIABILITY_TYPES above, and deliberately so in both
// directions: a HELOC/personal line of credit/overdraft line has a real
// limit but no grace period, while a charge card and BNPL have a grace
// period AND (since 2026-08-31) a real optional ceiling of their own -
// see this set's own header comment below for why charge_card/bnpl were
// added here rather than excluded. Per-type, not per-category, same rule
// as BANK_VALIDATED_TYPES/GRACE_PERIOD_LIABILITY_TYPES above.
const CREDIT_LIMIT_LIABILITY_TYPES = new Set([
  "credit_card", "secured_credit_card", "store_card", "medical_credit_card",
  "personal_line_of_credit", "heloc", "overdraft_line",
  // charge_card and bnpl were excluded until 2026-08-31, on the reasoning
  // that a charge card has "no preset spending limit" and a BNPL pay-in-4 is
  // one fixed installment rather than a revolving line. Both readings were
  // about the PRODUCT and missed what actually happens to a cardholder: an
  // Amex charge card declines against a real (published, "approved spending
  // power") ceiling, and Klarna/Affirm approve a specific amount you cannot
  // exceed. Leaving them unenforced let the app permit what real life
  // refuses. Both stay OPTIONAL - blank means unknown and nothing is
  // enforced - so the default behaviour for anyone who has not entered a
  // figure is exactly as before.
  "charge_card", "bnpl",
]);

// The ceiling means a different real-world thing per product, and neither the
// form nor the utilization line should call an Amex charge card's spending
// power a "credit limit". One noun, used by both, so the field a user fills
// in and the sentence reporting it back can never drift apart.
const CREDIT_LIMIT_NOUN = {
  charge_card: "approved spending power",
  bnpl: "approved amount",
  heloc: "credit line",
  personal_line_of_credit: "credit line",
  overdraft_line: "overdraft limit",
};
const creditLimitNoun = (type) => CREDIT_LIMIT_NOUN[type] || "credit limit";

// The phase is always derived from today vs draw_period_end, never stored
// as its own enum - see 28_heloc_draw_period.sql. null (not a HELOC, or a
// HELOC with no draw_period_end set yet) means "don't show anything."
function helocPhaseInfo(d, today = new Date()) {
  if (d.type !== "heloc" || !d.draw_period_end) return null;
  const todayStr = localDateISO(today);
  return d.draw_period_end < todayStr
    ? { phase: "repayment", label: `Repayment period (draw ended ${d.draw_period_end})` }
    : { phase: "draw", label: `You can still borrow more until ${d.draw_period_end}, and payments only cover interest until then` };
}

async function loadDebts() {
  const { data, error } = await sb.from("liabilities").select("*").order("created_at");
  if (!noteLoad("debts", error)) {
    if (loadFailedOutright("debts")) renderLoadError("debtsList", error, retryFullLoad);
    return;
  }
  debts = data || [];
  // A liability that a credit account points at (linked_liability_id) is
  // the same row shown on that account's icon - deleting it here would
  // orphan the account (linked_liability_id -> null on delete, per schema),
  // recreating the exact "click does nothing" bug fixed for debit/checking.
  // So it gets no delete affordance; removing it means deleting the account.
  // Split into the Liabilities card's two sections: a credit account's own
  // liability (Pay only) vs. a standalone Loan/Mortgage/Other with no
  // linked account (Pay, +, and delete - the only kind added manually now).
  const linkedDebtIds = new Set(accounts.map((a) => a.linked_liability_id).filter(Boolean));
  // Only shown once both interest_rate and minimum_payment are set - both
  // have always been stored but never used in any calculation until this.
  // Skipped during an active HELOC draw period (see helocPhaseInfo) -
  // projecting a payoff date is misleading there, since a real HELOC
  // doesn't amortize principal during draw regardless of what a minimum
  // payment field says.
  const payoffLine = (d) => {
    if (d.interest_rate == null || d.minimum_payment == null) return "";
    const p = payoffProjection(d.balance, d.interest_rate, d.minimum_payment);
    if (!p) return "";
    if (p.neverPaysOff) return `<div class="meta" style="color:var(--err)">The smallest allowed payment does not cover the interest, so this would keep growing</div>`;
    if (p.months <= 0) return "";
    return `<div class="meta">Payoff in ${p.months}mo (${p.payoffDate}) · ${fmt(p.totalInterest)} interest</div>`;
  };
  // Plain balance/limit math, no judgment attached - shown once both are
  // set (CREDIT_LIMIT_LIABILITY_TYPES), same "stored but unused until now"
  // shape as interest_rate/minimum_payment above. Deliberately no color
  // threshold or "aim for under 30%" framing: that's a real, commonly-cited
  // credit-scoring guideline, but stating it here would edge from "show the
  // math" into advice, the same line the Investments tab's allocation
  // calculator already refuses to cross for what to buy.
  const utilizationLine = (d) => {
    if (!CREDIT_LIMIT_LIABILITY_TYPES.has(d.type) || d.credit_limit == null || !d.credit_limit) return "";
    const pct = Math.round((Number(d.balance) / Number(d.credit_limit)) * 100);
    return `<div class="meta">${fmt(d.balance)} of ${fmt(d.credit_limit)} ${esc(creditLimitNoun(d.type))} used (${pct}%)</div>`;
  };
  // The plain-language version of creditCycle.js's three end-of-cycle
  // outcomes. Deliberately explicit that paying the minimum does not stop
  // interest - that misunderstanding is the whole reason this exists, so the
  // wording says so outright rather than just showing a number.
  const cycleLine = (d) => {
    if (!GRACE_PERIOD_LIABILITY_TYPES.has(d.type)) return "";
    const s = cycleStatus(d, accountActivity);
    if (s.state === "no_cycle") return "";
    if (s.state === "no_statement") {
      return `<div class="meta">Statement due ${s.dueDate}, interest is worked out from your logged charges and payments, or add the statement balance in Edit details for an exact figure</div>`;
    }
    // Interest for a completed cycle is added automatically (autoAccrueCardInterest),
    // so this only says so - a button here would double-charge the same cycle.
    const interest = s.interestEstimate != null
      ? ` About ${fmt(s.interestEstimate)} of interest is added to what you owe automatically, at ${d.interest_rate}% APR.` : "";
    if (s.state === "paid_in_full") {
      return `<div class="meta" style="color:var(--ok)">Statement paid in full, no interest this cycle</div>`;
    }
    if (s.state === "due_soon") {
      return `<div class="meta">${fmt(s.remaining)} of the ${fmt(s.statementBalance)} statement still unpaid, due ${s.dueDate} (${s.daysUntilDue}d). Pay it all to avoid interest.</div>`;
    }
    if (s.state === "carrying_balance") {
      return `<div class="meta" style="color:var(--err)">Carrying ${fmt(s.remaining)} past the ${s.dueDate} due date, interest applies even though the minimum was paid.${interest}</div>`;
    }
    return `<div class="meta" style="color:var(--err)">Under the ${fmt(s.minimum)} minimum by the ${s.dueDate} due date, interest applies and a late fee is likely.${interest}</div>`;
  };
  const rowHtml = (d) => {
    const heloc = helocPhaseInfo(d);
    return `
    <div class="exp">
      <div>
        <div class="meta">${DEBT_TYPE_LABEL[d.type] || cap(d.type)}</div>${esc(d.name)}
        ${d.due_date ? `<div class="meta">due ${d.due_date}</div>` : ""}
        ${heloc ? `<div class="meta">${heloc.label}</div>` : ""}
        ${heloc?.phase === "draw" ? "" : payoffLine(d)}
        ${utilizationLine(d)}
        ${cycleLine(d)}
        <button type="button" class="link-action muted" data-edit-debt="${d.id}" aria-label="Edit details of ${esc(d.name)}">Edit details</button>
      </div>
      <span class="amt amt-acts">
        ${linkedDebtIds.has(d.id) ? "" : `<button class="secondary" data-add-debt="${d.id}" style="width:auto;padding:4px 10px;font-size:12px;margin-right:8px">+</button>`}
        <button class="secondary" data-pay-debt="${d.id}" style="width:auto;padding:4px 10px;font-size:12px;margin-right:8px">Pay</button>
        ${fmt(d.balance)}${linkedDebtIds.has(d.id) ? "" : `<button type="button" class="x" data-del-debt="${d.id}" style="margin-left:8px" aria-label="Delete ${esc(d.name)}">✕</button>`}
      </span>
    </div>`;
  };
  // An archived credit account's liability disappears from this card
  // entirely, same as a real delete would - countableDebts() drops it. A
  // standalone liability (otherDebts) is never affected, since archiving is
  // account-scoped and a standalone liability has no account to archive.
  const visibleDebts = countableDebts();
  const creditDebts = visibleDebts.filter((d) => linkedDebtIds.has(d.id));
  const otherDebts = visibleDebts.filter((d) => !linkedDebtIds.has(d.id));
  $("creditDebtsList").innerHTML = creditDebts.length
    ? creditDebts.map(rowHtml).join("")
    : `<p class="muted">No credit accounts yet.</p>`;
  $("debtsList").innerHTML = otherDebts.length
    ? otherDebts.map(rowHtml).join("")
    : `<p class="muted">Nothing else owed.</p>`;
  document.querySelectorAll("[data-del-debt]").forEach((el) => {
    el.onclick = async (ev) => {
      ev.stopPropagation();
      const id = el.dataset.delDebt;
      const target = debts.find((d) => d.id === id);
      if (!(await confirmModal("It stops counting against your net worth, and payments already recorded stay in your history. You can undo this straight afterwards.",
          { title: `Delete ${target?.name || "this liability"}?` }))) return;
      deferRowDelete({
        pending: pendingLiabilityDeletes, id, table: "liabilities",
        label: target?.name || "that liability", restoredMsg: "Liability restored",
        reload: async () => { await loadDebts(); renderNetWorth(); },
      });
      await loadDebts(); renderNetWorth();
    };
  });
  document.querySelectorAll("[data-pay-debt]").forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); openDebtBalanceForm(el.dataset.payDebt, "paying"); };
  });
  document.querySelectorAll("[data-add-debt]").forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); openDebtBalanceForm(el.dataset.addDebt, "owed"); };
  });
  document.querySelectorAll("[data-edit-debt]").forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); openDebtDetailsForm(debts.find((d) => d.id === el.dataset.editDebt)); };
  });
  // Never automatic. An interest charge is real money added to what is owed,
  // so it goes through the same confirm-then-log path a person would use for
  // any other charge, lands in the history as an undoable row, and shows the
  // exact figure before it is applied. Auto-accruing it on a timer was
  // considered and rejected: nothing here runs on a schedule (static PWA, no
  // server), so a "monthly" job would actually fire whenever the app happened
  // to be opened, silently double-charging or skipping months.
  renderNetWorth();
  renderAccountsList(); // a changed liability balance may be a linked account's balance line
  renderSetupStrip();
}

// Interest rate / minimum payment / due date / draw period end - never
// balance, which stays strictly driven by real expenses/payments against
// the liability regardless of type (the project notes' data model section).
// Works for both a standalone liability and an account-linked one (a
// credit card or HELOC never goes through debtForm above at all, so this
// was previously the only way to set these fields for those).
let editingDebtDetails = null;
function openDebtDetailsForm(debt) {
  if (!debt) return;
  closeAcctForm(); closeTransferForm(); // never leave the add-account/transfer panels stacked behind this
  editingDebtDetails = debt;
  $("debtDetailsRate").value = debt.interest_rate ?? "";
  $("debtDetailsRateNote").classList.toggle("hidden", GRACE_PERIOD_LIABILITY_TYPES.has(debt.type));
  $("debtDetailsMinPay").value = debt.minimum_payment ?? "";
  $("debtDetailsDue").value = debt.due_date ?? "";
  const hasLimit = CREDIT_LIMIT_LIABILITY_TYPES.has(debt.type);
  $("debtDetailsLimitSection").classList.toggle("hidden", !hasLimit);
  if (hasLimit) {
    $("debtDetailsLimit").value = debt.credit_limit ?? "";
    // A charge card's ceiling is not called a credit limit, and a BNPL plan's
    // is an approved amount - naming it wrong invites the wrong number.
    $("debtDetailsLimitLabel").textContent = `${cap(creditLimitNoun(debt.type))} (optional)`;
  }
  const hasCycle = GRACE_PERIOD_LIABILITY_TYPES.has(debt.type);
  $("debtDetailsCycleSection").classList.toggle("hidden", !hasCycle);
  if (hasCycle) {
    $("debtDetailsStatementDay").value = debt.statement_day ?? "";
    $("debtDetailsDueDay").value = debt.due_day ?? "";
    $("debtDetailsStatementBalance").value = debt.last_statement_balance ?? "";
    $("debtDetailsStatementDate").value = debt.last_statement_date ?? "";
    capBackwardLookingDates();
    const dates = cycleDates(debt.statement_day, debt.due_day);
    $("debtDetailsCycleInfo").textContent = dates
      ? `Current cycle closed ${dates.statementDate}, payment due ${dates.dueDate}. Paying the statement balance in full by the due date avoids interest entirely; paying only the minimum does not. With an interest rate set, the interest is added to what you owe automatically after each due date; it is an estimate, so your statement is the exact figure.`
      : "Set both days, and an interest rate above, and interest is added to what you owe automatically after each due date.";
  }
  const isHeloc = debt.type === "heloc";
  $("debtDetailsDrawSection").classList.toggle("hidden", !isHeloc);
  if (isHeloc) {
    $("debtDetailsDrawEnd").value = debt.draw_period_end ?? "";
    const phase = helocPhaseInfo(debt);
    $("debtDetailsPhaseInfo").textContent = phase ? phase.label : "No draw-period end date set yet.";
  }
  $("debtDetailsForm").classList.remove("hidden");
  $("debtDetailsForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function closeDebtDetailsForm() {
  $("debtDetailsForm").classList.add("hidden");
  editingDebtDetails = null;
}
$("debtDetailsCancelBtn").onclick = closeDebtDetailsForm;
$("debtDetailsSaveBtn").onclick = async () => {
  if (!editingDebtDetails) return;
  const touchedIds = ["debtDetailsRate", "debtDetailsMinPay", "debtDetailsDue"];
  const patch = {
    interest_rate: $("debtDetailsRate").value !== "" ? parseFloat($("debtDetailsRate").value) : null,
    minimum_payment: $("debtDetailsMinPay").value !== "" ? parseFloat($("debtDetailsMinPay").value) : null,
    due_date: $("debtDetailsDue").value || null,
  };
  const detailsFigureErr = debtFiguresError(patch.interest_rate, patch.minimum_payment, "debtDetailsRate", "debtDetailsMinPay");
  if (detailsFigureErr) return toast(detailsFigureErr, "error");
  if (editingDebtDetails.type === "heloc") {
    touchedIds.push("debtDetailsDrawEnd");
    patch.draw_period_end = $("debtDetailsDrawEnd").value || null;
  }
  if (CREDIT_LIMIT_LIABILITY_TYPES.has(editingDebtDetails.type)) {
    touchedIds.push("debtDetailsLimit");
    const limit = $("debtDetailsLimit").value !== "" ? parseFloat($("debtDetailsLimit").value) : null;
    // Zero is refused, not just negatives. Both creditLimitError() and the
    // utilization line treat a limit of 0 as UNKNOWN and skip, so saving one
    // stored a number that silently did nothing - no ceiling, no utilization
    // line, no explanation. A $0 limit is not a real thing either; leaving
    // the field blank is how you say the limit is unknown.
    if (limit !== null && (!Number.isFinite(limit) || limit <= 0)) {
      flagField("debtDetailsLimit", limit === 0
        ? "A limit of 0 would do nothing. Leave this blank if you do not know the limit."
        : "Enter a limit greater than zero.");
      return toast(limit === 0 ? "Leave the limit blank rather than entering 0" : "Credit limit can't be negative", "error");
    }
    patch.credit_limit = limit;
  }
  if (GRACE_PERIOD_LIABILITY_TYPES.has(editingDebtDetails.type)) {
    touchedIds.push("debtDetailsStatementDay", "debtDetailsDueDay", "debtDetailsStatementBalance", "debtDetailsStatementDate");
    const day = (id) => ($(id).value !== "" ? parseInt($(id).value, 10) : null);
    const statementDay = day("debtDetailsStatementDay");
    const dueDay = day("debtDetailsDueDay");
    for (const [label, v, id] of [["Statement closes", statementDay, "debtDetailsStatementDay"], ["Payment due", dueDay, "debtDetailsDueDay"]]) {
      if (v !== null && (!Number.isInteger(v) || v < 1 || v > 31)) { flagField(id); return toast(`${label} must be a day from 1 to 31`); }
    }
    const stmtBalance = $("debtDetailsStatementBalance").value !== ""
      ? parseFloat($("debtDetailsStatementBalance").value) : null;
    if (stmtBalance !== null && (!Number.isFinite(stmtBalance) || stmtBalance < 0)) {
      flagField("debtDetailsStatementBalance");
      return toast("Statement balance can't be negative");
    }
    const stmtFutureErr = futureDateError($("debtDetailsStatementDate").value, "The statement date");
    if (stmtFutureErr) { flagField("debtDetailsStatementDate", stmtFutureErr); return toast(stmtFutureErr, "error"); }
    patch.statement_day = statementDay;
    patch.due_day = dueDay;
    patch.last_statement_balance = stmtBalance;
    patch.last_statement_date = $("debtDetailsStatementDate").value || null;
    // The interest clock follows the rate AND both cycle days: cleared when any
    // is removed, so switching it back on later starts fresh instead of judging
    // the cycles in between. Left null (not seeded) when newly eligible - the
    // next load seeds it, never charging for cycles before it was set up.
    patch.interest_last_accrued = (patch.interest_rate > 0 && statementDay && dueDay)
      ? (editingDebtDetails.interest_last_accrued || null) : null;
  }
  // A loan's interest clock follows its rate: seeded when a rate first appears
  // (never back-charged), cleared when it is removed so switching it back on
  // later starts fresh instead of charging the months in between.
  if (!GRACE_PERIOD_LIABILITY_TYPES.has(editingDebtDetails.type)) {
    patch.interest_last_accrued = patch.interest_rate > 0
      ? (editingDebtDetails.interest_last_accrued || localDateISO()) : null;
  }
  const { error } = await sb.from("liabilities").update(patch).eq("id", editingDebtDetails.id);
  if (error) { flagField(touchedIds); return toast(dbMessage(error)); }
  closeDebtDetailsForm();
  await loadDebts();
  toast("Details saved");
};

// ---- ADJUST A LIABILITY'S BALANCE (owed vs. paying it down) -------------
// "Paying balance" (transfer: asset down, liability down, never a new
// expense) and "Owed" (direct set + add-a-charge) are both available for
// every liability, account-linked or standalone.
//
// This reverses an earlier deliberate rule, at the user's explicit request.
// Previously an account-linked liability (a credit card, a HELOC) could only
// move through real dated expenses, on the reasoning that its balance should
// always be reconstructable from its purchase trail. In practice the trail
// drifts from reality - a charge logged late, a refund, a fee or an interest
// charge the app never saw - and there was no way to reconcile against the
// actual statement short of inventing fake expenses, which corrupts the
// history far worse than a typed correction does.
//
// What keeps the reversal safe is that every manual correction is now
// written to account_activity as an 'owed_adjust' row (see
// 39_account_activity_kinds.sql): it shows up in the Log page's history, it
// says who moved the number and by how much, and it is undoable. The old
// rule's real goal was "an owed balance should never change without a
// traceable reason" - a logged adjustment satisfies that, an untracked
// typed number would not.
let activeDebtId = null;
let payDropDay = null;

function currentDebtTab() {
  return $("debtOwedMode").classList.contains("hidden") ? "paying" : "owed";
}

function setDebtTab(tab) {
  $("debtOwedMode").classList.toggle("hidden", tab !== "owed");
  $("debtPayingMode").classList.toggle("hidden", tab !== "paying");
  $("debtTabOwed").classList.toggle("secondary", tab !== "owed");
  $("debtTabPaying").classList.toggle("secondary", tab !== "paying");
}

function openDebtBalanceForm(debtId, tab) {
  const modal = $("debtBalanceForm");
  const effectiveTab = tab;
  // Tapping the same entry point again (same debt, same tab already showing)
  // while the modal is open closes it; anything else switches to it instead.
  if (activeDebtId === debtId && effectiveTab === currentDebtTab() && !modal.classList.contains("hidden")) {
    modal.classList.add("hidden");
    activeDebtId = null;
    return;
  }
  const debt = debts.find((d) => d.id === debtId);
  if (!debt) return;
  closeAcctForm(); closeTransferForm(); // never leave the add-account/transfer panels stacked behind this
  activeDebtId = debtId;
  $("debtBalanceLabel").textContent = debt.name;
  $("debtBalanceCurrent").textContent = fmt(debt.balance);
  $("debtTabRow").classList.remove("hidden");
  $("debtOwedSet").value = String(debt.balance);
  $("debtOwedAmount").value = "";
  $("payAmount").value = "";
  // A connected loan whose bank already shows a payment this app knows nothing
  // about: most likely the one about to be written down.
  const loan = loanBankOf(debt);
  payDropDay = loan && unexplainedDrop({ bankAccount: loan, liabilityId: debt.id, activity: accountActivity, today: localDateISO() });
  $("payInBankRow").classList.toggle("hidden", !payDropDay);
  $("payInBank").checked = !!payDropDay;
  $("payInBankSays").textContent = payDropDay ? `This is the payment ${bankConnectionOf(loan)?.institution || "your bank"} already showed on ${shortDay(payDropDay)}` : "";
  setDebtTab(effectiveTab);
  modal.classList.remove("hidden");
}
$("debtTabOwed").onclick = () => setDebtTab("owed");
$("debtTabPaying").onclick = () => setDebtTab("paying");
function closeDebtBalanceForm() {
  closeModal("debtBalanceForm");
  activeDebtId = null;
}
$("debtBalanceClose").onclick = closeDebtBalanceForm;

// Directly overwrites the balance - for fixing a wrong number (typo, a
// charge that was missed or double-logged), not for a new charge (that's
// debtOwedConfirm below, which adds instead of replacing). Only reachable
// for a standalone liability - see openDebtBalanceForm.
// The delta is what gets logged, not the new total - an owed_adjust row
// carries a SIGNED amount exactly like asset_adjust, so undoing it is the
// same "subtract whatever the original delta was" operation whether the
// correction raised or lowered the balance. Storing the typed total instead
// would make a "set" impossible to reverse, which is the bug asset_adjust
// already had once and had to be fixed for.
// The history row for a change to what is owed, as a step inside the same
// transaction as the change itself.
function owedAdjustStep(debt, delta, reason) {
  const debtAccountId = accounts.find((a) => a.linked_liability_id === debt.id)?.id ?? null;
  return activityStep("owed_adjust", reason, delta, undefined, debtAccountId, null, debt.id);
}

// The owed-side pair of assetBalanceRefusal()/setAssetBalance(), shared by
// this card's own "set" and the monthly check-in for the same reason. There
// is no floor below zero to model: this app has no credit-balance concept to
// hold one, so a negative figure is refused rather than stored.
function owedBalanceRefusal(debt, newBalance) {
  if (!Number.isFinite(newBalance)) return "Enter a valid amount";
  if (newBalance < 0) return `What you owe on ${debt.name} can't be negative`;
  return null;
}
// Every change writes an owed_adjust row in the same transaction, so an owed balance still never
// moves without a row saying why. Deliberately not held to the credit limit:
// a real balance can sit over its limit, and a correction has to be able to
// record that.
async function setOwedBalance(debt, newBalance) {
  const rounded = Math.round(newBalance * 100) / 100;
  if (!cents(rounded - Number(debt.balance))) return { changed: false };
  // Same shape as setAssetBalance: one transaction, and the history amount is
  // the change the database really made.
  const debtAccountId = accounts.find((a) => a.linked_liability_id === debt.id)?.id ?? null;
  const { data, message } = await moneyTx([
    { op: "liability_set", id: debt.id, value: rounded, ref: "set" },
    { op: "insert", table: "account_activity", amount_from: "set", skip_if_zero: true,
      row: { kind: "owed_adjust", description: `Corrected ${debt.name} owed to ${fmt(rounded)}`,
        occurred_at: localDateISO(), account_id: debtAccountId, liability_id: debt.id } },
  ]);
  if (message) return { error: message };
  return { changed: Number(data?.[0]?.before) !== Number(data?.[0]?.after) };
}

$("debtOwedSetConfirm").onclick = async () => {
  const newBalance = parseFloat($("debtOwedSet").value);
  const debt = debts.find((d) => d.id === activeDebtId);
  if (!debt) return;
  const refusal = owedBalanceRefusal(debt, newBalance);
  if (refusal) { flagField("debtOwedSet"); return toast(refusal, "error"); }
  const result = await setOwedBalance(debt, newBalance);
  if (result.error) { flagField("debtOwedSet"); return toast(result.error, "error"); }
  await loadDebts();
  renderRecentTransactions();
  if (!result.changed) sameBalanceTyped(accounts.find((a) => a.linked_liability_id === debt.id)?.id);
  closeDebtBalanceForm();
  toast(result.changed ? "Amount owed updated" : "That is already what you owe");
};

$("debtOwedConfirm").onclick = async () => {
  const amount = parseFloat($("debtOwedAmount").value);
  if (!amount || amount <= 0) { flagField("debtOwedAmount"); return toast("Enter a valid amount"); }
  const debt = debts.find((d) => d.id === activeDebtId);
  if (!debt) return;
  const { message } = await moneyTx([
    debtMove(debt, amount),
    owedAdjustStep(debt, amount, `Added ${fmt(amount)} charge to ${debt.name}`),
  ]);
  if (message) { flagField("debtOwedAmount"); return toast(message, "error"); }
  $("debtOwedAmount").value = "";
  await loadDebts();
  renderRecentTransactions();
  closeDebtBalanceForm();
  toast("Added to balance owed");
};

$("payConfirmBtn").onclick = async () => {
  const amount = parseFloat($("payAmount").value);
  if (!amount || amount <= 0) { flagField("payAmount"); return toast("Enter a valid amount"); }
  const assetId = $("payFromAsset").value;
  if (!assetId) { flagField("payFromAsset"); return toast("Choose an account to pay from, add one in the Accounts card if none are listed."); }
  const debt = debts.find((d) => d.id === activeDebtId);
  const asset = assets.find((a) => a.id === assetId);
  if (!debt || !asset) { flagField("payFromAsset"); return toast("Pick what you are paying off, and the account to pay from"); }
  if (amount > Number(asset.value)) { flagField("payAmount"); return toast(`Not enough in ${asset.name} to pay ${fmt(amount)}`); }
  // Paying more than is owed used to silently destroy money: the balance
  // floored at $0 while the FULL amount still left the funding account, so
  // paying $500 against a $16 debt made $484 disappear - and undo then
  // added the whole $500 back to the debt, inflating it. Real cards refuse
  // an overpayment rather than quietly absorbing it, and this app has no
  // concept of a negative liability (a credit balance) to put it in.
  const inBank = !!payDropDay && $("payInBank").checked;
  if (amount > Number(debt.balance) && !inBank) {
    flagField("payAmount");
    return toast(`${debt.name} only owes ${fmt(debt.balance)}, paying more than that isn't possible here.`);
  }

  // Money out of the account and off the debt, and its history row, as ONE
  // transaction: a failure part-way used to leave money gone from the account
  // with the debt unchanged. Both checks above are repeated by the database
  // against the real figures, and the debt step is strict, so a payment made
  // larger than what is owed by a change on another device is refused rather
  // than floored.

  // account_id = the funding account (money actually left it, same as an
  // expense's account_id); related_account_id = the debt's own account,
  // only if it's credit-linked, so filtering by either side surfaces this
  // payment - a standalone liability (no linked account) leaves it null.
  // liability_id is stored directly too (not just derivable from
  // related_account_id) since a standalone liability has no account side
  // at all - undoActivity() needs a reliable way to find it either way.
  const fundingAccountId = accounts.find((a) => a.linked_asset_id === asset.id)?.id ?? null;
  const debtAccountId = accounts.find((a) => a.linked_liability_id === debt.id)?.id ?? null;
  // Dated the day before the bank showed it, which is what says it is in there.
  const paidOn = inBank ? localDateISO(new Date(new Date(`${payDropDay}T12:00:00`).getTime() - 86400000)) : localDateISO();
  const { message } = await moneyTx([
    assetMove(asset, -amount, { floor: 0 }),
    ...payDebtSteps(debt, amount, paidOn),
    activityStep("liability_payment", `Paid ${fmt(amount)} to ${debt.name} from ${asset.name}`, amount, paidOn, fundingAccountId, debtAccountId, debt.id),
  ]);
  if (message) { flagField("payAmount"); return toast(message, "error"); }
  $("payAmount").value = "";
  await loadAssets(); await loadDebts(); renderRecentTransactions();
  closeDebtBalanceForm();
  toast("Payment recorded");
};

// ---- NET WORTH (Log page) ----------------------------------------------
// Recomputed from already-loaded state - cheap, no extra queries. Call
// after anything that changes assets, debts, or expenses.
// Words under the net worth figure saying how far to trust it: a price that has
// stopped updating, a holding that never got one, a value nobody has touched in
// months. Built from the SAME inputs the figure uses (investmentLiveValues,
// countableInvestmentAssets), so a caveat can never describe something the
// number does not include. The figure itself is never adjusted.
function renderNetWorthCaveats() {
  const el = $("netWorthNote");
  if (!el) return;
  const live = investmentLiveValues();
  const held = countableInvestmentAssets();
  const priced = investmentHoldings(held, pricedAssetFindings());
  const unpriced = priced.filter((h) => h.latestPrice == null || h.quantity == null).map((h) => h.asset.name);

  // A priced holding or its parent is kept current by the price sync and
  // carries no updated_at of its own worth judging, so only values a person
  // typed and has to remember to refresh are called stale.
  const stale = staleAssets()
    .filter((a) => !a.parent_asset_id && !live.has(a.id))
    .map((a) => ({ name: a.name, months: a.monthsSince }));

  let priceAge = null;
  const newest = priced.length ? latestFinnhubRefresh(pricedAssetFindings()) : null;
  if (newest) {
    const minutes = (Date.now() - new Date(newest).getTime()) / 60000;
    // Same rule renderPricesAsOf uses: inside the session a price older than
    // twice the refresh interval is behind, and outside it the last close is
    // the correct latest price, so only an absurdly old one (past a long
    // weekend plus a holiday) counts as stale.
    const stalePrice = marketStatus().open ? minutes > PRICE_REFRESH_WARN_MINUTES : minutes > 5 * 24 * 60;
    priceAge = { label: timeAgo(newest), stale: stalePrice };
  }

  const lines = netWorthCaveats({ unpriced, stale, priceAge });
  el.classList.toggle("hidden", !lines.length);
  el.innerHTML = lines.map((l) => `<div>${esc(l)}</div>`).join("");
}

function renderNetWorth() {
  renderBankCard();
  // Depreciation-adjusted at the call site, not inside computeNetWorth -
  // networth.js stays pure aggregation with no idea depreciation exists
  // (see its own header comment on scope).
  // topLevelAssets/countableDebts both exclude two things here: child
  // holdings (already rolled into their parent - counting both would
  // double every invested dollar) and anything belonging to an archived
  // account (archiving now acts like a delete for net-worth purposes).
  const nw = computeNetWorth(netWorthAssets(), countableDebts());

  // A dash until every balance has loaded at least once: with one list missing
  // this would state a confident figure that leaves out half the picture.
  const known = BALANCE_LOADS.every((n) => loadedOnce.has(n));
  $("netWorthTotal").textContent = known ? fmt(nw.netWorth) : "-";
  $("assetsTotal").textContent = known ? fmt(nw.assetsTotal) : "-";
  $("liabilitiesTotal").textContent = known ? fmt(nw.liabilitiesTotal) : "-";
  if (known) renderNetWorthCaveats();
  else if (BALANCE_LOADS.some((n) => loadProblems.has(n))) {
    $("netWorthNote").textContent = "Some of your balances did not load, so this cannot be worked out yet.";
    $("netWorthNote").classList.remove("hidden");
  }
  renderCheckinLine();

  // Monthly liabilities is just this month's charges against any
  // liability-linked account type (credit card, HELOC, mortgage, ...) - a
  // slice of Total, not a separate pool (Total already includes every such
  // charge ever made, this month's included). Debit/cash/asset-backed
  // spending already reduces an asset directly (chargeSteps), so it's
  // never counted here; subscriptions are a recurring cost, not debt, so
  // they don't belong here either - see the Reports page for both instead.
  const ym = monthKey();
  const creditTotal = allExpenses
    .filter((r) => (r.occurred_at || "").startsWith(ym) && LIABILITY_ACCOUNT_TYPES.has(r.payment_type))
    .reduce((s, r) => s + Number(r.amount), 0);
  $("liabilitiesMonthly").textContent = fmt(creditTotal);
}

// Net worth trend (the project notes, Reports & Net Worth #1) - no cron/
// server trigger exists for a static PWA, so a snapshot only ever
// happens because the app was actually opened that day; a day it wasn't
// opened just has no row, an honest gap rather than a fabricated
// backfill. Upsert (not insert) so today's snapshot stays current if net
// worth changes again later the same day, rather than freezing at
// whatever it was on the first load. Called once per init(), not from
// renderNetWorth() (which runs many times per session) - one write per
// day is the point, not one per render.
async function snapshotNetWorthIfNeeded() {
  // A day's point worked out from a list that did not load is a false record
  // that stays in the chart for good. No point is an honest gap.
  if (!loadsGood(BALANCE_LOADS) || !pricesGood()) return;
  // See renderNetWorth's comment - same two exclusions (child holdings,
  // archived-account assets/liabilities) apply to the daily snapshot too.
  const nw = computeNetWorth(netWorthAssets(), countableDebts());
  const snapshot_date = localDateISO();
  const { error } = await sb.from("net_worth_snapshots").upsert(
    { snapshot_date, assets_total: nw.assetsTotal, liabilities_total: nw.liabilitiesTotal, net_worth: nw.netWorth },
    { onConflict: "user_id,snapshot_date" }
  );
  // supabase-js resolves on a query error, so an unchecked upsert dropped the
  // day's trend point with nothing to say so. Said once per session: this also
  // runs on live price ticks, and a persistent failure would otherwise repeat
  // the same message every quarter hour.
  if (error && !snapshotErrorShown) {
    snapshotErrorShown = true;
    toast(`Could not save today's net worth for the trend chart: ${error.message}`, "error");
  }
}
let snapshotErrorShown = false;

// ---- QUICK ADD -------------------------------------------------------------
// There's no separate "Payment" field anymore - an expense's payment type
// IS whatever type the chosen Account is (cash/debit/credit values match
// exactly), so there's nothing left to derive it from independently, and
// no way for the two to disagree.
//
// A payment-type word ("debit") and/or a bank name ("bank of america") in
// the free text can each narrow which account is meant, and combine rather
// than compete when both appear - only an account matching every signal
// actually found in the text survives. That means "chase debit" can
// resolve to the one Chase debit account even with a second (Chase credit)
// account present, which "chase" alone would leave ambiguous. Bank-name
// matching is a plain case-insensitive substring check against the user's
// own already-saved accounts (a small, exact list) - not the fuzzy,
// FDIC-wide isKnownBank() logic used to validate a bank name when adding
// an account elsewhere; that one is answering a different question ("is
// this a real bank"), this one is "which of MY accounts does this refer
// to." Auto-selects only when exactly one account survives every filter
// that matched something - typing nothing recognizable, or something that
// matches 2+ accounts (two accounts at the same bank), leaves Account on
// "None" for the user to pick themselves. Silently guessing wrong here
// would be worse than not guessing at all.
function accountsMatchingBankName(text) {
  if (!text) return [];
  const lower = text.toLowerCase();
  return accounts.filter((a) => a.bank_name && lower.includes(a.bank_name.toLowerCase()));
}
function selectAccountFromText(text, type) {
  let candidates = accounts;
  let matchedSomething = false;
  if (type) {
    candidates = candidates.filter((a) => a.type === type);
    matchedSomething = true;
  }
  const bankMatches = accountsMatchingBankName(text);
  if (bankMatches.length) {
    const bankMatchIds = new Set(bankMatches.map((a) => a.id));
    candidates = candidates.filter((a) => bankMatchIds.has(a.id));
    matchedSomething = true;
  }
  if (matchedSomething && candidates.length === 1) $("fAccount").value = candidates[0].id;
}

// Live "still needs to be filled in" signal, not a submit-attempt-only
// flash - a red border (`.field-required`, index.html) on whichever of the
// four fields saveBtn actually requires (same order it validates in) is
// currently empty, clearing itself the moment that field gets a value from
// either the user or a parse. Re-run after every keyword/Gemma auto-fill
// and on direct edits to any of the four, so it always reflects current
// state rather than only appearing after a rejected Save.
const REQUIRED_QUICK_ADD_FIELDS = ["fAmount", "fAccount", "fCategory", "fDate"];
function updateRequiredFieldHighlighting() {
  for (const id of REQUIRED_QUICK_ADD_FIELDS) {
    $(id).classList.toggle("field-required", !$(id).value);
  }
}
for (const id of REQUIRED_QUICK_ADD_FIELDS) {
  $(id).addEventListener("input", updateRequiredFieldHighlighting);
}

$("quick").addEventListener("input", (e) => {
  const raw = e.target.value;
  if (!raw.trim()) { $("confirm").classList.add("hidden"); $("parseStatus").textContent = ""; return; }
  $("confirm").classList.remove("hidden");
  // Layer 1: instant keyword parse, always on and needing no model.
  const p = quickParse(raw);
  $("fAmount").value = p.amount ?? "";
  selectAccountFromText(raw, p.payment_type);
  $("fDesc").value = p.rest;
  const guessed = categorize(raw, userRules);
  if (guessed) $("fCategory").value = guessed;
  entrySource = "manual";
  updateRequiredFieldHighlighting();
  applyTripSuggestion();
  // Layer 2: best-effort Gemma enrichment, debounced.
  scheduleGemma(raw);
});
$("cancelBtn").onclick = () => { $("quick").value = ""; $("confirm").classList.add("hidden"); $("parseStatus").textContent = ""; resetQuickAddTrip(); };

// If the user hand-edits the Amount field after a parse (keyword or Gemma),
// the raw quick-add text still shows the old amount word-for-word - and that
// raw text is exactly what gets saved as both `description` and `raw_input`
// (see saveBtn below), so a stale figure there is misleading, not cosmetic.
// Keep the two in sync. Only fires on real keystrokes here (programmatic
// `.value =` assignments elsewhere don't dispatch `input`), so this can't
// loop with the quick-add parser.
$("fAmount").addEventListener("input", () => {
  const raw = $("quick").value;
  if (!raw.trim()) return;
  const val = $("fAmount").value;
  const replacement = val ? `$${val}` : "";
  const amtRe = /\$?\s*\d+(?:\.\d{1,2})?/;
  $("quick").value = amtRe.test(raw)
    ? raw.replace(amtRe, replacement).trim()
    : [replacement, raw].filter(Boolean).join(" ");
  entrySource = "manual";
});

// Debounced background call to Gemma. Never blocks; silently falls back.
function scheduleGemma(raw) {
  if (!GEMMA_ENDPOINT) return; // feature dormant when unconfigured
  clearTimeout(gemmaTimer);
  $("parseStatus").textContent = "";
  gemmaTimer = setTimeout(async () => {
    const sent = raw;
    $("parseStatus").textContent = "Asking Gemma…";
    try {
      const g = await parseWithGemma(sent, {
        endpoint: GEMMA_ENDPOINT, model: GEMMA_MODEL, key: GEMMA_AUTH_KEY, today: $("fDate").value,
      });
      // Only apply if the user hasn't typed something new in the meantime.
      if ($("quick").value !== sent) { $("parseStatus").textContent = ""; return; }
      if (g.amount != null) $("fAmount").value = g.amount;
      selectAccountFromText(sent, g.payment_type);
      if (g.merchant) $("fDesc").value = g.merchant;
      if (g.category) $("fCategory").value = g.category;
      if (g.occurred_at) $("fDate").value = g.occurred_at;
      applyTripSuggestion();
      entrySource = "parsed";
      $("parseStatus").textContent = "Parsed by Gemma, confirm & save";
      updateRequiredFieldHighlighting();
    } catch (err) {
      // Home machine asleep / unreachable - keep the keyword guess.
      $("parseStatus").textContent = "Gemma unavailable, using quick parse";
    }
  }, 650);
}

$("saveBtn").onclick = async () => {
  updateRequiredFieldHighlighting(); // guaranteed-fresh red border right as Save is attempted
  const amount = parseFloat($("fAmount").value);
  if (!amount || amount <= 0) { flagField("fAmount"); return toast("Enter a valid amount"); }
  const accountId = $("fAccount").value || null;
  if (!accountId) { flagField("fAccount"); return toast("Select an account"); }
  const category = $("fCategory").value || null;
  if (!category) { flagField("fCategory"); return toast("Select a category"); }
  const occurredAt = $("fDate").value;
  if (!occurredAt) { flagField("fDate"); return toast("Select a date"); }
  const futureErr = futureDateError(occurredAt, "The date");
  if (futureErr) { flagField("fDate", futureErr); return toast(futureErr, "error"); }
  // Resolved BEFORE the confirmation below, so a stale picker fails with a
  // message rather than after asking the user a question. This used to be an
  // unguarded .type on the find(), which threw an uncaught TypeError and made
  // Save look like it simply did nothing - no toast, no red border, the exact
  // silent-no-op this file warns about. Reachable whenever the picker is
  // stale: an account deleted or archived in another tab or on another
  // device, which a household app with an always-open home-screen icon makes
  // a real case rather than a hypothetical.
  const account = accounts.find((a) => a.id === accountId);
  if (!account) {
    flagField("fAccount", "That account is no longer available. Pick another one.");
    return toast("That account is no longer available", "error");
  }
  const tripPick = readTripFields("f");
  if (tripPick.error) { flagField(tripPick.field, tripPick.error); return toast(tripPick.error, "error"); }
  // A large-amount confirmation is the LAST gate, so every cheap rejection
  // has already happened and the user is only asked once everything else is
  // known to be fine.
  if (!(await confirmLargeAmount(amount, "this expense"))) { flagField("fAmount"); return; }
  // No separate Payment field - the account IS the payment type, since
  // account.type and payment_type share the same values (cash/debit/credit).
  const paymentType = account.type;
  const assetErr = assetDeltaError([{ accountId, paymentType, amount, sign: -1 }]);
  if (assetErr) { flagField("fAccount"); return toast(assetErr); }
  // A charge on a credit account can't exceed its limit, the same way a
  // real card declines. Signed for the LIABILITY side: +1 is more owed.
  const limitErr = chargeRefusalReason([{ accountId, amount, sign: +1 }]);
  if (limitErr) { flagField(["fAccount", "fAmount"]); return toast(limitErr); }
  const desc = $("fDesc").value.trim();
  const fullText = $("quick").value.trim();
  const row = {
    amount, description: fullText || desc || null,
    merchant: pickMerchant(desc, userRules),
    category,
    payment_type: paymentType,
    account_id: accountId,
    occurred_at: occurredAt,
    raw_input: fullText, source: entrySource,
    trip_id: tripPick.trip_id, original_amount: tripPick.original_amount, original_currency: tripPick.original_currency,
  };
  $("saveBtn").disabled = true;
  // The expense and what it does to the account are ONE transaction, so a
  // failure saves neither. They used to be three requests and only the first
  // was checked: a failed balance write left the expense saved, the balance
  // unmoved, and "Saved" on screen.
  const { message } = await moneyTx([
    { op: "insert", table: "expenses", row },
    ...chargeSteps(row.account_id, amount, +1),
  ]);
  $("saveBtn").disabled = false;
  if (message) { flagField(["fAccount", "fAmount"]); return toast(message, "error"); }
  $("quick").value = ""; $("confirm").classList.add("hidden"); $("parseStatus").textContent = "";
  entrySource = "manual";
  resetQuickAddTrip();
  await loadAssets(); await loadDebts(); await loadExpenses();
  const onTrip = row.trip_id ? tripName(row.trip_id) : "";
  toast("Saved ✓" + (onTrip ? `, on ${onTrip}` : "") + budgetWarningToastSuffix(row.category));
};

// ---- CSV IMPORT (expense-history migration) --------------------------------
// Runs entirely client-side - PapaParse parses the file in the browser,
// csvImport.js normalizes rows, and the only network calls this makes are
// the same RLS-scoped sb.from("expenses").insert() every other expense
// write already uses. The file itself never leaves the browser. See
// index.html's csvImportModal comment for why this deliberately never
// moves a balance - imported rows are history
// that already happened, not a new money movement to apply.
const CSV_MAX_FILE_BYTES = 5 * 1024 * 1024;
const CSV_MAX_ROWS = 10000;
// The most rows one import saves. The whole import is ONE transaction, and
// measured on the live database 5,000 rows take under 3 seconds against the
// 8-second limit a request gets, so this leaves real room on a busy day. A
// year of bank statements is far below it.
const CSV_MAX_IMPORT_ROWS = 5000;
// What an imported payment with no description is saved as, so the duplicate
// check compares a file's row against the form it was actually stored in.
const IMPORTED_INCOME_DESCRIPTION = "Imported income";

let csvHeaders = [];
let csvDataRows = []; // raw string[][], header row excluded
let csvMapping = { dateCol: null, amountCol: null, descCol: null, categoryCol: null };
let csvPreviewRows = []; // { normalized, duplicate }[] - only successfully-normalized rows
let csvSkippedCount = 0; // rows that failed to normalize (bad date/amount)
// Decided once per file from the whole amount column, not per value: "1.234"
// is 1.234 in the US and 1234 in Europe, and only the rest of the column can
// say which. Null means the column carried no evidence, and every parse then
// keeps the US reading it has always had.
let csvConvention = null;
let csvLastImportedIds = []; // this session's last import - Undo target
// Income from the same import lands in account_activity, not expenses, so
// Undo has to track both id sets to take the whole import back out.
let csvLastImportedActivityIds = [];

function resetCsvImportState() {
  csvHeaders = []; csvDataRows = []; csvWorkbook = null;
  csvMapping = { dateCol: null, amountCol: null, descCol: null, categoryCol: null };
  csvPreviewRows = []; csvSkippedCount = 0; csvLastImportedIds = []; csvLastImportedActivityIds = [];
  $("csvFileInput").value = "";
  $("csvFileError").textContent = "";
  $("csvSheetPicker").classList.add("hidden");
  $("csvStep1").classList.remove("hidden");
  $("csvStep2").classList.add("hidden");
  $("csvStep3").classList.add("hidden");
  $("csvStep4").classList.add("hidden");
}
$("openCsvImportBtn").onclick = () => {
  resetCsvImportState();
  openModal("csvImportModal");
};
$("csvImportClose").onclick = () => closeModal("csvImportModal");
$("csvImportDone").onclick = () => closeModal("csvImportModal");

function csvColumnOptions(selectedIdx) {
  return `<option value="">None</option>` +
    csvHeaders.map((h, i) => `<option value="${i}" ${i === selectedIdx ? "selected" : ""}>${esc(h || `Column ${i + 1}`)}</option>`).join("");
}

// Everything downstream works on a plain array of rows, so a new file type
// only has to produce that. PapaParse auto-detects the delimiter, which covers
// tab- and semicolon-separated exports for free; Excel needs the same on-demand
// library the Excel export uses.
const isSpreadsheetFile = (file) => /\.(xlsx|xlsm|xlsb|xls)$/i.test(file.name);

// Kept as the workbook itself, not pre-extracted rows, ONLY while a sheet
// picker is on screen for a multi-tab file - reading a sheet is cheap, so
// there is no reason to re-read the File object when the user switches tabs.
// Cleared by resetCsvImportState.
let csvWorkbook = null;

function rowsFromSheet(XLSX, wb, sheetName) {
  const rows = XLSX.utils.sheet_to_json(wb.Sheets[sheetName], { header: 1, raw: false, defval: "" });
  return rows.filter((r) => r.some((cell) => String(cell).trim() !== ""));
}

// For a single-sheet file (the common case) this returns rows directly, same
// as before. For a workbook with more than one sheet it returns the workbook
// itself instead of guessing which tab has the real data - a silent "read the
// first tab" was tried and rejected: a real bank/broker export routinely puts
// a summary or disclosures page first, which would import as nonsense with no
// visible sign anything was wrong.
async function rowsFromFile(file) {
  if (isSpreadsheetFile(file)) {
    const XLSX = await loadSpreadsheetLib();
    const wb = XLSX.read(await file.arrayBuffer(), { type: "array" });
    if (!wb.SheetNames.length) throw new Error("This workbook has no sheets.");
    if (wb.SheetNames.length === 1) return { rows: rowsFromSheet(XLSX, wb, wb.SheetNames[0]) };
    return { workbook: wb, sheetNames: wb.SheetNames };
  }
  const text = await file.text();
  const result = Papa.parse(text, { skipEmptyLines: true });
  if (result.errors?.length && !(result.data || []).length) throw new Error("Couldn't read this file. Save it as CSV and try again.");
  return { rows: result.data || [] };
}

// The shared tail of both paths: validate the row count, guess the column
// mapping, and move to the mapping step. Split out so the direct
// single-sheet/CSV path and "Continue" from the sheet picker land in exactly
// the same place.
function proceedWithRows(rows) {
  if (!rows.length) {
    $("csvFileError").textContent = "This file has no rows.";
    $("csvFileInput").value = "";
    return;
  }
  if (rows.length - 1 > CSV_MAX_ROWS) {
    $("csvFileError").textContent = `This file has more than ${CSV_MAX_ROWS.toLocaleString()} rows, split it into smaller files.`;
    $("csvFileInput").value = "";
    return;
  }
  // A file with NO header row - Wells Fargo exports this way - would
  // otherwise have its first real transaction consumed as a header and
  // silently dropped, on top of leaving every column unmapped. Detected
  // rather than asked about: if row 0 itself carries a readable date AND a
  // readable amount, it is data, not names.
  const headerless = looksLikeDataRow(rows[0]);
  csvHeaders = headerless ? rows[0].map((_, i) => `Column ${i + 1}`) : rows[0];
  csvDataRows = headerless ? rows : rows.slice(1);
  // Data rows are passed in so the mapping can fall back to the VALUES for
  // anything the column names did not resolve, which is the only thing a
  // headerless file has to go on.
  csvMapping = guessColumnMapping(csvHeaders, csvDataRows);
  $("csvMapDate").innerHTML = csvColumnOptions(csvMapping.dateCol);
  $("csvMapAmount").innerHTML = csvColumnOptions(csvMapping.amountCol);
  $("csvMapDebit").innerHTML = csvColumnOptions(csvMapping.debitCol);
  $("csvMapCredit").innerHTML = csvColumnOptions(csvMapping.creditCol);
  $("csvMapDesc").innerHTML = csvColumnOptions(csvMapping.descCol);
  $("csvMapCategory").innerHTML = csvColumnOptions(csvMapping.categoryCol);
  // A file with separate money-out/money-in columns states the direction
  // by which column a value sits in, so the sign question does not apply
  // and asking it would only confuse.
  const hasPair = csvMapping.debitCol != null && csvMapping.creditCol != null;
  $("csvDebitCreditCols").classList.toggle("hidden", !hasPair);
  $("csvAmountCol").classList.toggle("hidden", hasPair);
  $("csvFlipSignLabel").classList.toggle("hidden", hasPair);
  // Establish the file's number convention before anything parses an amount,
  // so the sign guess and every previewed row read the column the same way.
  csvConvention = detectNumberConvention(
    csvDataRows.flatMap((r) => [
      csvMapping.amountCol != null ? r[csvMapping.amountCol] : null,
      csvMapping.debitCol != null ? r[csvMapping.debitCol] : null,
      csvMapping.creditCol != null ? r[csvMapping.creditCol] : null,
    ])
  );
  $("csvFlipSign").checked = !hasPair && guessSignConvention(csvDataRows, csvMapping, csvConvention);
  // Default to whichever reading the file itself supports: a pair or a
  // signed column can carry both directions, so start on "both".
  $("csvRowKind").value = "auto";
  updateCsvRowKindHint();
  const spendable = accounts.filter((a) => !NON_SPENDABLE_ACCOUNT_TYPES.has(a.type) && !a.archived_at);
  $("csvAccount").innerHTML = spendable.length
    ? spendable.map((a) => `<option value="${a.id}">${esc(acctLabel(a))}</option>`).join("")
    : `<option value="">No account available, add one first</option>`;
  $("csvSheetPicker").classList.add("hidden");
  $("csvStep1").classList.add("hidden");
  $("csvStep2").classList.remove("hidden");
}

$("csvFileInput").onchange = async () => {
  const file = $("csvFileInput").files[0];
  $("csvFileError").textContent = "";
  $("csvSheetPicker").classList.add("hidden");
  csvWorkbook = null;
  if (!file) return;
  if (file.size > CSV_MAX_FILE_BYTES) {
    $("csvFileError").textContent = `File is too large (max ${CSV_MAX_FILE_BYTES / 1024 / 1024}MB).`;
    $("csvFileInput").value = "";
    return;
  }
  let parsed;
  try {
    parsed = await rowsFromFile(file);
  } catch (err) {
    $("csvFileError").textContent = isSpreadsheetFile(file)
      ? `Could not read this Excel file (${err.message}). Saving it as CSV from Excel will always work.`
      : err.message;
    $("csvFileInput").value = "";
    return;
  }
  if (parsed.workbook) {
    // More than one tab: ask which one has the transactions rather than
    // guessing. Stays on step 1 until the user picks and continues.
    csvWorkbook = parsed.workbook;
    $("csvSheetSelect").innerHTML = parsed.sheetNames
      .map((name, i) => `<option value="${i}">${esc(name)}</option>`).join("");
    $("csvSheetPicker").classList.remove("hidden");
    return;
  }
  proceedWithRows(parsed.rows);
};

$("csvSheetContinueBtn").onclick = async () => {
  if (!csvWorkbook) return;
  const XLSX = await loadSpreadsheetLib(); // already resolved and cached by rowsFromFile
  const sheetName = csvWorkbook.SheetNames[Number($("csvSheetSelect").value)];
  proceedWithRows(rowsFromSheet(XLSX, csvWorkbook, sheetName));
};

$("csvStep2Back").onclick = () => {
  $("csvStep2").classList.add("hidden");
  $("csvStep1").classList.remove("hidden");
};

// Says, in words, what the chosen option will actually do to this file -
// the difference between "both" and "only what I spent" is not obvious from
// the labels alone when a file contains a mix.
function updateCsvRowKindHint() {
  const hint = {
    auto: "Each row is read as money out or money in, whichever it is.",
    expense: "Only money going out is brought in. Anything you were paid is skipped.",
    income: "Only money coming in is brought in. Anything you spent is skipped.",
  };
  $("csvRowKindHint").textContent = hint[$("csvRowKind").value] || "";
}
$("csvRowKind").onchange = updateCsvRowKindHint;

$("csvStep2Next").onclick = () => {
  const num = (id) => ($(id).value !== "" ? Number($(id).value) : null);
  const dateCol = num("csvMapDate");
  const usingPair = !$("csvDebitCreditCols").classList.contains("hidden");
  const amountCol = usingPair ? null : num("csvMapAmount");
  const debitCol = usingPair ? num("csvMapDebit") : null;
  const creditCol = usingPair ? num("csvMapCredit") : null;

  if (dateCol == null) { flagField("csvMapDate"); return toast("Pick which column holds the date"); }
  if (!usingPair && amountCol == null) { flagField("csvMapAmount"); return toast("Pick which column holds the amount"); }
  if (usingPair && debitCol == null && creditCol == null) {
    flagField(["csvMapDebit", "csvMapCredit"]);
    return toast("Pick at least one of the money-out or money-in columns");
  }
  if (!$("csvAccount").value) { flagField("csvAccount"); return toast("Pick which account this file is for"); }

  csvMapping = {
    dateCol, amountCol, debitCol, creditCol,
    descCol: num("csvMapDesc"),
    categoryCol: num("csvMapCategory"),
  };
  const flipSign = $("csvFlipSign").checked;
  const rowKind = $("csvRowKind").value;

  csvPreviewRows = [];
  csvSkippedCount = 0;
  for (const raw of csvDataRows) {
    const normalized = normalizeRow(raw, csvMapping, { flipSign, rowKind, convention: csvConvention });
    if (!normalized) { csvSkippedCount++; continue; }
    // Each kind is checked against its own table: spending against expenses,
    // money in against the income already recorded. Income was once checked
    // against nothing, so importing the same statement twice doubled every
    // paycheck on it with nothing flagged.
    const duplicate = normalized.kind === "income"
      ? isLikelyDuplicate({ ...normalized, description: normalized.description || IMPORTED_INCOME_DESCRIPTION },
          accountActivity.filter((a) => a.kind === "income"))
      : isLikelyDuplicate(normalized, allExpenses);
    // Resolve the category HERE, not at commit. The confirm step used to
    // auto-categorize silently, so someone importing 200 bank rows - which
    // usually carry no category column at all - reviewed a list with no
    // categories on it, confirmed, and only then found out what was guessed.
    // Deciding it now means the preview shows the real outcome and the
    // summary can say how many will land uncategorized, which is the one
    // thing worth knowing before importing rather than after.
    const resolvedCategory = normalized.kind === "expense"
      ? (normalized.category || categorize(normalized.description || "", userRules) || null)
      : null;
    csvPreviewRows.push({ normalized, duplicate, resolvedCategory });
  }

  const dupCount = csvPreviewRows.filter((r) => r.duplicate).length;
  const uncategorized = csvPreviewRows.filter((r) => r.normalized.kind === "expense" && !r.resolvedCategory).length;
  const incomeCount = csvPreviewRows.filter((r) => r.normalized.kind === "income").length;
  const spendCount = csvPreviewRows.length - incomeCount;
  const parts = [];
  if (spendCount) parts.push(`${spendCount} thing${spendCount === 1 ? "" : "s"} you spent`);
  if (incomeCount) parts.push(`${incomeCount} payment${incomeCount === 1 ? "" : "s"} you received`);
  $("csvPreviewSummary").textContent =
    (parts.length ? `Found ${parts.join(" and ")}.` : "Nothing usable found in this file.") +
    (dupCount ? ` ${dupCount} look${dupCount === 1 ? "s" : ""} like something you already have.` : "") +
    (csvSkippedCount ? ` ${csvSkippedCount} row${csvSkippedCount === 1 ? " was" : "s were"} skipped, no readable date or amount, or pointing the other way.` : "") +
    // Stated up front because the fix is cheap BEFORE importing (tick fewer
    // rows, or add a keyword first) and tedious after: finding the
    // uncategorized ones among hundreds of new rows is its own chore.
    (uncategorized ? ` ${uncategorized} ${uncategorized === 1 ? "has" : "have"} no category yet, you can set ${uncategorized === 1 ? "it" : "them"} in bulk from Recent History after importing.` : "");

  $("csvPreviewList").innerHTML = csvPreviewRows.length
    ? csvPreviewRows.map((r, i) => `
      <div class="exp" style="cursor:default">
        <div style="display:flex;align-items:center;gap:8px;min-width:0">
          <input type="checkbox" class="csv-row-select" data-csv-idx="${i}" ${r.duplicate ? "" : "checked"} style="width:auto;flex-shrink:0" />
          <div style="min-width:0">
            <div>${esc(r.normalized.description || "(no description)")}${r.duplicate ? ` <span class="muted" style="font-size:12px">you may already have this</span>` : ""}</div>
            <div class="meta">${r.normalized.occurred_at}${r.normalized.kind === "income" ? " · money in" : ""}${r.normalized.kind === "expense" ? (r.resolvedCategory ? " · " + esc(r.resolvedCategory) : ` · <span style="color:var(--warn)">no category</span>`) : ""}</div>
          </div>
        </div>
        <span class="amt" style="color:${r.normalized.kind === "income" ? "var(--ok)" : "var(--text)"}">${r.normalized.kind === "income" ? "+" : ""}${fmt(r.normalized.amount)}</span>
      </div>`).join("")
    : `<p class="muted">No valid rows found in this file.</p>`;

  $("csvStep2").classList.add("hidden");
  $("csvStep3").classList.remove("hidden");
};

$("csvStep3Back").onclick = () => {
  $("csvStep3").classList.add("hidden");
  $("csvStep2").classList.remove("hidden");
};

$("csvImportConfirm").onclick = async () => {
  const checkedIdx = new Set(
    [...document.querySelectorAll(".csv-row-select:checked")].map((el) => Number(el.dataset.csvIdx))
  );
  const toImport = csvPreviewRows.filter((_, i) => checkedIdx.has(i));
  if (!toImport.length) return toast("Nothing checked to import");

  if (toImport.length > CSV_MAX_IMPORT_ROWS) {
    return toast(`That is ${toImport.length.toLocaleString()} rows. Import at most ${CSV_MAX_IMPORT_ROWS.toLocaleString()} at a time, for example a year at a time.`, "error");
  }

  const accountId = $("csvAccount").value;
  const importAccount = accounts.find((a) => a.id === accountId);
  // Same stale-picker guard as Quick Add: an account deleted or archived on
  // another device would otherwise throw on .type and Import would look dead.
  if (!importAccount || importAccount.archived_at) {
    flagField("csvAccount", "That account is no longer available. Pick another one.");
    return toast("That account is no longer available", "error");
  }
  const paymentType = importAccount.type;

  const rows = toImport.filter((r) => r.normalized.kind === "expense").map((r) => ({
    amount: r.normalized.amount,
    description: r.normalized.description,
    merchant: null,
    // The value the preview already showed, never recomputed - two
    // calculations of one thing is how a preview and its result drift apart.
    category: r.resolvedCategory,
    payment_type: paymentType,
    account_id: accountId,
    occurred_at: r.normalized.occurred_at,
    source: "import",
  }));
  // Income lands in account_activity, the same table autoLogDueIncome()
  // writes to, so an imported paycheck shows up in Recent History and in
  // income-vs-expense exactly like one the app logged itself.
  //
  // **Deliberately does NOT move a balance**, for the identical reason
  // the expense side above does not: these already happened, and the
  // account's real balance already includes them. Crediting them again would
  // count the money twice. See the project notes' note on the import path.
  // source "import" is what tells undo (and the balance check) that this
  // row moved nothing, the same marker the expense rows carry. Without it,
  // undoing one imported paycheck from Recent History took its amount out of
  // an account it had never been added to.
  const incomeRows = toImport.filter((r) => r.normalized.kind === "income").map((r) => ({
    kind: "income",
    description: r.normalized.description || IMPORTED_INCOME_DESCRIPTION,
    amount: r.normalized.amount,
    occurred_at: r.normalized.occurred_at,
    account_id: accountId,
    source: "import",
  }));

  // The spending and the money in are saved as ONE transaction: all of it, or
  // none of it. They were separate batches of 500, so a dropped connection
  // part way through left some of a file imported, and trying again added the
  // part that had already landed a second time.
  $("csvImportConfirm").disabled = true;
  csvLastImportedIds = [];
  csvLastImportedActivityIds = [];
  const steps = [];
  if (rows.length) steps.push({ op: "insert", table: "expenses", rows });
  if (incomeRows.length) steps.push({ op: "insert", table: "account_activity", rows: incomeRows });
  // Activity is reloaded below with everything else, so not twice.
  const { data, message } = await moneyTx(steps, { reloadActivity: false });
  if (message) {
    // moneyRefusal() already says whether anything was saved, including the
    // one case where that is not known (no answer came back).
    $("csvImportConfirm").disabled = false;
    flagField("csvAccount");
    return toast(message, "error");
  }
  steps.forEach((step, i) => {
    const ids = data?.[i]?.ids || [];
    if (step.table === "expenses") csvLastImportedIds = ids;
    else csvLastImportedActivityIds = ids;
  });
  $("csvImportConfirm").disabled = false;

  await loadExpenses();
  await loadAccountActivity();
  const spent = csvLastImportedIds.length;
  const got = csvLastImportedActivityIds.length;
  const summary = [
    spent ? `${spent} thing${spent === 1 ? "" : "s"} you spent` : null,
    got ? `${got} payment${got === 1 ? "" : "s"} you received` : null,
  ].filter(Boolean).join(" and ");
  $("csvImportSummary").textContent = `Added ${summary}.`;
  $("csvStep3").classList.add("hidden");
  $("csvStep4").classList.remove("hidden");
  toast(`Added ${summary} ✓`);
};

$("csvUndoImportBtn").onclick = async () => {
  if (!csvLastImportedIds.length && !csvLastImportedActivityIds.length) return;
  if (!(await confirmModal("This takes back out everything this import added.", { title: "Undo this import?" }))) return;
  // One transaction, the same as the import. Nothing needs a balance
  // correction, because importing never applied one. The ids travel in the
  // request body rather than the address, which a long import's ids outgrew.
  const steps = [];
  if (csvLastImportedIds.length) steps.push({ op: "delete", table: "expenses", ids: csvLastImportedIds });
  if (csvLastImportedActivityIds.length) steps.push({ op: "delete", table: "account_activity", ids: csvLastImportedActivityIds });
  const { message } = await moneyTx(steps);
  if (message) return toast(`Cannot undo the import. ${message}`, "error");
  csvLastImportedIds = [];
  csvLastImportedActivityIds = [];
  await loadExpenses();
  closeModal("csvImportModal");
  toast("Import undone");
};

// ---- EXPENSE LIST ----------------------------------------------------------
// Shared row template + click-to-edit wiring for any expense/transaction
// list - the Log page's Recent History (expenses + account_activity
// merged, see recentTransactions below) and the Reports page's per-month
// expense log (expenses only) both use this, scoped to their own container
// so the two lists (each with their own `rows` array/index) never cross-wire.
// A row from `account_activity` carries a `kind` field expense rows never
// have (no such column on `expenses`) - that's what tells the two apart
// here, rather than a separate flag threaded through every caller.
// Every row gets an undo icon (↶, not the delete "x" - undoing reverses
// the underlying money movement, it doesn't just remove a line item; and
// not a full-circle arrow like ↺/⟲, which reads as "refresh" rather than
// "undo") so a mistake - a miskeyed expense, a balance adjustment
// fat-fingered, a payment made against the wrong debt - can be corrected
// from the list directly instead of hunting down the right form to
// reverse it by hand. See undoTransaction() below.
// `selectable` (Recent History only, not the Reports month log - see
// callers) adds a checkbox to expense rows for bulkApplyBtn/bulkClearBtn
// below; account_activity rows never get one, since category doesn't
// apply to them. selectedTxnIds is checked, not just set, on render so a
// selection already made survives a re-render from a filter change.
function renderExpenseList(containerId, rows, emptyMsg, { selectable = false, hideTrip = false, account = false } = {}) {
  const el = $(containerId);
  if (!rows.length) { el.innerHTML = `<p class="muted">${emptyMsg}</p>`; return; }
  el.innerHTML = rows.map((r, i) => r.kind ? `
    <div class="exp" data-idx="${i}" style="cursor:default">
      <div>
        <div>${esc(r.description)}</div>
        <div class="meta">${r.occurred_at} · ${account ? esc(acctName(r.account_id) || "No account") : ACTIVITY_LABEL[r.kind] || "Account activity"}</div>
      </div>
      <span class="amt">${NON_UNDOABLE_ACTIVITY_KINDS.has(r.kind) ? "" : fmt(Math.abs(r.amount))}${
        NON_UNDOABLE_ACTIVITY_KINDS.has(r.kind)
          ? ""
          : `<button type="button" class="x" data-undo-idx="${i}" style="margin-left:8px" aria-label="Undo ${esc(r.description)}">↶</button>`
      }</span>
    </div>` : `
    <div class="exp" data-idx="${i}">
      <div style="display:flex;align-items:center;gap:8px;min-width:0">
        ${selectable ? `<input type="checkbox" class="txn-select" data-sel-idx="${i}" style="width:auto;flex-shrink:0" ${selectedTxnIds.has(r.id) ? "checked" : ""} />` : ""}
        <div style="min-width:0">
          <div>${esc(r.description || r.merchant || "(no description)")}</div>
          <div class="meta">${r.occurred_at} · ${esc(r.category || "Uncategorized")}${r.payment_type ? " · " + accountTypeLabel(r.payment_type) : ""}${acctName(r.account_id) ? " · " + esc(acctName(r.account_id)) : ""}${!hideTrip && tripName(r.trip_id) ? " · Trip: " + esc(tripName(r.trip_id)) : ""}${originalAmountLabel(r) ? " · " + esc(originalAmountLabel(r)) : ""}</div>
        </div>
      </div>
      <span class="amt">${fmt(r.amount)}<button type="button" class="x" data-undo-idx="${i}" style="margin-left:8px" aria-label="Undo ${esc(r.description || r.merchant || "this entry")}">↶</button></span>
    </div>`).join("");
  el.querySelectorAll(".exp").forEach((rowEl) => {
    const row = rows[Number(rowEl.dataset.idx)];
    if (row.kind) return; // account activity - informational only, nothing to edit (but still undoable)
    rowEl.onclick = () => openEdit(row);
  });
  el.querySelectorAll("[data-undo-idx]").forEach((undoEl) => {
    undoEl.onclick = (ev) => {
      ev.stopPropagation(); // don't also trigger the row's openEdit click
      undoTransaction(rows[Number(undoEl.dataset.undoIdx)]);
    };
  });
  el.querySelectorAll(".txn-select").forEach((cb) => {
    cb.onclick = (ev) => ev.stopPropagation(); // don't also trigger the row's openEdit click
    cb.onchange = () => {
      const row = rows[Number(cb.dataset.selIdx)];
      if (cb.checked) selectedTxnIds.add(row.id); else selectedTxnIds.delete(row.id);
      updateBulkActionBar();
    };
  });
}

// Selected ids persist across a Recent History re-render (filter
// change, new data) - cleared only by Clear, a successful Apply, or
// signing out. Keyed by expenses.id, so it only ever holds expense rows,
// never account_activity ones (see renderExpenseList above).
let selectedTxnIds = new Set();
function updateBulkActionBar() {
  const n = selectedTxnIds.size;
  $("bulkActionBar").classList.toggle("hidden", n === 0);
  $("bulkSelectedCount").textContent = `${n} selected`;
}
$("bulkClearBtn").onclick = () => { selectedTxnIds.clear(); renderRecentTransactions(); };
// Deletes every ticked expense and reverses its balance effect, the same
// thing undoExpense does one row at a time. Only expenses can be ticked
// (account_activity rows have no checkbox), so there is no activity case here.
$("bulkDeleteBtn").onclick = async () => {
  if (!selectedTxnIds.size) return;
  const rows = allExpenses.filter((e) => selectedTxnIds.has(e.id));
  if (!rows.length) return;
  const refusal = expenseRemovalRefusal(rows);
  if (refusal) return toast(refusal, "error");
  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  const n = rows.length;
  const imported = rows.filter(isImported).length;
  const ok = await confirmModal(
    `This deletes ${n} expense${n === 1 ? "" : "s"} totalling ${fmt(total)} and puts that money back on the accounts they came from.`
      + (imported ? ` ${imported} of them came from an imported file, so ${imported === 1 ? "its" : "their"} balance is left alone.` : "")
      + " You can undo this straight afterwards.",
    { title: `Delete ${n} expense${n === 1 ? "" : "s"}?`, confirmLabel: "Delete" }
  );
  if (!ok) return;
  $("bulkDeleteBtn").disabled = true;
  // Each delete expects the row to hold what this device shows, so an
  // expense edited or removed elsewhere refuses the batch instead of putting
  // the wrong amount back. The rows and the money move together or not at all.
  const steps = rows.map((r) => ({ op: "delete", table: "expenses", id: r.id, expect: { amount: r.amount, account_id: r.account_id } }));
  for (const [accountId, amount] of netAmountByAccount(rows)) steps.push(...chargeSteps(accountId, amount, -1));
  const { message } = await moneyTx(steps);
  $("bulkDeleteBtn").disabled = false;
  if (message) { flagField("bulkCategorySelect"); await loadExpenses(); return toast(message, "error"); }
  selectedTxnIds.clear();
  await loadAssets(); await loadDebts(); await loadExpenses();
  const what = `${n} expense${n === 1 ? "" : "s"}`;
  toast(`Deleted ${what}`, "info", { label: "Undo", onAction: () => restoreDeletedExpenses(rows, what) });
};

// The batch counterpart to restoreDeletedExpense(). Three things make this the
// same problem rather than N copies of the single-row one:
//
// The balance is NETTED per account, by the same netAmountByAccount() the
// delete used, which gives exactly one balance step per account in both
// directions.
//
// The GUARD is netted too, and for free: assetDeltaError() and
// creditLimitError() each already net a whole deltas array per asset and per
// liability before judging it, so the batch is checked as the single end state
// it really is rather than row by row. Checked before anything goes back, same
// ordering rule as the single-row restore.
//
// The rows and the money are ONE transaction, so a batch can never come back
// half restored, or restored with its money left out. An all-imported batch
// nets to an empty map, which correctly means no guard and no balance
// movement at all.
async function restoreDeletedExpenses(rows, what) {
  const net = [...netAmountByAccount(rows)];
  const blocked =
    assetDeltaError(net.map(([accountId, amount]) => ({ accountId, amount, sign: -1 })))
    || chargeRefusalReason(net.map(([accountId, amount]) => ({ accountId, amount, sign: +1 })))
    || owedFloorError(net.map(([accountId, amount]) => ({ accountId, amount, sign: +1 })));
  if (blocked) { toast(`Cannot undo. ${blocked}`, "error"); return; }
  const restoreRows = await withLiveTrips(rows);
  const { message } = await moneyTx([
    { op: "insert", table: "expenses", rows: restoreRows },
    ...net.flatMap(([accountId, amount]) => chargeSteps(accountId, amount, +1)),
  ]);
  if (message) { toast(`Cannot undo. ${message}`, "error"); return; }
  await loadAssets(); await loadDebts(); await loadExpenses();
  toast(`Restored ${what}`);
}

$("bulkApplyBtn").onclick = async () => {
  const category = $("bulkCategorySelect").value;
  if (!category || !selectedTxnIds.size) return;
  $("bulkApplyBtn").disabled = true;
  // Category never factors into a balance (see
  // editSave above) - a plain category update needs no asset/liability
  // recalculation, unlike a full single-row edit.
  const { error } = await sb.from("expenses").update({ category }).in("id", [...selectedTxnIds]);
  $("bulkApplyBtn").disabled = false;
  if (error) return toast(dbMessage(error));
  const n = selectedTxnIds.size;
  selectedTxnIds.clear();
  await loadExpenses();
  toast(`Recategorized ${n} expense${n === 1 ? "" : "s"} to ${category}`);
};

// Reverses a transaction picked from Recent History (or the Reports
// monthly log, which shares this same list renderer) - an expense gets
// deleted with its asset/liability effect reversed, exactly like the edit
// modal's Delete button; an account_activity row (a balance adjustment or
// a liability payment) has no edit modal at all, so this is the only way
// to correct one short of manually reversing it by hand. Confirmed first
// via confirmModal, same bar as account deletion - reversing real money
// movement deserves a real confirmation, not a stray-tap accident.
async function undoTransaction(row) {
  const isActivity = !!row.kind;
  const desc = isActivity ? row.description : (row.description || row.merchant || "this expense");
  const refusal = isActivity ? null : expenseRemovalRefusal([row]);
  if (refusal) return toast(refusal, "error");
  const ok = await confirmModal(
    `This reverses "${desc}" (${fmt(Math.abs(row.amount))}). This can't be undone.`,
    { title: isActivity ? "Undo this activity?" : "Undo this expense?", confirmLabel: "Undo" }
  );
  if (!ok) return;
  if (isActivity) await undoActivity(row);
  else await undoExpense(row);
}

async function undoExpense(row) {
  // A CSV-imported row never applied a delta when it was created (see
  // csvImport: an imported row is history that already happened, so the real
  // balance already includes it). Reversing one here would ADD money that was
  // never subtracted, inventing it out of nothing.
  const refusal = expenseRemovalRefusal([row]);
  if (refusal) return toast(refusal, "error");
  const { message } = await moneyTx([
    { op: "delete", table: "expenses", id: row.id, expect: { amount: row.amount, account_id: row.account_id } },
    ...(isImported(row) ? [] : chargeSteps(row.account_id, Number(row.amount), -1)),
  ]);
  if (message) { await loadExpenses(); return toast(message, "error"); }
  await loadAssets(); await loadDebts(); await loadExpenses();
  toast("Expense undone");
}

const isImported = (row) => row.source === "import";
// Expenses being put back keep their trip unless the database says that trip
// is gone. A trip deleted in the meantime would otherwise refuse the whole
// undo over a label, and the money with it. Asked rather than judged from
// this device's list, which can be missing a trip made on another device:
// dropping that label would quietly take the expense off a trip that exists.
// A failed check keeps every label, since none is known to be gone.
async function withLiveTrips(rows) {
  const unknown = [...new Set(rows.map((r) => r.trip_id).filter((id) => id && !tripById(id)))];
  if (!unknown.length) return rows;
  const { data, error } = await sb.from("trips").select("id").in("id", unknown);
  if (error) return rows;
  const live = new Set((data || []).map((t) => t.id));
  return rows.map((r) => (r.trip_id && !tripById(r.trip_id) && !live.has(r.trip_id) ? { ...r, trip_id: null } : r));
}

// Sums the rows to reverse per ACCOUNT before touching any balance, so a
// batch makes one balance step per account rather than one per row.
function netAmountByAccount(rows) {
  const net = new Map();
  for (const r of rows) {
    if (!r.account_id || isImported(r)) continue;
    net.set(r.account_id, (net.get(r.account_id) || 0) + Number(r.amount));
  }
  return net;
}

// account_activity rows carry a SIGNED amount for asset_adjust (see
// activityStep) so reversing one is always "subtract whatever the original
// delta was from the current value" - correct regardless of whether the
// original action was an add, a subtract, or a direct "set", and correct
// regardless of what's happened to the balance since. A liability_payment's
// amount is always positive and always moved money the same direction (out
// of the asset, off the liability), so undoing it is just adding that amount
// back to both.
//
// Every branch builds its reversal as STEPS and the history row's own delete
// is the last of them, all ONE transaction. That delete EXPECTS the row's
// amount, so an undo already done on another device, or by a second tap,
// finds nothing to delete and reverses nothing. Before this, a reversal could
// land while the row's delete failed, and undoing the row again reversed the
// money twice.
async function undoActivity(row) {
  const steps = [];
  let after = null; // work that reads the result, run once the transaction is in
  if (row.kind === "asset_adjust") {
    const account = accounts.find((a) => a.id === row.account_id);
    // Through the account when there is one; otherwise straight to the asset
    // the row names, which is how a correction to something with no account
    // (a house) is recorded.
    const asset = account ? assets.find((a) => a.id === account.linked_asset_id)
      : row.asset_id ? assets.find((a) => a.id === row.asset_id) : null;
    if (!asset) return toast("Can't undo, what this changed is no longer here.");
    if (cents(Number(asset.value) - Number(row.amount)) < 0) return toast(`Can't undo, would take ${asset.name} below $0.`);
    steps.push(assetMove(asset, -Number(row.amount), { floor: 0 }));
  } else if (row.kind === "owed_adjust") {
    // Signed delta, same convention as asset_adjust - reversing is always
    // "subtract what was applied," correct whether the original correction
    // raised the balance (a missed charge, an interest charge) or lowered it.
    const debt = row.liability_id ? debts.find((d) => d.id === row.liability_id) : null;
    if (!debt) return toast("Cannot undo this, what you owed is no longer there.");
    if (cents(Number(debt.balance) - Number(row.amount)) < 0) return toast(`Can't undo, would take ${debt.name} below $0 owed.`);
    steps.push(debtMove(debt, -Number(row.amount)));
  } else if (row.kind === "liability_payment") {
    const account = accounts.find((a) => a.id === row.account_id);
    const asset = account ? assets.find((a) => a.id === account.linked_asset_id) : null;
    const debt = row.liability_id ? debts.find((d) => d.id === row.liability_id) : null;
    if (!asset || !debt) return toast("Cannot undo this, the account or debt it belonged to is no longer there.");
    steps.push(assetMove(asset, Number(row.amount)), debtMove(debt, Number(row.amount)));
  } else if (row.kind === "contribution") {
    // Unlike asset_adjust, this goes straight to asset_id - a contribution
    // is logged against the specific investment asset directly (most are
    // standalone, no account to indirect through via account_id at all;
    // see 42_contribution_tracking.sql). amount is always positive (a
    // contribution only ever adds money in), so undoing is always a
    // straight subtraction, never a sign-dependent one like asset_adjust's.
    const asset = row.asset_id ? assets.find((a) => a.id === row.asset_id) : null;
    if (!asset) return toast("Can't undo, the investment no longer exists.");
    // A contribution recorded from a PURCHASE never moved the asset's own
    // value - the money is in the holding, and syncParentAssetValue recomputes
    // the parent from its holdings regardless - so removing the row is the
    // whole reversal. It is also the honest escape for the one case the app
    // cannot see: money moved in from another retirement account is a rollover,
    // not a contribution, and should not count against the year.
    //
    // Read from the row's OWN source column (80_account_activity_source.sql),
    // not inferred from whether the asset still has holdings. That inference
    // was a proxy for a past fact and flipped with present state: delete the
    // holding a contribution paid for and undo would subtract its amount from
    // the parent's typed-in value, money that had already gone with the
    // holding.
    if (row.source === "holding_purchase") {
      const { message } = await moneyTx([{ op: "delete", table: "account_activity", id: row.id, expect: { amount: row.amount } }]);
      if (message) return toast(undoRefusal(message), "error");
      renderRecentTransactions();
      renderInvestments();
      return toast("Removed from this year's total");
    }
    if (cents(Number(asset.value) - Number(row.amount)) < 0) return toast(`Can't undo, would take ${asset.name} below $0.`);
    steps.push(assetMove(asset, -Number(row.amount), { floor: 0 }));
    after = () => syncParentAssetValue(asset.parent_asset_id); // no-op unless asset is itself a holding
  } else if (row.kind === "transfer") {
    // Reverses both legs - money goes back from the receiving asset
    // (related_account_id) to the funding asset (account_id), the exact
    // mirror of the original transfer.
    const fromAccount = accounts.find((a) => a.id === row.account_id);
    const toAccount = accounts.find((a) => a.id === row.related_account_id);
    const fromAsset = fromAccount ? assets.find((a) => a.id === fromAccount.linked_asset_id) : null;
    const toAsset = toAccount ? assets.find((a) => a.id === toAccount.linked_asset_id) : null;
    if (!fromAsset || !toAsset) return toast("Can't undo, one of the accounts no longer exists.");
    if (cents(Number(toAsset.value) - Number(row.amount)) < 0) return toast(`Can't undo, would take ${toAsset.name} below $0.`);
    steps.push(assetMove(toAsset, -Number(row.amount), { floor: 0 }), assetMove(fromAsset, Number(row.amount)));
  } else if (row.kind === "holding_sale") {
    // Selling moved FOUR things: a holding_sales row recording the realized
    // gain, the holding's own quantity and blended cost basis, the proceeds
    // into an account, and this history row. Before this branch existed the
    // undo fell through the whole chain and deleted ONLY this row, so the
    // shares stayed sold, the proceeds stayed spent-able, the realized gain
    // stayed counted, and the one visible trace of it disappeared - an undo
    // that made the record wrong instead of putting it back. All four now go
    // back in one transaction.
    //
    // account_activity does not carry the quantity or the basis removed, so
    // the matching holding_sales row is what makes a real reversal possible.
    const sales = holdingSales.filter((sale) =>
      sale.asset_id === row.asset_id &&
      sale.sold_on === row.occurred_at &&
      Math.abs(Number(sale.proceeds) - Number(row.amount)) < 0.005);
    // Exactly one, or nothing - the same rule selectAccountFromText applies.
    // Two identical sales of the same holding on one day are genuinely
    // ambiguous, and reversing the wrong one silently is worse than saying so.
    if (sales.length !== 1) {
      return toast(sales.length
        ? "Can't undo automatically, there is more than one identical sale that day. Adjust the holding by hand."
        : "Can't undo, the record of this sale is no longer there.");
    }
    const sale = sales[0];
    const holding = assets.find((a) => a.id === row.asset_id);
    if (!holding) return toast("Can't undo, that holding no longer exists.");

    // A sale with no account moved no money, so there is no balance to put
    // back and no account to resolve - only the shares and the realized gain.
    // Its history row exists precisely so that case is still undoable.
    const account = row.account_id ? accounts.find((a) => a.id === row.account_id) : null;
    const asset = account ? assets.find((a) => a.id === account.linked_asset_id) : null;
    if (row.account_id && !asset) return toast("Can't undo, the account the money went into no longer exists.");
    // Putting the shares back means taking the proceeds back out, and that
    // money may already have been spent. Refused rather than floored, the same
    // way every other reversal in this file refuses rather than destroying the
    // difference.
    if (asset && cents(Number(asset.value) - Number(row.amount)) < -overdraftAllowance(asset)) {
      return toast(`Can't undo, ${asset.name} no longer holds the ${fmt(row.amount)} this sale paid in.`);
    }
    const restoredQty = Math.round((Number(holding.quantity || 0) + Number(sale.quantity)) * 1e6) / 1e6;
    const restoredBasis = Math.round((Number(holding.purchase_price || 0) + Number(sale.cost_basis_removed)) * 100) / 100;
    // The stored value comes back at the position's value per share, the
    // inverse of what the sale did to it. A position sold outright has no
    // shares left to read that from, so the sale's own price stands in.
    const heldNow = Number(holding.quantity || 0);
    const perShare = heldNow > 0 ? Number(holding.value || 0) / heldNow : Number(sale.proceeds) / Number(sale.quantity);
    const restoredValue = Math.round((Number(holding.value || 0) + perShare * Number(sale.quantity)) * 100) / 100;
    steps.push(
      { op: "update", table: "assets", id: holding.id,
        set: { quantity: restoredQty, purchase_price: restoredBasis, value: restoredValue },
        expect: { quantity: holding.quantity, purchase_price: holding.purchase_price } },
      asset ? assetMove(asset, -Number(row.amount), { floor: spendFloor(asset) }) : null,
      { op: "delete", table: "holding_sales", id: sale.id },
    );
    // RELOADED BEFORE SYNCING, which is the order the sell flow itself uses.
    // syncParentAssetValue prices the parent from the CACHED assets array, so
    // syncing before the reload rolled the parent up from the stale post-sale
    // quantity and wrote a value understating the position by exactly the
    // shares just restored.
    after = async () => {
      await loadAssets();
      await loadHoldingSales();
      await syncParentAssetValue(holding.parent_asset_id);
    };
  } else if (row.kind === "income") {
    // Always a positive deposit, so undoing is always a straight
    // subtraction - never a sign-dependent reversal the way asset_adjust's
    // undo is. Imported income is the exception: it never moved a balance
    // (the real account already held it), so taking it back moves nothing
    // and only the row goes.
    const account = accounts.find((a) => a.id === row.account_id);
    const asset = account ? assets.find((a) => a.id === account.linked_asset_id) : null;
    if (!isImported(row)) {
      if (!asset) return toast("Can't undo, the linked account no longer exists.");
      if (cents(Number(asset.value) - Number(row.amount)) < 0) return toast(`Can't undo, would take ${asset.name} below $0.`);
      steps.push(assetMove(asset, -Number(row.amount), { floor: 0 }));
    }
  }
  steps.push({ op: "delete", table: "account_activity", id: row.id, expect: { amount: row.amount } });
  const { message } = await moneyTx(steps);
  if (message) {
    await loadAccountActivity();
    renderRecentTransactions();
    return toast(undoRefusal(message), "error");
  }
  if (after) await after();
  await loadAssets(); await loadDebts(); await loadAccountActivity();
  renderRecentTransactions();
  // Undoing a sale puts shares and cost basis back, which the Investments
  // panels are built from. They stay in the DOM while the Log page is on
  // screen, so without this they would still show the position as sold until
  // the next full load.
  if (row.kind === "holding_sale") { renderInvestments(); renderRealizedGains(); renderNetWorth(); }
  toast("Undone");
}

// The one refusal an undo meets far more than any other is the row already
// being gone, undone on another device or by a second tap, so it is named.
function undoRefusal(message) {
  return message === moneyRefusal({ code: "P0001", message: "money_stale" })
    ? "This was already undone or changed somewhere else, so nothing was reversed."
    : message;
}

// Merges expenses with account_activity for the Log page's Recent
// Transactions list - Reports' Monthly Expense Log intentionally does NOT
// use this, it renders `allExpenses` directly (expenses only). All filters
// AND together and are applied before the limit, not after, so a filtered
// view still shows up to `limit` matches instead of whatever's left over
// from the unfiltered top 50. account_activity rows have no payment_type
// or category at all, so those two filters naturally drop them the moment
// either is set to something other than "All" - `kind` is the only filter
// that can explicitly ask for them back (kind === "activity").
// account_activity DOES carry account_id (and, for a liability_payment
// against a credit-linked debt, related_account_id too), so the account
// filter matches either side - filtering by a credit card shows both its
// charges and the payments made against it. `search` matches description/
// merchant text (case-insensitive substring, either field). Amount range
// compares against the *displayed* magnitude (Math.abs) rather than the
// raw signed value, since a negative asset_adjust still renders as a
// plain positive dollar figure in the list (renderExpenseList) - filtering
// on the signed value would surprise a user searching "around $50".
function recentTransactions(limit = 50, { paymentType = "", accountId = "", category = "", kind = "", search = "", minAmount = null, maxAmount = null } = {}) {
  let rows = [...allExpenses, ...accountActivity];
  if (kind === "expense") rows = rows.filter((r) => !r.kind);
  else if (kind === "activity") rows = rows.filter((r) => !!r.kind);
  if (paymentType) rows = rows.filter((r) => r.payment_type === paymentType);
  if (accountId) rows = rows.filter((r) => r.account_id === accountId || r.related_account_id === accountId);
  if (category) rows = rows.filter((r) => r.category === category);
  if (search) {
    const q = search.toLowerCase();
    rows = rows.filter((r) => `${r.description || ""} ${r.merchant || ""}`.toLowerCase().includes(q));
  }
  if (minAmount !== null) rows = rows.filter((r) => Math.abs(Number(r.amount)) >= minAmount);
  if (maxAmount !== null) rows = rows.filter((r) => Math.abs(Number(r.amount)) <= maxAmount);
  return rows
    .sort((a, b) => (b.occurred_at || "").localeCompare(a.occurred_at || "") || (b.created_at || "").localeCompare(a.created_at || ""))
    .slice(0, limit);
}
function renderRecentTransactions() {
  const minAmount = $("txnMinAmount").value !== "" ? parseFloat($("txnMinAmount").value) : null;
  const maxAmount = $("txnMaxAmount").value !== "" ? parseFloat($("txnMaxAmount").value) : null;
  const filters = {
    paymentType: $("txnTypeFilter").value,
    accountId: $("txnAccountFilter").value,
    category: $("txnCategoryFilter").value,
    kind: $("txnKindFilter").value,
    search: $("txnSearch").value.trim(),
    minAmount, maxAmount,
  };
  const anyFilterActive = Object.values(filters).some((v) => v !== "" && v !== null);
  const emptyMsg = anyFilterActive
    ? "No history matches these filters."
    : "No history yet, add an expense above.";
  renderExpenseList("expList", recentTransactions(50, filters), emptyMsg, { selectable: true });
  updateBulkActionBar();
  // The bank card draws Money in as well, and only changes here when a record
  // from a bank was just taken out.
  if (bankRowsLetGo) { bankRowsLetGo = false; renderBankCard(); } else renderMoneyIn();
}

// ---- MONEY IN (the Income tab) ----------------------------------------------
// Drawn with Recent History, because every path that changes one changes the
// other. loggedIncomeActivity() is also what Reports adds up.
const MONEY_IN_ROWS = 100;
function renderMoneyIn() {
  if (loadFailedOutright("activity")) {
    $("moneyInMonth").textContent = $("incomeMonth").textContent = "-";
    return renderLoadError("moneyInList", loadProblems.get("activity"), async () => { await loadAccountActivity(); renderRecentTransactions(); });
  }
  const rows = loggedIncomeActivity(), months = lastMonths(2);
  const [before, now] = monthlyTotals(rows, months);
  const n = rows.filter((r) => (r.occurred_at || "").startsWith(months[1])).length;
  $("moneyInMonthLabel").textContent = monthLabel(months[1]);
  $("moneyInMonth").textContent = $("incomeMonth").textContent = fmt(now); // the tile on top of Log says the same
  $("moneyInNote").textContent = `${n ? `${n} deposit${n === 1 ? "" : "s"} so far` : "Nothing so far"}. ${monthLabel(months[0])} was ${fmt(before)}.`;
  const list = bankAllowed && !loadFailedOutright("banks") ? bankList() : null;
  const waiting = list ? [...list.fresh, ...list.earlier].filter((i) => i.kind === "income").length : 0;
  $("moneyInReviewBtn").classList.toggle("hidden", !waiting);
  $("moneyInReviewBtn").textContent = `Look through ${waiting} deposit${waiting === 1 ? "" : "s"} from your bank`;
  renderExpenseList("moneyInList", rows.slice(0, MONEY_IN_ROWS), "Nothing has come in yet. Pay and deposits show here.", { account: true });
  if (rows.length > MONEY_IN_ROWS) $("moneyInList").insertAdjacentHTML("beforeend", `<p class="muted caption">The newest ${MONEY_IN_ROWS} of ${rows.length} are listed.</p>`);
  renderRegularIncome();
}
$("moneyInReviewBtn").onclick = () => openBankReview();

// ---- WHICH LOADS WORKED ---------------------------------------------------
// supabase-js RESOLVES on a query error, so `data || []` turned one dropped
// request into "this person has no accounts", and what ran next believed it:
// a due bill was written down with no money taken from anywhere, a net worth
// of nothing owned was saved for the day, the month's budget record was
// deleted, and saving a profile that had not loaded wiped it. Each loader
// says here how it went and keeps its last good list when it fails, and
// anything that writes on its own asks first.
const loadProblems = new Map(); // name -> the error, for the latest try at it
const loadedOnce = new Set();   // names that have worked at least once this visit
// Returns whether the rows can be used.
function noteLoad(name, error) {
  if (error) {
    loadProblems.set(name, error);
    console.warn(`could not load ${name}`, error);
    return false;
  }
  loadProblems.delete(name);
  loadedOnce.add(name);
  return true;
}
// Failed, with nothing from earlier to go on showing instead.
const loadFailedOutright = (name) => loadProblems.has(name) && !loadedOnce.has(name);
const loadsGood = (names) => names.every((n) => loadedOnce.has(n) && !loadProblems.has(n));
const BALANCE_LOADS = ["accounts", "assets", "debts"];
// Everything the automatic bills, pay and interest read.
const MONEY_LOADS = [...BALANCE_LOADS, "expenses", "activity", "bills", "income", "banks"];
// With no prices a holding falls back to its stored value, which can be what
// was paid for it, so nothing worked out from prices is saved without them.
const pricesGood = () => !PRICE_FINDINGS_ENABLED || (loadsGood(["prices"]) && !dailyPricesLoadError);
// True when a load left the automatic work undone. refreshIfDue() tries again.
let automaticWorkSkipped = false;
// "Try again" on a list the automatic work needs runs the whole load, so the
// bills and pay it skipped are caught up at the same time.
const retryFullLoad = () => init().then(() => goToView(document.body.dataset.view || lastView()));

// A failed load used to render as `<p class="muted">`, the exact same grey
// paragraph used for "nothing here yet". Someone whose data failed to load was
// told, in effect, that they have no data, and would go looking for the wrong
// problem. Error and empty are different states and must look different
// (principles document 1.3), and an error needs a way to try again - without
// one the only recovery is a full page reload.
function renderLoadError(containerId, error, retry) {
  const el = $(containerId);
  if (!el) return;
  const btnId = `${containerId}-retry`;
  el.innerHTML = `<div class="load-error" role="alert">`
    + `<strong>Could not load this.</strong>`
    + `<p>${esc(error.message)}</p>`
    + `<button type="button" class="btn-sm secondary" id="${btnId}">Try again</button></div>`;
  const btn = $(btnId);
  if (btn && typeof retry === "function") btn.onclick = () => { el.innerHTML = `<p class="muted">Loading...</p>`; retry(); };
}

async function loadExpenses() {
  // Pulled in one go so Reports can aggregate without a second round-trip.
  const since = lastMonths(HISTORY_CACHE_MONTHS)[0] + "-01";
  // A page at a time. One request stopped at the server's 1,000 rows with
  // nothing to say so, which left the oldest months of a long imported
  // history short in every total. `id` breaks ties, so no page boundary can
  // repeat a row or skip one.
  try {
    allExpenses = await fetchAllPages(() => sb.from("expenses")
      .select("*").gte("occurred_at", since)
      .order("occurred_at", { ascending: false }).order("created_at", { ascending: false })
      .order("id", { ascending: false }), TOO_MANY_HISTORY_ROWS);
    noteLoad("expenses", null);
  } catch (error) {
    noteLoad("expenses", error);
    renderLoadError("expList", error, loadExpenses);
    return;
  }
  // Any expense write reloads this, so it is the one place that reliably knows
  // the data moved. A year view reads its own query, which would otherwise
  // keep showing a total that no longer includes what was just logged.
  clearYearRowsCache();
  reportYearsCache = null;
  // Drop any selected id a reload no longer has (deleted/undone/out of the
  // 12-month window) so the bulk-action count never overcounts stale ids.
  const liveIds = new Set(allExpenses.map((r) => r.id));
  for (const id of selectedTxnIds) if (!liveIds.has(id)) selectedTxnIds.delete(id);

  const ym = monthKey();
  const monthRows = allExpenses.filter((r) => (r.occurred_at || "").startsWith(ym));
  $("monthTotal").textContent = fmt(monthRows.reduce((s, r) => s + Number(r.amount), 0));
  $("monthCount").textContent = monthRows.length;
  renderNetWorth();
  renderBudgetWarnings();
  renderBudgets(); // Log-page card now, so it refreshes with the expense list
  renderSinkingFunds();

  populateTxnCategoryFilter();
  renderRecentTransactions();
  renderRecurringCandidates();
  renderSetupStrip();
  // Every expense write ends here, so the trip figures follow it: the Trips
  // card's totals, the line on Log while away, and an open trip report.
  await loadTripExpenses();
  renderTrips();
  renderTripNow();
  renderTripReport();
}

// Options are whatever categories actually appear on a real expense, not
// the full CATEGORIES list (categorize.js) - no point offering a filter
// for a category nothing has ever been logged under yet.
function populateTxnCategoryFilter() {
  const categories = [...new Set(allExpenses.map((r) => r.category).filter(Boolean))].sort();
  repopulateFilter($("txnCategoryFilter"), "All", categories.map((c) => [c, c]));
}

// ---- EDIT MODAL + LEARNING LOOP -------------------------------------------
function openEdit(row) {
  editing = row;
  $("eAmount").value = row.amount ?? "";
  $("eDesc").value = row.description ?? "";
  $("eNote").value = row.note ?? "";
  $("eCategory").value = row.category ?? CATEGORIES[0];
  $("eAccount").value = row.account_id ?? "";
  $("eDate").value = row.occurred_at ?? localDateISO();
  const knownTrip = !!(row.trip_id && tripById(row.trip_id));
  $("eTrip").value = knownTrip ? row.trip_id : "";
  tripPickerPrev.eTrip = $("eTrip").value;
  eTripTouched = false;
  editUnknownTripId = row.trip_id && !knownTrip ? row.trip_id : null;
  $("eOrigAmount").value = row.original_amount ?? "";
  $("eOrigCurrency").value = row.original_currency ?? "";
  syncOrigRow("e");
  showEditTripHint();
  if (editUnknownTripId) refreshTripsForEdit(row);
  capBackwardLookingDates(); // re-stamped on open: an app left open past midnight would otherwise cap to yesterday
  $("eLearn").checked = true;
  // Money back on money back is not a thing, so the control is not offered on
  // a refund row at all rather than being offered and then refused.
  $("openRefundBtn").classList.toggle("hidden", Number(row.amount) < 0 || !!row.refund_of);
  openModal("editModal");
}
$("editClose").onclick = () => { closeModal("editModal"); editing = null; };

// ---- DIVIDEND FROM A HOLDING --------------------------------------------
// Selling at a gain was the only way this app could record a share paying
// you, which left out the other half of how equities actually return money.
//
// Logged as `income` carrying asset_id, so it is attributable to the holding
// that paid it with no new activity kind and no new table - asset_id is the
// column `contribution` already uses for exactly this reason, most investment
// assets being standalone with no account to indirect through.
//
// Deliberately does NOT touch the holding's own value or cost basis. A cash
// dividend leaves the position untouched and arrives as money somewhere else;
// adjusting the holding would double-count it against the next price sync,
// which syncParentAssetValue() owns.
let dividendAsset = null;

function openDividendForm(assetId) {
  const asset = assets.find((a) => a.id === assetId);
  if (!asset) return;
  dividendAsset = asset;
  const label = asset.price_symbol || asset.name;
  $("dividendSub").textContent = `Cash paid out by ${label}. It is recorded as money in, and the holding itself is left alone.`;
  $("dividendAmount").value = "";
  $("dividendDate").value = localDateISO();
  $("dividendAccount").value = "";
  capBackwardLookingDates();
  openModal("dividendModal");
}
$("dividendClose").onclick = () => { closeModal("dividendModal"); dividendAsset = null; };

$("dividendConfirmBtn").onclick = async () => {
  if (!dividendAsset) return;
  const amount = parseFloat($("dividendAmount").value);
  if (!amount || amount <= 0) {
    flagField("dividendAmount", "Enter how much was paid out.");
    return toast("Enter a valid amount");
  }
  const accountId = $("dividendAccount").value;
  if (!accountId) {
    flagField("dividendAccount", "Pick where the money landed.");
    return toast("Choose an account");
  }
  // Resolved before use: the picker goes stale when an account is archived or
  // deleted in another tab, and an unguarded linked_asset_id would throw where
  // the user sees only a Save that did nothing.
  const account = accounts.find((a) => a.id === accountId);
  if (!account || !account.linked_asset_id || account.archived_at) {
    flagField("dividendAccount", "That account is no longer available.");
    return toast("Choose a valid account");
  }
  const date = $("dividendDate").value;
  if (!date) { flagField("dividendDate", "Pick the date it was paid."); return toast("Choose a date"); }
  const dateErr = futureDateError(date, "A dividend");
  if (dateErr) { flagField("dividendDate", dateErr); return toast(dateErr); }
  if (!(await confirmLargeAmount(amount, "this dividend"))) return;

  const label = dividendAsset.price_symbol || dividendAsset.name;
  // Disabled across the awaits, the same guard saveBtn uses: a second tap on a
  // slow connection would otherwise record the dividend twice.
  $("dividendConfirmBtn").disabled = true;
  const { message } = await moneyTx([
    assetMove(assetOfAccount(accountId), amount),
    activityStep("income", `Dividend from ${label}`, amount, date, accountId, null, null, dividendAsset.id),
  ]);
  $("dividendConfirmBtn").disabled = false;
  if (message) { flagField("dividendAmount"); return toast(message, "error"); }
  closeModal("dividendModal");
  dividendAsset = null;
  await loadAssets();
  renderRecentTransactions();
  toast(`${fmt(amount)} dividend recorded`);
};

// ---- MONEY BACK ON A PURCHASE -------------------------------------------
// A return, a partial refund, a reimbursement, a statement credit: all the
// same event, money coming back on something already bought.
//
// Recorded as a NEGATIVE expense in the original's own category, never as
// income. Booking it as income would move BOTH sides of the savings rate for
// one event and leave the category budget still showing the full spend, so a
// $40 return would read as $40 earned and $40 spent. A negative expense
// reduces exactly what it should, and because monthlyTotals(), budgetStatus()
// and every Reports breakdown already SUM amounts, none of them need to learn
// that refunds exist.
//
// The balance movement is the same pair undoExpense() applies, for the same
// reason: money comes back to the asset, or comes off what is owed.
let refunding = null;

$("openRefundBtn").onclick = () => {
  if (!editing) return;
  // A refund row must not itself be refundable: money back on money back is
  // not a thing that happens, and allowing it let one $42 purchase drive the
  // category to -$84. openEdit() hides the button for those rows, so this is
  // the second line of defence rather than the only one.
  if (Number(editing.amount) < 0 || editing.refund_of) {
    return toast("This row is already money back on something else");
  }
  refunding = editing;
  const paid = Math.abs(Number(refunding.amount) || 0);
  const what = refunding.description || refunding.merchant || refunding.category || "this purchase";
  $("refundSub").textContent = `You paid ${fmt(paid)} for ${what} on ${refunding.occurred_at}. Enter how much came back.`;
  // Deliberately BLANK rather than pre-filled with the whole purchase. A
  // pre-filled total makes the lowest-effort action a full refund, and a
  // partial return of one item off a larger receipt is the commoner case;
  // every other money form in this app asks for the amount outright.
  $("refundAmount").value = "";
  $("refundDate").value = localDateISO();
  capBackwardLookingDates();
  openModal("refundModal");
};
$("refundClose").onclick = () => { closeModal("refundModal"); refunding = null; };

$("refundConfirmBtn").onclick = async () => {
  if (!refunding) return;
  const amount = parseFloat($("refundAmount").value);
  if (!amount || amount <= 0) {
    flagField("refundAmount", "Enter how much came back.");
    return toast("Enter a valid amount");
  }
  const date = $("refundDate").value;
  if (!date) { flagField("refundDate", "Pick the date it came back."); return toast("Choose a date"); }
  const dateErr = futureDateError(date, "Money back");
  if (dateErr) { flagField("refundDate", dateErr); return toast(dateErr); }

  const original = refunding;
  const paid = Math.abs(Number(original.amount) || 0);

  // The ceiling is what is LEFT to refund, not the purchase price. Capping
  // against the purchase on every attempt meant nothing recorded that money
  // had already come back, so the same row could be refunded again and again,
  // each time up to the full amount. Read from the database rather than the
  // allExpenses cache: a refund written in another tab, or one older than the
  // cache window, still has to count against the ceiling.
  const { data: priorRows, error: priorErr } = await sb.from("expenses")
    .select("amount").eq("refund_of", original.id);
  // supabase-js RESOLVES on a query error rather than rejecting, so this is
  // checked explicitly. Refusing is the safe direction: carrying on would
  // treat an unknown history as no history and re-allow a full refund.
  if (priorErr) {
    flagField("refundAmount", priorErr.message);
    return toast("Could not check what has already come back on this", "error");
  }
  const already = (priorRows || []).reduce((sum, r) => sum + Math.abs(Number(r.amount) || 0), 0);
  const remaining = Math.round((paid - already) * 100) / 100;
  if (remaining <= 0) {
    flagField("refundAmount", `The whole ${fmt(paid)} has already come back on this purchase.`);
    return toast("This purchase has already been fully refunded", "error");
  }
  if (amount > remaining + 0.005) {
    flagField("refundAmount", already > 0
      ? `${fmt(already)} has already come back, so only ${fmt(remaining)} is left to refund.`
      : `That is more than the ${fmt(paid)} you paid. Enter ${fmt(paid)} or less.`);
    return toast("A refund cannot be larger than what is left of the purchase", "error");
  }

  // Resolved before use, and refused rather than skipped. The guard below and
  // both delta helpers return early on an unresolved account, so without this
  // the row landed, the category total fell, and no balance moved anywhere -
  // the silent partial write this repo has already shipped twice. An expense
  // with no account at all is a different, legitimate case and still allowed.
  let account = null;
  if (original.account_id) {
    account = accounts.find((a) => a.id === original.account_id);
    if (!account) {
      flagField("refundAmount", "The account this was paid from no longer exists, so the money cannot go back to it.");
      return toast("That account is no longer available", "error");
    }
  }
  // A refund onto a CREDIT account reduces what is owed, and a plain debt
  // step floors at $0 - so refunding more than the current balance would
  // silently destroy the difference, which is exactly how the
  // overpayment bug vaporised $484. A real card would carry a credit balance;
  // this app has no concept to hold one, so it is refused rather than floored.
  if (account && account.linked_liability_id) {
    const debt = debts.find((d) => d.id === account.linked_liability_id);
    const owed = debt ? Number(debt.balance) : 0;
    if (debt && amount > owed + 0.005) {
      flagField("refundAmount", `${debt.name} only has ${fmt(owed)} owed on it, so ${fmt(amount)} cannot come off it. Record the rest with Money received once the card refunds you.`);
      return toast("That is more than is still owed on the card", "error");
    }
  }

  // Disabled across the await, the same guard saveBtn uses. Without it a
  // second tap during a slow round trip re-enters the whole handler with the
  // same amount still in the field and writes a second refund.
  $("refundConfirmBtn").disabled = true;
  const refundRow = {
    // user_id is left to the column default, the same as every other expense
    // insert in this file.
    // NEGATIVE: this is spending undone, not money earned.
    amount: -amount,
    description: `Money back: ${original.description || original.merchant || original.category}`,
    merchant: original.merchant ?? null,
    category: original.category,
    payment_type: original.payment_type,
    account_id: original.account_id,
    occurred_at: date,
    refund_of: original.id,
    // On the purchase's trip, so the trip's total comes down with it.
    trip_id: original.trip_id ?? null,
  };
  // The same steps undoExpense() takes, and for the same reason: an imported
  // row never moved a balance, so a refund against one must not move one back.
  // Coming off a card, a refund larger than what is owed NOW is refused by
  // the database rather than floored, even if this device's copy said there
  // was room.
  const { message } = await moneyTx([
    { op: "insert", table: "expenses", row: refundRow },
    ...(isImported(original) ? [] : chargeSteps(original.account_id, amount, -1)),
  ]);
  $("refundConfirmBtn").disabled = false;
  if (message) { flagField("refundAmount", message); return toast(message, "error"); }
  closeModal("refundModal");
  closeModal("editModal");
  refunding = null; editing = null;
  await loadAssets(); await loadDebts(); await loadExpenses();
  toast(`${fmt(amount)} recorded as money back`);
};


$("editSave").onclick = async () => {
  if (!editing) return;
  // Money back is recorded from the purchase it came back on, and its amount
  // is negative by rule (89). This form only takes a positive amount, so
  // saving one here could only turn it into a purchase.
  if (Number(editing.amount) < 0 || editing.refund_of) {
    flagField("eAmount", "Money back cannot be edited here. Delete it, then record it again from the purchase.");
    return toast("Money back cannot be edited. Delete it and record it again from the purchase.", "error");
  }
  const amount = parseFloat($("eAmount").value);
  if (!amount || amount <= 0) { flagField("eAmount"); return toast("Enter a valid amount"); }
  const accountId = $("eAccount").value;
  if (!accountId) { flagField("eAccount"); return toast("Select an account"); }
  const newCategory = $("eCategory").value || null;
  if (!newCategory) { flagField("eCategory"); return toast("Select a category"); }
  const occurredAt = $("eDate").value;
  if (!occurredAt) { flagField("eDate"); return toast("Select a date"); }
  const eFutureErr = futureDateError(occurredAt, "The date");
  if (eFutureErr) { flagField("eDate", eFutureErr); return toast(eFutureErr, "error"); }
  // Same stale-picker guard as quick-add above, and for the same reason: an
  // unguarded .type here threw an uncaught TypeError and made Save look inert.
  const eAccount = accounts.find((a) => a.id === accountId);
  if (!eAccount) {
    flagField("eAccount", "That account is no longer available. Pick another one.");
    return toast("That account is no longer available", "error");
  }
  // A trip this device has not loaded stays exactly as stored, local amount
  // included, unless the person picked something else in the box.
  const tripPick = editUnknownTripId && !eTripTouched
    ? { trip_id: editing.trip_id, original_amount: editing.original_amount ?? null, original_currency: editing.original_currency ?? null }
    : readTripFields("e");
  if (tripPick.error) { flagField(tripPick.field, tripPick.error); return toast(tripPick.error, "error"); }
  if (!(await confirmLargeAmount(amount, "this expense"))) { flagField("eAmount"); return; }
  // No separate Payment field - same as quick-add, the account IS the
  // payment type. This also removes the only way payment_type and the
  // selected account could ever disagree, so there's no credit-account
  // mismatch left to guard against here.
  const paymentType = eAccount.type;
  const desc = $("eDesc").value.trim();
  const categoryChanged = newCategory !== editing.category;
  const prevAccountId = editing.account_id, prevPaymentType = editing.payment_type, prevAmount = Number(editing.amount);

  const patch = {
    amount, description: desc || null, merchant: pickMerchant(desc, userRules) || editing.merchant,
    category: newCategory, payment_type: paymentType,
    account_id: accountId, occurred_at: occurredAt,
    note: $("eNote").value.trim() || null,
    trip_id: tripPick.trip_id, original_amount: tripPick.original_amount, original_currency: tripPick.original_currency,
  };

  // Check both the reversal (old effect undone) and the new effect together -
  // they can land on the same asset (e.g. only the amount changed) or two
  // different ones (account changed), assetDeltaError nets each out on its
  // own asset before deciding.
  const assetErr = assetDeltaError([
    { accountId: prevAccountId, paymentType: prevPaymentType, amount: prevAmount, sign: +1 },
    { accountId: patch.account_id, paymentType: patch.payment_type, amount, sign: -1 },
  ]);
  if (assetErr) { flagField("eAccount"); return toast(assetErr); }
  // Same netting as above, on the liability side: the old charge comes off
  // before the new one goes on, so raising an existing charge is judged on
  // the difference rather than on its full amount.
  const limitErr = chargeRefusalReason([
    { accountId: prevAccountId, amount: prevAmount, sign: -1 },
    { accountId: patch.account_id, amount, sign: +1 },
  ]);
  if (limitErr) { flagField(["eAccount", "eAmount"]); return toast(limitErr); }
  // And the floor under what is owed: lowering a charge on a card that has
  // since been paid down can take it below zero.
  const owedErr = isImported(editing) ? null : owedFloorError([
    { accountId: prevAccountId, amount: prevAmount, sign: -1 },
    { accountId: patch.account_id, amount, sign: +1 },
  ]);
  if (owedErr) { flagField(["eAccount", "eAmount"]); return toast(owedErr, "error"); }

  $("editSave").disabled = true;
  // Money back on this purchase moves to the same trip, in the same
  // transaction. Left behind, a refund would stay on the old trip (or none),
  // and the new trip would show the purchase at its full price.
  let refundTripSteps = [];
  if ((patch.trip_id ?? null) !== (editing.trip_id ?? null)) {
    const { data: refundRows, error: refundErr } = await sb.from("expenses").select("id, trip_id").eq("refund_of", editing.id);
    if (refundErr) { $("editSave").disabled = false; flagField("eTrip"); return toast(dbMessage(refundErr), "error"); }
    refundTripSteps = (refundRows || []).map((r) => ({ op: "update", table: "expenses", id: r.id, set: { trip_id: patch.trip_id }, expect: { trip_id: r.trip_id } }));
  }
  // Reverse the old asset/liability effect (if any) and apply the new one,
  // netted to one step per account (editChargeSteps), which covers
  // amount/account/payment-type all changing in the same edit. The update and
  // the money are ONE transaction, and the update EXPECTS the amount and
  // account this form opened with: if another
  // device changed this expense meanwhile, reversing the amount shown here
  // would put the wrong figure back, so the whole edit is refused instead.
  //
  // Skipped entirely for an IMPORTED row, which never applied a balance in the
  // first place (csvImport.js deliberately does not call the delta helpers,
  // because the real account already reflected the charge). Reversing and
  // re-applying one moves a balance that should not move: correcting an
  // imported $50 to $60 shifted the account by -$10, for a charge the bank had
  // already settled at its true amount. The same check undoExpense() and
  // netAmountByAccount() already make.
  const { message } = await moneyTx([
    { op: "update", table: "expenses", id: editing.id, set: patch, expect: { amount: editing.amount, account_id: editing.account_id } },
    ...refundTripSteps,
    ...(isImported(editing) ? [] : editChargeSteps(prevAccountId, prevAmount, patch.account_id, amount)),
  ]);
  if (message) { $("editSave").disabled = false; flagField(["eAccount", "eAmount"]); await loadExpenses(); return toast(message, "error"); }
  await loadAssets(); await loadDebts();

  // Learning loop: on a category correction, remember keyword->category.
  if (categoryChanged && $("eLearn").checked) {
    await rememberCategory(patch, newCategory);
  }
  $("editSave").disabled = false;
  closeModal("editModal"); editing = null;
  await loadExpenses();
  // A note is written precisely so it shows up under the monthly report, and
  // loadInsights() derives the standouts fresh, so this reflects it at once.
  await loadInsights();
  toast((categoryChanged ? "Saved, I'll remember that" : "Saved ✓") + budgetWarningToastSuffix(newCategory));
};

// An expense is structurally a leaf (only expense_embeddings references one,
// and those regenerate), so the ROW half is a complete restore - but unlike a
// subscription it also MOVES MONEY, in both directions, which is why it does
// not go through deleteLeafRowWithUndo().
//
// Deleting credits the amount back; undoing has to deduct it again. That
// second deduction is a genuine spend against a balance that may have moved in
// between, so restoreDeletedExpense() runs the same two checks the real
// spending paths use BEFORE putting the row back, and its balance steps carry
// the floor and the limit so the database judges them on the real balance.
//
// An imported row skips both sides: it never applied a balance to begin with,
// so neither the credit on delete nor the deduction on undo should happen.
async function deleteExpenseWithUndo(row, desc) {
  const refusal = expenseRemovalRefusal([row]);
  if (refusal) { toast(refusal, "error"); return false; }
  const { message } = await moneyTx([
    { op: "delete", table: "expenses", id: row.id, expect: { amount: row.amount, account_id: row.account_id } },
    ...(isImported(row) ? [] : chargeSteps(row.account_id, Number(row.amount), -1)),
  ]);
  if (message) { await loadExpenses(); toast(message, "error"); return false; }
  await loadAssets(); await loadDebts(); await loadExpenses();
  toast(`Deleted ${desc}`, "info", { label: "Undo", onAction: () => restoreDeletedExpense(row) });
  return true;
}

async function restoreDeletedExpense(row) {
  const amount = Number(row.amount);
  // Checked BEFORE the row goes back, so a refusal leaves everything exactly
  // as the delete left it. Restoring the row and silently skipping the money
  // would be the worse outcome: an expense on screen that never left the
  // account, which is the silent-no-op class this app keeps having to fix.
  if (!isImported(row)) {
    const blocked =
      assetDeltaError([{ accountId: row.account_id, paymentType: row.payment_type, amount, sign: -1 }])
      || chargeRefusalReason([{ accountId: row.account_id, amount, sign: +1 }])
      || owedFloorError([{ accountId: row.account_id, amount, sign: +1 }]);
    if (blocked) { toast(`Cannot undo. ${blocked}`, "error"); return; }
  }
  // A refund (negative) going back onto a card lowers what is owed, which is
  // money coming in, so it is refused rather than floored at $0, the same as
  // recording the refund was.
  const [restoreRow] = await withLiveTrips([row]);
  const { message } = await moneyTx([
    { op: "insert", table: "expenses", row: restoreRow },
    ...(isImported(row) ? [] : chargeSteps(row.account_id, amount, +1)),
  ]);
  if (message) { toast(`Cannot undo. ${message}`, "error"); return; }
  await loadAssets(); await loadDebts(); await loadExpenses();
  toast("Expense restored");
}

$("editDelete").onclick = async () => {
  if (!editing) return;
  const desc = editing.description || editing.merchant || "this expense";
  const refusal = expenseRemovalRefusal([editing]);
  if (refusal) return toast(refusal, "error");
  const note = isImported(editing)
    ? "It came from an imported file, so no balance moves either way."
    : "Its amount goes back onto the account it came from.";
  if (!(await confirmModal(`${note} You can undo this straight afterwards.`,
      { title: `Delete ${desc}?` }))) return;
  const row = editing;
  closeModal("editModal"); editing = null;
  await deleteExpenseWithUndo(row, desc);
};

// ---- TRIPS -------------------------------------------------------------------
// An optional second label on an expense ("New York 2026"), and a report per
// trip on the Reports page (96_trips.sql). Tagging changes nothing about the
// money: the category, the month's totals, budgets and balances read the
// expense exactly as before, so nothing here moves a balance except deleting a
// trip together with its expenses, which goes through the same money steps as
// the bulk delete.
//
// The report's arithmetic is trips.js (tripReport), shared by the sheet, the
// Trips card's totals, the line on Log, the export and "Ask about your
// money", so no two of them can disagree about what a trip cost.

const NEW_TRIP = "__new_trip";
const NO_TRIP = "__no_trip";
const tripById = (id) => (id ? trips.find((t) => t.id === id) || null : null);
const tripName = (id) => tripById(id)?.name || "";
const rowsForTrip = (trip) => tripExpenses.filter((r) => r.trip_id === trip.id);
// "Jun 5": the day an expense was dated, for the line saying why a trip was
// filled in. tripDateRange() on a one-day span gives exactly that with a year.
const dayWords = (iso) => tripDateRange({ start_date: iso, end_date: iso });

async function loadTrips() {
  const { data, error } = await sb.from("trips").select("*").order("start_date", { ascending: false }).order("name");
  // supabase-js resolves on a query error, so it is checked. A failed load
  // must not read as "no trips yet", which would invite making the same trip
  // again under a name the database then refuses as taken.
  tripsLoadError = error || null;
  trips = error ? [] : data || [];
  populateTripSelects();
  applyTripSuggestion();
  renderTrips();
  renderTripNow();
}

async function loadTripExpenses() {
  if (!trips.length) { tripExpenses = []; tripExpensesError = null; return; }
  try {
    // `id` breaks every tie, which is what makes paging sound.
    tripExpenses = await fetchAllPages(() => sb.from("expenses").select("*").not("trip_id", "is", null)
      .order("occurred_at", { ascending: false }).order("created_at", { ascending: false }).order("id", { ascending: false }),
      "Your trips have more expenses than can be loaded at once.");
    tripExpensesError = null;
  } catch (error) {
    tripExpenses = [];
    tripExpensesError = error;
  }
}

async function reloadTripsAndExpenses() {
  await loadTrips();
  await loadTripExpenses();
  renderTrips();
  renderTripNow();
  renderTripReport();
}

// ---- the Trip box (Quick Add and the edit sheet) ----
const tripPickerPrev = { fTrip: "", eTrip: "" };
// The edit sheet's expense can be on a trip this device has not loaded (made
// on another device since this one last loaded trips). The box cannot show
// it, so it reads No trip, and saving must not take that as "take it off".
// The trip is left alone until the person changes the box, and the list is
// reloaded in the background so the box can show it.
let editUnknownTripId = null;
let eTripTouched = false;

function showEditTripHint() {
  const on = !!editUnknownTripId && !eTripTouched;
  $("eTripHint").textContent = on ? "This expense is on a trip this device has not loaded yet. It stays on that trip unless you pick another one here." : "";
  $("eTripHint").classList.toggle("hidden", !on);
}

async function refreshTripsForEdit(row) {
  await reloadTripsAndExpenses();
  if (editing !== row || eTripTouched || editUnknownTripId !== row.trip_id || tripsLoadError) return;
  if (tripById(row.trip_id)) {
    $("eTrip").value = row.trip_id;
    tripPickerPrev.eTrip = row.trip_id;
    syncOrigRow("e");
  }
  // Either way the trip's fate is now known: shown in the box, or confirmed
  // deleted (the database has already taken the label off this expense).
  editUnknownTripId = null;
  showEditTripHint();
}
// True once the person picked a trip themselves. Until then the box follows
// the expense's date; after, nothing the app does changes their choice.
let tripChosenByHand = false;

function populateTripSelects() {
  const opts = sortTrips(trips).map((t) => `<option value="${esc(t.id)}">${esc(t.name)}</option>`).join("");
  const picker = `<option value="">No trip</option>${opts}<option value="${NEW_TRIP}">New trip...</option>`;
  setOptionsKeepingChoice($("fTrip"), picker);
  setOptionsKeepingChoice($("eTrip"), picker);
  setOptionsKeepingChoice($("bulkTripSelect"), `<option value="">Choose a trip</option>${opts}<option value="${NO_TRIP}">No trip (take them off)</option>`);
  $("bulkTripPair").classList.toggle("hidden", !trips.length);
  syncOrigRow("f");
  syncOrigRow("e");
}

// The Trip box starts on a trip only when the expense's date falls inside
// exactly one, and says so. Outside a trip, or inside two overlapping ones,
// it stays on No trip: a wrong guess would put spending on the wrong trip.
function applyTripSuggestion() {
  if (tripChosenByHand) return;
  const date = $("fDate").value;
  const t = suggestedTrip(trips, date);
  $("fTrip").value = t ? t.id : "";
  tripPickerPrev.fTrip = $("fTrip").value;
  // A trip with no last day is never filled in, so when the only trip
  // covering the date is one, the reason it was not is said here.
  const covering = tripsCovering(trips, date);
  const open = !t && covering.length === 1 && !covering[0].end_date ? covering[0] : null;
  $("fTripHint").textContent = t ? `Filled in because ${dayWords(date)} is during ${t.name}. Pick No trip if this was not part of it.`
    : open ? `${open.name} has no last day set, so it is not filled in. Pick it if this was part of the trip.` : "";
  $("fTripHint").classList.toggle("hidden", !t && !open);
  syncOrigRow("f", { prefill: !!t });
}

function resetQuickAddTrip() {
  tripChosenByHand = false;
  $("fOrigAmount").value = "";
  $("fOrigCurrency").value = "";
  applyTripSuggestion();
}

// The local-money pair shows only while a trip is picked. With `prefill`, an
// empty currency box takes the code used last on that trip, since a week in
// Paris is a week of euros.
function syncOrigRow(p, { prefill = false } = {}) {
  const id = $(`${p}Trip`).value;
  const on = !!id && id !== NEW_TRIP;
  $(`${p}OrigRow`).classList.toggle("hidden", !on);
  if (on && prefill && !$(`${p}OrigCurrency`).value) {
    const last = tripExpenses.find((r) => r.trip_id === id && r.original_currency);
    if (last) $(`${p}OrigCurrency`).value = last.original_currency;
  }
}

function onTripPicked(p) {
  const sel = $(`${p}Trip`);
  if (sel.value === NEW_TRIP) {
    // Put the box back first. If the form is closed with Escape or a tap
    // outside it, nothing else runs, and the box must not be left reading
    // "New trip...".
    sel.value = tripPickerPrev[`${p}Trip`];
    openTripForm(null, { pickInto: `${p}Trip` });
    return;
  }
  tripPickerPrev[`${p}Trip`] = sel.value;
  if (p === "f") { tripChosenByHand = true; $("fTripHint").classList.add("hidden"); }
  if (p === "e") { eTripTouched = true; showEditTripHint(); }
  syncOrigRow(p, { prefill: true });
}
$("fTrip").addEventListener("change", () => onTripPicked("f"));
$("eTrip").addEventListener("change", () => onTripPicked("e"));
$("fDate").addEventListener("input", applyTripSuggestion);
$("fDate").addEventListener("change", applyTripSuggestion);
for (const id of ["fOrigCurrency", "eOrigCurrency"]) {
  $(id).addEventListener("input", (e) => {
    const up = e.target.value.toUpperCase().replace(/[^A-Z]/g, "");
    if (up !== e.target.value) e.target.value = up;
  });
}

// What the Trip box and the local-money pair say, checked. Returns the three
// columns to save, or { error, field } naming what to fix.
function readTripFields(p) {
  const none = { trip_id: null, original_amount: null, original_currency: null };
  const id = $(`${p}Trip`).value;
  if (!id || id === NEW_TRIP) return none;
  if (!tripById(id)) return { error: "That trip is no longer there. Pick another one, or No trip.", field: `${p}Trip` };
  const amtEl = $(`${p}OrigAmount`);
  // A number box holding something it cannot read reports an empty value,
  // the same as a box left blank, so this is asked first.
  if (amtEl.validity.badInput) return { error: "The local amount is not a number the app can read. Use digits only, like 45.50.", field: `${p}OrigAmount` };
  const raw = amtEl.value.trim();
  const code = $(`${p}OrigCurrency`).value.trim().toUpperCase();
  // No local amount means none is recorded, whatever the code box says. The
  // code is filled in for you from the trip's last expense, so it holding a
  // value is not a sign anything was meant to be entered.
  if (!raw) return { ...none, trip_id: id };
  const amt = parseFloat(raw);
  if (!(amt > 0)) return { error: "The local amount has to be more than zero. Clear it if you do not want to record one.", field: `${p}OrigAmount` };
  if (!/^[A-Z]{3}$/.test(code)) return { error: "Enter a three-letter currency code, like EUR or JPY, or clear the local amount.", field: `${p}OrigCurrency` };
  return { trip_id: id, original_amount: Math.round(amt * 100) / 100, original_currency: code };
}

// ---- Recent History: put ticked expenses on a trip ----
// One transaction. Money back on a ticked purchase moves with it, for the same
// reason the edit sheet moves it: left behind, the trip would show the
// purchase at full price.
$("bulkTripApplyBtn").onclick = async () => {
  const pick = $("bulkTripSelect").value;
  if (!selectedTxnIds.size) return;
  if (!pick) { flagField("bulkTripSelect", "Choose which trip to put them on."); return toast("Choose a trip first"); }
  const tripId = pick === NO_TRIP ? null : pick;
  if (tripId && !tripById(tripId)) { flagField("bulkTripSelect", "That trip is no longer there."); return toast("That trip is no longer there", "error"); }
  const ids = [...selectedTxnIds];
  const chosen = new Set(ids);
  const refundIds = [...new Set([...allExpenses, ...tripExpenses]
    .filter((e) => e.refund_of && chosen.has(e.refund_of) && !chosen.has(e.id)).map((e) => e.id))];
  $("bulkTripApplyBtn").disabled = true;
  const { message } = await moneyTx([...ids, ...refundIds].map((id) => ({ op: "update", table: "expenses", id, set: { trip_id: tripId } })), { reloadActivity: false });
  $("bulkTripApplyBtn").disabled = false;
  if (message) { flagField("bulkTripSelect"); await loadExpenses(); return toast(message, "error"); }
  const n = ids.length;
  selectedTxnIds.clear();
  $("bulkTripSelect").value = "";
  await loadExpenses();
  const what = `${n} expense${n === 1 ? "" : "s"}`;
  toast(tripId ? `Put ${what} on ${tripName(tripId)}` : `Took ${what} off their trip`);
};

// ---- the Trips card (Reports) ----
function renderTrips() {
  const list = $("tripList");
  if (tripsLoadError) {
    $("tripsEmpty").classList.add("hidden");
    renderLoadError("tripList", tripsLoadError, reloadTripsAndExpenses);
    return;
  }
  $("tripsEmpty").classList.toggle("hidden", trips.length > 0);
  const today = localDateISO();
  list.innerHTML = sortTrips(trips).map((t) => {
    const rep = tripReport(t, rowsForTrip(t), today, { days: false });
    const when = rep.status === "underway" ? " · under way" : rep.status === "upcoming" ? " · coming up" : "";
    // "-" rather than $0 when the expenses did not load: a total of nothing
    // would state the trip cost nothing, which is the one thing not known.
    return `<button type="button" class="trip-row" data-trip-id="${esc(t.id)}" aria-label="Open the ${esc(t.name)} trip report">
      <span style="min-width:0"><span class="trip-name">${esc(t.name)}</span><br><span class="meta">${esc(tripDateRange(t))}${when}</span></span>
      <span class="amt">${tripExpensesError ? "-" : fmt(rep.total)}</span>
    </button>`;
  }).join("");
  list.querySelectorAll("[data-trip-id]").forEach((b) => { b.onclick = () => openTrip(b.dataset.tripId); });
}
$("newTripBtn").onclick = () => openTripForm(null);

// ---- the line on Log while a trip is under way ----
function renderTripNow() {
  const card = $("tripNowCard");
  const today = localDateISO();
  const now = sortTrips(trips).filter((t) => tripStatus(t, today) === "underway");
  if (!now.length) { card.classList.add("hidden"); card.innerHTML = ""; return; }
  card.innerHTML = now.map((t, i) => {
    const rep = tripReport(t, rowsForTrip(t), today, { days: false });
    const day = rep.plannedDays ? `day ${rep.daysSoFar} of ${rep.plannedDays}` : `day ${rep.daysSoFar}`;
    // An open-ended trip is never filled in for you, so the line says so: a
    // purchase on it has to be put there by hand until it has a last day.
    const open = rep.plannedDays ? "" : " No last day is set, so new spending is not put on it for you.";
    const spent = tripExpensesError ? "" : `, ${fmt(rep.total)} so far`;
    const budget = rep.budget == null || tripExpensesError ? ""
      : rep.budgetLeft >= 0 ? `, ${fmt(rep.budgetLeft)} left of the budget` : `, ${fmt(-rep.budgetLeft)} over the budget`;
    return `<div style="display:flex;align-items:center;justify-content:space-between;gap:var(--sp-3);${i ? "margin-top:var(--sp-2)" : ""}">
      <div style="min-width:0;font-size:var(--fs-sm)"><strong>${esc(t.name)}</strong>: ${day}${spent}${budget}.${open}</div>
      <button type="button" class="secondary btn-sm" data-open-trip="${esc(t.id)}" aria-label="See the ${esc(t.name)} trip report">See trip</button>
    </div>`;
  }).join("");
  card.classList.remove("hidden");
  card.querySelectorAll("[data-open-trip]").forEach((b) => { b.onclick = () => openTrip(b.dataset.openTrip); });
}

// ---- the trip report sheet ----
let openTripId = null;
let tripReportSeq = 0;

async function openTrip(id) {
  if (!tripById(id)) return toast("That trip is no longer there", "error");
  openTripId = id;
  // Opened FIRST: a chart drawn into a hidden sheet has no size.
  openModal("tripModal");
  await renderTripReport();
}
$("tripClose").onclick = () => { closeModal("tripModal"); openTripId = null; };

const shareRowsHtml = (items, labelOf) => {
  const positive = items.reduce((s, x) => s + Math.max(0, x.value), 0);
  return items.map((x) => {
    const pct = positive > 0 ? Math.round((Math.max(0, x.value) / positive) * 100) : 0;
    return `<div class="budget-row">
        <div class="budget-row-head"><span class="budget-row-name">${esc(labelOf(x))}</span><span class="budget-row-figs">${fmt(x.value)} <span class="muted">${pct}%</span></span></div>
        <div class="budget-bar"><div style="background:var(--page-rule);width:${pct}%;height:100%"></div></div>
      </div>`;
  }).join("");
};

async function renderTripReport() {
  const trip = tripById(openTripId);
  if (!trip || $("tripModal").classList.contains("hidden")) return;
  const seq = ++tripReportSeq;
  const today = localDateISO();
  $("tripModalTitle").textContent = trip.name;
  if (tripExpensesError) {
    $("tripDates").textContent = tripDateRange(trip);
    $("tripReportBody").classList.add("hidden");
    renderLoadError("tripLoadError", tripExpensesError, reloadTripsAndExpenses);
    return;
  }
  $("tripLoadError").innerHTML = "";
  $("tripReportBody").classList.remove("hidden");
  const rows = rowsForTrip(trip);
  const r = tripReport(trip, rows, today);
  const startWords = dayWords(trip.start_date);

  let when = "";
  if (r.status === "upcoming") {
    const wait = daysInclusive(today, trip.start_date) - 1;
    when = `Starts ${wait === 1 ? "tomorrow" : `in ${wait} days`}`;
  } else if (r.status === "underway") {
    when = r.plannedDays ? `Day ${r.daysSoFar} of ${r.plannedDays}` : `Day ${r.daysSoFar}, no last day set yet`;
  }
  $("tripDates").textContent = tripDateRange(trip) + (when ? ` · ${when}` : "");

  $("tripTotal").textContent = fmt(r.total);
  $("tripTotalNote").textContent = r.count
    ? `${r.count} expense${r.count === 1 ? "" : "s"}${r.moneyBack ? `, after ${fmt(r.moneyBack)} money back` : ""}`
    : "nothing tagged yet";
  $("tripPerDay").textContent = r.perDay == null ? "-" : fmt(r.perDay);
  $("tripPerDayNote").textContent = r.status === "upcoming" ? "once it starts"
    : r.status === "underway" ? `over ${r.daysSoFar} day${r.daysSoFar === 1 ? "" : "s"} so far` : `over ${r.daysSoFar} day${r.daysSoFar === 1 ? "" : "s"}`;
  $("tripDays").textContent = String(r.plannedDays ?? r.daysSoFar);
  $("tripDaysNote").textContent = r.status === "underway"
    ? (r.plannedDays ? `${r.daysToGo} to go, counting today` : "so far")
    : r.status === "upcoming" ? (r.plannedDays ? "planned" : "no last day set") : "";

  const outside = [
    r.before ? `${fmt(r.before)} booked ahead, before ${startWords}` : "",
    r.after ? `${fmt(r.after)} after the last day` : "",
  ].filter(Boolean);
  $("tripOutside").textContent = outside.length
    ? `${outside.join(", and ")}. Counted in the total, left out of the per-day figure.` : "";

  // Budget: what is used and what is left, and while away, what that leaves
  // for each day still to come. In words as well as the bar.
  const budgetEl = $("tripBudget");
  if (r.budget != null) {
    const color = r.budgetLeft < 0 ? "var(--err)" : r.budgetUsedPct >= WARN_THRESHOLD_PCT ? "var(--warn)" : "var(--ok)";
    const state = r.budgetLeft < 0 ? `<span style="color:var(--err)">${fmt(-r.budgetLeft)} over</span>` : `${fmt(r.budgetLeft)} left`;
    let perDayLeft = "";
    if (r.leftPerDay != null && r.budgetLeft > 0) {
      perDayLeft = r.status === "upcoming"
        ? `That is ${fmt(r.leftPerDay)} a day across its ${r.daysToGo} days.`
        : `That leaves ${fmt(r.leftPerDay)} a day for the ${r.daysToGo} day${r.daysToGo === 1 ? "" : "s"} to go, counting today.`;
    }
    budgetEl.innerHTML = `<div class="budget-row">
        <div class="budget-row-head"><span class="budget-row-name">Budget ${fmt(r.budget)}</span><span class="budget-row-figs">${fmt(r.total)} used, ${state}</span></div>
        <div class="budget-bar"><div style="background:${color};width:${Math.min(100, Math.max(0, r.budgetUsedPct))}%;height:100%"></div></div>
      </div>${perDayLeft ? `<p class="muted" style="margin:4px 0 0">${perDayLeft}</p>` : ""}`;
    budgetEl.classList.remove("hidden");
  } else {
    budgetEl.innerHTML = "";
    budgetEl.classList.add("hidden");
  }

  $("tripEmpty").classList.toggle("hidden", r.count > 0);
  $("tripDetail").classList.toggle("hidden", r.count === 0);
  if (r.count) {
    if (r.byDay.length) {
      const years = [...new Set([trip.start_date.slice(0, 4), (r.byDay[r.byDay.length - 1].date).slice(0, 4)])];
      renderDailyBar($("tripDayChart"), r.byDay.map((d) => dayWords(d.date).replace(/, \d{4}$/, "")), r.byDay.map((d) => d.total),
        { x: `Day (${years.join(" to ")})`, y: "Spent" });
      $("tripDayChart").parentElement.classList.remove("hidden");
      const busiest = r.busiestDay ? `Most in one day: ${fmt(r.busiestDay.total)} on ${dayWords(r.busiestDay.date)}.` : "";
      $("tripDayNote").textContent = [busiest, r.before || r.after ? "Spending before the first day or after the last is not in this chart." : ""].filter(Boolean).join(" ");
    } else {
      $("tripDayChart").parentElement.classList.add("hidden");
      $("tripDayNote").textContent = "The chart starts on the first day of the trip.";
    }
    $("tripCategories").innerHTML = shareRowsHtml(r.byCategory, (x) => x.label);
    $("tripAccounts").innerHTML = shareRowsHtml(r.byAccount, (x) => acctName(x.accountId) || "No account");
    $("tripCurrencySection").classList.toggle("hidden", !r.currencies.length);
    $("tripCurrencies").innerHTML = r.currencies.map((c) => `<div class="exp" style="cursor:default">
        <div><div>${esc(originalAmountLabel({ original_amount: c.amount, original_currency: c.code }))}</div><div class="meta">${c.count} expense${c.count === 1 ? "" : "s"}</div></div>
        <span class="amt">${fmt(c.dollars)}</span></div>`).join("");
    $("tripBiggest").innerHTML = r.biggest.length
      ? r.biggest.map((b) => `<div class="exp" style="cursor:default">
          <div style="min-width:0"><div>${esc(b.description || b.merchant || "(no description)")}</div><div class="meta">${b.occurred_at} · ${esc(b.category || "Uncategorized")}${originalAmountLabel(b) ? " · " + esc(originalAmountLabel(b)) : ""}</div></div>
          <span class="amt">${fmt(b.amount)}</span></div>`).join("")
      : `<p class="muted">Nothing here cost anything once money back is taken off.</p>`;
    // No "Trip:" on each row: every row in this sheet is on this trip.
    renderExpenseList("tripExpList", rows, "Nothing tagged yet.", { hideTrip: true });
  }
  await renderTripUntagged(trip, today, seq);
}

// "These might belong": expenses dated during the trip with no trip at all.
// Read from the database rather than allExpenses, so an older trip is checked
// too. Put away per device with "Hide these" (the ids are remembered, so a
// new one still shows), the same shape as Not now on the setup strip.
async function renderTripUntagged(trip, today, seq) {
  const el = $("tripUntagged");
  const last = trip.end_date && trip.end_date < today ? trip.end_date : today;
  if (last < trip.start_date) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  const { data, error } = await sb.from("expenses").select("*").is("trip_id", null).is("refund_of", null).gt("amount", 0)
    .gte("occurred_at", trip.start_date).lte("occurred_at", last).order("occurred_at").order("id").limit(200);
  if (seq !== tripReportSeq) return;
  if (error) { el.classList.remove("hidden"); renderLoadError("tripUntagged", error, renderTripReport); return; }
  let seen = [];
  try { seen = JSON.parse(prefGet(`tripUntaggedSeen:${trip.id}`) || "[]"); } catch { seen = []; }
  const hidden = new Set(seen);
  const rows = untaggedInTrip(trip, data || [], today).filter((r) => !hidden.has(r.id));
  if (!rows.length) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  const n = rows.length;
  el.innerHTML = `<div style="background:var(--panel-2);border:1px solid var(--border);border-radius:12px;padding:var(--sp-3)">
      <p style="margin:0;font-size:var(--fs-sm)">${n} expense${n === 1 ? " is" : "s are"} dated during this trip but not on it. Tick any that belong.</p>
      <div style="margin-top:8px">${rows.map((r) => `<label class="exp" style="cursor:pointer;justify-content:flex-start;gap:var(--sp-3);color:var(--text);font-size:var(--fs-base);margin:0">
          <input type="checkbox" class="trip-untagged-pick" value="${esc(r.id)}" style="width:auto;flex-shrink:0" />
          <span style="flex:1;min-width:0"><span>${esc(r.description || r.merchant || "(no description)")}</span><br><span class="meta">${r.occurred_at} · ${esc(r.category || "Uncategorized")}</span></span>
          <span class="amt">${fmt(r.amount)}</span></label>`).join("")}</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:8px">
        <button type="button" class="btn-sm" id="tripUntaggedAddBtn">Add ticked to ${esc(trip.name)}</button>
        <button type="button" class="secondary btn-sm" id="tripUntaggedHideBtn">Hide these</button>
      </div>
    </div>`;
  el.classList.remove("hidden");
  $("tripUntaggedHideBtn").onclick = () => {
    prefSet(`tripUntaggedSeen:${trip.id}`, JSON.stringify([...hidden, ...rows.map((r) => r.id)]));
    el.classList.add("hidden");
    el.innerHTML = "";
  };
  $("tripUntaggedAddBtn").onclick = async () => {
    const ids = [...el.querySelectorAll(".trip-untagged-pick:checked")].map((c) => c.value);
    if (!ids.length) return toast("Tick the expenses that belong to this trip first");
    // Money back on a ticked purchase comes along, as it does from the edit
    // sheet and the bulk bar: left behind, the trip would show the purchase
    // at full price, and deleting the trip with its expenses would then be
    // refused over a refund that is not on it. Read from the database, since
    // a refund can be dated after the trip and outside every cache.
    const addBtn = $("tripUntaggedAddBtn");
    addBtn.disabled = true;
    const { data: refundRows, error: refundErr } = await sb.from("expenses").select("id, trip_id").in("refund_of", ids);
    if (refundErr) { addBtn.disabled = false; return toast(dbMessage(refundErr), "error"); }
    // Each expects the trip it has now (none, for the ticked purchases), so
    // one tagged elsewhere meanwhile refuses the batch rather than being
    // moved off the other trip.
    const { message } = await moneyTx([
      ...ids.map((id) => ({ op: "update", table: "expenses", id, set: { trip_id: trip.id }, expect: { trip_id: null } })),
      ...(refundRows || []).filter((r) => r.trip_id !== trip.id)
        .map((r) => ({ op: "update", table: "expenses", id: r.id, set: { trip_id: trip.id }, expect: { trip_id: r.trip_id ?? null } })),
    ], { reloadActivity: false });
    addBtn.disabled = false;
    if (message) return toast(message, "error");
    await loadExpenses();
    toast(`Added ${ids.length} expense${ids.length === 1 ? "" : "s"} to ${trip.name}`);
  };
}

$("tripExportBtn").onclick = () => {
  const trip = tripById(openTripId);
  if (!trip) return;
  if (tripExpensesError) return toast("This trip's expenses did not load, so there is nothing reliable to save. Try again.", "error");
  const rows = rowsForTrip(trip);
  const slug = trip.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "trip";
  exportPage(`the ${trip.name} trip report and its expenses`, `trip-${slug}-${localDateISO()}`,
    () => tripSections({ trip, report: tripReport(trip, rows, localDateISO()), rows, dateRange: tripDateRange(trip) }, acctName),
    rows.length > 0, { page: "Trip", trip: trip.name });
};

// ---- new / edit trip ----
let editingTrip = null;
let tripFormPickInto = null;

function openTripForm(trip, { pickInto = null } = {}) {
  editingTrip = trip;
  tripFormPickInto = pickInto;
  $("tripFormTitle").textContent = trip ? "Edit trip" : "New trip";
  $("tripName").value = trip?.name ?? "";
  $("tripStart").value = trip?.start_date ?? "";
  $("tripEnd").value = trip?.end_date ?? "";
  $("tripBudgetInput").value = trip?.budget ?? "";
  openModal("tripFormModal");
}
$("tripFormClose").onclick = () => { closeModal("tripFormModal"); editingTrip = null; tripFormPickInto = null; };
$("tripEditBtn").onclick = () => { const t = tripById(openTripId); if (t) openTripForm(t); };

$("tripSaveBtn").onclick = async () => {
  const name = $("tripName").value.trim();
  if (!name) { flagField("tripName", "Give the trip a name, like New York 2026."); return toast("Give the trip a name"); }
  const clash = trips.find((t) => tripNameKey(t.name) === tripNameKey(name) && t.id !== editingTrip?.id);
  if (clash) { flagField("tripName", "You already have a trip with that name. Try adding the year or the month."); return toast("You already have a trip with that name", "error"); }
  const start = $("tripStart").value;
  if (!start) { flagField("tripStart", "Pick the first day of the trip."); return toast("Pick the first day"); }
  const end = $("tripEnd").value || null;
  // A mistyped year (0202, 20266) is refused here and by the database: a trip
  // reaching back centuries would have the report count every day of it.
  const yearsSaid = "A trip's dates have to fall between 2000 and 2100. Check the year.";
  if (start < TRIP_DATE_MIN || start > TRIP_DATE_MAX) { flagField("tripStart", yearsSaid); return toast("Check the year of the first day", "error"); }
  if (end && end > TRIP_DATE_MAX) { flagField("tripEnd", yearsSaid); return toast("Check the year of the last day", "error"); }
  if (end && end < start) { flagField("tripEnd", "The last day cannot be before the first day."); return toast("The last day is before the first day", "error"); }
  const budgetEl = $("tripBudgetInput");
  if (budgetEl.validity.badInput) { flagField("tripBudgetInput", "That is not a number the app can read. Use digits only, like 1500."); return toast("Check the budget", "error"); }
  const rawBudget = budgetEl.value.trim();
  const budget = rawBudget ? Math.round(parseFloat(rawBudget) * 100) / 100 : null;
  if (rawBudget && !(budget > 0)) { flagField("tripBudgetInput", "A budget has to be more than $0. Leave it blank to just keep track."); return toast("A budget has to be more than $0", "error"); }

  const row = { name, start_date: start, end_date: end, budget };
  $("tripSaveBtn").disabled = true;
  const res = editingTrip
    ? await sb.from("trips").update(row).eq("id", editingTrip.id).select("id")
    : await sb.from("trips").insert(row).select("id");
  $("tripSaveBtn").disabled = false;
  if (res.error) {
    const taken = res.error.code === "23505";
    flagField("tripName", taken ? "You already have a trip with that name." : null);
    return toast(taken ? "You already have a trip with that name" : dbMessage(res.error), "error");
  }
  const saved = (res.data || [])[0];
  if (!saved) { await reloadTripsAndExpenses(); return toast("That trip is no longer there, so nothing was saved", "error"); }
  const pickInto = tripFormPickInto;
  closeModal("tripFormModal");
  editingTrip = null; tripFormPickInto = null;
  await reloadTripsAndExpenses();
  if (pickInto) {
    $(pickInto).value = saved.id;
    tripPickerPrev[pickInto] = saved.id;
    if (pickInto === "fTrip") { tripChosenByHand = true; $("fTripHint").classList.add("hidden"); }
    if (pickInto === "eTrip") { eTripTouched = true; showEditTripHint(); }
    syncOrigRow(pickInto === "fTrip" ? "f" : "e");
  }
  toast(`Saved ${name}`);
};

// ---- delete a trip, with or without its expenses ----
$("tripDeleteBtn").onclick = () => {
  const trip = tripById(openTripId);
  if (!trip) return;
  if (tripExpensesError) return toast("This trip's expenses did not load, so it cannot be deleted safely right now. Try again.", "error");
  const rows = rowsForTrip(trip);
  const n = rows.length;
  const total = rows.reduce((s, r) => s + Number(r.amount), 0);
  $("tripDeleteTitle").textContent = `Delete ${trip.name}?`;
  $("tripDeleteText").textContent = n
    ? `${n} expense${n === 1 ? " is" : "s are"} tagged to it, ${fmt(total)} in all. Keep them and they just lose the trip label. Delete them too and their money goes back to the accounts they came from. Either can be undone straight afterwards.`
    : "Nothing is tagged to it. You can undo this straight afterwards.";
  $("tripDeleteKeepBtn").textContent = n ? "Delete the trip, keep its expenses" : "Delete the trip";
  $("tripDeleteAllBtn").textContent = `Delete the trip and its ${n} expense${n === 1 ? "" : "s"}`;
  $("tripDeleteAllBtn").classList.toggle("hidden", !n);
  openModal("tripDeleteModal");
};
$("tripDeleteClose").onclick = () => closeModal("tripDeleteModal");

function closeTripSheets() {
  closeModal("tripDeleteModal");
  closeModal("tripModal");
  openTripId = null;
}

// The trip only. Its expenses lose the label through the database's own
// "on delete set null", in the same statement. Undo puts the trip back with
// the same id and re-tags exactly the expenses it had, in one transaction.
$("tripDeleteKeepBtn").onclick = async () => {
  const trip = tripById(openTripId);
  if (!trip) return;
  const taggedIds = rowsForTrip(trip).map((r) => r.id);
  $("tripDeleteKeepBtn").disabled = true;
  const { error } = await sb.from("trips").delete().eq("id", trip.id);
  $("tripDeleteKeepBtn").disabled = false;
  if (error) return toast(dbMessage(error), "error");
  closeTripSheets();
  await loadTrips();
  await loadExpenses();
  toast(`Deleted ${trip.name}`, "info", { label: "Undo", onAction: () => restoreTrip(trip, taggedIds) });
};

async function restoreTrip(trip, taggedIds) {
  const { message } = await moneyTx([
    { op: "insert", table: "trips", row: trip },
    // Expects each to still have no trip: one put on another trip in the
    // meantime refuses the undo rather than being taken off that trip.
    ...taggedIds.map((id) => ({ op: "update", table: "expenses", id, set: { trip_id: trip.id }, expect: { trip_id: null } })),
  ], { reloadActivity: false });
  if (message) return toast(`Cannot undo. ${message}`, "error");
  await loadTrips();
  await loadExpenses();
  toast(`Restored ${trip.name}`);
}

// The trip AND its expenses, as one transaction built exactly like the bulk
// delete: each expense expects what this device shows, the money goes back
// netted per account, and the trip's own delete is the last step.
$("tripDeleteAllBtn").onclick = async () => {
  const trip = tripById(openTripId);
  if (!trip) return;
  const rows = rowsForTrip(trip);
  const refusal = expenseRemovalRefusal(rows);
  if (refusal) return toast(refusal, "error");
  const steps = rows.map((r) => ({ op: "delete", table: "expenses", id: r.id, expect: { amount: r.amount, account_id: r.account_id } }));
  for (const [accountId, amount] of netAmountByAccount(rows)) steps.push(...chargeSteps(accountId, amount, -1));
  steps.push({ op: "delete", table: "trips", id: trip.id });
  $("tripDeleteAllBtn").disabled = true;
  const { message } = await moneyTx(steps);
  $("tripDeleteAllBtn").disabled = false;
  if (message) { await loadExpenses(); return toast(message, "error"); }
  closeTripSheets();
  await loadAssets(); await loadDebts(); await loadTrips(); await loadExpenses();
  const what = `${rows.length} expense${rows.length === 1 ? "" : "s"}`;
  toast(`Deleted ${trip.name} and ${what}`, "info", { label: "Undo", onAction: () => restoreTripWithExpenses(trip, rows) });
};

// The batch restore, with the trip put back first so its expenses have
// something to point at. Purchases go in before money back on them, which the
// refund cap reads. Checked before anything goes back, like every restore.
async function restoreTripWithExpenses(trip, rows) {
  const net = [...netAmountByAccount(rows)];
  const blocked =
    assetDeltaError(net.map(([accountId, amount]) => ({ accountId, amount, sign: -1 })))
    || chargeRefusalReason(net.map(([accountId, amount]) => ({ accountId, amount, sign: +1 })))
    || owedFloorError(net.map(([accountId, amount]) => ({ accountId, amount, sign: +1 })));
  if (blocked) return toast(`Cannot undo. ${blocked}`, "error");
  const ordered = [...rows].sort((a, b) => (a.refund_of ? 1 : 0) - (b.refund_of ? 1 : 0));
  const { message } = await moneyTx([
    { op: "insert", table: "trips", row: trip },
    { op: "insert", table: "expenses", rows: ordered },
    ...net.flatMap(([accountId, amount]) => chargeSteps(accountId, amount, +1)),
  ]);
  if (message) return toast(`Cannot undo. ${message}`, "error");
  await loadAssets(); await loadDebts(); await loadTrips(); await loadExpenses();
  toast(`Restored ${trip.name} and its expenses`);
}

// ---- REPORTS ---------------------------------------------------------------

// The window behind "a typical month". Named rather than a bare 6 so the two
// places that read this figure - the Reports tile and the Q&A - cannot drift
// apart the way they already did once.
const TYPICAL_MONTH_WINDOW = 6;

// How many months of bars the "Money in and out" chart shows. A third six
// that is not either of the others: this one is about how much fits legibly
// on a chart, and could reasonably change without touching what "typical"
// means or what the model is shown. Read by the card and by its export, so
// the picture and the saved file cannot disagree.
const MONEY_IN_OUT_MONTHS = 6;
const typicalMonth = () => averageMonth(
  allExpenses,
  accountActivity.filter((a) => a.kind === "income"),
  lastMonths(TYPICAL_MONTH_WINDOW, monthKey())
);

// ---- REPORTS PERIOD (month or whole year) ----------------------------------
// Every figure on this page is filtered by a DATE PREFIX (sumBy and the list
// filters all use startsWith), so a year is simply a shorter prefix: "2026"
// instead of "2026-09". That is what makes a year view cost almost nothing -
// no second aggregation path, no parallel set of functions that could drift
// from the month ones the way two copies of a calculation always eventually do.
//
// The scope lives in a toggle rather than as extra entries in the dropdown.
// Mixing "August 2026" and "2026" in one list makes the reader check which
// kind each option is before choosing, and the list grows every year.
// How many transactions the Reports list draws at once. Not a data limit: the
// totals, charts and every export still cover the whole period, this only
// bounds the DOM a year view builds on each render.
const REPORT_LIST_MAX = 400;
const REPORT_SCOPES = ["month", "year"];
const reportScopePills = wireTogglePills({
  attr: "data-scope",
  storageKey: "reportsScope",
  options: REPORT_SCOPES,
  fallback: "month",
  apply: async () => { await populateReportPeriodSelect(); await renderReports(); },
});
function reportScope() { return reportScopePills.current(); }

// One definition of "which period is on screen", read by renderReports and by
// all three export buttons, so a file can never be scoped differently from the
// page it was exported from.
function reportPeriod() {
  const scope = reportScope();
  const value = $("monthSel").value;
  if (scope === "year") {
    const year = /^\d{4}$/.test(value) ? value : String(new Date().getFullYear());
    return { scope, key: year, label: year, noun: "year" };
  }
  const ym = /^\d{4}-\d{2}$/.test(value) ? value : monthKey();
  return { scope, key: ym, label: monthLabel(ym), noun: "month" };
}

// A year's rows come from their own query, NOT from allExpenses. That cache is
// capped at HISTORY_CACHE_MONTHS, so aggregating last year out of it would
// silently report a part-year as the whole year - a confidently wrong total,
// which is the one failure this app works hardest to avoid. Cached per year so
// toggling back and forth is free, and cleared by loadExpenses() so a newly
// logged expense cannot leave a stale year on screen.
const yearRowsCache = new Map();
function clearYearRowsCache() { yearRowsCache.clear(); }

// PostgREST caps a response at the project's max-rows setting, and it does so
// SILENTLY - a truncated year would understate the total, every breakdown, the
// CSV and the printed report, which is exactly the confidently-wrong figure
// rowsForYear exists to prevent. So ask for explicit pages and stop only when
// a short one comes back, rather than trusting one unbounded select.
const TOO_MANY_EXPENSE_ROWS = "That period has more transactions than can be loaded at once. Try one month at a time.";
const TOO_MANY_HISTORY_ROWS = "There are more transactions in the last 12 months than can be loaded at once.";
const ROW_PAGE_SIZE = 1000;
const MAX_ROW_PAGES = 50; // 50,000 rows in one year is not a real personal budget
async function fetchAllPages(buildQuery, tooManyMessage = TOO_MANY_EXPENSE_ROWS) {
  const out = [];
  for (let page = 0; page < MAX_ROW_PAGES; page++) {
    const from = page * ROW_PAGE_SIZE;
    const { data, error } = await buildQuery().range(from, from + ROW_PAGE_SIZE - 1);
    if (error) throw error;
    out.push(...(data || []));
    if (!data || data.length < ROW_PAGE_SIZE) return out;
  }
  // Every page came back full, so there is more than the cap allows. Returning
  // what we have would understate every figure with no signal at all - the
  // exact silent truncation this function exists to prevent, just moved to a
  // higher threshold. Fail loudly; every caller already reports the error.
  throw new Error(tooManyMessage);
}

async function rowsForYear(year) {
  if (yearRowsCache.has(year)) return yearRowsCache.get(year);
  const from = `${year}-01-01`, to = `${year}-12-31`;
  const [expenses, income] = await Promise.all([
    // Each .range() is a SEPARATE query, and Postgres does not promise a stable
    // order for rows tied on the sort key - so paging on a date alone can hand
    // back the same row twice or skip it entirely at a page boundary. `id`
    // breaks every tie, which is what makes the paging above sound.
    fetchAllPages(() => sb.from("expenses").select("*")
      .gte("occurred_at", from).lte("occurred_at", to)
      .order("occurred_at", { ascending: false })
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })),
    fetchAllPages(() => sb.from("account_activity").select("*").eq("kind", "income")
      .gte("occurred_at", from).lte("occurred_at", to)
      .order("occurred_at", { ascending: false })
      .order("id", { ascending: false })),
  ]);
  // A failed fetch throws out of fetchAllPages and is never cached, so the next
  // render retries rather than showing an empty year forever.
  const rows = { expenses, income };
  yearRowsCache.set(year, rows);
  return rows;
}

// The rows every card on this page aggregates over. Month mode keeps reading
// the already-loaded caches exactly as before; only year mode fetches.
async function reportRows(period) {
  if (period.scope !== "year") {
    return { expenses: allExpenses, income: accountActivity.filter((a) => a.kind === "income") };
  }
  return await rowsForYear(period.key);
}

// The months to draw in "Money in and out". A month view keeps its trailing
// six; a year view shows that year's own months, trimmed at the current month
// so the CURRENT year does not render empty bars for months that have not
// happened yet - a flat December would read as "spent nothing", not "not yet".
function reportTrendMonths(period) {
  if (period.scope !== "year") return lastMonths(MONEY_IN_OUT_MONTHS, period.key);
  const thisMonth = monthKey();
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const ym = `${period.key}-${String(m).padStart(2, "0")}`;
    if (ym > thisMonth) break;
    months.push(ym);
  }
  return months;
}

// The years worth offering, from the earliest expense on record rather than a
// fixed count - a year with nothing in it is not a real choice, and the
// 12-month expense cache cannot answer "which years exist" by itself.
// One cheap query (a single row), run once per Reports load.
let reportYearsCache = null;
async function reportYears() {
  if (reportYearsCache) return reportYearsCache;
  const thisYear = new Date().getFullYear();
  // BOTH tables, because the year view shows money in as well as money out.
  // Asking expenses alone made a year with income and no logged spending
  // unreachable, even though its "Money in and out" and savings rate would
  // have been real.
  const [exp, inc] = await Promise.all([
    sb.from("expenses").select("occurred_at").order("occurred_at", { ascending: true }).limit(1),
    sb.from("account_activity").select("occurred_at").eq("kind", "income")
      .order("occurred_at", { ascending: true }).limit(1),
  ]);
  // An earlier version destructured only `data` and cached whatever came back.
  // One network blip then hid every past year for the rest of the session with
  // nothing said, so the error has to propagate: the caller rolls the toggle
  // back and reports it, and nothing is cached.
  if (exp.error || inc.error) throw exp.error || inc.error;
  const earliest = [exp.data?.[0]?.occurred_at, inc.data?.[0]?.occurred_at]
    .filter(Boolean).sort()[0];
  const firstYear = earliest ? Number(String(earliest).slice(0, 4)) : thisYear;
  const years = [];
  for (let y = thisYear; y >= Math.min(firstYear, thisYear); y--) years.push(String(y));
  reportYearsCache = years;
  return years;
}

// Refills the picker for the active scope, keeping the reader on the same
// stretch of time across a toggle where that is possible: switching to Year
// lands on the year of the month you were reading, and switching back lands on
// a month inside the year you were reading rather than jumping to today.
async function populateReportPeriodSelect() {
  const sel = $("monthSel");
  const previous = sel.value;
  if (reportScope() === "year") {
    const years = await reportYears();
    sel.innerHTML = years.map((y) => `<option value="${y}">${y}</option>`).join("");
    const carried = /^\d{4}/.test(previous) ? previous.slice(0, 4) : "";
    sel.value = years.includes(carried) ? carried : years[0];
  } else {
    const months = lastMonths(Math.min(MONTH_PICKER_MONTHS, HISTORY_CACHE_MONTHS)).reverse();
    sel.innerHTML = months.map((m) => `<option value="${m}">${monthLabel(m)}</option>`).join("");
    // Keep the month that was already selected. loadReports() runs on every
    // visit to Reports and this rebuilds the list every time, so without this
    // the picker silently snapped back to the current month whenever you left
    // the page and came back - a behaviour the old rebuild-only-if-the-length-
    // changed guard used to provide.
    const keepMonth = months.includes(previous) ? previous : "";
    const carriedYear = /^\d{4}$/.test(previous) ? previous : "";
    // Coming back from a past year, land on the latest month of that year the
    // picker actually holds rather than on a blank value.
    const inYear = carriedYear ? months.filter((m) => m.startsWith(carriedYear)) : [];
    sel.value = keepMonth || (inYear.length ? inYear[0] : monthKey());
  }
}

// Gets the model ready to read a question before one is asked: loaded, and
// with the fixed opening of the reader's prompt already read. Measured, that
// opening is about 1.7 of the 4 seconds a first question spends being read.
// It holds nothing of the user's, so opening the page sends none of it.
//
// Skipped while the last one still counts. The model sleeps after ten minutes
// (GEMMA_KEEP_ALIVE), and warming it between two questions makes the second
// SLOWER, because it pushes out the longer prompt the first left behind.
const QA_READY_MS = 9 * 60 * 1000;
let qaReadyAt = 0;
function readyQaModel() {
  if (!GEMMA_ENDPOINT || Date.now() - qaReadyAt < QA_READY_MS) return;
  qaReadyAt = Date.now();
  warmUpGemma({ endpoint: GEMMA_ENDPOINT, model: GEMMA_MODEL, key: GEMMA_AUTH_KEY, prompt: queryPromptOpening(new Date()) });
}

async function loadReports() {
  readyQaModel();
  if (!allExpenses.length) await loadExpenses();
  await populateReportPeriodSelect();
  $("monthSel").onchange = renderReports;
  renderReports();
  loadInsights();
  populateHistoryAccountSelect();
  renderAccountHistory();
  await renderNetWorthTrend();
}

// Real stored snapshots (net_worth_snapshots), not a live reconstruction
// - see the card's comment in index.html for why. Not scoped to monthSel,
// same as the account balance history chart above.
const NET_WORTH_TREND_EMPTY = $("netWorthTrendEmpty").innerHTML;
async function renderNetWorthTrend() {
  let rows;
  try {
    rows = await fetchAllPages(() => sb.from("net_worth_snapshots").select("*").order("snapshot_date", { ascending: true }),
      "There are more days recorded than can be loaded at once.");
  } catch (error) {
    // "Not enough history yet" would be saying something this did not find out.
    $("netWorthTrendEmpty").classList.remove("hidden");
    renderLoadError("netWorthTrendEmpty", error, renderNetWorthTrend);
    return;
  }
  $("netWorthTrendEmpty").innerHTML = NET_WORTH_TREND_EMPTY;
  $("netWorthTrendEmpty").classList.toggle("hidden", rows.length >= 2);
  if (rows.length < 2) return; // a single point isn't a "trend"
  const labels = rows.map((r) => shortDay(r.snapshot_date));
  renderLineChart($("netWorthTrendChart"), labels, rows.map((r) => Number(r.net_worth)),
    { x: dateAxisTitle(rows.map((r) => r.snapshot_date)), y: "Net worth" });
}

// ---- BUDGETS (the project notes, Reports & Net Worth #2) ---------------------
async function loadBudgets() {
  const { data, error } = await sb.from("budgets").select("*").order("category");
  if (noteLoad("budgets", error)) budgets = data || [];
}
const reloadBudgets = async () => {
  await loadBudgets();
  await ensureBudgetPeriodCurrent();
  renderBudgets();
  renderBudgetWarnings();
};

// Records what the budget IS this month, so a past month stays comparable to
// what was actually planned at the time rather than to whatever the limit
// happens to be whenever someone looks back. `budgets` carries one current
// limit per category with no effective dating, so without this the Reports
// comparison could only ever measure August against a September number.
//
// Written on app load, the same shape as snapshotNetWorthIfNeeded: there is no
// server or cron for a static PWA. Only ever touches the CURRENT month, so a
// month that has rolled over is frozen at whatever was in force when it ended.
//
// The delete half matters as much as the upsert: removing a budget mid-month
// has to remove this month's record of it too, or the comparison would keep
// measuring against a limit the user has since taken away.
let budgetPeriodSyncedFor = null;

async function syncBudgetPeriod() {
  // Below, a budget missing from the list has its record for this month
  // deleted. With the list not loaded, that was every one of them.
  if (!loadsGood(["budgets"])) throw new Error("the budgets have not loaded");
  const period = monthKey();
  // Read first, write only on a real difference. The overwhelmingly common
  // case is opening the app on a day nothing changed, and an unconditional
  // upsert plus delete made that cost two writes before loadExpenses even ran.
  const { data, error: readErr } = await sb.from("budget_periods")
    .select("id, category, monthly_limit, classification").eq("period", period);
  if (readErr) throw readErr;
  const existing = data || [];
  const stored = new Map(existing.map((r) => [r.category, r]));
  const unchanged = (r, b) => r
    && Number(r.monthly_limit) === Number(b.monthly_limit)
    && (r.classification ?? null) === (b.classification ?? null);

  const changed = budgets.filter((b) => !unchanged(stored.get(b.category), b));
  if (changed.length) {
    const { error } = await sb.from("budget_periods").upsert(
      changed.map((b) => ({
        period, category: b.category,
        monthly_limit: b.monthly_limit, classification: b.classification ?? null,
        updated_at: new Date().toISOString(),
      })),
      { onConflict: "user_id,period,category" }
    );
    // supabase-js RESOLVES on a query error rather than rejecting, so without
    // this the caller's try/catch can never fire and a failed write is
    // invisible - the silent-no-op class this project keeps having to fix.
    if (error) throw error;
  }

  // Deleted BY ID rather than by a "not in (...)" filter built from category
  // names. That filter was assembled by string-joining quoted names, so a
  // category containing a comma or a double quote would split into two values,
  // match neither, and delete the record of a budget the user still has set.
  const goneIds = existing.filter((r) => !budgets.some((b) => b.category === r.category)).map((r) => r.id);
  if (goneIds.length) {
    const { error } = await sb.from("budget_periods").delete().in("id", goneIds);
    if (error) throw error;
  }
  budgetPeriodSyncedFor = period;
}

// Catches the month rolling over while the app stays open. This is a PWA whose
// home-screen icon is expected to stay open all day, so without it an app left
// running from the 31st into the 1st never records the month it has just
// entered until the next cold load - the same past-midnight class
// capBackwardLookingDates() already guards against. Also retries a sync that
// failed earlier, since a failure leaves budgetPeriodSyncedFor null.
// Costs a string compare in the common case.
async function ensureBudgetPeriodCurrent() {
  if (budgetPeriodSyncedFor === monthKey() || !loadsGood(["budgets"])) return;
  try { await syncBudgetPeriod(); } catch (e) { console.warn("budget period sync failed", e); }
}

// The picked period's recorded budgets, for the Reports comparison.
// Deliberately its own fetch rather than a cache: Reports can reach back
// further than the expense cache does, and this is one small indexed read per
// period change. `key` is "YYYY-MM" for a month or "YYYY" for a whole year,
// matching reportPeriod().key exactly so the two cannot disagree about scope.
async function loadBudgetPeriods(key) {
  let q = sb.from("budget_periods").select("period, category, monthly_limit, classification");
  q = key.length === 4 ? q.like("period", `${key}-%`) : q.eq("period", key);
  const { data, error } = await q.order("period").order("category");
  if (error) throw error;
  return data || [];
}

// Whether this user has EVER recorded a budget. Distinguishes "you have not
// used budgets" - where the card should not appear at all - from "you use
// budgets but had none in this particular month", which is a real answer worth
// printing rather than a blank card.
async function hasAnyBudgetHistory() {
  const { count, error } = await sb.from("budget_periods").select("id", { count: "exact", head: true });
  // Swallowing this returned false, which hides the card and reads as "you
  // have never used budgets" - a failed read stating a fact about the user.
  // Throwing puts it on the same renderLoadError path as the period fetch.
  if (error) throw error;
  return (count || 0) > 0;
}

// The compact at-a-glance banner at the top of the Log page, distinct from
// the Budgets card further down (renderBudgets) which lists every limit and
// is where they're set - this one only ever appears when something is
// actually at or over its limit, the same "surface it without being asked"
// pattern assetMaturityNotice/assetStaleNotice already use. Both are scoped
// to the current calendar month (monthKey(), no month-selector input), since
// that's what "am I about to go over budget right now" means. Called from
// loadExpenses() (a new expense can change this) and whenever budgets
// themselves change (saveBudgetBtn, the delete handler in renderBudgets).
function renderBudgetWarnings() {
  const byCat = sumBy(allExpenses, "category", monthKey());
  budgetWarnings = budgetStatus(budgets, byCat).filter((s) => s.warn);
  budgetWarningsMonth = monthKey();
  $("budgetWarningNotice").classList.toggle("hidden", !budgetWarnings.length);
  $("budgetWarningList").innerHTML = budgetWarnings.map((s) =>
    `<div>${esc(s.category)}: ${s.over ? "over budget" : `${s.pct}% of budget`} (${fmt(s.spent)} / ${fmt(s.limit)})</div>`
  ).join("");
  renderTabDots();
}

// Appended to a "Saved" toast right after logging/editing an expense, so
// the warning shows up at the moment it becomes true, not just as a
// passive banner the user has to notice on their own. Looks up the
// category in budgetWarnings (set by the renderBudgetWarnings() call that
// already happened via loadExpenses() earlier in the same save handler).
function budgetWarningToastSuffix(category) {
  const w = budgetWarnings.find((s) => s.category === category);
  if (!w) return "";
  return w.over ? ` · ${category} is over budget` : ` · ${category} is at ${w.pct}% of budget`;
}

// Lives on the Log page now, not Reports, so it is always scoped to the
// CURRENT month rather than following the Reports month selector - a limit
// you are setting is about the month you are in, and a budget bar that
// silently reported some other month's spend because a selector three
// screens away was left on it would be actively misleading. Called from
// loadExpenses() alongside renderBudgetWarnings(), which already computes
// the same current-month sumBy for the warning banner.
function renderBudgets(byCat = sumBy(allExpenses, "category", monthKey())) {
  // Deliberately not awaited: the card draws from `budgets` either way, and
  // this only catches the month having rolled over under a long-open tab.
  ensureBudgetPeriodCurrent();
  const statuses = budgetStatus(budgets, byCat);
  if (loadFailedOutright("budgets")) {
    renderLoadError("budgetsList", loadProblems.get("budgets"), reloadBudgets);
    renderBudgetSplit(statuses);
    renderSafeToSpend(statuses);
    return;
  }
  $("budgetsList").innerHTML = statuses.length
    ? statuses.map((s) => budgetRowHtml(s, { removable: true })).join("")
    : `<p class="muted">No budgets set yet. Set one below to cap what you spend on a category each month.</p>`;
  // Tapping a budget's name loads it into the form below, limit and tag
  // included, ready to change. Changing one used to mean finding its category
  // again in the dropdown, which nothing on the card said.
  document.querySelectorAll("[data-edit-budget]").forEach((el) => {
    el.onclick = () => {
      const category = el.dataset.editBudget;
      $("budgetCategory").value = category;
      if ($("budgetCategory").value !== category) {
        return toast(`${category} is no longer one of the categories, so remove this budget and set it again under another one`, "error");
      }
      $("budgetCategory").onchange();
      $("budgetLimit").scrollIntoView({ block: "center", behavior: "smooth" });
      $("budgetLimit").focus({ preventScroll: true });
      $("budgetLimit").select();
    };
  });
  document.querySelectorAll("[data-del-budget]").forEach((el) => {
    el.onclick = async () => {
      // Removing a budget threw away the limit AND its needs/wants/savings tag
      // with no confirm and no undo, which the review checklist does not allow
      // for a destructive action. Confirmed against the live schema that no
      // foreign key anywhere references `budgets`, which is the precondition
      // deleteLeafRowWithUndo documents: the row goes back verbatim, id
      // included, so a restore is complete rather than approximate.
      const row = budgets.find((b) => b.category === el.dataset.delBudget);
      if (!row) return toast("That budget is no longer there", "error");
      await deleteLeafRowWithUndo({
        table: "budgets",
        row,
        label: `the ${row.category} budget`,
        restoredMsg: "Budget restored",
        after: async () => {
          await loadBudgets();
          try { await syncBudgetPeriod(); } catch (e) { toast("Removed, but this month's budget record could not be updated", "error"); }
          renderBudgets();
          renderBudgetWarnings(); // a removed budget can also remove a Log-page warning
        },
      });
    };
  });
  renderBudgetSplit(statuses);
  renderSafeToSpend(statuses);
}

const CLASS_LABEL = { need: "need", want: "want", savings: "savings" };

// ONE row template, shared by the Plan card (live, current month, removable)
// and the Reports card (a recorded past month, read-only). Two copies would
// drift the first time either is tuned, and they are read as the same thing.
//
// The percentage is deliberately absent from the text: it was in the bar AND
// the number AND the words, three times per row. The bar carries proportion,
// so the text keeps only what the bar cannot say - the real money, and a state
// word on the rows that have a state. A healthy row says nothing extra, which
// is what makes an unhealthy one stand out.
function budgetRowHtml(s, { removable = false } = {}) {
  const barColor = s.over ? "var(--err)" : s.warn ? "var(--warn)" : "var(--ok)";
  const state = s.over
    ? ` <span style="color:var(--err)">over</span>`
    : s.warn ? ` <span style="color:var(--warn)">close</span>` : "";
  // Looked up BEFORE the truthiness test: a classification outside the three
  // is truthy but has no label, and indexing straight into the map rendered
  // the literal string "undefined" beside the category while the export said
  // "not tagged" for the very same row. Unknown now reads as untagged in both.
  const label = CLASS_LABEL[s.classification];
  const tag = label
    ? ` <span class="muted" style="font-size:var(--fs-xs)">${label}</span>` : "";
  const remove = removable
    ? `<button type="button" class="x" data-del-budget="${esc(s.category)}" aria-label="Remove the ${esc(s.category)} budget">✕</button>` : "";
  return `
      <div class="budget-row${removable ? " budget-row-removable" : ""}">
        <div class="budget-row-head">
          ${removable
            ? `<button type="button" class="budget-edit" data-edit-budget="${esc(s.category)}" aria-label="Change the ${esc(s.category)} budget"><span class="budget-row-name">${esc(s.category)}${tag}</span></button>`
            : `<span class="budget-row-name">${esc(s.category)}${tag}</span>`}
          <span class="budget-row-figs">${fmt(s.spent)} / ${fmt(s.limit)}${state}</span>
          ${remove}
        </div>
        <div class="budget-bar">
          <div style="background:${barColor};width:${Math.min(100, s.pct)}%;height:100%"></div>
        </div>
      </div>`;
}

// The needs/wants/savings view: what the plan is, and whether it is being
// followed. Hidden entirely when nothing is tagged - an untagged set has no
// split to state, and a 0/0/0 bar would assert something the user never said.
//
// Every string here says "budgeted", never "income". The frameworks this
// mirrors are shares of INCOME, so calling a share of budgeted money 50/30/20
// would state something false - see budgetSplit()'s own comment. The card
// shows the user their own arithmetic and names the common reference point
// without ever computing a target for them.
function renderBudgetSplit(statuses) {
  const el = $("budgetSplit");
  const fundsMonthly = sinkingFundMonthlyTotal(sinkingFundStatus(sinkingFunds));
  const split = budgetSplit(statuses, fundsMonthly);
  if (!split) { el.classList.add("hidden"); el.innerHTML = ""; return; }
  el.classList.remove("hidden");

  const parts = [
    { key: "need", label: "Needs", color: "var(--series-1)" },
    { key: "want", label: "Wants", color: "var(--series-2)" },
    { key: "savings", label: "Savings", color: "var(--series-8)" },
  ];
  // A zero-width segment would be an invisible slice with a visible row, so
  // the figure in each row is what actually carries that bucket's share.
  const bar = parts.map((p) =>
    `<div style="background:${p.color};width:${split[p.key].pct}%;height:100%"></div>`).join("");

  // One row per bucket: its share of the plan, then what has actually gone
  // out against it. Deliberately NO per-row progress bar, unlike the category
  // rows below, and the difference is the summary bar above: this section
  // already leads with a graphic carrying proportion, so a bar per row is the
  // third encoding of one fact (figures, state word, bar) sitting under a
  // fourth. The category rows have no summary graphic, which is exactly why
  // their bar survived the same compaction that took their percentage.
  //
  // It also keeps a warning-coloured bar from sitting right above the yellow
  // swatch identifying Wants.
  const row = (p) => {
    const b = split[p.key];
    // Words, never colour alone (WCAG 1.4.1) - read this row aloud in
    // greyscale and the state still comes through. Same vocabulary as
    // budgetRowHtml() below ("$x / $y" and a bare state word), so one card
    // does not state the same kind of fact two different ways.
    const state = b.over
      ? ` <span style="color:var(--err)">over</span>`
      : b.usedPct >= WARN_THRESHOLD_PCT ? ` <span style="color:var(--warn)">close</span>` : "";
    // The share STAYS in the text here, unlike the category rows. There the
    // percentage duplicated a bar in its own row; here it is the payload -
    // comparing a split against a 50/30/20-style reference is the whole point
    // of tagging, and a 5% slice of an 8px bar cannot be read to the point.
    const figures = b.undated
      ? `<span class="muted">no monthly figure</span>`
      : `${fmt(b.spent)} / ${fmt(b.planned)}${state}`;
    return `
      <div class="budget-row-head">
        <span class="budget-row-name"><span aria-hidden="true" class="split-chip" style="background:${p.color}"></span>${p.label} ${b.pct}%</span>
        <span class="budget-row-figs">${figures}</span>
      </div>`;
  };

  // Only what is specific to THIS user's numbers stays visible. The general
  // "why does savings have no figure" explanation lives behind the card's "i",
  // per the project-wide rule that a paragraph teaching a concept moves there
  // while a line stating a fact can stay - five dense lines of 11px prose is
  // what made this card heavy at 375px, measured rather than guessed.
  const untaggedNote = split.untaggedCount
    ? ` ${fmt(split.untaggedTotal)} across ${split.untaggedCount} ${split.untaggedCount === 1 ? "category" : "categories"} is not tagged, so it is not in the split.`
    : "";

  el.innerHTML = `
    <div class="muted" style="font-size:var(--fs-xs);margin-bottom:8px">How your ${fmt(split.taggedTotal)} of tagged budget splits, and how it is going</div>
    <div class="budget-split-bar">${bar}</div>
    ${parts.map(row).join("")}
    <p class="muted" style="margin:8px 0 0">This is a share of what you have budgeted, not of your income.${untaggedNote}</p>`;
}

// Takes the already-computed statuses rather than recomputing budgetStatus()
// a second time - renderBudgets() above is the only caller and already has
// them. See safeToSpend() in budgets.js for what this number does and does
// not include, and why null (no budgets at all) is a real, distinct state
// from $0.
const SAFE_TO_SPEND_EMPTY = $("safeToSpendEmpty").innerHTML;
// Everything the figure takes something off for. Missing one of these makes it
// too high, the one way this number must never be wrong.
const SAFE_TO_SPEND_LOADS = ["budgets", "goals", "bills", "expenses"];
function renderSafeToSpend(statuses) {
  if (SAFE_TO_SPEND_LOADS.some(loadFailedOutright)) {
    $("safeToSpendBody").classList.add("hidden");
    $("safeToSpendEmpty").classList.remove("hidden");
    $("safeToSpendEmpty").innerHTML = `<p class="muted" style="margin:8px 0 0">Some of your records did not load, so this cannot be worked out yet.</p>`;
    return;
  }
  $("safeToSpendEmpty").innerHTML = SAFE_TO_SPEND_EMPTY;
  const fundsMonthly = sinkingFundMonthlyTotal(sinkingFundStatus(sinkingFunds));
  const result = safeToSpend(statuses, billsForecast(), fundsMonthly);
  $("safeToSpendEmpty").classList.toggle("hidden", !!result);
  $("safeToSpendBody").classList.toggle("hidden", !result);
  if (!result) return;
  const { budgetedRoom, overspent, upcoming, funds, available } = result;
  $("safeToSpendAmount").textContent = fmt(available);
  // A negative figure is a real, useful fact (you're short for what's
  // already coming due), never floored to hide it - the color and the
  // words both say so, matching this app's rule that a fact is never
  // stated in color alone.
  $("safeToSpendAmount").style.color = available < 0 ? "var(--err)" : "";

  // Built as clauses so the note only ever mentions a deduction that is
  // really there, rather than printing "minus $0.00" twice.
  const deductions = [];
  if (upcoming > 0) deductions.push(`${fmt(upcoming)} due before the month ends`);
  if (funds > 0) deductions.push(`${fmt(funds)} you are setting aside`);
  $("safeToSpendNote").textContent = deductions.length
    ? `${fmt(budgetedRoom)} left across your budgets, minus ${deductions.join(" and ")}`
    : `Based on ${fmt(budgetedRoom)} left across your budgets`;

  // Overspending is named, never left as only a quietly smaller total. The
  // headline already counts it (see safeToSpend's own note on why flooring
  // per category overstates an aggregate), but a number on its own cannot
  // say WHY it shrank, and the whole point of catching an overspend is that
  // the user sees it happened.
  const overEl = $("safeToSpendOverspent");
  overEl.classList.toggle("hidden", !(overspent > 0));
  if (overspent > 0) {
    const n = statuses.filter((s) => s.over).length;
    overEl.textContent = `Already ${fmt(overspent)} over on ${n === 1 ? "one category" : `${n} categories`}. That is counted above, so this figure is what is left after it.`;
  }
}

// ---- SINKING FUNDS (Plan page) ----------------------------------------------
// Saving toward a known irregular cost. Deliberately never moves real money -
// see supabase/59_sinking_funds.sql's header for why, and
// the project notes, section 3 for the design.
async function loadSinkingFunds() {
  const { data, error } = await sb.from("sinking_funds").select("*").order("target_date", { nullsFirst: false });
  if (noteLoad("goals", error)) sinkingFunds = data || [];
}
const reloadSinkingFunds = async () => { await loadSinkingFunds(); renderSinkingFunds(); renderBudgets(); };

function renderSinkingFunds() {
  if (loadFailedOutright("goals")) {
    renderLoadError("sinkingFundsList", loadProblems.get("goals"), reloadSinkingFunds);
    return;
  }
  const statuses = sinkingFundStatus(sinkingFunds);
  $("sinkingFundsList").innerHTML = statuses.length
    ? statuses.map((s) => {
        const pctClamped = Math.min(100, s.pct);
        const barColor = s.complete ? "var(--ok)" : s.overdue ? "var(--err)" : "var(--accent-2)";
        // Every line states its own meaning in words; color is never the
        // only thing carrying it.
        let when = "No date set, so no monthly amount worked out";
        if (s.complete) when = "Fully saved";
        else if (s.overdue) when = `Was needed by ${s.targetDate}, and ${fmt(s.remaining)} is still short`;
        else if (s.monthsLeft === 0 && s.remaining > 0) {
          when = `All ${fmt(s.remaining)} of this is needed by ${s.targetDate}, this month`;
        } else if (s.monthlyNeeded != null) {
          when = `${fmt(s.monthlyNeeded)} a month to be ready by ${s.targetDate} (${s.monthsLeft} ${s.monthsLeft === 1 ? "month" : "months"} left)`;
        }
        // Actions sit on their own line under the bar rather than crowding the
        // figures: two text controls plus an amount wrap badly on a phone.
        return `
      <div style="margin-bottom:16px">
        <div class="row" style="justify-content:space-between;font-size:14px;gap:8px">
          <span>${esc(s.name)}</span>
          <span>${fmt(s.saved)} / ${fmt(s.target)} (${s.pct}%)</span>
        </div>
        <div style="background:var(--panel-2);border-radius:6px;height:6px;margin-top:4px;overflow:hidden">
          <div style="background:${barColor};width:${pctClamped}%;height:100%"></div>
        </div>
        <div class="row" style="justify-content:space-between;align-items:center;gap:12px;margin-top:2px">
          <span class="muted text-xs ${s.overdue ? "danger" : ""}">${esc(when)}</span>
          <span style="white-space:nowrap">
            <button type="button" class="link-action" data-add-fund="${esc(s.id)}" aria-label="Set money aside for ${esc(s.name)}">Add money</button>
            <button type="button" class="link-action" data-edit-fund="${esc(s.id)}" style="margin-left:var(--sp-6)" aria-label="Edit ${esc(s.name)}">Edit</button>
          </span>
        </div>
      </div>`;
      }).join("")
    : `<p class="muted">Nothing being saved for yet.</p>`;

  document.querySelectorAll("[data-edit-fund]").forEach((el) => {
    el.onclick = () => openFundForm(sinkingFunds.find((f) => f.id === el.dataset.editFund) || null);
  });
  document.querySelectorAll("[data-add-fund]").forEach((el) => {
    el.onclick = () => contributeToFund(sinkingFunds.find((f) => f.id === el.dataset.addFund));
  });
  renderTabDots();
}

// Raising `saved` is the whole operation: no asset is debited and no
// account_activity row is written. Setting money aside is a plan for money
// already held, not a movement of it - applying a balance delta here would
// invent a transaction that never happened.
let contributingFund = null;
function contributeToFund(fund) {
  if (!fund) return;
  contributingFund = fund;
  const st = sinkingFundStatus([fund])[0];
  $("fundContributeSub").textContent = `${fund.name}: ${fmt(st.saved)} of ${fmt(st.target)} set aside, ${fmt(st.remaining)} to go.`;
  $("fundContributeAmount").value = "";
  openModal("fundContributeModal");
}
$("fundContributeClose").onclick = () => {
  closeModal("fundContributeModal");
  contributingFund = null;
};
$("fundContributeConfirmBtn").onclick = async () => {
  // The modal's own visibility is the source of truth for "is this flow
  // still live", not the variable: Escape and a backdrop click both go
  // through the generic closeModal() and cannot clear a per-flow reference,
  // so checking the variable alone would act on a fund whose modal the user
  // had already dismissed. Guarding on the element covers every close path,
  // including any added later.
  if (!contributingFund || $("fundContributeModal").classList.contains("hidden")) return;
  const amount = parseFloat($("fundContributeAmount").value);
  if (!Number.isFinite(amount) || amount <= 0) { flagField("fundContributeAmount", "Enter an amount greater than zero"); return toast("Enter an amount greater than zero", "error"); }
  const saved = Math.round((Number(contributingFund.saved || 0) + amount) * 100) / 100;
  const { error } = await sb.from("sinking_funds").update({ saved }).eq("id", contributingFund.id);
  if (error) { flagField("fundContributeAmount", dbMessage(error)); return toast(dbMessage(error), "error"); }
  const name = contributingFund.name;
  closeModal("fundContributeModal");
  contributingFund = null;
  await loadSinkingFunds();
  renderSinkingFunds();
  renderBudgets(); // a smaller remaining need changes safe-to-spend
  toast(`${fmt(amount)} set aside for ${name}`);
};

function openFundForm(fund) {
  editingFund = fund;
  $("fundFormTitle").textContent = fund ? "Edit what you are saving for" : "New thing to save for";
  $("fundName").value = fund?.name ?? "";
  $("fundTarget").value = fund?.target_amount ?? "";
  $("fundSaved").value = fund?.saved ?? "";
  $("fundDate").value = fund?.target_date ?? "";
  $("fundNotes").value = fund?.notes ?? "";
  $("deleteFundBtn").classList.toggle("hidden", !fund);
  $("fundForm").classList.remove("hidden");
  $("fundForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function closeFundForm() { $("fundForm").classList.add("hidden"); editingFund = null; }

$("addFundBtn").onclick = () => openFundForm(null);
$("cancelFundBtn").onclick = closeFundForm;

$("saveFundBtn").onclick = async () => {
  const name = $("fundName").value.trim();
  const target_amount = parseFloat($("fundTarget").value);
  const savedRaw = $("fundSaved").value.trim();
  const saved = savedRaw === "" ? 0 : parseFloat(savedRaw);
  if (!name) { flagField("fundName", "Give this a name so you can tell it apart"); return toast("Name required", "error"); }
  if (!Number.isFinite(target_amount) || target_amount <= 0) { flagField("fundTarget", "Enter how much you need in total"); return toast("Enter a valid total", "error"); }
  if (!Number.isFinite(saved) || saved < 0) { flagField("fundSaved", "This cannot be less than zero"); return toast("Enter a valid amount set aside", "error"); }

  const row = { name, target_amount, saved, target_date: $("fundDate").value || null, notes: $("fundNotes").value.trim() || null };
  const { error } = editingFund
    ? await sb.from("sinking_funds").update(row).eq("id", editingFund.id)
    : await sb.from("sinking_funds").insert(row);
  if (error) { flagField("fundName", dbMessage(error)); return toast(dbMessage(error), "error"); }
  closeFundForm();
  await loadSinkingFunds();
  renderSinkingFunds();
  renderBudgets();
  toast("Saved");
};

$("deleteFundBtn").onclick = async () => {
  if (!editingFund) return;
  if (!(await confirmModal(`Stop saving for ${editingFund.name}? This only removes the goal, it does not touch any of your accounts.`, { title: "Remove this goal", confirmLabel: "Remove" }))) return;
  const row = editingFund;
  closeFundForm();
  await deleteLeafRowWithUndo({
    table: "sinking_funds", row, label: row.name,
    restoredMsg: "Goal restored",
    after: async () => { await loadSinkingFunds(); renderSinkingFunds(); renderBudgets(); },
  });
};

// Picking a category that already has a budget pre-fills its tag, because the
// save is an upsert that writes whatever the select says. Without this,
// changing a limit on a tagged category would silently clear the tag - and
// "Not set" has to keep meaning "untag this", so refusing to write null is not
// the fix; showing the current value is.
$("budgetCategory").onchange = () => {
  const existing = budgets.find((b) => b.category === $("budgetCategory").value);
  $("budgetClass").value = existing?.classification || "";
  if (existing) $("budgetLimit").value = existing.monthly_limit;
};

$("saveBudgetBtn").onclick = async () => {
  const category = $("budgetCategory").value;
  const monthly_limit = parseFloat($("budgetLimit").value);
  if (!category) { flagField("budgetCategory"); return toast("Pick a category"); }
  if (!Number.isFinite(monthly_limit) || monthly_limit <= 0) { flagField("budgetLimit"); return toast("Enter a valid monthly limit"); }
  // Read before writing: the upsert silently replaces an existing limit, and
  // a bare "Budget set" gave no sign whether a category had just been added
  // or quietly overwritten. The picker also kept its last value, so setting a
  // second category meant re-picking it or overwriting the first by accident.
  const replacing = budgets.some((b) => b.category === category);
  // Empty select means untagged, which is stored as NULL rather than "" - the
  // CHECK constraint only admits the three real values, and NULL is what the
  // split counts into no bucket.
  const classification = $("budgetClass").value || null;
  const { error } = await sb.from("budgets")
    .upsert({ category, monthly_limit, classification }, { onConflict: "user_id,category" });
  if (error) { flagField("budgetLimit"); return toast(dbMessage(error)); }
  $("budgetLimit").value = "";
  $("budgetCategory").value = "";
  $("budgetClass").value = "";
  await loadBudgets();
  // The user just acted, so a failure here is worth saying out loud: without
  // the record this month cannot be compared on Reports later.
  try { await syncBudgetPeriod(); } catch (e) { toast("Saved, but this month's budget record could not be updated", "error"); }
  renderBudgets();
  renderBudgetWarnings(); // a changed limit can newly trigger (or clear) a Log-page warning
  toast(replacing ? `${category} limit changed to ${fmt(monthly_limit)}` : `${category} limit set to ${fmt(monthly_limit)}`);
};

// ---- INVESTMENTS TAB --------------------------------------------------------
async function loadInvestmentTargets() {
  const { data, error } = await sb.from("investment_targets").select("*").order("bucket");
  if (noteLoad("targets", error)) investmentTargets = data || [];
}

// One snapshot per calendar day the app was actually opened, same
// reasoning and shape as snapshotNetWorthIfNeeded above - no cron/server
// trigger exists for a static PWA.
async function snapshotPortfolioIfNeeded() {
  if (!loadsGood(BALANCE_LOADS) || !pricesGood()) return; // same reason as net worth's
  const investmentAssets = countableInvestmentAssets();
  const holdings = investmentHoldings(investmentAssets, pricedAssetFindings());
  const totals = portfolioTotals(holdings, investmentAssets);
  const snapshot_date = localDateISO();
  await sb.from("portfolio_snapshots").upsert(
    { snapshot_date, total_value: totals.totalValue, total_cost_basis: totals.totalCostBasis },
    { onConflict: "user_id,snapshot_date" }
  );
}

// How many days of the user's own recaps to keep in memory. Same shape and
// the same reasoning as RECAP_HISTORY_DAYS for the market one.
const PORTFOLIO_RECAP_HISTORY_DAYS = 30;

async function loadPortfolioRecaps() {
  const { data, error } = await sb.from("portfolio_recaps")
    .select("trade_date,figures,summary,generated_by")
    .order("trade_date", { ascending: false })
    .limit(PORTFOLIO_RECAP_HISTORY_DAYS);
  // supabase-js RESOLVES on a query error rather than rejecting, so this has
  // to be checked explicitly - the class of bug that made syncBudgetPeriod()
  // fail silently and report a month as never budgeted.
  if (!noteLoad("notes", error)) { renderPortfolioRecap(); return; }
  portfolioRecaps = data || [];
  renderPortfolioRecap();
}

// The latest trading day we actually hold prices for. Keys off daily_prices
// exactly as buildDailyRecap() does server-side, so market holidays need no
// special-casing and no holiday list, and a weekend open just re-reads
// Friday.
function latestTradeDate() {
  let latest = null;
  for (const row of dailyPrices) {
    const d = row.trade_date;
    if (d && (!latest || d > latest)) latest = d;
  }
  return latest;
}

// Writes ONE end-of-day recap of the user's own investments, then asks the
// self-hosted Gemma for a paragraph about it.
//
// Client-side because it has to be: the figures name what this person owns
// and what it is worth, so the narrative can only come from the local model
// (tools/monthly-report.js is the precedent), and every figure is composed
// from the same app/investments.js exports the Investments tab renders from
// rather than recalculated, so the two cannot disagree.
//
// ONLY ONCE THE MARKET HAS CLOSED. An intraday figure dated to a trading day
// would state a settled close that had not happened yet - the same reason
// the day's candle is only final after the session ends.
//
// The honest gap: a day the app is never opened after the close gets no
// recap, and is never back-filled from a later day's prices. portfolio_
// snapshots has had exactly this property since migration 35.
let portfolioRecapBuiltFor = null;
let portfolioRecapRunning = false; // nothing waits for it, so a second load can start while it runs
async function buildPortfolioRecapIfNeeded() {
  if (portfolioRecapRunning) return;
  portfolioRecapRunning = true;
  try { await writePortfolioRecap(); } finally { portfolioRecapRunning = false; }
}
async function writePortfolioRecap() {
  const tradeDate = latestTradeDate();
  if (!tradeDate || portfolioRecapBuiltFor === tradeDate) return;
  if (marketStatus().open) return;
  if (!loadsGood([...BALANCE_LOADS, "activity", "sales", "targets", "notes"]) || !pricesGood()) return;

  const investmentAssets = countableInvestmentAssets();
  const holdings = investmentHoldings(investmentAssets, pricedAssetFindings());
  const figures = portfolioRecapFigures({
    tradeDate,
    holdings,
    totals: portfolioTotals(holdings, investmentAssets),
    allocation: allocationVsTarget(investmentAssets, holdings, investmentTargets),
    limitUsage: yearlyLimits().filter((g) => !g.unseen),
    realized: realizedGainSummary(holdingSales),
    dailyPrices,
  });
  if (!figures) return; // nothing owned yet, so nothing to recap

  const existing = portfolioRecaps.find((r) => r.trade_date === tradeDate);
  // Never spend a second model call on a day already written, and never
  // blank a paragraph already generated - the same reuse guard the market
  // recap uses, and for the same two reasons.
  if (existing?.summary) { portfolioRecapBuiltFor = tradeDate; return; }

  let summary = null;
  let skipped = "not_attempted";
  if (GEMMA_ENDPOINT) {
    const result = await generatePortfolioRecap(
      buildPortfolioRecapPrompt(figures),
      knownRecapFigures(figures),
      { endpoint: GEMMA_ENDPOINT, model: GEMMA_MODEL, key: GEMMA_AUTH_KEY }
    );
    summary = result.summary || null;
    skipped = result.summary ? null : result.reason;
  } else {
    skipped = "not_configured";
  }

  const { error } = await sb.from("portfolio_recaps").upsert({
    trade_date: tradeDate,
    figures,
    summary,
    // Only ever claims the model when one actually produced something -
    // generated_by has to stay an honest record.
    generated_by: summary ? "rollup+gemma" : "rollup",
    summary_skipped_reason: skipped,
    updated_at: new Date().toISOString(),
  }, { onConflict: "user_id,trade_date" });
  // Best effort: the tab is complete without this card, so nothing is shown.
  // But not silent either. This write was refused on every attempt for seven
  // weeks (the table's user_id had no default, fixed in migration 83) and the
  // bare return here is why nobody could tell: zero rows looked exactly like
  // "the market has not closed yet".
  if (error) { console.warn("portfolio note: could not save", error); return; }

  portfolioRecapBuiltFor = tradeDate;
  await loadPortfolioRecaps();
}

// One chart of what everything owned has been worth. There used to be two
// drawn from these same rows, a full-history card and a 14-day copy inside the
// health check, which is the same line twice on one page.
const INVEST_TREND_EMPTY = $("investTrendEmpty").innerHTML;
async function renderInvestmentsTrend() {
  let rows;
  try {
    rows = await fetchAllPages(() => sb.from("portfolio_snapshots").select("*").order("snapshot_date", { ascending: true }),
      "There are more days recorded than can be loaded at once.");
  } catch (error) {
    $("investTrendEmpty").classList.remove("hidden");
    renderLoadError("investTrendEmpty", error, renderInvestmentsTrend);
    return;
  }
  $("investTrendEmpty").innerHTML = INVEST_TREND_EMPTY;
  const dayLabel = (r) => shortDay(r.snapshot_date);

  // The box hides with too little history, or the first card on My portfolio
  // opens with an empty rectangle above the sentence saying why.
  $("investTrendEmpty").classList.toggle("hidden", rows.length >= 2);
  $("investTrendBox").classList.toggle("hidden", rows.length < 2);
  if (rows.length >= 2) {
    renderLineChart($("investTrendChart"), rows.map(dayLabel), rows.map((r) => Number(r.total_value)),
      { x: dateAxisTitle(rows.map((r) => r.snapshot_date)), y: "Total value" });
  }
}

// Exactly zero is neither a gain nor a loss, so it gets the same neutral
// var(--text) tone renderDailyRecap()'s breadth line and marketBreadth()'s
// pulse line already use for a tie - not var(--ok), which every call site
// used to fall into via `n >= 0`. Caught live: a flat 0.00% mover rendered
// with a green number, implying a gain that didn't happen.
const gainColor = (n) => (n == null ? "" : n > 0 ? "var(--ok)" : n < 0 ? "var(--err)" : "var(--text)");
// The tone CLASS for a .stat-bubble headline, the same three-way split
// gainColor makes and deliberately the same zero-is-neutral rule: a flat day
// is not a gain. Shared by the market recap's breadth line and the portfolio
// note's headline so the two cannot drift.
const bubbleTone = (n) => (n == null || n === 0 ? "" : n > 0 ? "is-up" : "is-down");
// Rounded to 2dp, and no "+" on an exact zero. Neither used to happen:
// The movers list used to hold raw precision, so one rendered
// as "+113.1547%", and `n >= 0` put a plus sign on a flat 0% - the same
// "zero is not a gain" mistake gainColor() had. A percentage with four
// decimal places is noise at every call site here.
// The stored watchlist name, read back the way it should be SHOWN. Existing
// rows were saved lowercased ("apple"), so the curated proper-case name wins
// when the stored one is only a case variant of it - never overriding a name
// the user actually wrote differently, and never inventing one that was never
// stored (renderWatchlistEditor has to be able to say a row has no name at
// all). Shared because two surfaces printing one company's name two different
// ways is exactly the drift this repo keeps recording: the daily recap read
// "amd (AMD) rose 2.8%" while the Tracked companies list beside it read "AMD".
function storedCompanyName(stored, symbol) {
  const curated = TICKER_NAMES[(symbol || "").trim().toUpperCase()];
  const name = (stored || "").trim();
  return curated && name.toLowerCase() === curated.toLowerCase() ? curated : name;
}

// What to CALL a tracked company on screen: its stored name, else the curated
// one, else nothing (ticker only). Deliberately a different question from
// storedCompanyName above, which reports what is actually on the row.
const trackedCompanyName = (symbol) => {
  const sym = (symbol || "").trim().toUpperCase();
  const row = watchlistSymbols.find((w) => (w.symbol || "").trim().toUpperCase() === sym);
  return storedCompanyName(row && row.company_name, sym) || TICKER_NAMES[sym] || null;
};

const signedPct = (n) => {
  if (!Number.isFinite(n)) return "-";
  const r = Math.round(n * 100) / 100;
  return (r > 0 ? "+" : "") + r + "%";
};

// Every investment-flavoured asset, parents and per-ticker holdings alike,
// EXCLUDING anything hidden (hiddenAssetIds - an archived account's asset, or
// one with a delete pending; same "acts deleted" rule as topLevelAssets).
// Fine for DISPLAY,
// where the grouping wants both parent and holdings, but never for
// totalling - see countableInvestmentAssets.
function allInvestmentAssets() {
  const hidden = hiddenAssetIds();
  return assets.filter((a) => INVESTMENT_ASSET_TYPES.has(a.type) && !hidden.has(a.id));
}
// The set that may be summed without double-counting. An account whose value
// is the roll-up of its own holdings (syncParentAssetValue) is dropped, since
// those holdings are each counted individually here; an account with no
// holdings recorded keeps its own blended value, which is the only figure it
// has. Getting this wrong doubles the portfolio total, so every totalling
// call (portfolioTotals, allocationVsTarget, the daily snapshot) goes
// through this rather than filtering inline.
function countableInvestmentAssets() {
  const investmentAssets = allInvestmentAssets();
  const parentsWithHoldings = new Set(
    investmentAssets.filter((a) => a.parent_asset_id).map((a) => a.parent_asset_id)
  );
  return investmentAssets.filter((a) => !parentsWithHoldings.has(a.id));
}

// The saved file lists holdings in the order the card shows them. The rows
// come back in whatever order the assets were loaded in, so without this a
// reordered list and its own export disagree about something the user
// arranged by hand - the same file-versus-card drift this repo keeps
// recording. Accounts keep the order they already appear in; only the rows
// WITHIN an account are sorted, by the one comparator the card uses.
function exportOrderedHoldings(rows) {
  const rank = new Map();
  const groupOf = (h) => h.asset?.parent_asset_id || `solo:${h.asset?.id ?? ""}`;
  for (const h of rows) { const g = groupOf(h); if (!rank.has(g)) rank.set(g, rank.size); }
  return [...rows].sort((a, b) => {
    const ga = groupOf(a), gb = groupOf(b);
    if (ga !== gb) return rank.get(ga) - rank.get(gb);
    return holdingOrder(a.asset || {}, b.asset || {});
  });
}

// The holding the user last moved, so the list can point at where it landed.
// Consumed by the next render, the same shape the tracked list uses.
let investJustMovedId = null;
let investOrderSaveTimer = null;
// Which holdings still need their position written. The tracked list can infer
// this by comparing each row's stored sort_order against its array index,
// because its move() only reorders the array. This one writes the position
// straight onto the cached row - one source of truth for display order - so by
// the time a save runs there is nothing left to compare against and the same
// inference silently found NOTHING to write. Recording the ids at the moment
// they change is what makes the write happen at all.
const investDirtyOrder = new Set();

// Null sorts LAST and created_at breaks the tie, matching what
// 79_asset_sort_order.sql promises the reader. A holding added by any path
// that does not set a position lands at the end rather than jumping to the
// top of an order somebody arranged.
const holdingOrder = (a, b) => {
  const ao = a.sort_order, bo = b.sort_order;
  if (ao != null && bo != null && Number(ao) !== Number(bo)) return Number(ao) - Number(bo);
  if (ao == null && bo != null) return 1;
  if (bo == null && ao != null) return -1;
  // Returns 0 when the tiebreak is equal too. A two-way ternary answered 1 for
  // BOTH compare(a,b) and compare(b,a), which is not a valid comparator: two
  // rows sharing a sort_order and a created_at - a migration backfill writes
  // them in the same second, and a row missing created_at compares "" to "" -
  // could then land in a different order on each render, so a list somebody
  // arranged by hand appeared to shuffle itself between live-price ticks.
  const ac = a.created_at || "", bc = b.created_at || "";
  return ac < bc ? -1 : ac > bc ? 1 : 0;
};

function announceHoldingPosition(id) {
  const el = $("investReorderStatus");
  const row = assets.find((a) => a.id === id);
  if (!el || !row) return;
  const siblings = assets.filter((a) => a.parent_asset_id === row.parent_asset_id).sort(holdingOrder);
  const i = siblings.findIndex((a) => a.id === id);
  if (i < 0) return;
  el.textContent = `${row.name} moved to position ${i + 1} of ${siblings.length}`;
}

function saveHoldingOrderSoon() {
  clearTimeout(investOrderSaveTimer);
  investOrderSaveTimer = setTimeout(() => { persistHoldingOrder(); }, 400);
}

// Writes only the rows whose position actually changed, the same shape
// persistWatchlistOrder() uses and for the same reason: a repeating arrow key
// fires far faster than a write completes, so a one-place move must cost two
// updates rather than the whole list.
async function persistHoldingOrder() {
  if (!investDirtyOrder.size) return;
  const changed = [...investDirtyOrder]
    .map((id) => assets.find((a) => a.id === id))
    .filter(Boolean)
    .map((a) => ({ id: a.id, sort_order: a.sort_order }));
  // Cleared before the write, not after: a failure resyncs from the database
  // below, so holding on to stale marks would only re-send positions that
  // resync has already overwritten.
  investDirtyOrder.clear();
  if (!changed.length) return;
  // supabase-js RESOLVES on a query error rather than rejecting, so a
  // try/catch here would catch nothing and a failed reorder would look exactly
  // like a successful one until the next reload put it back.
  const results = await Promise.all(changed.map((u) =>
    sb.from("assets").update({ sort_order: u.sort_order }).eq("id", u.id)));
  const failed = results.find((r) => r.error);
  if (!failed) return;
  toast(failed.error.message, "error");
  // Resync rather than leave the screen stating an order the database does not
  // hold. A partial write is the normal failure here.
  await loadAssets();
  renderInvestments();
}

// A Stocks-app-style sparkline, drawn as inline SVG rather than a Chart.js
// instance. Every holding gets one, and a chart object per row would mean N
// live instances to build and tear down on every
// render - for a shape with no axes, no labels and no interaction. The data is
// already on the client (daily_prices, loaded for the price-history card), so
// this costs no request either.
//
// DECORATIVE, and aria-hidden for that reason: the price and the change
// percentage sit directly beside it and state the same thing in words. It is
// never the only place a fact appears, which is what keeps it honest under the
// never-state-it-in-colour-alone rule.
const SPARK_W = 68, SPARK_H = 26;

function sparklineSvg(series) {
  // Two points is the minimum that can show a direction. One point is a dot
  // implying a flat line nobody measured, so it draws nothing at all - the
  // same omit-rather-than-fake rule the rest of this tab holds.
  if (!series || series.length < 2) return "";
  const closes = series.map((p) => p.close).filter((n) => Number.isFinite(n));
  if (closes.length < 2) return "";
  const lo = Math.min(...closes), hi = Math.max(...closes);
  // A dead-flat series has no range to scale against, so it is drawn down the
  // middle rather than divided by zero.
  const span = hi - lo || 1;
  const x = (i) => (i / (closes.length - 1)) * SPARK_W;
  const y = (v) => SPARK_H - ((v - lo) / span) * (SPARK_H - 2) - 1;
  const points = closes.map((v, i) => `${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const first = closes[0], last = closes[closes.length - 1];
  const tone = last > first ? "var(--ok)" : last < first ? "var(--err)" : "var(--muted)";
  // The dashed line at the opening close is what makes the shape readable as
  // up or down rather than just a squiggle, which is what the reference does.
  return `<svg class="spark" viewBox="0 0 ${SPARK_W} ${SPARK_H}" width="${SPARK_W}" height="${SPARK_H}" aria-hidden="true" focusable="false">
      <line x1="0" y1="${y(first).toFixed(1)}" x2="${SPARK_W}" y2="${y(first).toFixed(1)}" stroke="${tone}" stroke-width="1" stroke-dasharray="2 2" opacity="0.5" />
      <polyline points="${points}" fill="none" stroke="${tone}" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" />
    </svg>`;
}

// The window the row sparklines use. Deliberately shorter than the price-history
// card's own ranges: this is a glance at the recent shape beside a figure, not a
// chart someone is reading, and a year squeezed into 68px is a smear.
const SPARK_WINDOW_DAYS = 30;

// Who opened the folded target mix card during this visit. A render runs on
// every live-price tick, and without this a form someone had just opened
// would fold itself shut again before the first target was saved. Keyed by
// the person rather than a plain boolean, so it does not carry over to a
// different account signed in on the same tab.
let investTargetOpenedFor = null;

function renderInvestments() {
  const investmentAssets = allInvestmentAssets();          // display: parents + holdings
  const countable = countableInvestmentAssets();           // maths: never both
  const holdings = investmentHoldings(investmentAssets, pricedAssetFindings());
  const totals = portfolioTotals(investmentHoldings(countable, pricedAssetFindings()), countable);

  // The two tiles and How it's going describe the user's own money, so
  // with no investments at all they are zeros. Hidden then, which
  // matters more now that a new account opens on this page: the market leads
  // instead. Everything below still writes into these elements either way,
  // the same toggle-with-.hidden shape the tabs use, so nothing has to know.
  const summary = $("investOwnSummary");
  const wasHidden = summary.classList.contains("hidden");
  summary.classList.toggle("hidden", !investmentAssets.length);
  if (wasHidden !== summary.classList.contains("hidden")) renderPortfolioRecap(); // the note goes with it
  // A chart drawn while its container had no size comes out blank, so the
  // value chart is redrawn when the first investment makes this visible while
  // the page is on screen. Not during a load and not on another page:
  // goToView("invest") draws it when the page is opened, and drawing it here
  // as well cost a second query on every start.
  if (wasHidden && investmentAssets.length && !initRunning && document.body.dataset.view === "invest") {
    renderInvestmentsTrend();
  }

  $("investTotalValue").textContent = fmt(totals.totalValue);
  // The percentage rides on the line underneath, beside what it is a
  // percentage OF. In the tile itself it wrapped onto a second line at phone
  // width and made the two tiles different heights.
  $("investTotalGainLoss").textContent = totals.totalGainLoss != null ? fmt(totals.totalGainLoss) : "-";
  $("investTotalCostBasis").textContent = totals.totalGainLoss != null && totals.totalGainLossPct != null
    ? `${signedPct(totals.totalGainLossPct)} on the ${fmt(totals.totalCostBasis)} you paid`
    : `You paid ${fmt(totals.totalCostBasis)}`;
  $("investTotalGainLoss").style.color = gainColor(totals.totalGainLoss);
  // Today's change needs a second day of recorded prices. Until then it says
  // so in words: a bare "-" under the value reads as a rendering fault, and a
  // "$0.00" would claim a flat day that was never measured.
  const today = $("investTodayChange");
  if (totals.todayChange == null) {
    today.textContent = "Today's change not known yet";
    today.style.color = "";
  } else {
    today.textContent = totals.todayChange === 0
      ? "Unchanged today"
      : `Today ${fmt(totals.todayChange)}${totals.todayChangePct != null ? ` (${signedPct(totals.todayChangePct)})` : ""}`;
    today.style.color = gainColor(totals.todayChange);
  }

  // Grouped account-first: each investment account, then the individual
  // tickers held inside it (assets with parent_asset_id set). An account
  // with no holdings still shows its own blended value, which is what a
  // plain 401(k) with no per-ticker detail actually is.
  const parents = investmentAssets.filter((a) => !a.parent_asset_id);
  const keptBy = (id) => {
    const c = bankKeeperOf(id);
    const since = c && listSince(bankInUse().find((b) => b.asset_id === id), c.last_synced_at);
    return !c ? "" : ` · ${c.status === "needs_sign_in" ? `waiting for you to sign in to ${esc(c.institution || "it")} again` : since ? `last read from ${esc(c.institution || "your connection")} on ${shortDay(since)}` : `kept up to date by ${esc(c.institution || "your connection")}`}`;
  };
  // Modelled on a phone's Stocks list: symbol, company name, the recent shape,
  // then the figure and a filled change badge. What differs is deliberate -
  // this is a PORTFOLIO, so the big number on the right is what the position is
  // worth rather than one share's price, and the badge is the day's move on
  // that position. The share price and quantity stay on the meta line, because
  // dropping them would lose the only place this app states them.
  const holdingRow = (a, i, all) => {
    const grip = all.length > 1
      ? `<button type="button" class="grip" data-grip="${esc(a.id)}" aria-label="${esc(`Reorder ${a.name}, position ${i + 1} of ${all.length}. Use the up and down arrow keys to move it.`)}" aria-describedby="investReorderHint">&#10303;</button>`
      : "";
    const h = holdings.find((x) => x.asset.id === a.id);
    // Read from a connected account: no deleting or selling by hand, because
    // the next read would put it back.
    const keeper = a.bank_ref ? bankKeeperOf(a.parent_asset_id) : null;
    const theirs = keeper ? esc(keeper.institution || "your account") : "";
    const gone = keeper ? "" : `<button type="button" class="x" data-del-holding="${a.id}" aria-label="Delete ${esc(a.name)}">✕</button>`;
    if (!h) {
      const gain = keeper && a.purchase_price != null ? Math.round((Number(a.value) - Number(a.purchase_price)) * 100) / 100 : null;
      return `
        <div class="exp holding-row drag-row${a.id === investJustMovedId ? " just-moved" : ""}" data-reorder-row="${esc(a.id)}">
          ${grip}
          <div class="holding-body" data-edit-holding="${a.id}" style="cursor:pointer">
            <div class="holding-sym">${esc(a.name)}</div>
            <div class="meta">${keeper ? `${a.quantity ? `${Number(a.quantity)} held, ` : ""}priced by ${theirs}${gain != null ? `. <span style="color:${gainColor(gain)}">${fmt(gain)} all time</span>` : ""}` : "no symbol set"}</div>
          </div>
          <span class="amt">${fmt(effectiveAssetValue(a))}</span>
          ${gone}
        </div>`;
    }
    const company = storableName(h.symbol);
    // Tone from the SAME field the badge's visibility is gated on. It read
    // h.dayChange while the gate read h.dayChangePct, so a holding with a
    // percentage but no absolute figure rendered "+4.33%" in the neutral flat
    // style - the number and the colour stating different things. Zero is
    // neutral here, the rule gainColor() already holds.
    const badge = h.dayChangePct != null
      ? `<span class="chg-badge ${h.dayChangePct > 0 ? "is-up" : h.dayChangePct < 0 ? "is-down" : "is-flat"}">${signedPct(h.dayChangePct)}</span>`
      : `<span class="chg-badge is-none">no change yet</span>`;
    return `
      <div class="exp holding-row drag-row${a.id === investJustMovedId ? " just-moved" : ""}" data-reorder-row="${esc(a.id)}">
        ${grip}
        <div class="holding-body">
          <div class="holding-sym sym-link" role="button" tabindex="0" data-price-symbol="${esc(h.symbol)}" title="View price history for ${esc(h.symbol)}">${esc(h.symbol)}</div>
          <div class="meta holding-name">${company ? esc(company) + " · " : ""}${h.quantity ?? "?"} @ ${h.latestPrice != null ? fmt(h.latestPrice) : keeper && h.quantity ? fmt(h.currentValue / h.quantity) : "no live price yet"}</div>
        </div>
        ${sparklineSvg(priceSeries(dailyPrices, h.symbol, SPARK_WINDOW_DAYS))}
        <div class="holding-figs" data-edit-holding="${a.id}" style="cursor:pointer">
          <div class="amt">${fmt(h.currentValue)}</div>
          ${badge}
        </div>
        ${gone}
        <div class="holding-extra">
          <span style="color:${gainColor(h.gainLoss)}">${h.gainLoss != null ? `${fmt(h.gainLoss)} (${signedPct(h.gainLossPct)}) all time` : "no cost basis set"}</span>
          ${h.quantity ? `${keeper ? "" : `<button type="button" class="link-action" data-sell-holding="${a.id}" style="color:var(--accent);margin-left:12px" aria-label="Sell ${esc(h.symbol)}">Sell</button>`}<button type="button" class="link-action muted" data-dividend-holding="${a.id}" style="margin-left:var(--sp-6)" aria-label="Record a dividend from ${esc(h.symbol)}">Dividend</button>` : ""}
          ${h.explanation ? `<div class="muted">${esc(plainDashes(h.explanation))}</div>` : ""}
          ${h.headlines && h.headlines.length ? `<div class="muted">${extLink(h.headlines[0].url, esc(h.headlines[0].title), "color:var(--accent)")}${h.headlines[0].source ? " · " + esc(h.headlines[0].source) : ""}</div>` : ""}
        </div>
      </div>`;
  };
  $("investHoldingsList").innerHTML = parents.length ? parents.map((p) => {
    // The user's own order, with created_at as the tiebreak - the same
    // null-sorts-last contract 79 records, applied in memory because
    // allInvestmentAssets() filters rather than re-queries.
    const children = investmentAssets
      .filter((a) => a.parent_asset_id === p.id)
      .sort(holdingOrder);
    // Log contribution only makes sense for a parent with no holdings under
    // it - it bumps the parent's own .value directly, but a with-holdings
    // parent's value is ONLY ever the sum of its holdings (the project notes: "no
    // separate uninvested-cash concept"). syncParentAssetValue() would
    // silently overwrite a logged contribution back to sum(holdings) the
    // next time it runs for that parent - real "new money in" for a
    // with-holdings account already has its own path, the Holdings form's
    // funding-account field.
    // Typed in by hand only where nothing is measured against it. For an
    // account with a yearly IRS limit the figure has to be DERIVED from real
    // purchases, or the limit is only ever as accurate as someone's memory -
    // and a self-reported number is not something to refuse a purchase over.
    const contributionAffordance = children.length || contributionGroupFor(p.type)
      ? ""
      : `<button type="button" class="link-action muted" data-log-contribution="${p.id}" aria-label="Log a contribution to ${esc(p.name)}">Log contribution</button>`;
    return `
      <div style="margin-bottom:16px">
        <div class="exp" style="cursor:default">
          <div>
            <div><strong>${esc(p.name)}</strong></div>
            <div class="meta">${assetTypeLabel(p.type)}${children.length ? ` · ${children.length} holding${children.length === 1 ? "" : "s"}` : ""}${keptBy(p.id)}</div>
            ${contributionAffordance}
          </div>
          <span class="amt">${fmt(effectiveAssetValue(p))}</span>
        </div>
        ${children.length
          ? `<div class="holding-list" data-holdings-of="${esc(p.id)}">${children.map(holdingRow).join("")}</div>`
          : `<p class="muted" style="padding-left:12px;margin:8px 0 0">No specific holdings recorded, use "+ Add stock" to enter tickers.</p>`}
      </div>`;
  }).join("") : `<p class="muted">No investments added yet, add one from Things you have on the Log page (Brokerage, IRA, 401(k), crypto, and so on).</p>`;
  // One reorder list PER ACCOUNT, not one for the page: a holding belongs to
  // its account, and moving AAPL out of the IRA and into the brokerage by
  // dragging would be a transfer between two real accounts rather than a
  // display preference. attachListReorder's parentElement check enforces the
  // same boundary at drag time.
  investJustMovedId = null;
  for (const listEl of document.querySelectorAll("[data-holdings-of]")) {
    const parentId = listEl.dataset.holdingsOf;
    attachListReorder({
      list: listEl,
      ids: () => assets.filter((a) => a.parent_asset_id === parentId).sort(holdingOrder).map((a) => a.id),
      move: (order) => {
        // Positions are written straight onto the cached rows, so the
        // comparator every reader already goes through is the single place
        // that decides display order - there is no second ordered array to
        // drift from it.
        order.forEach((id, i) => {
          const row = assets.find((a) => a.id === id);
          if (!row || Number(row.sort_order) === i + 1) return;
          row.sort_order = i + 1;
          investDirtyOrder.add(id);
        });
      },
      render: () => renderInvestments(),
      announce: (id) => { investJustMovedId = id; announceHoldingPosition(id); },
      save: saveHoldingOrderSoon,
    });
  }
  const hint = $("investReorderHint");
  if (hint) hint.classList.toggle("hidden", !document.querySelector("[data-holdings-of] .grip"));

  document.querySelectorAll("[data-log-contribution]").forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); openContributionForm(el.dataset.logContribution); };
  });
  document.querySelectorAll("[data-edit-holding]").forEach((el) => {
    el.onclick = () => openHoldingForm(assets.find((a) => a.id === el.dataset.editHolding));
  });
  document.querySelectorAll("[data-dividend-holding]").forEach((el) => {
    el.onclick = (ev) => { ev.stopPropagation(); openDividendForm(el.dataset.dividendHolding); };
  });
  document.querySelectorAll("[data-sell-holding]").forEach((el) => {
    el.onclick = (ev) => {
      ev.stopPropagation(); // don't also open the edit form
      openSellModal(assets.find((a) => a.id === el.dataset.sellHolding));
    };
  });
  document.querySelectorAll("[data-del-holding]").forEach((el) => {
    el.onclick = async (ev) => {
      ev.stopPropagation(); // don't also open the edit form
      const holding = assets.find((a) => a.id === el.dataset.delHolding);
      if (!holding) return;
      if (!(await confirmModal(`Removes ${holding.name} from this account. Its account total is recalculated from the remaining holdings.`,
        { title: "Delete this holding?" }))) return;
      const parentId = holding.parent_asset_id;
      const { error } = await sb.from("assets").delete().eq("id", holding.id);
      if (error) return toast(dbMessage(error));
      await loadAssets();
      await syncParentAssetValue(parentId);
      await loadAssets();
      renderInvestments();
      renderNetWorth();
      toast("Holding deleted");
    };
  });

  // Base IRS limits for the year, factual math only - see CONTRIBUTION_LIMIT_GROUPS'
  // own comment and docs/bank-account-types-research.md §9b.6. Colored red
  // once over the limit, same as renderBudgets' over-budget styling - this
  // is a real hard legal limit, not the soft "aim for under 30%" utilization
  // guideline the Liabilities card's credit-utilization line deliberately
  // leaves uncolored, so a color here is stating a fact, not nudging advice.
  // allInvestmentAssets(), not the raw `assets` array: this card is a listing,
  // and archiving acts like deleting for every listing. Passing everything
  // meant an archived 401(k) still put its whole limit group on this card,
  // stating a retirement account the rest of the app treats as gone. Dropping
  // it from the type map drops its contributions with it, so unarchiving
  // restores the group and its figures exactly.
  const limitUsage = yearlyLimits();
  // No placeholder: with no account that has a yearly limit, this card simply
  // is not there, the same as Sales below Holdings.
  $("contributionLimitsCard").style.display = limitUsage.length ? "" : "none";
  const limitYear = new Date().getFullYear();
  $("contributionLimitsList").innerHTML = limitUsage.map((u) => {
    const pctClamped = Math.min(100, (u.contributed / u.limit) * 100);
    const left = Math.round((u.limit - u.contributed) * 100) / 100;
    // Says what is LEFT, not just what has gone in. That is the number
    // someone is actually deciding against before they buy, and it is the
    // same one contributionRefusalReason() quotes when it turns a buy down,
    // so the bar and the refusal can never appear to disagree.
    const note = u.unseen
      ? `What goes into ${u.unseen} isn't read yet, so this only counts what you recorded here yourself. Check there before you put more in.`
      : (u.overLimit
      ? `${fmt(Math.abs(left))} over the ${u.limitYear ?? limitYear} limit`
      : left === 0
        ? `nothing left for ${limitYear}`
        : `${fmt(left)} can still go in this year`)
      + (u.limitKnown ? "" : `. Measured against the ${u.limitYear} limit, because the ${limitYear} one is not in the app yet`);
    return `
      <div style="margin-bottom:12px">
        <div class="row" style="justify-content:space-between;font-size:14px">
          <span>${esc(u.label)}</span>
          <span style="${u.overLimit ? "color:var(--err)" : ""}">${fmt(u.contributed)} of ${fmt(u.limit)}</span>
        </div>
        <div style="background:var(--panel-2);border-radius:6px;height:6px;margin-top:4px;overflow:hidden">
          <div style="background:${u.overLimit ? "var(--err)" : "var(--ok)"};width:${pctClamped}%;height:100%"></div>
        </div>
        <div class="muted text-xs" style="margin-top:4px;${u.overLimit ? "color:var(--err)" : ""}">${esc(note)}</div>
      </div>`;
  }).join("");

  $("investRiskLabel").value = profile?.risk_label ?? "";

  // A target mix for money you do not have measures nothing, so the card is
  // hidden until something is owned. Until a target or a risk label exists it
  // is one button rather than a form, because most people never set one.
  $("investTargetCard").classList.toggle("hidden", !investmentAssets.length);
  const targetOpen = (investTargetOpenedFor != null && investTargetOpenedFor === loadedForUser)
    || investmentTargets.length > 0 || !!profile?.risk_label || loadFailedOutright("targets");
  $("investTargetSetBtn").classList.toggle("hidden", targetOpen);
  $("investTargetBody").classList.toggle("hidden", !targetOpen);

  const allocation = allocationVsTarget(countable, holdings, investmentTargets);
  $("investTargetsList").innerHTML = allocation.length ? allocation.map((a) => {
    const pctClamped = Math.min(100, a.currentPct);
    // Same threshold the health dot uses, which it did not share before: the
    // dot warns past ALLOCATION_DRIFT_WARN_PCT while this bar reddened at any
    // amount over target, so a bucket 2 points overweight showed a green dot
    // and a red bar at the same time. The 5-point figure is the reasoned one
    // and it is exported, so this reads it rather than restating it.
    const barColor = Math.abs(a.currentPct - a.targetPercent) >= ALLOCATION_DRIFT_WARN_PCT
      ? "var(--err)" : "var(--ok)";
    const gapLabel = a.gapDollars >= 0 ? `${fmt(a.gapDollars)} under target` : `${fmt(Math.abs(a.gapDollars))} over target`;
    return `
      <div style="margin-bottom:16px">
        <div class="budget-row-head">
          <span style="flex:1 1 auto">${esc(a.bucket)}</span>
          <span style="text-align:right">${a.currentPct}% / ${a.targetPercent}% target (${gapLabel})</span>
          <button type="button" class="x" data-del-invest-target="${esc(a.bucket)}" aria-label="Remove the ${esc(a.bucket)} target">✕</button>
        </div>
        <div style="background:var(--panel-2);border-radius:6px;height:6px;overflow:hidden">
          <div style="background:${barColor};width:${pctClamped}%;height:100%"></div>
        </div>
      </div>`;
  }).join("") : `<p class="muted">No targets set yet. Set one below to compare where your money is against where you want it.</p>`;
  if (loadFailedOutright("targets")) {
    renderLoadError("investTargetsList", loadProblems.get("targets"),
      async () => { await loadInvestmentTargets(); renderInvestments(); });
  }

  // Each target is validated 0-100 on its own, but nothing checked the
  // TOTAL, so a mix adding to 150% was accepted and the card then printed
  // dollar gaps toward an allocation that cannot exist. Stated rather than
  // blocked: part-way through entering buckets the total is legitimately
  // under 100, so refusing a save would make the card unusable to fill in.
  const targetTotal = Math.round(investmentTargets.reduce((sum, t) => sum + (Number(t.target_percent) || 0), 0) * 10) / 10;
  const totalEl = $("investTargetTotal");
  totalEl.classList.toggle("hidden", !investmentTargets.length);
  if (investmentTargets.length) {
    const off = Math.abs(targetTotal - 100) > 0.05;
    totalEl.textContent = off
      ? `Your targets add up to ${targetTotal}%, not 100%. The gaps below are measured against that, so they will not add up either until this is 100%.`
      : `Your targets add up to 100%.`;
    totalEl.style.color = off ? "var(--warn)" : "";
  }

  document.querySelectorAll("[data-del-invest-target]").forEach((el) => {
    el.onclick = async () => {
      const { error } = await sb.from("investment_targets").delete().eq("bucket", el.dataset.delInvestTarget);
      if (error) return toast(dbMessage(error));
      // Someone removing a target is working in this form, so deleting the
      // last one must not fold it shut under them.
      investTargetOpenedFor = loadedForUser;
      await loadInvestmentTargets();
      renderInvestments();
      toast("Target removed");
    };
  });

  renderInvestmentHealth(totals, allocation, limitUsage.filter((g) => !g.unseen), holdings);
}

// Daily health check card (index.html, top of investView) - a short
// compilation of the totals/allocation/limitUsage/holdings this function
// already computed above, via investments.js's portfolioHealthSummary.
// That function returns raw structured data, not text - formatting and
// esc() happen here, same split every other Investments render function
// already keeps between math and presentation.
// Kept orthogonal to HEALTH_TONE_SHAPE below: neutral's fill used to be
// var(--muted) here and then re-declared transparent by the shape string, so
// the hollow ring worked only because the shape happened to be concatenated
// second. Reordering the template would have silently turned it into a filled
// circle indistinguishable from "ok".
const HEALTH_TONE_COLOR = { ok: "var(--ok)", warn: "var(--err)", neutral: "transparent" };
// The dot is the scan layer of this card: the thing that lets you skim five
// lines and see "two fine, one needs attention" without reading them. Every
// line states its fact in words through healthLineText, so a screen reader was
// always fine, but green against red at 8px is the exact pair that collapses
// under the commonest colour blindness, and the skim was lost. A shape per
// tone survives greyscale: filled circle, filled diamond, hollow ring.
const HEALTH_TONE_SHAPE = {
  ok: "border-radius:50%",
  warn: "border-radius:1px;transform:rotate(45deg)",
  neutral: "border-radius:50%;border:1.5px solid var(--muted)",
};
function healthLineText(l) {
  switch (l.kind) {
    case "today":
      return l.change != null
        ? `Today ${fmt(l.change)} (${signedPct(l.changePct)}), portfolio at ${fmt(l.value)}`
        // Not "no live price data": the pricing line two rows down can say
        // every holding HAS a live price in the same breath. What is missing
        // is a second day to measure a change from.
        : `Portfolio at ${fmt(l.value)}, today's change needs a second day of prices`;
    case "gainLoss":
      return l.gainLoss != null
        ? `${fmt(l.gainLoss)} (${signedPct(l.gainLossPct)}) since cost basis`
        : `No cost basis on file yet, gain/loss can't be calculated`;
    case "allocation":
      return l.tone === "ok"
        ? "Allocation is within target"
        : `${esc(l.bucket)} is ${Math.abs(l.drift)}% ${l.drift > 0 ? "over" : "under"} target`;
    case "contributions":
      return l.overCount
        ? `${l.overCount} of ${l.groupCount} contribution group${l.groupCount === 1 ? "" : "s"} over the annual limit`
        : l.approachingCount
        ? `${l.approachingCount} of ${l.groupCount} contribution group${l.groupCount === 1 ? "" : "s"} approaching its annual limit`
        : "Contributions within limits";
    case "pricing":
      return l.priced === l.total
        ? (l.total === 1 ? "Live pricing available for your holding" : `Live pricing available for all ${l.total} holdings`)
        : `Live pricing available for ${l.priced} of ${l.total} holding${l.total === 1 ? "" : "s"}`;
    default:
      return "";
  }
}
// The "today" and "gainLoss" lines are the two tiles directly above this card
// in sentence form, so they are left out here rather than said twice.
// portfolioHealthSummary() still returns them: it is a pure compilation and
// the export and tests read it whole.
const HEALTH_LINES_SHOWN_ELSEWHERE = new Set(["today", "gainLoss"]);
function renderInvestmentHealth(totals, allocation, limitUsage, holdings) {
  const health = portfolioHealthSummary(totals, allocation, limitUsage, holdings)
    .filter((l) => !HEALTH_LINES_SHOWN_ELSEWHERE.has(l.kind));
  $("investHealthList").classList.toggle("hidden", !health.length);
  $("investHealthList").innerHTML = health.map((l) => `
    <div style="display:flex;align-items:center;gap:8px;font-size:14px;padding:4px 0">
      <span aria-hidden="true" style="width:8px;height:8px;flex:none;background:${HEALTH_TONE_COLOR[l.tone]};${HEALTH_TONE_SHAPE[l.tone]}"></span>
      <span>${healthLineText(l)}</span>
    </div>`).join("");
}

// Market overview card (top of investView) - a fixed set of major US
// indexes, genuinely NOT tied to anything the user owns (unlike every
// other Investments render function). Same dormant-until-flag shape as
// renderAssetPriceFindings: fully hidden while PRICE_FINDINGS_ENABLED is
// off, since unlike the Daily health check card above (which always has
// real facts about the user's own entered data to show), there's no
// manual-entry fallback for a market index - an empty "not available yet"
// card forever would be pure clutter, not a fact worth stating.
//
// Reuses HEALTH_TONE_COLOR's ok/warn/neutral vocabulary for the daily
// news digest's sentiment dot below, rather than inventing a new color
// map - bullish maps to the same green "ok" already means elsewhere,
// bearish to the same red "warn."
const SENTIMENT_TONE = { bullish: "ok", neutral: "neutral", bearish: "warn" };
const SENTIMENT_LABEL = { bullish: "Bullish", neutral: "Neutral", bearish: "Bearish" };

// A trade_date is a plain "YYYY-MM-DD" with no timezone in it, so build
// the Date from its parts - `new Date("2026-08-20")` parses as UTC and
// renders as the previous day for anyone west of Greenwich.
const recapDateLabel = (iso) => {
  const [y, m, d] = (iso || "").split("-").map(Number);
  if (!y || !m || !d) return "";
  return new Date(y, m - 1, d).toLocaleDateString(undefined, { weekday: "long", month: "short", day: "numeric" });
};

// The user's OWN end-of-day note. Every figure here was computed by
// portfolioRecapFigures() and stored; nothing is recalculated at render time,
// so the card states exactly what was written for that day rather than
// today's prices under a past date.
//
// Only the written paragraph is shown. The note's headline restated the
// tiles above it, its per-holding lines restated the Holdings card below,
// and its caveats each restated a health line or the Sales card, so on a
// day with no paragraph there is nothing here the page does not already say.
function shownPortfolioNote() {
  // With nothing owned, the part of the page the note sits in is hidden, so a
  // dot for it could never be cleared.
  if (!allInvestmentAssets().length) return null;
  const row = portfolioRecaps[0];
  return row?.figures?.positions?.length && row.summary ? row : null;
}
function renderPortfolioRecap() {
  const card = $("portfolioRecapCard");
  if (!card) return;
  const row = shownPortfolioNote();
  card.classList.toggle("hidden", !row);
  renderTabDots();
  if (!row) return;
  $("portfolioRecapDate").textContent = `Market close, ${recapDateLabel(row.figures.tradeDate || row.trade_date)}`;
  // Labelled as written rather than measured, the same distinction the daily
  // recap's byline draws, and named as the LOCAL model so the privacy
  // position is visible rather than something the user has to take on trust.
  $("portfolioRecapSummary").innerHTML =
    `<span class="muted" style="font-size:12px;display:block;margin-bottom:4px">Written by an AI model on a computer belonging to the person who runs this app, from figures this app worked out</span>` +
    esc(plainDashes(row.summary)).replace(/\n+/g, "<br><br>");
}

// Stage 1 recap: real numbers and real linked headlines, no generated text
// anywhere on this card. Deliberately no bullish/bearish label and no
// causal claim - a headline is shown as that day's COVERAGE of the symbol,
// which is what it actually is. Asserting it as the reason the price moved
// would be stating a causation this app can't establish, the same line
// marketBreadth()'s plain count and the credit-utilization line already
// hold.
// ---- SELLING A HOLDING (realized gain/loss) --------------------------------
// The missing half of the position lifecycle. Buying was already modelled
// (the Holdings form's "Paid from" charges a real account); selling had no
// path at all, so a reduced quantity was deliberately treated as a
// correction and did nothing. That is why unrealized gain was the only gain
// this app could report.
//
// Average cost throughout, and the UI says so: assets.purchase_price is one
// blended total for the whole position with no per-lot history, so a sale
// removes a proportional slice of it. That is a real method, but it is NOT
// what a broker reports for individual shares, so this must never be
// presented as a tax basis.
let sellingHolding = null;

function openSellModal(asset) {
  if (!asset) return;
  const held = Number(asset.quantity || 0);
  if (!held) return toast("This holding has no share count to sell from");
  sellingHolding = asset;
  const basis = Number(asset.purchase_price || 0);

  $("sellSymbol").textContent = asset.price_symbol || asset.name || "";
  $("sellHeldQty").textContent = held;
  $("sellAvgCost").textContent = fmt(basis / held);
  $("sellQuantity").value = "";
  $("sellPrice").value = findLivePrice(asset.price_symbol || "") ?? "";
  $("sellDate").value = localDateISO();
  capBackwardLookingDates();

  // Asset-backed accounts only - proceeds have to land somewhere that
  // actually holds a balance, the same filter Transfer's pickers use and
  // for the same reason (assetOfAccount() finds no asset otherwise, so no balance would move).
  $("sellAccount").innerHTML = `<option value="">None</option>` + accounts
    .filter((a) => a.linked_asset_id && !a.archived_at)
    .map((a) => `<option value="${a.id}">${esc(acctLabel(a))}</option>`).join("");

  updateSellPreview();
  openModal("sellHoldingModal");
}

// Live preview of exactly what will be recorded, so the realized number is
// never a surprise after the fact.
function updateSellPreview() {
  const el = $("sellPreview");
  if (!sellingHolding) { el.textContent = ""; return; }
  const held = Number(sellingHolding.quantity || 0);
  const basis = Number(sellingHolding.purchase_price || 0);
  const qty = parseFloat($("sellQuantity").value);
  const price = parseFloat($("sellPrice").value);
  if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0) { el.textContent = ""; return; }
  if (qty > held) { el.textContent = `You only hold ${held} shares.`; el.style.color = "var(--err)"; return; }

  const proceeds = Math.round(qty * price * 100) / 100;
  const costOut = Math.round(basis * (qty / held) * 100) / 100;
  const realized = Math.round((proceeds - costOut) * 100) / 100;
  el.style.color = "";
  el.innerHTML = `${fmt(proceeds)} proceeds against ${fmt(costOut)} of cost basis: ` +
    `<strong style="color:${gainColor(realized)}">${fmt(realized)}</strong> realized` +
    `${qty === held ? " (closes this position)" : ""}`;
}
["sellQuantity", "sellPrice"].forEach((id) => $(id).addEventListener("input", updateSellPreview));
$("sellClose").onclick = () => { closeModal("sellHoldingModal"); sellingHolding = null; };

$("sellConfirmBtn").onclick = async () => {
  if (!sellingHolding) return;
  const held = Number(sellingHolding.quantity || 0);
  const basis = Number(sellingHolding.purchase_price || 0);
  const qty = parseFloat($("sellQuantity").value);
  const price = parseFloat($("sellPrice").value);
  const soldOn = $("sellDate").value;
  const accountId = $("sellAccount").value || null;

  if (!Number.isFinite(qty) || qty <= 0) { flagField("sellQuantity"); return toast("Enter how many shares you sold"); }
  if (qty > held) { flagField("sellQuantity"); return toast(`You only hold ${held} shares`); }
  if (!Number.isFinite(price) || price < 0) { flagField("sellPrice"); return toast("Enter the price per share"); }
  if (!soldOn) { flagField("sellDate"); return toast("Pick the date you sold"); }
  const sellFutureErr = futureDateError(soldOn, "The sale date");
  if (sellFutureErr) { flagField("sellDate", sellFutureErr); return toast(sellFutureErr, "error"); }

  const proceeds = Math.round(qty * price * 100) / 100;
  const costOut = Math.round(basis * (qty / held) * 100) / 100;
  const realized = Math.round((proceeds - costOut) * 100) / 100;

  const saleRow = {
    asset_id: sellingHolding.id,
    symbol: (sellingHolding.price_symbol || "").trim().toUpperCase(),
    quantity: qty, proceeds, cost_basis_removed: costOut, realized_gain: realized,
    sold_on: soldOn, account_id: accountId,
  };

  // Remaining position, average-cost: both quantity and the blended basis
  // shrink proportionally, so the per-share average is unchanged by a sale.
  const remainingQty = Math.round((held - qty) * 1e6) / 1e6;
  const remainingBasis = Math.round((basis - costOut) * 100) / 100;
  // The holding's own stored value shrinks with it, at the same value per
  // share. It is what counts for a holding with no live price (a mutual fund
  // the price feed does not cover), and leaving it whole counted the shares
  // just sold as still owned, while their proceeds sat in the account too.
  const remainingValue = held > 0
    ? Math.round(Number(sellingHolding.value || 0) * (remainingQty / held) * 100) / 100
    : Number(sellingHolding.value || 0);

  // The sale record, the smaller holding, the proceeds and the history row are
  // ONE transaction. The holding update EXPECTS the quantity and basis this
  // form read, so a sale already recorded on another device refuses this one
  // instead of selling the same shares twice.
  //
  // The balance only moves when an account was chosen, but the HISTORY row is
  // written either way. Gating the row on the account too meant a sale with
  // untracked proceeds reduced the holding and booked a realized gain with
  // nothing in Recent History, so it could never be undone: the shares were
  // gone for good and the gain counted permanently.
  const { message } = await moneyTx([
    { op: "insert", table: "holding_sales", row: saleRow },
    { op: "update", table: "assets", id: sellingHolding.id,
      set: { quantity: remainingQty, purchase_price: remainingBasis, value: remainingValue },
      expect: { quantity: sellingHolding.quantity, purchase_price: sellingHolding.purchase_price } },
    accountId ? assetMove(assetOfAccount(accountId), proceeds) : null,
    activityStep("holding_sale", `Sold ${qty} ${sellingHolding.price_symbol || ""}`.trim(),
      proceeds, soldOn, accountId, null, null, sellingHolding.id),
  ]);
  if (message) { flagField("sellQuantity"); return toast(message, "error"); }

  const parentId = sellingHolding.parent_asset_id;
  closeModal("sellHoldingModal");
  sellingHolding = null;
  await loadAssets();
  await loadHoldingSales();
  if (parentId) await syncParentAssetValue(parentId);
  await loadAssets();
  renderInvestments();
  renderRealizedGains();
  renderNetWorth();
  // The sale writes a history row, and undoing it from Recent History is the
  // only way to reverse a sale. Switching to Log does not redraw that list,
  // so without this the row was not there to undo until something else did.
  renderRecentTransactions();
  toast(`Sale recorded: ${fmt(realized)} realized${remainingQty === 0 ? ", position closed" : ""}`);
};

// ---- INFO ICONS (declutters a card's explainer paragraph into a tap/hover
// reveal instead of always-visible text) -------------------------------------
// The icon's `title` attribute already gives a real native tooltip on
// hover for free - no JS needed for that half. This adds the other half:
// hover doesn't exist on the touch devices this PWA is mostly used on, so
// a click/tap toggles the same text as a normal inline block instead.
// Keyboard-reachable (tabindex="0" in the markup) and responds to Enter/
// Space, not just a pointer click.
// Driven by markup (`data-info="<explainer element id>"`) rather than one
// wiring call per card. Every Investments card carries one of these now, and
// a per-card call would mean two edits in two files to add a tenth - this way
// a new card is markup-only, the same reason fillCategorySelect() populates
// every category <select> from one list instead of four hand-kept copies.
function wireInfoIcons() {
  document.querySelectorAll("[data-info]").forEach((icon) => {
    const text = document.getElementById(icon.dataset.info);
    if (!text) return;
    // The icon shows and hides a paragraph, so it is a disclosure: say so,
    // and say what it controls. Neither was exposed before.
    if (!text.id) text.id = `${icon.dataset.info}-text`;
    icon.setAttribute("aria-controls", text.id);
    icon.setAttribute("aria-expanded", text.classList.contains("hidden") ? "false" : "true");
    const toggle = () => {
      const shown = !text.classList.toggle("hidden");
      icon.setAttribute("aria-expanded", shown ? "true" : "false");
    };
    icon.addEventListener("click", toggle);
    icon.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); toggle(); }
    });
  });
}
wireInfoIcons();

// ---- INVESTMENTS TABS + TRACKED-SYMBOLS GEAR -------------------------------
// Both panels stay in the DOM and are toggled with .hidden rather than being
// built on demand. That is what lets every existing render function keep
// writing into its own elements with no knowledge of which tab is showing -
// switching tabs needs no re-render at all, and a background refresh landing
// on a hidden tab still lands correctly.
// Switching tabs must not move the page under the user. The tab buttons sit
// ABOVE the panel they toggle, so showing a different-height panel below them
// cannot move them on its own - the only thing that actually shifts the page
// is the document becoming SHORTER than the current scroll position allows,
// at which point the browser clamps scrollY upward and everything jumps.
// Restoring scrollY alone can't fix that, because the old position is
// genuinely unreachable in a shorter document; the missing height has to
// exist first. So this measures the anchor's real movement (zero in the
// common case, making this a no-op), pads by exactly the shortfall, and only
// then scrolls back.
//
// The spacer is reset to 0 at the start of every switch rather than being
// removed on scroll - clearing it mid-scroll would cause the exact jump this
// exists to prevent.
const scrollSpacers = new Map(); // one per page, made on first use
function preserveScrollAcross(anchor, apply) {
  // The spacer belongs to whichever page the tab bar is on. It was always put
  // on Investments, so on Log (which has sub-tabs too) there was nothing to
  // pad and switching from a long tab to a short one still jumped.
  const view = anchor && anchor.closest("#logView, #planView, #reportsView, #investView");
  if (!anchor || !view || anchor.offsetParent === null) { apply(); return; }
  let investScrollSpacer = scrollSpacers.get(view);
  if (!investScrollSpacer) {
    investScrollSpacer = document.createElement("div");
    investScrollSpacer.setAttribute("aria-hidden", "true");
    view.appendChild(investScrollSpacer);
    scrollSpacers.set(view, investScrollSpacer);
  }
  // Measure BEFORE clearing the previous pad. Clearing it shrinks the
  // document, which can clamp scrollY on the spot - so reading the anchor
  // afterwards would capture an already-jumped position and "preserve" that
  // instead. Caught live: switching back from a padded short panel to a tall
  // one lost 400px of scroll. Clearing and applying together is fine, since
  // the delta below measures their combined effect.
  const before = anchor.getBoundingClientRect().top;
  investScrollSpacer.style.height = "0px";
  apply();
  const delta = anchor.getBoundingClientRect().top - before;
  if (!delta) return;
  const targetY = Math.round(window.scrollY + delta);
  let pad = 0;
  const shortfall = targetY + window.innerHeight - document.documentElement.scrollHeight;
  if (shortfall > 0) {
    pad = Math.ceil(shortfall);
    investScrollSpacer.style.height = `${pad}px`;
  }
  window.scrollTo(0, targetY);

  // Fractional layout can leave the browser a pixel or two short of the
  // requested position. On its own that is invisible, but it lands in the
  // SAME direction every time, so switching back and forth walks the page
  // steadily upward - measured at ~2px per switch before this. One bounded
  // correction (never a loop), with a little extra slack so the clamp can't
  // shave it off again.
  const residual = anchor.getBoundingClientRect().top - before;
  if (Math.abs(residual) >= 1) {
    investScrollSpacer.style.height = `${pad + Math.abs(residual) + 2}px`;
    window.scrollTo(0, Math.round(window.scrollY + residual));
  }
}

// The top-level Market / My portfolio pair is a real tab set and now goes
// through the same wireSubTabs the three pill groups use. It had its own older
// switcher, which meant it was the one tab group in the app with no
// aria-selected, no roving tabindex and no arrow keys - the selected state
// existed only as an accent border and accent text, both of which are colour.
// wireSubTabs brings all of that plus the preserveScrollAcross wrapper, so the
// bespoke version had nothing left that it did better.
//
// The stored value changes shape here, from "market" to the panel id
// "investTabMarket". No migration is needed: wireSubTabs already falls back to
// the default when a stored value matches no tab, which is exactly what an old
// reading does.
wireSubTabs("investTabBar", "investTab", "investTabMarket");

// Sub-tabs within each top-level tab, so a market/portfolio panel is one
// focused card at a time instead of a long stacked scroll. Same toggle-with-
// .hidden shape as the top-level tab bar above, and for the identical reason:
// every sub-panel's card keeps its own render function untouched, since hiding a
// PARENT already hides its children regardless of their own class - no
// extra work is needed when the top-level tab itself changes.
//
// Generic across every group rather than near-duplicate functions per
// group, since the only difference between them is which buttons and
// storage key they use. Two groups use it now: the Log page's three pills and
// the Investments page's Market / My portfolio pair. The Investments page
// had two more groups of pills under those, removed 2026-11-18.
function setSubTab(barId, storageKey, subId) {
  const bar = $(barId);
  if (!bar) return;
  bar.querySelectorAll("[data-subtab]").forEach((btn) => {
    const isActive = btn.dataset.subtab === subId;
    btn.classList.toggle("active", isActive);
    btn.setAttribute("aria-selected", isActive ? "true" : "false");
    // Roving tabindex: only the selected tab is in the Tab order, and the
    // arrow keys move between them. Required by the ARIA tab pattern - adding
    // role="tab" without this makes the experience worse than plain buttons,
    // because Tab would land on every tab in turn and do nothing.
    btn.tabIndex = isActive ? 0 : -1;
    const panel = document.getElementById(btn.dataset.subtab);
    if (panel) panel.classList.toggle("hidden", !isActive);
  });
  prefSet(storageKey, subId);
}

function wireSubTabs(barId, storageKey, defaultSubId) {
  const bar = $(barId);
  if (!bar) return;
  // Lets a caller holding only a panel id switch to it (showSubTabFor, used
  // by the tour) without a second copy of the group -> storage-key mapping.
  bar.dataset.subtabStore = storageKey;
  bar.setAttribute("role", "tablist");
  const tabs = [...bar.querySelectorAll("[data-subtab]")];
  tabs.forEach((btn) => {
    const panelId = btn.dataset.subtab;
    const tabId = `${panelId}-tab`;
    btn.id = tabId;
    btn.setAttribute("role", "tab");
    btn.setAttribute("aria-controls", panelId);
    const panel = document.getElementById(panelId);
    if (panel) {
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tabId);
    }
  });
  bar.addEventListener("keydown", (ev) => {
    const step = ev.key === "ArrowRight" ? 1 : ev.key === "ArrowLeft" ? -1 : 0;
    if (!step) return;
    ev.preventDefault();
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    const next = tabs[(i + step + tabs.length) % tabs.length];
    setSubTab(barId, storageKey, next.dataset.subtab);
    next.focus();
  });
  bar.querySelectorAll("[data-subtab]").forEach((btn) => {
    btn.onclick = () => preserveScrollAcross(bar, () => setSubTab(barId, storageKey, btn.dataset.subtab));
  });
  // Fall back to the default if a stale localStorage value no longer
  // matches a real sub-tab (e.g. after a future change to the tab list).
  const stored = prefGet(storageKey);
  const valid = stored && bar.querySelector(`[data-subtab="${stored}"]`);
  setSubTab(barId, storageKey, valid ? stored : defaultSubId);
}
wireSubTabs("logSubTabs", "logSubTab", "logSubSpending");

// Two buttons open the list: one on the Companies you track card, and a copy
// on its empty state, so the list can be edited before the first background
// run has produced anything for the card to show.
document.querySelectorAll(".watchlist-edit-btn").forEach((btn) => {
  btn.onclick = () => {
    renderWatchlistEditor();
    openModal("watchlistModal");
  };
});
// Flushes any reorder still inside its debounce window. Not awaited on
// purpose: wireBusyButtons tracks a returned promise and would put a spinner
// on a Close button that has already closed. Escape and a backdrop click do
// not come through here, and do not need to - closing the sheet never cancels
// the pending timer, so the write lands either way; this only closes the
// narrower gap of closing the tab immediately after a move.
$("watchlistClose").onclick = () => { flushWatchlistOrder(); closeModal("watchlistModal"); };

// ---- BIGGEST MOVERS ---------------------------------------------------------
// The only card here that can show a stock outside the tracked list. The
// numbers stand on their own: the headline and the summary are both optional.
//
// The heading names no day, because this line does. The list and the daily
// recap are both made each evening, so counting newer recaps says how far behind
// the list is. This card once sat on the same Monday for two weeks with nothing
// on it saying so.
const MOVERS_BEHIND_WARN_DAYS = 2;
function moversDateLine(moversDate, recaps) {
  const newer = new Set(recaps.map((r) => r.trade_date).filter((d) => d > moversDate)).size;
  return recapDateLabel(moversDate) + (newer >= MOVERS_BEHIND_WARN_DAYS
    ? `. No newer list has come in for ${newer} trading days, so this is out of date`
    : newer ? ", the most recent list there is" : "");
}

function renderMarketMovers() {
  const card = $("marketMoversCard");
  if (!card) return;
  // With live pricing off, the other placeholder on this tab already says so.
  if (!marketMovers.length) {
    card.classList.add("hidden");
    $("emptyMovers").classList.toggle("hidden", !PRICE_FINDINGS_ENABLED);
    return;
  }
  card.classList.remove("hidden");
  $("emptyMovers").classList.add("hidden");

  $("marketMoversDate").textContent = moversDateLine(marketMovers[0].trade_date, dailyRecaps);

  // Same "AI-written" labelling every other generated sentence in this app
  // carries - the reader should never have to guess which lines are measured
  // and which are written. esc()'d, being model output.
  const summaryEl = $("marketMoversSummary");
  summaryEl.innerHTML = marketMoverSummary
    ? `<span class="muted" style="font-size:12px">AI-written summary of the moves below</span><br>${esc(plainDashes(marketMoverSummary))}`
    : "";
  summaryEl.classList.toggle("hidden", !marketMoverSummary);

  const row = (m) => `
    <div class="exp" style="cursor:default">
      <div>
        <div class="sym-link" role="button" tabindex="0" data-price-symbol="${esc(m.symbol)}" title="View price history for ${esc(m.symbol)}">${esc(m.company_name || m.symbol)}${m.company_name ? ` <span class="muted">(${esc(m.symbol)})</span>` : ""}</div>
        ${m.headline
          ? `<div class="meta">${extLink(m.headline.url, esc(m.headline.title), "color:var(--accent)")}${m.headline.source ? " · " + esc(m.headline.source) : ""}</div>`
          : `<div class="meta muted">No news coverage found for this move</div>`}
      </div>
      <span class="amt" style="text-align:right">
        ${m.price != null ? fmt(m.price) : "-"}
        <div style="font-size:12px;color:${gainColor(m.change_pct)}">${signedPct(m.change_pct)}</div>
      </span>
    </div>`;

  const section = (label, list) => list.length
    ? `<div class="muted" style="font-size:12px;margin-bottom:4px">${label}</div>${list.map(row).join("")}`
    : "";
  $("marketMoversGainers").innerHTML = section("Biggest risers", marketMovers.filter((m) => m.category === "gainer"));
  $("marketMoversLosers").innerHTML = section("Biggest fallers", marketMovers.filter((m) => m.category === "loser"));
}

// ---- PRICE HISTORY (per-symbol chart, range, fundamentals) -----------------
// Ranges are offered even when history is shorter than the window - the
// chart just shows what exists and the caption says so, which is more
// honest than hiding a button and leaving the user wondering why "1Y" is
// missing.
const EMPTY_HISTORY_TEXT = "No price history recorded yet. Once a price has been tracked at least once, its chart will appear here.";
const PRICE_HISTORY_RANGES = [
  { label: "1M", days: 30 },
  { label: "3M", days: 90 },
  { label: "6M", days: 182 },
  { label: "1Y", days: 365 },
  { label: "Max", days: null },
];
let priceHistorySymbol = null;
let priceHistoryRangeDays = 30;

// Same sign rule as fmt(): the minus goes OUTSIDE the currency symbol, so a
// negative compact figure reads "-$1.50B" rather than "$-1.50B". Left
// inconsistent with fmt() at first, which meant the app formatted negative
// money two different ways depending on magnitude.
const fmtCompact = (n) => {
  const abs = Math.abs(n);
  const sign = n < 0 ? "-" : "";
  if (abs >= 1e12) return `${sign}$${(abs / 1e12).toFixed(2)}T`;
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  return fmt(n);
};

// Any ticker or company name anywhere on this page is a way into that
// symbol's own history. One delegated listener over `data-price-symbol`
// rather than an onclick per row, the same markup-driven shape
// wireInfoIcons() uses - these rows are rebuilt on every render, so
// per-row handlers would need re-binding after each one.
//
// CAPTURE phase, deliberately: a holding row carries its own
// `data-edit-holding` onclick bound directly to the element, which in the
// bubble phase would already have fired (opening the edit form) before a
// document-level listener ever saw the event. Capturing lets the ticker
// inside that row claim the click and stop it there.
// "Add it with Edit list" is only the fix for a symbol nobody here follows (a
// market-wide mover, usually). One already on the list, owned, or one of the
// four index funds is being collected already, and the advice used to send
// people to add something they had just added.
const noHistoryMessage = (sym) => {
  const start = `No price history recorded for ${sym} yet.`;
  if (!chartableSymbols().has(sym)) {
    return `${start} Add it with "Edit list" on the Companies you track card to start building one.`;
  }
  return `${start} Prices are saved every 15 minutes while the market is open, so it should start ${marketStatus().open ? "soon" : "when the market next opens"}.`;
};
function openPriceHistory(symbol) {
  const sym = (symbol || "").trim().toUpperCase();
  if (!sym) return;
  const mine = chartableSymbols();
  const recorded = new Set(
    dailyPrices.map((r) => (r.symbol || "").trim().toUpperCase()).filter((sym) => mine.has(sym))
  );
  // A market-wide mover is usually NOT tracked, so it genuinely has no
  // history here - say why and point at the fix rather than switching to
  // an empty chart.
  // A failed load is not "no history", so it opens the sheet and says so there
  // with a retry, rather than refusing with a toast that blames the symbol.
  if (!dailyPricesLoadError && !recorded.has(sym)) {
    return toast(noHistoryMessage(sym));
  }
  priceHistorySymbol = sym;
  // Opened BEFORE drawing: a chart drawn into a hidden sheet has no size.
  openModal("priceHistoryModal");
  renderPriceHistory();
}
$("priceHistoryClose").onclick = () => closeModal("priceHistoryModal");
document.addEventListener("click", (ev) => {
  const el = ev.target.closest && ev.target.closest("[data-price-symbol]");
  if (!el) return;
  ev.preventDefault();
  ev.stopPropagation();
  openPriceHistory(el.dataset.priceSymbol);
}, true);
// Price history used to have its own tab, which was the keyboard route to
// it. A ticker is now the only way in, so every ticker is focusable
// (tabindex="0" role="button" where it is drawn) and Enter or Space opens it,
// as they would on a real button. Only when the ticker ITSELF has focus, so a
// key pressed inside some other control in the same row is left alone.
//
// Enter opens on keydown and Space on KEYUP, which is what a native button
// does. Opening the sheet moves focus to its close button, and opening on a
// Space keydown would leave the keyup to land on that button, which some
// browsers treat as a press: the sheet would shut as the key came up.
const focusedTicker = (ev) => {
  const el = ev.target.closest && ev.target.closest("[data-price-symbol]");
  return el && el === ev.target ? el : null;
};
document.addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" && ev.key !== " ") return;
  const el = focusedTicker(ev);
  if (!el) return;
  ev.preventDefault(); // Space would otherwise scroll the page
  ev.stopPropagation();
  if (ev.key === "Enter" && !ev.repeat) openPriceHistory(el.dataset.priceSymbol);
}, true);
document.addEventListener("keyup", (ev) => {
  if (ev.key !== " ") return;
  const el = focusedTicker(ev);
  if (!el) return;
  ev.preventDefault();
  ev.stopPropagation();
  openPriceHistory(el.dataset.priceSymbol);
}, true);

function renderPriceHistory() {
  const body = $("priceHistoryBody");
  const note = $("priceHistoryError");
  if (!body || !note) return;
  // Only worth drawing while the sheet is open: openPriceHistory() draws it
  // on the way in, and a chart drawn into a hidden sheet comes out with no
  // size anyway.
  if ($("priceHistoryModal").classList.contains("hidden")) return;
  if (dailyPricesLoadError) {
    body.classList.add("hidden");
    note.classList.remove("hidden");
    renderLoadError("priceHistoryError", dailyPricesLoadError, loadDailyPrices);
    return;
  }
  const mine = chartableSymbols();
  const symbols = [...new Set(
    dailyPrices.map((r) => (r.symbol || "").trim().toUpperCase()).filter((sym) => sym && mine.has(sym))
  )].sort();
  // Reached when a retry succeeds but finds nothing. Written back every time
  // rather than left alone, because a failed load replaced this element's
  // contents with renderLoadError()'s panel.
  if (!symbols.length) {
    body.classList.add("hidden");
    note.classList.remove("hidden");
    note.innerHTML = `<p class="muted">${esc(EMPTY_HISTORY_TEXT)}</p>`;
    return;
  }
  body.classList.remove("hidden");
  note.classList.add("hidden");
  note.innerHTML = "";

  // Reached with an unrecorded symbol only when the sheet was opened over a
  // failed load and Try again has now succeeded: openPriceHistory() refuses
  // one otherwise. Charting some other company in its place would answer a
  // question nobody asked, so close and say what the normal path says.
  if (priceHistorySymbol && !symbols.includes(priceHistorySymbol)) {
    const missing = priceHistorySymbol;
    priceHistorySymbol = null;
    closeModal("priceHistoryModal");
    toast(noHistoryMessage(missing));
    return;
  }
  if (!priceHistorySymbol) {
    // Default to something the user actually owns before falling back to
    // whatever is first alphabetically in the shared watchlist.
    const owned = ownedPriceSymbols().find((s) => symbols.includes(s));
    priceHistorySymbol = owned || symbols[0];
  }
  const select = $("priceHistorySymbol");
  // Name beside the ticker, so this list is readable by someone who does not
  // think in symbols. Deliberately NOT a search box: openPriceHistory() refuses
  // a symbol with no recorded history, so typing "Nvidia" here could only ever
  // fail. The curated short name only - an EDGAR legal name would be worse than
  // the bare ticker it replaced.
  select.innerHTML = symbols.map((s) => {
    const name = storableName(s);
    return `<option value="${esc(s)}"${s === priceHistorySymbol ? " selected" : ""}>${esc(name ? `${s}, ${name}` : s)}</option>`;
  }).join("");

  // aria-pressed and a weight change, not colour alone: which range is showing
  // was previously stated only by a border and text tint.
  $("priceHistoryRanges").innerHTML = PRICE_HISTORY_RANGES.map((r) => {
    const on = (r.days ?? null) === priceHistoryRangeDays;
    return `
    <button type="button" class="btn-sm secondary" data-range="${r.days ?? ""}" aria-pressed="${on}" style="${
      on ? "border-color:var(--accent);color:var(--accent);font-weight:700" : ""}">${r.label}</button>`;
  }).join("");
  document.querySelectorAll("[data-range]").forEach((el) => {
    el.onclick = () => {
      priceHistoryRangeDays = el.dataset.range === "" ? null : Number(el.dataset.range);
      renderPriceHistory();
    };
  });

  const series = priceSeries(dailyPrices, priceHistorySymbol, priceHistoryRangeDays);
  const canvas = $("priceHistoryChart");
  const empty = $("priceHistoryEmpty");
  // One point can't draw a line, and pretending otherwise looks broken.
  if (series.length < 2) {
    canvas.style.display = "none";
    empty.textContent = series.length === 1
      ? "Only one day of history for this symbol so far, a line needs at least two."
      : "No price history for this symbol in this range.";
  } else {
    canvas.style.display = "";
    empty.textContent = "";
    const labels = series.map((p) => shortDay(p.date));
    renderLineChart(canvas, labels, series.map((p) => p.close),
      { x: dateAxisTitle(series.map((p) => p.date)), y: "Share price" });
  }

  renderPriceRange();
  renderFundamentals();
}

// The honest-labelling half of #3: this is only ever called a 52-week range
// once a genuine year of history exists. Until then it states the real span
// it actually covers, because calling five days of data a "52-week high"
// would simply be false.
function renderPriceRange() {
  const el = $("priceHistoryRange");
  const stats = priceRangeStats(dailyPrices, priceHistorySymbol);
  if (!stats) { el.textContent = ""; return; }
  const label = stats.isFullYear
    ? "52-week range"
    : `Range so far (${stats.tradingDays} trading day${stats.tradingDays === 1 ? "" : "s"})`;
  el.innerHTML = `${esc(label)}: <strong>${fmt(stats.low)}</strong> to <strong>${fmt(stats.high)}</strong>`;
}

function renderFundamentals() {
  const el = $("priceHistoryFundamentals");
  const f = symbolFundamentals.find((r) => (r.symbol || "").trim().toUpperCase() === priceHistorySymbol);
  // Stays empty rather than showing placeholder dashes - whether the data
  // provider's free tier covers fundamentals at all is unconfirmed, so
  // "nothing here" is the expected state, not a failure worth announcing.
  if (!f) { el.innerHTML = ""; return; }
  const bits = [];
  if (f.company_name) bits.push(`<div class="meta">${esc(f.company_name)}${f.industry ? " · " + esc(f.industry) : ""}</div>`);
  const stats = [];
  if (f.market_cap != null) stats.push(`Market cap ${fmtCompact(Number(f.market_cap))}`);
  if (f.pe_ratio != null) stats.push(`P/E ${Number(f.pe_ratio).toFixed(1)}`);
  if (f.dividend_yield != null) stats.push(`Dividend yield ${Number(f.dividend_yield).toFixed(2)}%`);
  if (stats.length) {
    bits.push(`<div class="muted" style="font-size:12px">${stats.map(esc).join("  ·  ")}</div>`);
    // These three terms are jargon by definition - there is no plainer way
    // to name them - so they get defined in place rather than assuming the
    // reader already knows. Only the definitions for the stats actually
    // shown, so a company with no dividend doesn't get a dividend lesson.
    const glossary = [];
    if (f.market_cap != null) glossary.push("Market cap is what the whole company is worth on the stock market.");
    if (f.pe_ratio != null) glossary.push("P/E compares the share price to the company's yearly profit, a higher number means you pay more for each dollar it earns.");
    if (f.dividend_yield != null) glossary.push("Dividend yield is how much cash it pays out to shareholders each year, as a percent of the share price.");
    bits.push(`<div class="muted" style="font-size:12px;margin-top:4px">${glossary.map(esc).join(" ")}</div>`);
  }
  el.innerHTML = bits.join("");
}

$("priceHistorySymbol").addEventListener("change", () => {
  priceHistorySymbol = $("priceHistorySymbol").value;
  renderPriceHistory();
});

// ---- REALIZED GAIN/LOSS ----------------------------------------------------
function renderRealizedGains() {
  const card = $("realizedGainCard");
  if (!card) return;
  if (loadFailedOutright("sales")) {
    card.classList.remove("hidden");
    renderLoadError("realizedDetail", loadProblems.get("sales"), loadHoldingSales);
    return;
  }
  const summary = realizedGainSummary(holdingSales);
  if (!summary) { card.classList.add("hidden"); return; }
  card.classList.remove("hidden");

  const ytd = $("realizedYtd");
  ytd.textContent = summary.ytdCount
    ? `${fmt(summary.ytdRealized)}${summary.ytdRealizedPct != null ? ` (${signedPct(summary.ytdRealizedPct)})` : ""}`
    : "-";
  ytd.style.color = summary.ytdCount ? gainColor(summary.ytdRealized) : "";

  const all = $("realizedAllTime");
  all.textContent = fmt(summary.allTimeRealized);
  all.style.color = gainColor(summary.allTimeRealized);

  $("realizedDetail").textContent = summary.ytdCount
    ? `${summary.ytdCount} sale${summary.ytdCount === 1 ? "" : "s"} in ${summary.year}: ${fmt(summary.ytdProceeds)} proceeds against ${fmt(summary.ytdCostBasis)} of cost basis. ${summary.allTimeCount} sale${summary.allTimeCount === 1 ? "" : "s"} all time.`
    : `No sales in ${summary.year}. ${summary.allTimeCount} sale${summary.allTimeCount === 1 ? "" : "s"} recorded earlier.`;
}

// ---- TRACKED SYMBOLS (user-editable watchlist) -----------------------------
// The row the user last moved, so the list can point at where it landed.
// Consumed and cleared by the next render rather than passed as an argument:
// renderWatchlistEditor() is called from four places that know nothing about
// reordering (a load, an add, a delete, a holdings sync).
let watchJustMovedId = null;
let watchOrderSaveTimer = null;

function renderWatchlistEditor() {
  if (!$("watchlistList")) return;
  // Held symbols are labelled rather than hidden: removing one only sticks
  // until the next load while you still own it, and seeing why is better
  // than watching it silently reappear.
  const held = new Set(ownedPriceSymbols());
  const total = watchlistSymbols.length;
  const movedId = watchJustMovedId;
  watchJustMovedId = null;
  $("watchlistList").innerHTML = total
    ? watchlistSymbols.map((w, i) => {
        const symbol = (w.symbol || "").trim().toUpperCase();
        const owned = held.has(symbol);
        // Existing rows were saved lowercased ("apple"). Show the curated
        // proper-case name when the stored one is only a case variant of it,
        // so those read properly without migrating any data - but never
        // override a name the user actually wrote differently.
        const display = storedCompanyName(w.company_name, symbol);
        const sub = owned
          ? `<div class="meta">${display ? esc(display) + " · " : ""}you own this, added automatically</div>`
          : display
            ? `<div class="meta">${esc(display)}</div>`
            : `<div class="meta muted">no company name, headlines match on ticker only</div>`;
        // The position is IN the label, not only in the live region: a screen
        // reader user tabbing through the list needs to know where each row
        // already sits before deciding to move it. esc() because the symbol is
        // free text the user typed - an attribute breakout is as exploitable
        // here as an injected element.
        const gripLabel = esc(`Reorder ${w.symbol}, position ${i + 1} of ${total}. Use the up and down arrow keys to move it.`);
        // No handle on a list of one. A control that is visibly there and
        // cannot do anything is the silent-no-op shape this app keeps finding
        // in its own history, and it would sit in the tab order promising a
        // reorder that has nowhere to go.
        const grip = total > 1
          ? `<button type="button" class="grip" data-grip="${esc(w.id)}" aria-label="${gripLabel}" aria-describedby="watchlistReorderHint">&#10303;</button>`
          : "";
        return `
      <div class="exp drag-row${w.id === movedId ? " just-moved" : ""}" data-reorder-row="${esc(w.id)}" style="cursor:default">
        ${grip}
        <div class="drag-row-body">
          <div>${esc(w.symbol)}</div>
          ${sub}
        </div>
        ${owned ? "" : `<button type="button" class="x" data-del-watch="${w.id}" aria-label="Stop tracking ${esc(w.symbol)}">✕</button>`}
      </div>`;
      }).join("")
    : `<p class="muted">No symbols tracked. The market overview and daily recap will be empty until you add some.</p>`;

  // The hint only means something with a list under it to reorder.
  const hint = $("watchlistReorderHint");
  if (hint) hint.classList.toggle("hidden", total < 2);

  document.querySelectorAll("[data-del-watch]").forEach((el) => {
    el.onclick = async () => {
      const row = watchlistSymbols.find((w) => w.id === el.dataset.delWatch);
      if (!row) return;
      if (!(await confirmModal(`${row.symbol} stops being tracked in the market overview, breadth count and daily recap. Prices already recorded are kept.`,
        { title: `Stop tracking ${row.symbol}?` }))) return;
      const { error } = await sb.from("watchlist_symbols").delete().eq("id", row.id);
      if (error) return toast(dbMessage(error), "error");
      await loadWatchlistSymbols();
      renderMarketOverview();
      toast(`${row.symbol} removed`);
    };
  });

  attachWatchlistReorder();
}

// Reordering the tracked list. Two input methods against one model, because
// neither covers everyone on its own:
//
//   - A POINTER drag, built on pointer events rather than HTML5 drag-and-drop.
//     HTML5 DnD does not fire on iOS Safari touch at all, and an installed
//     home-screen icon on iOS is this app's main surface (see index.html's
//     authView comment for why), so a dragstart/drop implementation would
//     simply not exist for most of the people using it. Pointer events cover
//     mouse, touch and pen with one code path.
//   - The ARROW KEYS on the same focused handle, which is what makes this
//     reachable from a keyboard and from a screen reader. The alternative was
//     a Move up / Move down pair per row, which would have put three 44px hit
//     boxes in a row that previously held one - exactly the density the
//     Budgets card had to be rebuilt to escape.
//
// Known limit, stated rather than hidden: a pointer drag does not auto-scroll
// the sheet, so moving a row past the visible window means dragging in stages.
// The arrow keys have no such limit and are the faster way to move something a
// long distance, which is what the hint above the list says.
// ONE reorder implementation, used by the tracked-companies list and the
// holdings list. Written for the first and generalized the moment the second
// arrived, rather than copied - every hard-won detail below was found by
// testing with real input, and a second copy would be a second place for each
// of them to rot.
//
// Two input methods against one model, because neither covers everyone:
//
//   - A POINTER drag, built on pointer events rather than HTML5 drag-and-drop.
//     HTML5 DnD does not fire on iOS Safari touch at all, and an installed
//     home-screen icon on iOS is this app's main surface (see index.html's
//     authView comment for why), so a dragstart/drop implementation would
//     simply not exist for most of the people using it. Pointer events cover
//     mouse, touch and pen with one code path.
//   - The ARROW KEYS on the same focused handle, which is what makes this
//     reachable from a keyboard and from a screen reader. The alternative was
//     a Move up / Move down pair per row, which would have put three 44px hit
//     boxes in a row that previously held one - exactly the density the
//     Budgets card had to be rebuilt to escape.
//
// Known limit, stated rather than hidden: a pointer drag does not auto-scroll,
// so moving a row past the visible window means dragging in stages. The arrow
// keys have no such limit and are the faster way to move something a long
// distance, which is what each list's hint says.
//
// @param {object} o
// @param {HTMLElement} o.list      container holding the [data-reorder-row] rows
// @param {() => string[]} o.ids    the CURRENT id order, as the data sees it
// @param {(ids: string[]) => void} o.move  apply a new id order to that data
// @param {() => void} o.render     redraw the list
// @param {(id: string) => void} o.announce  say what moved, for a screen reader
// @param {() => void} o.save       persist (debounced by the caller)
let reorderDragId = null; // one pointer, so one drag at a time across the app

function attachListReorder({ list, ids, move, render, announce, save }) {
  if (!list) return;

  const reorderTo = (id, toIndex) => {
    const order = ids();
    const from = order.indexOf(id);
    if (from < 0 || toIndex < 0 || toIndex >= order.length) return false;
    order.splice(toIndex, 0, order.splice(from, 1)[0]);
    move(order);
    return true;
  };

  // After a render the handle is a NEW element, so focus has to be put back by
  // id - otherwise a move ends with focus on <body> and the arrow keys cannot
  // be used to finish the job precisely, which is the thing a drag is worst at.
  //
  // Searched from DOCUMENT, not from `list`. The tracked-companies list rewrites
  // the innerHTML of one container that survives, so a query scoped to it works
  // there; the holdings list is rebuilt WITH its container on every render, so
  // the captured element is detached by the time this runs and finds nothing.
  // That cost the arrow keys outright: the first press moved a row and dropped
  // focus, and every press after it went nowhere. A grip id is an asset or
  // watchlist row id, so a document-wide lookup is unambiguous.
  const refocus = (id) => {
    const again = document.querySelector(`[data-grip="${CSS.escape(id)}"]`);
    if (again) again.focus({ preventScroll: true });
  };


  for (const grip of list.querySelectorAll("[data-grip]")) {
    grip.onpointerdown = (ev) => {
      if (ev.button != null && ev.button !== 0) return;
      const row = grip.closest("[data-reorder-row]");
      if (!row || reorderDragId) return;
      // Stops a touch drag scrolling the page instead of moving the row.
      // .grip's touch-action:none does the same job for the browser's own
      // gesture handling; this covers the rest.
      ev.preventDefault();
      // preventDefault on pointerdown ALSO suppresses focus, which is not
      // obvious and broke the arrow-key half of this feature outright: tapping
      // a handle left focus on <body>, so the keys never reached the handler
      // and the list did not move. Both the help text and the tour tell people
      // to tap a handle and use the arrow keys, and on a phone there is no Tab
      // to reach it any other way, so the documented route was unusable on the
      // surface this app is mostly used on. preventScroll because the handle is
      // already under the finger - the default focus scroll would jolt the
      // page mid-drag.
      grip.focus({ preventScroll: true });
      reorderDragId = row.dataset.reorderRow;
      row.classList.add("dragging");
      // The row FOLLOWS the pointer, and is transparent to hit-testing while
      // it does. Both halves are needed together: without the transform a
      // drag shows nothing at all until the pointer has crossed the whole of
      // the next row, which on the Investments page is over 100px of travel
      // against a 45% opacity change - people reasonably read that as the
      // feature not working. Without pointer-events:none the row would then
      // be what elementFromPoint finds, and the neighbour underneath could
      // never be seen.
      row.style.pointerEvents = "none";
      // Where inside the row it was grabbed, so it does not jump on the first
      // move. Measured against the row's own natural position rather than the
      // pointer alone, because the natural position changes every time the
      // row is reinserted.
      const grabOffset = ev.clientY - row.getBoundingClientRect().top;

      // The row's untransformed top, in VIEWPORT coordinates. Clearing the
      // transform and re-reading the rect on EVERY pointermove cost two forced
      // layouts per event, on a phone, at display rate, so it is cached - but
      // being viewport-relative it goes stale on anything that moves the row
      // without this code doing it. Two things do: a reinsertion, and a
      // SCROLL. Measured: dragging the last row (where no swap can happen to
      // refresh it) while the page scrolled 100px left the row displaced by
      // exactly 100px for the rest of the gesture.
      let naturalTop = row.getBoundingClientRect().top;
      const remeasure = () => {
        row.style.transform = "";
        naturalTop = row.getBoundingClientRect().top;
      };
      const follow = (clientY) => {
        row.style.transform = `translateY(${clientY - grabOffset - naturalTop}px)`;
      };
      // Kept so a scroll can re-place the row without waiting for the pointer
      // to move again - during a wheel scroll it often does not.
      let lastClientY = ev.clientY;
      follow(ev.clientY);

      // Scroll fires far less often than pointermove, so re-measuring here
      // keeps the saving and fixes the drift. Passive: it only reads.
      const onScroll = () => { if (row.isConnected) { remeasure(); follow(lastClientY); } };
      window.addEventListener("scroll", onScroll, { passive: true, capture: true });

      const onMove = (e) => {
        lastClientY = e.clientY;
        // renderInvestments() runs on the live-price tick every few minutes and
        // rebuilds these rows, so a drag can outlive the element it started on.
        // Every branch below reads row.parentElement, which is null once that
        // happens - the end-of-list branch threw outright on it. Abandon the
        // drag rather than act on a detached node.
        if (!row.isConnected) return finish();
        follow(e.clientY);
        const under = document.elementFromPoint(e.clientX, e.clientY);
        const target = under && under.closest ? under.closest("[data-reorder-row]") : null;
        // parentElement guards the holdings case specifically: several lists
        // are on screen at once, one per account, and a row must never cross
        // from one account's list into another's. target can never be the
        // dragged row itself, which is why pointerEvents is off.
        if (!target || target.parentElement !== row.parentElement) {
          // Past either end of the list, drop at that end rather than doing
          // nothing. Without this, dragging a row below the last one and
          // letting go leaves it where it started, which reads as the drag
          // having failed - and it is the natural way to say "put this last".
          // Only when the pointer is still over this list horizontally, so a
          // drag that wandered off sideways is not treated as a drop.
          const box = row.parentElement.getBoundingClientRect();
          if (e.clientX < box.left || e.clientX > box.right) return;
          const rows = [...row.parentElement.children];
          const first = rows[0], last = rows[rows.length - 1];
          if (e.clientY > last.getBoundingClientRect().bottom && last !== row) {
            row.parentElement.appendChild(row);
          } else if (e.clientY < first.getBoundingClientRect().top && first !== row) {
            row.parentElement.insertBefore(row, first);
          } else return;
          remeasure();
          follow(e.clientY);
          return;
        }
        // Past the target's MIDPOINT, not merely inside it. Entering its box
        // is enough only while both rows are the same height; with a tall row
        // beside a short one it swaps straight back on the next move and the
        // list flickers between two orders.
        const rect = target.getBoundingClientRect();
        const below = e.clientY > rect.top + rect.height / 2;
        target.parentElement.insertBefore(row, below ? target.nextSibling : target);
        remeasure();
        follow(e.clientY);
      };

      const finish = () => {
        document.removeEventListener("pointermove", onMove, true);
        document.removeEventListener("pointerup", finish, true);
        document.removeEventListener("pointercancel", finish, true);
        window.removeEventListener("scroll", onScroll, { capture: true });
        window.removeEventListener("blur", finish);
        endDrag(row);
      };
      // On the DOCUMENT, not on the handle, and this is the whole reason the
      // drag used to leave the screen reordered and nothing saved. Moving an
      // element within the DOM RELEASES its pointer capture, so the first
      // insertBefore dropped it; the pointer was then released wherever it
      // happened to be, which after a swap is usually the row rather than a
      // handle, and the handle's own pointerup never fired. A document
      // listener cannot miss the release.
      document.addEventListener("pointermove", onMove, true);
      document.addEventListener("pointerup", finish, true);
      document.addEventListener("pointercancel", finish, true);
      // No pointer capture is taken, because moving the row releases it - that
      // was the bug this whole shape exists to fix. The cost is that a release
      // the page never sees leaves the drag open forever, and reorderDragId
      // then rejects every later pointerdown, so reordering stays dead for the
      // session. Window blur covers it: switching app or tab, or a release
      // outside the window that takes focus with it, ends the drag where it
      // got to rather than stranding it.
      window.addEventListener("blur", finish);
    };

    // Takes the row it started on, because after a reinsertion the element
    // under the pointer is no longer this handle's row.
    const endDrag = (row) => {
      if (!reorderDragId) return;
      const id = reorderDragId;
      // Cleared FIRST, before anything below can bail out. Leaving it set is
      // what blocks every subsequent drag, so it must not depend on the rest
      // of this function succeeding.
      reorderDragId = null;
      row.style.transform = "";
      row.style.pointerEvents = "";
      for (const el of list.querySelectorAll(".dragging")) el.classList.remove("dragging");
      // A render replaced these rows mid-drag, so the list this closure holds
      // is detached and its order is whatever it was before the redraw.
      // Committing that would write a stale order over the fresh one. The
      // redraw already shows the real state, so there is nothing to do.
      if (!row.isConnected || !list.isConnected) return;
      const before = ids().join(",");
      const after = [...list.querySelectorAll("[data-reorder-row]")].map((el) => el.dataset.reorderRow);
      if (after.join(",") === before) {
        // A TAP, not a drag - nothing moved. This is how someone reaches the
        // handle in order to use the arrow keys, so it has to leave focus on
        // it. Re-rendering here is what broke that: it replaces the very
        // element that was just focused, dropping focus to <body>, and the
        // arrow keys then go nowhere. There is also nothing to announce, save
        // or redraw when the order is identical.
        grip.focus({ preventScroll: true });
        return;
      }
      // After a drag the DOM is the truth and the data is stale, so the order
      // is taken from the DOM rather than the move being replayed twice.
      move(after);
      // announce() BEFORE render(): it sets the marker the renderer paints, so
      // calling it afterwards highlights the row one render late. The position
      // it reads is already correct, because move() has run.
      announce(id);
      render();
      refocus(id);
      save();
    };

    grip.onkeydown = (ev) => {
      if (ev.key !== "ArrowUp" && ev.key !== "ArrowDown") return;
      ev.preventDefault();
      const id = grip.dataset.grip;
      const at = ids().indexOf(id);
      if (!reorderTo(id, at + (ev.key === "ArrowUp" ? -1 : 1))) return;
      announce(id);
      // Redrawn on every keystroke, deliberately. Coalescing this was tried
      // and reverted: requestAnimationFrame fired ZERO times for three real
      // keypresses (the data moved, the list never redrew - the silent no-op
      // this feature keeps being bitten by), and a timer fired once per press
      // anyway, because deliberate presses arrive far slower than a macrotask.
      // So the deferred path bought no fewer renders and added a way for the
      // screen to stop matching the data. Measure before deferring this again.
      render();
      refocus(id);
      save();
    };
  }
}

function attachWatchlistReorder() {
  attachListReorder({
    list: $("watchlistList"),
    ids: () => watchlistSymbols.map((w) => w.id),
    move: (order) => {
      const byId = new Map(watchlistSymbols.map((w) => [w.id, w]));
      const next = order.map((id) => byId.get(id)).filter(Boolean);
      // Anything the order does not mention - a row the holdings sync inserted
      // between the last render and this drop - keeps its place at the end
      // rather than being dropped out of the list entirely.
      const seen = new Set(order);
      for (const w of watchlistSymbols) if (!seen.has(w.id)) next.push(w);
      watchlistSymbols = next;
    },
    render: () => renderWatchlistEditor(),
    announce: (id) => { watchJustMovedId = id; announceWatchlistPosition(id); },
    save: saveWatchlistOrderSoon,
  });
}

function announceWatchlistPosition(id) {
  const el = $("watchlistReorderStatus");
  if (!el) return;
  const i = watchlistSymbols.findIndex((w) => w.id === id);
  if (i < 0) return;
  el.textContent = `${watchlistSymbols[i].symbol} moved to position ${i + 1} of ${watchlistSymbols.length}`;
}

// Held briefly, because a repeating arrow key fires far faster than a write
// completes. Every save recomputes positions from the array as it stands, so
// a late flush still writes the final order rather than an intermediate one.
function saveWatchlistOrderSoon() {
  clearTimeout(watchOrderSaveTimer);
  watchOrderSaveTimer = setTimeout(() => { persistWatchlistOrder(); }, 400);
}

// Closing the sheet must not drop a move that is still inside that window.
async function flushWatchlistOrder() {
  clearTimeout(watchOrderSaveTimer);
  watchOrderSaveTimer = null;
  await persistWatchlistOrder();
}

// Writes only the rows whose position actually changed. Moving one row a
// single place is two updates; the whole-list rewrite only happens when the
// whole list really did move.
//
// Deliberately individual updates rather than one upsert: a PostgREST upsert
// has to carry every NOT NULL column to be a valid INSERT even when it only
// ever conflicts, which means sending `symbol` back on every row purely to
// satisfy a path that never runs. At this list's size the round trips are
// cheaper than that risk.
async function persistWatchlistOrder() {
  const changed = [];
  watchlistSymbols.forEach((w, i) => {
    const next = i + 1;
    if (Number(w.sort_order) !== next) { w.sort_order = next; changed.push({ id: w.id, sort_order: next }); }
  });
  if (!changed.length) return;
  // supabase-js RESOLVES on a query error rather than rejecting, so a
  // try/catch here would catch nothing and a failed reorder would look
  // exactly like a successful one until the next reload put it back.
  const results = await Promise.all(changed.map((u) =>
    sb.from("watchlist_symbols").update({ sort_order: u.sort_order }).eq("id", u.id)));
  const failed = results.find((r) => r.error);
  if (!failed) return;
  toast(failed.error.message, "error");
  // Resync rather than leave the screen stating an order the database does
  // not hold. A partial write is the normal failure here, so trusting the
  // in-memory array would be wrong in a way nothing on screen could show.
  await loadWatchlistSymbols();
}

// Ticker autocomplete for the Tracked companies field. Purely local - it
// reads the curated TICKER_NAMES map already bundled for isKnownTicker(), so
// there is no request, no key and no rate limit behind it, and it works
// offline like the rest of this PWA.
//
// A suggestion is a CONVENIENCE, never a gate: the field stays free text and
// saveWatchlist's existing isKnownTicker() confirm-to-override path is
// untouched, so a real ticker the curated list has never heard of can still
// be added. Same "comprehensive but not exhaustive" honesty isKnownBank()
// established for the Bank field.
// One ticker autocomplete, attachable to any symbol field. This was written
// for the Tracked companies field alone and held its state in three
// module-level singletons with the element ids hardcoded, so a second instance
// was impossible - generalized here rather than copied, because the app
// already carries three suggestion patterns and index.html:1130 explicitly
// warns against growing a fourth.
//
// Every behaviour below is the original's and each one is deliberate:
//   - mousedown rather than click, because blur fires first on a click and
//     would close the list before the selection ever registered
//   - Enter intercepted ONLY when a row is highlighted, so Enter still submits
//     normally for a hand-typed ticker
//   - a lone exact-symbol hit suppressed, since a one-row dropdown covering
//     the field you just finished typing into helps nobody
//
// `source()` returns the already-loaded SEC index or null; the field stays
// fully usable on the curated 383 while that is still in flight.
function attachTickerSuggest(inputId, boxId, { onPick, scope = () => "all", source = () => null } = {}) {
  const input = $(inputId);
  const box = $(boxId);
  if (!input || !box) return;
  let items = [];
  let active = -1;

  const render = () => {
    if (!items.length) {
      box.classList.add("hidden");
      box.innerHTML = "";
      input.setAttribute("aria-expanded", "false");
      return;
    }
    box.classList.remove("hidden");
    input.setAttribute("aria-expanded", "true");
    // esc() on the name too: curated today, but this renders into innerHTML
    // and the rule here is to escape anything not provably fixed at the call
    // site. SEC titles in particular are not ours.
    box.innerHTML = items.map((s, i) => `
      <div class="suggest-item${i === active ? " active" : ""}" role="option" data-suggest="${esc(s.symbol)}" data-suggest-name="${esc(s.name)}">
        <div class="suggest-sym">${esc(s.symbol)}</div>
        <div class="suggest-name">${esc(s.name)}</div>
      </div>`).join("");
  };
  const close = () => { items = []; active = -1; render(); };
  const pick = (symbol, name) => { onPick(symbol, name); close(); input.focus(); };

  input.addEventListener("input", () => {
    const q = input.value.trim();
    const hits = searchTickers(q, 8, { scope: scope(), sec: source() });
    items = (hits.length === 1 && hits[0].symbol.toLowerCase() === q.toLowerCase()) ? [] : hits;
    active = -1;
    render();
  });
  input.addEventListener("keydown", (ev) => {
    if (!items.length) return;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const step = ev.key === "ArrowDown" ? 1 : -1;
      active = (active + step + items.length) % items.length;
      render();
    } else if (ev.key === "Enter" && active >= 0) {
      ev.preventDefault();
      pick(items[active].symbol, items[active].name);
    } else if (ev.key === "Escape") {
      close();
    }
  });
  box.addEventListener("mousedown", (ev) => {
    const item = ev.target.closest("[data-suggest]");
    if (!item) return;
    ev.preventDefault();
    pick(item.dataset.suggest, item.dataset.suggestName);
  });
  input.addEventListener("blur", () => setTimeout(close, 120));
  // Warming the index on FOCUS rather than on the first keystroke means it is
  // usually already there by the time a name has been typed, while a session
  // that never touches a ticker field still pays nothing for it.
  input.addEventListener("focus", () => { if (scope() !== "crypto") loadSecTickers().then(() => {}); });
}

// The SEC index once it has arrived. Held here rather than awaited per
// keystroke so a suggestion list is never blocked on a network round trip.
let secTickerIndex = null;
const secIndex = () => secTickerIndex;
loadSecTickers().then((idx) => { secTickerIndex = idx; });

// The holdings form. SCOPE is gated on the parent account's type, the same
// gate isKnownTicker(symbol, parentType) already applies at save: a crypto
// account must not be offered a stock ticker, because picking one would lead
// straight into a "not recognized" confirm for a suggestion this app made
// itself. Everything else about the field is untouched - the blur price
// prefill and the confirm-to-override still run exactly as before, since a
// suggestion is a convenience and never a gate.
attachTickerSuggest("holdingSymbol", "holdingSymbolSuggest", {
  source: secIndex,
  scope: () => (assets.find((a) => a.id === $("holdingAccount").value)?.type === "crypto" ? "crypto" : "all"),
  onPick: (symbol) => {
    $("holdingSymbol").value = symbol;
    // Setting .value programmatically fires no `input` event, so the two
    // listeners that field already has have to be called by hand or picking a
    // suggestion would leave a stale override-confirm and a stale red border.
    holdingSymbolOverrideConfirmedFor = null;
    updateHoldingFieldHighlighting();
    // The price lookup is deliberately NOT triggered here. pick() re-focuses
    // the input, so the user's next move fires the real blur handler and fills
    // the price exactly as it would for a hand-typed ticker. Dispatching a
    // synthetic blur instead would run it twice, which in "Buying now" mode is
    // two live /api/price calls for one pick.
  },
});

// The standalone asset form. No scope filter: this one field takes stocks,
// crypto and mutual funds (its own placeholder says so), and unlike the
// holdings form there is no parent account to narrow it by.
attachTickerSuggest("assetPriceSymbol", "assetPriceSymbolSuggest", {
  source: secIndex,
  onPick: (symbol) => { $("assetPriceSymbol").value = symbol; },
});

attachTickerSuggest("watchlistNewSymbol", "watchlistSuggest", {
  source: secIndex,
  onPick: (symbol, name) => {
    $("watchlistNewSymbol").value = symbol;
    // Only fill the name if the user hasn't typed their own - their wording is
    // what headline matching will use, so it is never silently overwritten.
    // storableName(), not the suggestion's own name: a SEC hit carries an
    // EDGAR legal name, and writing one here would silently stop that symbol
    // ever matching a headline. Blank is a supported stored value.
    const nameField = $("watchlistNewName");
    if (!nameField.value.trim()) nameField.value = storableName(symbol) || "";
  },
});

$("watchlistAddBtn").onclick = async () => {
  const symbol = $("watchlistNewSymbol").value.trim().toUpperCase();
  if (!symbol) { flagField("watchlistNewSymbol"); return toast("Enter a symbol"); }
  if (!/^[A-Z.\-]{1,10}$/.test(symbol)) {
    flagField("watchlistNewSymbol");
    return toast("A symbol is letters, dots or hyphens, up to 10 characters");
  }
  if (watchlistSymbols.some((w) => (w.symbol || "").toUpperCase() === symbol)) {
    flagField("watchlistNewSymbol");
    return toast(`${symbol} is already tracked`);
  }
  // Same confirm-to-override shape as the Bank and ticker fields: the
  // curated list is comprehensive but not exhaustive, so an unrecognized
  // symbol warns rather than blocks.
  if (!isKnownTicker(symbol) && !CRYPTO_SYMBOLS.includes(symbol)) {
    if (!(await confirmModal(`"${symbol}" isn't in the app's reference list of known tickers. It may still be valid, the list isn't exhaustive.`,
      { title: "Track this symbol anyway?", confirmLabel: "Track it" }))) return;
  }
  // Kept as typed rather than lowercased. price-agent.js's
  // mentionsWholeWord() lowercases the term and matches case-insensitively,
  // so case never mattered for headline matching - it only made every saved
  // name render as "apple" in the list below. Falls back to the curated
  // display name when the field is left blank and we know the symbol, so a
  // known ticker is never stored nameless (which would drop it to
  // ticker-only headline matching for no reason).
  const typed = $("watchlistNewName").value.trim();
  const company = typed || TICKER_NAMES[symbol] || null;
  const { error } = await sb.from("watchlist_symbols")
    .insert({ symbol, company_name: company, sort_order: nextWatchlistOrder() });
  if (error) { flagField("watchlistNewSymbol"); return toast(dbMessage(error)); }
  $("watchlistNewSymbol").value = "";
  $("watchlistNewName").value = "";
  await loadWatchlistSymbols();
  renderMarketOverview();
  toast(`${symbol} added, prices arrive on the next background run`);
};

// Which breadth list is open, kept across renders so a live-price tick does
// not close a list the reader just opened. Per-session only, like the other
// open/closed UI state on this page.
let recapBreadthOpen = null;

function renderDailyRecap() {
  const card = $("dailyRecapCard");
  if (!card) return;
  const recap = latestRecap(dailyRecaps);
  // No manual-entry fallback exists for a market recap, so an empty card
  // would be clutter rather than a fact worth stating - hidden entirely
  // until a real one exists, same convention as Market overview.
  if (!recap) { card.classList.add("hidden"); syncTrackedEmptyState(); return; }
  card.classList.remove("hidden");
  syncTrackedEmptyState();
  renderAgentFreshness("daily-recap", "dailyRecapFreshness", "dailyRecapWarning");

  $("dailyRecapDate").textContent = `Market close, ${recapDateLabel(recap.tradeDate)}`;

  // Which companies, not just how many. Computed from daily_prices for the
  // recap's own trade_date using the same comparison buildDailyRecap() counts
  // from, so a list can never come back a company short of the count above it.
  // It counts THIS user's tracked list, which is what the label says.
  //
  // There is deliberately NO fallback to the stored recap.breadth. That figure
  // is computed server-side over the union of every user's watchlist, so
  // rendering it under "of the N companies you track" asserts as yours a count
  // that includes companies you do not follow - measured as a real divergence
  // with four users holding 24 distinct symbols, only 17 of them shared by
  // all. When the detail cannot be computed the tiles are omitted instead,
  // the same omit-rather-than-state-something-false rule the rest of this tab
  // holds; the movers section below still carries the day.
  const detail = recapBreadthDetail(dailyPrices, moverSymbols(), recap.tradeDate);
  const breadth = detail
    ? { up: detail.up.length, down: detail.down.length, flat: detail.flat.length, total: detail.total }
    : null;
  const tilesEl = $("dailyRecapBreadth");
  const noteEl = $("dailyRecapBreadthNote");
  const listEl = $("dailyRecapBreadthList");

  if (!breadth) {
    // The class goes too, not just the children: .breadth-tiles carries its own
    // margin, so an emptied-but-still-classed div leaves 20px of dead space.
    tilesEl.className = "";
    tilesEl.innerHTML = "";
    noteEl.textContent = "";
    listEl.classList.add("hidden");
  } else {
    // A count with no list behind it renders as plain text, never as a button
    // that does nothing when pressed. The title attribute is the desktop hover
    // answer; the button is what makes the same answer reachable on a phone,
    // where hover does not exist - the same pairing wireInfoIcons() uses.
    const tile = (dir, count, label, rows) => {
      const names = rows ? rows.map((r) => r.symbol).join(", ") : "";
      const open = recapBreadthOpen === dir;
      const body = `<span class="figure"><span class="arrow" aria-hidden="true">${dir === "up" ? "&#9650;" : "&#9660;"}</span>${count}</span><span class="label">${label}</span>`;
      return rows && rows.length
        ? `<button type="button" class="breadth-tile is-${dir}" data-breadth="${dir}" aria-expanded="${open}" aria-controls="dailyRecapBreadthList" title="${esc(names)}">${body}</button>`
        : `<div class="breadth-tile is-${dir}">${body}</div>`;
    };
    tilesEl.className = "breadth-tiles";
    tilesEl.innerHTML =
      tile("up", breadth.up, "finished up", detail && detail.up) +
      tile("down", breadth.down, "finished down", detail && detail.down);

    // `flat` is a real third bucket, so down is NOT total minus up - naming it
    // is what stops the two tiles reading as the whole story when it isn't.
    const flat = Number(breadth.flat) || 0;
    noteEl.textContent =
      `Of the ${breadth.total} companies you track` +
      (flat ? `, ${flat} finished unchanged` : "") + "." +
      (detail ? " Tap a box to see which." : "");
  }

  const chips = (rows) => `<div class="breadth-list">` + rows.map((r) => {
    const name = trackedCompanyName(r.symbol);
    return `<span class="pill"${name ? ` title="${esc(name)}"` : ""}>${esc(r.symbol)} ${signedPct(r.changePct)}</span>`;
  }).join("") + `</div>`;

  // Toggled in place rather than by re-rendering the card: a re-render
  // replaces the button that was just pressed, which drops keyboard focus -
  // the same trap the holdings reorder had to be fixed for.
  const showBreadth = (dir) => {
    recapBreadthOpen = dir;
    const rows = dir && detail ? detail[dir] : null;
    listEl.classList.toggle("hidden", !rows || !rows.length);
    if (rows && rows.length) listEl.innerHTML = chips(rows);
    for (const btn of tilesEl.querySelectorAll("[data-breadth]")) {
      btn.setAttribute("aria-expanded", String(btn.dataset.breadth === dir));
    }
  };
  for (const btn of tilesEl.querySelectorAll("[data-breadth]")) {
    btn.onclick = () => showBreadth(recapBreadthOpen === btn.dataset.breadth ? null : btn.dataset.breadth);
  }
  showBreadth(detail && recapBreadthOpen && detail[recapBreadthOpen] ? recapBreadthOpen : null);

  // Market-wide coverage. Deliberately rendered independently of the AI
  // summary: these are real linked articles that explain what the day was
  // about, and they are the only market-wide "why" this card has on the
  // days the summary is absent. Headlines are publisher text, so esc()'d.
  const ctx = recap.contextHeadlines || [];
  $("dailyRecapContext").classList.toggle("hidden", !ctx.length);
  if (ctx.length) {
    $("dailyRecapContextList").innerHTML = ctx.map((h) => `
      <div style="margin-bottom:8px">
        ${extLink(h.url, esc(h.title), "font-size:13px")}
        ${h.source ? `<span class="muted" style="font-size:12px">, ${esc(h.source)}</span>` : ""}
      </div>`).join("");
  }

  // Stage 2 (a single batched Gemini synthesis) is the only thing that ever
  // fills this, and it is absent on most days, so the card has to be complete
  // without it - it stays hidden rather than showing a placeholder for
  // something that may never be generated. Explicitly labelled as written
  // rather than measured: every other line on this card is a real number or a
  // real link, and the reader should never have to guess which is which.
  // esc() because this is model output, the exact provenance that rule exists
  // for; paragraph breaks are preserved because the recap is a written piece
  // rather than the two-sentence caption it started as. esc() first, then turn
  // the surviving newlines into breaks - never the other way round.
  //
  // There is no zero-LLM prose fallback any more. It restated the biggest
  // moves in a sentence, and the moves now have their own section below
  // carrying the same symbols and percentages with the day's coverage
  // attached, so the fallback was the same facts twice - the worse copy.
  const summaryEl = $("dailyRecapSummary");
  summaryEl.innerHTML = recap.summary
    ? `<span class="muted" style="font-size:12px">AI-written from the day's real prices and headlines</span><br>${esc(plainDashes(recap.summary)).replace(/\n+/g, "<br><br>")}`
    : "";
  summaryEl.classList.toggle("hidden", !summaryEl.innerHTML);

  // The biggest moves, each with what was published about that company that
  // day. A mover with no coverage still appears: it is one of the day's
  // biggest moves either way, and dropping it made the section quietly
  // disagree with the "biggest movers" it claims to list.
  //
  // `summary` is the PUBLISHER's own description of its article, carried
  // through from Finnhub's company-news response - a real, linked, grounded
  // couple of lines that costs no model call and no quota, which is the only
  // kind of "why" this card can offer every day. It is still coverage, not a
  // stated cause, and the card says so.
  //
  // These are THIS person's own companies, worked out from their own prices
  // (recapMovers). The stored recap row is built over a public list of 20
  // large companies, so it never names a company only one person follows;
  // its own movers are used only as a fallback headline for a public-list
  // stock on a day the per-stock headlines were not stored yet.
  const sameDay = recapHeadlines.date === recap.tradeDate;
  const fromRecapRow = new Map(recap.movers.filter((m) => m.headline).map((m) => [m.symbol, m.headline]));
  const movers = recapMovers(detail, (symbol) =>
    (sameDay && recapHeadlines.bySymbol.get(symbol)) || fromRecapRow.get(symbol) || null);
  // "Nothing was published" is only said when that day's headlines were
  // actually read and some exist; otherwise the card cannot know, so it is
  // silent rather than claiming something it never checked.
  const canSayNone = sameDay && recapHeadlines.loaded && recapHeadlines.bySymbol.size > 0;
  $("dailyRecapMovers").innerHTML = movers.length
    ? `<div class="muted" style="font-size:12px;font-weight:700;margin:16px 0 8px">The biggest moves, and what was reported</div>` +
      movers.map((m) => {
        const name = trackedCompanyName(m.symbol);
        const h = m.headline;
        return `
        <div style="margin:0 0 12px">
          <div style="display:flex;align-items:baseline;gap:8px;flex-wrap:wrap">
            <span class="sym-link" style="font-weight:700" role="button" tabindex="0" data-price-symbol="${esc(m.symbol)}" title="View price history for ${esc(m.symbol)}">${esc(m.symbol)}</span>
            <span style="font-weight:700;font-size:14px;color:${gainColor(m.change_pct)}">${signedPct(m.change_pct)}</span>
            ${name ? `<span class="muted" style="font-size:12px">${esc(name)}</span>` : ""}
          </div>
          ${h ? extLink(h.url, esc(h.title), "color:var(--accent);font-size:13px;line-height:1.45") : canSayNone ? `<div class="muted" style="font-size:12px">Nothing was published about this one that day.</div>` : ""}
          ${h && h.summary ? `<p class="recap-why">${esc(plainDashes(h.summary))}</p>` : ""}
          ${h && h.source ? `<div class="muted" style="font-size:12px;margin-top:2px">${esc(h.source)}</div>` : ""}
        </div>`;
      }).join("")
    : "";
}

// The Companies you track card holds three independently-hidden sections
// written by two different render functions (the live figures and the news
// by renderMarketOverview, the recap by renderDailyRecap), so neither can
// decide on its own whether the card has anything in it. Reading the DOM is
// the cheap, honest answer: it cannot drift from what is actually on screen
// the way a second copy of every condition would.
//
// Exactly one of the card and its empty state shows, always. The empty state
// carries the only other copy of the button that edits the list, so hiding
// both (it used to be hidden while live pricing was off) left the list with
// no way in at all. Its wording says which of the two reasons it is empty.
function syncTrackedEmptyState() {
  const card = $("trackedCard"), empty = $("emptyTracked");
  if (!card || !empty) return;
  const anything = ["trackedTodayCard", "dailyRecapCard", "marketNewsSection"]
    .some((id) => $(id) && !$(id).classList.contains("hidden"));
  card.classList.toggle("hidden", !anything);
  empty.classList.toggle("hidden", anything);
  $("emptyTrackedText").textContent = PRICE_FINDINGS_ENABLED
    ? "Nothing about the companies you track yet. This needs a background job to run at least once, check back later."
    : "Live prices aren't turned on, so there is nothing to show about the companies you track yet. You can still choose which ones to follow.";
}

function renderMarketOverview() {
  const card = $("marketOverviewCard");
  const liveSection = $("trackedTodayCard");
  if (!card) return;
  if (!PRICE_FINDINGS_ENABLED) {
    card.classList.add("hidden");
    if (liveSection) liveSection.classList.add("hidden");
    $("marketNewsSection")?.classList.add("hidden");
    $("emptyOverview").classList.remove("hidden");
    syncTrackedEmptyState();
    return;
  }
  card.classList.remove("hidden");
  $("emptyOverview").classList.add("hidden");
  // No renderAgentFreshness("price-agent", ...) here any more. That line
  // reports the WEEKLY Tavily+Gemini run, which wrote the index level and
  // nothing else on this card - so with the index level retired it would say
  // "Last updated 6 days ago" above four numbers that are fifteen minutes
  // old. It moved to the tracked card, where that agent's remaining output
  // (the news digest, the per-symbol explanations) actually lands.
  const etfTickers = Object.values(MARKET_INDEX_ETF_PROXIES);
  const etfByTicker = new Map(marketIndexSummary(etfTickers, pricedMarketFindings()).map((e) => [e.label, e]));
  renderPricesAsOf("marketOverviewLiveFreshness", latestFinnhubRefresh(pricedMarketFindings()));

  // A real, computed fact from the same already-loaded live data below -
  // never an AI-inferred read, so it's available exactly as often as
  // real prices are, with zero rate-limit exposure. Plain "X of Y up"
  // wording, not a bullish/bearish label - a count isn't an opinion.
  const pulse = marketBreadth(moverSymbols(), etfTickers, pricedMarketFindings());
  const pulseEl = $("marketPulse");
  if (pulseEl) {
    // The recap further down this same card states breadth at the last
    // close. With both in one card, this line only earns its
    // place when it says something that one doesn't: while the market is
    // OPEN it is genuinely live (refreshed every 15 minutes) and will
    // differ, and with no recap at all it is the only breadth signal there
    // is. With the market closed and a recap present it is the identical
    // sentence twice, a few hundred pixels apart - exactly the duplication
    // merging these tabs was meant to remove.
    //
    // Read from dailyRecaps, NOT from the recap card's hidden state:
    // renderMarketOverview() is called from several paths that never run
    // renderDailyRecap() (a findings refresh, a news refresh), so the DOM
    // would be stale half the time.
    const marketOpen = marketStatus().open;
    const saidByRecap = !marketOpen && !!latestRecap(dailyRecaps);
    if (!pulse || saidByRecap) {
      pulseEl.textContent = "";
      pulseEl.classList.add("hidden");
    } else {
      pulseEl.classList.remove("hidden");
      const tone = pulse.up > pulse.down ? "var(--ok)" : pulse.down > pulse.up ? "var(--err)" : "var(--text)";
      pulseEl.style.color = tone;
      const avgText = pulse.avgEtfChangePct != null ? `, tracked indexes avg ${signedPct(pulse.avgEtfChangePct)}` : "";
      // Qualified either way: an unqualified "today" on this line and on
      // the recap headline above would read as the app contradicting
      // itself during market hours, when the two legitimately differ.
      const when = marketOpen ? "Right now" : "At the last close";
      // Names `down` for the same reason the recap breadth line above does:
      // the colour is an up-versus-down comparison and the sentence stated
      // only up and total.
      pulseEl.textContent = `${when}: ${pulse.up} of ${pulse.total} tracked large-caps up, ${pulse.down} down${avgText}`;
    }
  }
  // The day's move leads, because that is the question this card answers and
  // it is the figure a tracking fund reproduces faithfully. The share price
  // sits in the meta line behind its own ticker, where it cannot be read as
  // the index's level.
  $("marketOverviewList").innerHTML = Object.entries(MARKET_INDEX_ETF_PROXIES).map(([label, ticker]) => {
    const live = etfByTicker.get(ticker);
    const priced = live && live.price != null;
    // A real flat day is 0%, in neutral ink; no reading at all is a different
    // fact and says so, the same split gainColor() and the holdings badge make.
    const figure = live && live.changePct != null
      ? `<span style="color:${gainColor(live.change)}">${signedPct(live.changePct)}</span>`
      : `<span class="muted" style="font-size:12px">${priced ? "no change yet" : "not available yet"}</span>`;
    return `
    <div class="exp" style="cursor:default">
      <div>
        <div class="sym-link" role="button" tabindex="0" data-price-symbol="${esc(ticker)}" title="View price history for ${esc(ticker)}">${esc(label)}</div>
        <div class="meta">Followed through ${esc(ticker)}${priced ? `, ${fmt(live.price)}` : ""}</div>
      </div>
      <span class="amt" style="text-align:right">${figure}</span>
    </div>`;
  }).join("");

  // Steps aside after the close for the same reason the pulse line above
  // does: the recap in this same card lists the day's biggest moves among
  // these companies with the coverage attached, and this would be that list
  // again with less in it. While the market is open the two differ (live
  // against the last close), so both earn their place.
  const saidByRecap = !marketStatus().open && !!latestRecap(dailyRecaps);
  const movers = saidByRecap ? [] : topMarketMovers(moverSymbols(), pricedMarketFindings(), 3);
  const moversSection = $("marketMoversSection");
  if (moversSection) moversSection.classList.toggle("hidden", !movers.length);
  renderPricesAsOf("marketMoversFreshness", latestFinnhubRefresh(pricedMarketFindings()));
  $("marketMoversList").innerHTML = movers.map((m) => `
    <div class="exp" style="cursor:default">
      <div>
        <div class="sym-link" role="button" tabindex="0" data-price-symbol="${esc(m.label)}" title="View price history for ${esc(m.label)}">${esc(m.label)}</div>
        ${m.explanation ? `<div class="meta">${esc(plainDashes(m.explanation))}</div>` : ""}
        ${m.headlines && m.headlines.length ? `<div class="meta">${extLink(m.headlines[0].url, esc(m.headlines[0].title), "color:var(--accent)")}${m.headlines[0].source ? " · " + esc(m.headlines[0].source) : ""}</div>` : ""}
      </div>
      <span class="amt" style="text-align:right">
        ${fmtNum(m.price)}
        <div style="font-size:12px;color:${gainColor(m.change)}">${signedPct(m.changePct)}</div>
      </span>
    </div>`).join("");

  renderAgentFreshness("price-agent", "trackedAgentFreshness", "trackedAgentWarning");
  // The stored digest is built over the public list of 20 large companies
  // (93, 94), so it is narrowed here to the ones this person tracks or owns. Its
  // sentiment line was written about the whole set, so it is shown only when
  // nothing was left out.
  const fullDigest = latestNewsDigest(marketNewsFindings);
  const mine = new Set([...moverSymbols(), ...ownedPriceSymbols()]);
  const minesHeadlines = fullDigest ? fullDigest.headlines.filter((h) => mine.has((h.symbol || "").trim().toUpperCase())) : [];
  const digest = minesHeadlines.length
    ? { ...fullDigest, headlines: minesHeadlines,
        ...(minesHeadlines.length === fullDigest.headlines.length ? {} : { sentiment: null, sentimentReason: null }) }
    : null;
  const newsSection = $("marketNewsSection");
  if (newsSection) newsSection.classList.toggle("hidden", !digest);
  if (digest) {
    // Sentiment is the optional AI layer and is frequently absent - the
    // headlines below it are the real, free content and stand on their own.
    // Showing a neutral-grey dot with no label beats implying a read the
    // app doesn't actually have.
    // With no read the row is hidden rather than labelled "Today's headlines":
    // the section's own "In the news" heading already says what the list is.
    const hasSentiment = !!digest.sentiment;
    $("marketSentimentRow").classList.toggle("hidden", !hasSentiment);
    $("marketSentimentDot").style.background = hasSentiment
      ? HEALTH_TONE_COLOR[SENTIMENT_TONE[digest.sentiment]]
      : "var(--border)";
    $("marketSentimentLabel").textContent = hasSentiment ? SENTIMENT_LABEL[digest.sentiment] : "";
    $("marketSentimentReason").textContent = hasSentiment ? plainDashes(digest.sentimentReason || "") : "";
    $("marketNewsList").innerHTML = digest.headlines.map((h) => `
      <div class="exp" style="cursor:default">
        ${extLink(h.url, `<div>${esc(h.title)}</div>${h.source ? `<div class="meta">${esc(h.source)}</div>` : ""}`, "text-decoration:none;color:inherit")}
      </div>`).join("");
  }

  // The live section is two independently-hidden parts; with both empty it
  // would otherwise render as a gap. Whether the CARD shows is decided by
  // syncTrackedEmptyState(), which also sees the recap.
  const pulseShown = pulseEl && !pulseEl.classList.contains("hidden") && pulseEl.textContent;
  if (liveSection) liveSection.classList.toggle("hidden", !(pulseShown || movers.length));
  syncTrackedEmptyState();
}

// ---- HOLDINGS (specific tickers inside an investment account) -----------
// The gap this closes: price_symbol/quantity were only reachable from the
// standalone-asset form, so an investment account created from the Accounts
// card had no way to record what was actually bought in it - it tracked one
// blended number and nothing else. A holding is an `assets` row with
// parent_asset_id pointing at the account's asset (40_asset_holdings.sql).
let editingHolding = null;

// A pension is an income promise, not a tradable security - there is no
// real-world "ticker" a pension holds, unlike every other INVESTMENT_ASSET_
// TYPES entry. Excluded here specifically, not from INVESTMENT_ASSET_TYPES
// itself - a pension asset still shows up everywhere else on the
// Investments tab (total value, the plain listing) exactly as before, it
// just can't be the PARENT of a new ticker holding. Everything else stays
// eligible, including `annuity`: a FIXED annuity has no ticker either, but
// a VARIABLE annuity genuinely does (its value tracks named sub-account
// funds, much like a 401(k)'s fund menu) - there's no separate fixed/
// variable type to gate on, so this stays permissive rather than blocking
// a real use case to guard against a different one (see docs/bank-account-
// types-research.md §5.8/§9b for the fixed-vs-variable distinction).
const TICKER_ELIGIBLE_ASSET_TYPES = new Set(
  [...INVESTMENT_ASSET_TYPES].filter((t) => t !== "pension")
);

// 2026 IRS contribution limits (IRS Notice 2025-67, verified live
// 2026-08-25), no catch-up/income-phase-out/filing-status adjustments -
// see docs/bank-account-types-research.md §9b.6 for the full reasoning per
// type and per group, including every excluded type's specific reason for
// not being tracked (sep_ira needs income data this app doesn't have,
// 529/UTMA use a gift-tax exclusion rather than a clean single limit, a
// rollover/inherited IRA generally can't receive new contributions at
// all, ...). Consumed by contributionLimitUsage() (investments.js), which
// stays free of this app-level configuration the same way it already
// takes INVESTMENT_ASSET_TYPES-derived lists as arguments rather than
// hardcoding them itself.
//
// Which types share one limit vs. have their own is the part most likely
// to be gotten wrong by intuition - a 401(k) and a 457(b) look similar but
// do NOT share a limit, while a Traditional and a Roth 401(k) look
// different but DO.
//
// **The four figures that rise with prices (elective deferral, 457(b), IRA,
// SIMPLE IRA) are kept BY YEAR, and next year's line is added each November**
// when the IRS announces it (2027: IR-2026-136, 2026-11-12). The year they
// are measured against comes from the clock, so one bare number was wrong
// twice: all of 2026 ran on 2025's until August, and from 2027-01-01 it would
// have refused 401(k) purchases that are allowed. A year with no line of its
// own uses the newest one before it, says so on screen, and asks rather than
// refuses (limitForYear() in investments.js). ESPP's $25,000 is a flat
// statutory cap, not COLA-adjusted, so it is one number for every year.
// Catch-up amounts (50+, and the larger 60-63 band) are deliberately
// still not tracked - this app has no birth-date-precision age or
// per-account catch-up election, only profiles.birth_year - and
// CONTRIBUTION_LIMIT_GROUPS remains base-limit-only for that reason. This
// is a reference calculator showing your own logged numbers back to you,
// not tax advice, and a stale limit would be worse than showing none.
const CONTRIBUTION_LIMIT_GROUPS = {
  elective_deferral: {
    // retirement_employer is the coarse LEGACY bucket traditional_401k and the
    // rest replaced. An account still stored against it is a real workplace
    // plan and shares the same one limit, so leaving it out did not make the
    // limit "untracked", it made it INVISIBLE for exactly the people who have
    // never re-picked their account type.
    types: ["traditional_401k", "roth_401k", "plan_403b", "tsp", "solo_401k", "retirement_employer"],
    limit: { 2026: 24500, 2027: 25500 },
    label: "401(k) / 403(b) / TSP",
  },
  plan_457b: { types: ["plan_457b"], limit: { 2026: 24500, 2027: 25500 }, label: "457(b)" },
  // "ira" is the legacy coarse bucket, included for the same reason
  // retirement_employer is above: it is still an IRA and still shares the one
  // IRA limit. It was the type on the live account that prompted this.
  ira: { types: ["traditional_ira", "roth_ira", "ira"], limit: { 2026: 7500, 2027: 7500 }, label: "IRA (Traditional + Roth combined)" },
  simple_ira: { types: ["simple_ira"], limit: { 2026: 17000, 2027: 17500 }, label: "SIMPLE IRA" },
  // Unlike the four groups above, $25,000 is one flat statutory cap under
  // IRC Section 423(b)(8), not COLA-adjusted - verified live it has been
  // unchanged since the 1960s and carries no annual update risk.
  espp: { types: ["espp"], limit: 25000, label: "ESPP" },
};

// How much of each yearly limit is used. `unseen` names the accounts in a group
// that a connection keeps up to date: it says what they hold, never what was
// put in, so the figure beside it is too low and nothing may state it alone.
function yearlyLimits(todayISO) {
  const mine = allInvestmentAssets();
  return contributionLimitUsage(mine, accountActivity.filter((a) => a.kind === "contribution"), CONTRIBUTION_LIMIT_GROUPS, ...(todayISO ? [todayISO] : []))
    .map((g) => {
      const kept = mine.filter((a) => !a.parent_asset_id && CONTRIBUTION_LIMIT_GROUPS[g.groupId].types.includes(a.type) && bankKeeperOf(a.id));
      return { ...g, unseen: kept.length ? nameList(kept.map((a) => a.name)) : null };
    });
}

// Only accounts that can actually contain positions. An investment account
// created from the Accounts card has a linked asset; a standalone investment
// asset added from the Assets card can hold tickers too, so both are offered
// as parents. A holding itself is never a parent (no nesting).
function holdingParentAssets() {
  // allInvestmentAssets() already drops anything hidden (hiddenAssetIds), so
  // an archived account, or one mid-delete, isn't offered as somewhere to
  // file a new holding either. Deliberately NOT
  // countableInvestmentAssets(): that helper drops a parent that ALREADY
  // has holdings, for double-counting reasons in totals - the wrong list
  // here, since an account with existing positions must still be offered
  // as somewhere to add another one.
  // Nor one a connection keeps up to date: anything typed in there would be
  // taken out again by the next read.
  return allInvestmentAssets().filter(
    (a) => !a.parent_asset_id && TICKER_ELIGIBLE_ASSET_TYPES.has(a.type) && !bankKeeperOf(a.id)
  );
}

// Required fields on the holding form: an explicit account, a ticker, share
// count, and price per share - the same "starts blank, red border while
// empty" treatment as REQUIRED_QUICK_ADD_FIELDS, reused rather than
// reinvented (the project notes' rule for this pattern). holdingCostBasis holds a
// PER-SHARE price now (see saveHoldingBtn for the conversion to the
// TOTAL actually stored in assets.purchase_price) - same id, changed
// meaning, so this list and the highlighting wiring below needed no change.
const REQUIRED_HOLDING_FIELDS = ["holdingAccount", "holdingSymbol", "holdingQuantity", "holdingCostBasis"];
// Tracks the exact symbol text the user has already confirmed via the
// "not recognized, add anyway" override, so re-showing that confirm on
// every subsequent save click (with nothing changed) would be needless -
// cleared whenever the symbol text itself changes, so a genuinely new,
// still-unconfirmed symbol is always re-checked.
let holdingSymbolOverrideConfirmedFor = null;
// Live, on every keystroke in any of the four - plain emptiness only.
// Deliberately does NOT include the "unrecognized ticker" check (see
// updateHoldingSymbolTickerHighlight below) - that one is checked only at
// save time, not here, even though holdingSymbol is one of the four ids
// this function runs against. Using classList.toggle (not .add) matters
// for that separation: it unconditionally SETS the class to match current
// emptiness on every call, which is also what clears a previous ticker-
// invalid flag the instant the user edits the text at all, before the
// (separate, save-time-only) validity check has even re-run.
function updateHoldingFieldHighlighting() {
  for (const id of REQUIRED_HOLDING_FIELDS) {
    $(id).classList.toggle("field-required", !$(id).value);
  }
}
// A non-empty holdingSymbol that isn't a recognized ticker and hasn't been
// override-confirmed yet is ALSO red, on top of the plain-empty check above -
// but only evaluated at save time (called from saveHoldingBtn), never wired
// to holdingSymbol's own input event. Flagging every partial, still-being-
// typed ticker as "wrong" while the user is mid-typing "AAPL" would be
// actively annoying - caught by testing the live-typing experience, not
// assumed safe just because the empty-check version of this pattern was
// already proven to work well for Quick Add.
function updateHoldingSymbolTickerHighlight() {
  const symbol = $("holdingSymbol").value.trim().toUpperCase();
  const parentType = assets.find((a) => a.id === $("holdingAccount").value)?.type;
  if (symbol && symbol !== holdingSymbolOverrideConfirmedFor && !isKnownTicker(symbol, parentType)) {
    $("holdingSymbol").classList.add("field-required");
  }
}
for (const id of REQUIRED_HOLDING_FIELDS) {
  $(id).addEventListener("input", updateHoldingFieldHighlighting);
}
// A changed symbol invalidates any prior override confirmation for the OLD
// text - typing over a confirmed "BRK.A" into something else must be
// re-checked, not silently inherit the earlier confirmation.
$("holdingSymbol").addEventListener("input", () => { holdingSymbolOverrideConfirmedFor = null; });

// Checks both already-loaded findings arrays - a user's own tracked
// symbols (assetPriceFindings) AND the fixed movers watchlist
// (marketIndexFindings), since a brand-new ticker being entered for the
// first time won't be in the former yet but might already be priced via
// the latter. No new network call - both are already in module state.
function findLivePrice(symbol) {
  const upper = symbol.trim().toUpperCase();
  const rows = [...pricedAssetFindings(), ...pricedMarketFindings()]
    .filter((f) => (f.symbol || "").trim().toUpperCase() === upper);
  if (!rows.length) return null;
  const latest = rows.sort((a, b) => new Date(b.found_at) - new Date(a.found_at))[0];
  return latest.price != null ? Number(latest.price) : null;
}

// Genuinely real-time, on-demand lookup for the Holdings form's "Buying now"
// mode - unlike findLivePrice() above, which only checks the already-loaded,
// weekly-refreshed price-agent.js findings. Proxied through this app's own
// Worker route (worker.js's /api/price) so the Finnhub key never reaches the
// browser and Finnhub's own lack of CORS support (confirmed live) is never
// hit directly. Best-effort: returns null on any failure (not signed in,
// network error, unknown symbol) so the caller can degrade gracefully
// rather than throwing.
async function fetchLivePriceOnDemand(symbol) {
  const { data: { session } } = await sb.auth.getSession();
  if (!session) return null;
  try {
    const res = await fetch(`/api/price?symbol=${encodeURIComponent(symbol)}`, {
      headers: { Authorization: `Bearer ${session.access_token}` },
    });
    if (!res.ok) return null;
    const data = await res.json();
    return data.price ?? null;
  } catch {
    return null;
  }
}

// Live "estimated total" line, same shape a real trade ticket shows as you
// type quantity/price - purely a display confirmation, not itself saved.
function updateHoldingTotalCost() {
  const quantity = parseFloat($("holdingQuantity").value);
  const pricePerShare = parseFloat($("holdingCostBasis").value);
  const el = $("holdingTotalCost");
  if (Number.isFinite(quantity) && quantity > 0 && Number.isFinite(pricePerShare) && pricePerShare >= 0) {
    el.textContent = `Total: ${fmt(quantity * pricePerShare)}`;
  } else {
    el.textContent = "";
  }
}
$("holdingQuantity").addEventListener("input", updateHoldingTotalCost);
$("holdingCostBasis").addEventListener("input", updateHoldingTotalCost);

// "Already own this" (the default): only for a NEW holding (editing one
// means the user already has a real price basis set - never silently
// overwrite that just because they touched the ticker field) and only if
// price-per-share is still empty (never clobber something the user already
// typed). Fires on blur, not every keystroke, so it doesn't fight with
// someone still mid-typing a ticker. "Buying now" routes to a genuinely
// live, on-demand lookup instead - see refreshHoldingLivePrice below.
$("holdingSymbol").addEventListener("blur", () => {
  const symbol = $("holdingSymbol").value.trim();
  if (!symbol) return;
  if (holdingEntryMode === "buying") {
    refreshHoldingLivePrice(symbol);
    return;
  }
  if (editingHolding || $("holdingCostBasis").value !== "") return;
  const price = findLivePrice(symbol);
  if (price == null) return;
  $("holdingCostBasis").value = price;
  updateHoldingTotalCost();
  updateHoldingFieldHighlighting();
  toast(`Filled with today's live price (${fmt(price)}), edit if you paid differently`);
});

// State for the "Buying now" mode's shares<->dollar-amount conversion -
// holdingLivePrice is the last on-demand quote fetched for the current
// ticker (null until one arrives, or if none was found). holdingLiveFetchToken
// guards against a stale response landing after a newer request was already
// sent (the user changed the ticker again while the first lookup was still
// in flight) - only the response matching the current token is applied.
let holdingEntryMode = "own";
let holdingBuyBasis = "shares";
let holdingLivePrice = null;
let holdingLiveFetchToken = 0;

async function refreshHoldingLivePrice(symbol) {
  const token = ++holdingLiveFetchToken;
  holdingLivePrice = null;
  $("holdingCostBasis").value = "";
  $("holdingLivePriceStatus").textContent = "Checking live price...";
  const price = await fetchLivePriceOnDemand(symbol);
  if (token !== holdingLiveFetchToken) return;
  if (price == null) {
    // No live price - degrade to the same manual price-per-share entry
    // "Already own this" mode already uses, rather than dead-ending the form.
    $("holdingLivePriceStatus").textContent = "No live price available for this ticker right now, enter the price you're paying manually.";
    $("holdingCostBasis").readOnly = false;
    setHoldingBuyBasis("shares");
  } else {
    holdingLivePrice = price;
    $("holdingLivePriceStatus").textContent = `Live price: ${fmt(price)} per share`;
    $("holdingCostBasis").value = price;
    $("holdingCostBasis").readOnly = true;
  }
  recomputeHoldingBuyFields();
}

// Only the "By dollar amount" sub-mode derives a field (shares, from the
// typed dollar amount / the live price) - "By shares" is directly typed and
// already flows through the existing updateHoldingTotalCost() unchanged.
function recomputeHoldingBuyFields() {
  if (holdingEntryMode === "buying" && holdingBuyBasis === "dollars" && holdingLivePrice != null) {
    const dollars = parseFloat($("holdingDollarAmount").value);
    $("holdingQuantity").value = Number.isFinite(dollars) && dollars > 0
      ? Math.round((dollars / holdingLivePrice) * 1e6) / 1e6
      : "";
  }
  updateHoldingTotalCost();
  updateHoldingFieldHighlighting();
}

function setHoldingBuyBasis(basis) {
  holdingBuyBasis = basis;
  document.querySelectorAll("#holdingBuyModePills [data-holding-buy-basis]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.holdingBuyBasis === basis);
  });
  const dollarMode = basis === "dollars";
  $("holdingDollarAmountRow").classList.toggle("hidden", !dollarMode);
  $("holdingQuantity").readOnly = holdingEntryMode === "buying" && dollarMode;
  if (!dollarMode) $("holdingDollarAmount").value = "";
  recomputeHoldingBuyFields();
}

function setHoldingEntryMode(mode) {
  holdingEntryMode = mode;
  holdingLivePrice = null;
  document.querySelectorAll("#holdingModePills [data-holding-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.holdingMode === mode);
  });
  $("holdingBuyModePills").classList.toggle("hidden", mode !== "buying");
  $("holdingDollarAmountRow").classList.add("hidden");
  $("holdingDollarAmount").value = "";
  $("holdingLivePriceStatus").textContent = "";
  $("holdingCostBasisLabel").textContent = mode === "buying" ? "Price per share (live)" : "Price per share";
  $("holdingQuantity").readOnly = false;
  $("holdingCostBasis").readOnly = false;
  if (mode === "buying") {
    holdingBuyBasis = "shares";
    document.querySelectorAll("#holdingBuyModePills [data-holding-buy-basis]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.holdingBuyBasis === "shares");
    });
    const symbol = $("holdingSymbol").value.trim();
    if (symbol) refreshHoldingLivePrice(symbol);
  }
  updateHoldingFieldHighlighting();
  updateHoldingTotalCost();
  updateHoldingThisYearRow();
}
document.querySelectorAll("#holdingModePills [data-holding-mode]").forEach((btn) => {
  btn.addEventListener("click", () => setHoldingEntryMode(btn.dataset.holdingMode));
});
document.querySelectorAll("#holdingBuyModePills [data-holding-buy-basis]").forEach((btn) => {
  btn.addEventListener("click", () => setHoldingBuyBasis(btn.dataset.holdingBuyBasis));
});
$("holdingDollarAmount").addEventListener("input", recomputeHoldingBuyFields);

function openHoldingForm(holding) {
  editingHolding = holding || null;
  holdingSymbolOverrideConfirmedFor = null;
  const parents = holdingParentAssets();
  const keeper = holding?.bank_ref ? bankKeeperOf(holding.parent_asset_id) : null;
  $("holdingForm").classList.toggle("kept", !!keeper);
  $("holdingKeptNote").textContent = keeper ? `${holding.name} is kept up to date by ${keeper.institution || "your connected account"}. The group is the one thing you choose here.` : "";
  if (!keeper && !parents.length) {
    const kept = allInvestmentAssets().find((a) => !a.parent_asset_id && bankKeeperOf(a.id));
    if (kept) return toast(`${kept.name} is kept up to date for you, so there is nothing to type in.`);
    return toast("Add an investment account first, from Accounts or Things you have on the Log page. A pension cannot hold individual tickers.");
  }
  const opts = parents
    .map((a) => `<option value="${a.id}">${esc(a.name)} (${assetTypeLabel(a.type)})</option>`).join("");
  // New holding: starts on the blank "Choose an account" option, same
  // "required means actually reachable as empty" fix already applied to
  // Quick Add's Category - defaulting to parents[0] silently would make
  // the required-field check below structurally unreachable, the exact
  // bug that was already found and fixed once. Editing an existing holding
  // still explicitly selects its real current parent, same as eCategory
  // does for an existing expense's real category.
  $("holdingAccount").innerHTML = holding
    ? opts
    : `<option value="">Choose an account</option>${opts}`;
  $("holdingAccount").value = holding?.parent_asset_id ?? "";
  $("holdingSymbol").value = holding?.price_symbol ?? "";
  $("holdingQuantity").value = holding?.quantity ?? "";
  // assets.purchase_price stores the TOTAL paid, but this field shows a
  // PER-SHARE price (matches a real trade ticket) - convert back for
  // display. Guarded against a zero/missing quantity even though it's
  // already required and should never be 0 on a saved holding.
  $("holdingCostBasis").value = holding && holding.quantity
    ? Math.round((holding.purchase_price / holding.quantity) * 100) / 100
    : "";
  // Always blank, add or edit - this represents a one-shot action taken
  // at save time, not a stored fact about the holding, so there's nothing
  // on the holding row to pre-fill it from.
  $("holdingFundingAccount").value = "";
  $("holdingBucket").value = holding?.investment_bucket ?? "";
  // Always resets to "Already own this" on open (add or edit) - the more
  // common case (entering an existing portfolio) and today's already-shipped
  // default behavior, unaffected by whatever mode was active last time.
  $("holdingThisYear").checked = false;
  setHoldingEntryMode("own");
  updateHoldingFieldHighlighting();
  updateHoldingTotalCost();
  $("holdingForm").classList.remove("hidden");
  $("holdingForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function closeHoldingForm() {
  $("holdingForm").classList.add("hidden");
  editingHolding = null;
  holdingSymbolOverrideConfirmedFor = null;
}
$("addHoldingBtn").onclick = () => {
  if ($("holdingForm").classList.contains("hidden")) openHoldingForm(null);
  else closeHoldingForm();
};
$("cancelHoldingBtn").onclick = closeHoldingForm;

$("saveHoldingBtn").onclick = async () => {
  if ($("holdingForm").classList.contains("kept") && editingHolding) {
    const { error } = await sb.from("assets").update({ investment_bucket: $("holdingBucket").value || null }).eq("id", editingHolding.id);
    if (error) { flagField("holdingBucket"); return toast(dbMessage(error), "error"); }
    closeHoldingForm();
    await loadAssets();
    renderInvestments();
    return toast("Group saved");
  }
  // Guaranteed-fresh red borders right as Save is attempted - both halves,
  // since updateHoldingSymbolTickerHighlight is otherwise never wired to
  // fire on its own (deliberately not live, see its own comment).
  updateHoldingFieldHighlighting();
  updateHoldingSymbolTickerHighlight();
  const parentId = $("holdingAccount").value;
  if (!parentId) { flagField("holdingAccount"); return toast("Choose the account this sits in"); }
  const symbol = $("holdingSymbol").value.trim().toUpperCase();
  if (!symbol) { flagField("holdingSymbol"); return toast("Enter a ticker or symbol"); }
  // Shares and price per share are required, not optional - a holding
  // without them was previously just a name with no actual position
  // behind it.
  if ($("holdingQuantity").value === "") { flagField("holdingQuantity"); return toast("Enter the number of shares"); }
  const quantity = parseFloat($("holdingQuantity").value);
  if (!Number.isFinite(quantity) || quantity <= 0) { flagField("holdingQuantity"); return toast("Shares must be a positive number"); }
  if ($("holdingCostBasis").value === "") { flagField("holdingCostBasis"); return toast("Enter what you paid per share"); }
  const pricePerShare = parseFloat($("holdingCostBasis").value);
  if (!Number.isFinite(pricePerShare) || pricePerShare < 0) { flagField("holdingCostBasis"); return toast("Price per share can't be negative"); }

  // The form takes a PER-SHARE price (matches a real trade ticket), but
  // assets.purchase_price stores the TOTAL - every reader of that column
  // (investments.js's investmentHoldings(), gain/loss math) already
  // expects a total, so convert here rather than changing that contract.
  const totalCostBasis = Math.round(pricePerShare * quantity * 100) / 100;
  // Only a POSITIVE delta is money actually being spent right now - a new
  // holding starts from 0, editing one compares against its existing
  // total. Editing quantity/price DOWN (a correction, not a sale - this
  // app has no "sell" workflow) yields a delta <= 0, which deliberately
  // skips funding entirely below - there's no reliable way to tell a
  // correction apart from a real partial sale, so guessing would be worse
  // than doing nothing.
  // Captured before any await below: closeHoldingForm() clears editingHolding,
  // and the confirmations in between yield to the event loop.
  const wasEditingHolding = !!editingHolding;
  // The row being edited, held for the save below: the same reason as above,
  // an edit must not turn into an insert because the form closed while a
  // confirmation was open.
  const holdingBeingEdited = editingHolding;
  // Moving a holding between accounts changes BOTH totals, so the old parent
  // is resynced too, not just the new one.
  const previousParentId = editingHolding?.parent_asset_id ?? null;
  const previousCostBasis = editingHolding ? Number(editingHolding.purchase_price) : 0;
  const costBasisDelta = Math.round((totalCostBasis - previousCostBasis) * 100) / 100;
  // How much money ENTERED this account this year, which is not the same
  // question as how much is being SPENT. Re-filing a holding into a different account moves
  // its whole cost basis in while spending nothing, and the delta is zero when
  // shares and price are untouched - so a $50,000 brokerage holding switched
  // to an IRA used to count as no contribution at all and skip the limit
  // entirely. The old account's history is deliberately left alone: the money
  // did go in there when it went in, and rewriting a past year's total to
  // follow a correction would be worse than leaving it.
  // Compared by LIMIT GROUP, not by account id. A Traditional and a Roth IRA
  // are different accounts sharing ONE limit, so moving a holding between them
  // moves no money into the group and must not count again - comparing ids
  // would have recorded the whole basis a second time and eaten someone's
  // remaining allowance for the year. Moving from a 401(k) to an IRA, or in
  // from an untracked brokerage, does cross groups and does count.
  const groupIdOf = (assetId) => contributionGroupFor(assets.find((a) => a.id === assetId)?.type)?.groupId ?? null;
  const changedGroup = wasEditingHolding && previousParentId && previousParentId !== parentId
    && groupIdOf(previousParentId) !== groupIdOf(parentId);
  const fundingAccountId = $("holdingFundingAccount").value || null;
  const contributionAmount = moneyPutInNow({
    buying: holdingEntryMode === "buying", funded: !!fundingAccountId,
    ticked: !$("holdingThisYearRow").classList.contains("hidden") && $("holdingThisYear").checked,
    changedGroup, totalCostBasis, costBasisDelta,
  });
  // Checked up front, before the async ticker-confirm dialog below - fail
  // fast on insufficient funds rather than making someone confirm an
  // unusual ticker only to then find out they can't afford it.
  if (fundingAccountId && costBasisDelta > 0) {
    const fundingErr = assetDeltaError([{ accountId: fundingAccountId, amount: costBasisDelta, sign: -1 }]);
    if (fundingErr) { flagField("holdingFundingAccount"); return toast(fundingErr); }
  }
  // Buying inside a retirement account IS putting money into it, so the same
  // yearly IRS limit applies. Checked on the amount ENTERING the account
  // (contributionAmount above), not the cost-basis delta: editing a holding
  // down is still never refused, raising one only has to fit what is left,
  // and re-filing one in from outside the group has to fit its whole basis.
  const limitErr = contributionRefusalReason(parentId, contributionAmount);
  if (limitErr) { flagField("holdingAccount", limitErr); return toast(limitErr, "error"); }
  if (!(await confirmUnknownLimit(parentId, contributionAmount))) return;

  const parent = assets.find((a) => a.id === parentId);
  // isKnownTicker() checks a hand-curated, necessarily incomplete list
  // (tickers.js) - a no-match is a confirmation, not a hard stop, same
  // "comprehensive but not exhaustive" override bank-name entry already
  // established (saveAcctBtn). Skipped entirely once already confirmed for
  // this exact symbol text this time around.
  if (symbol !== holdingSymbolOverrideConfirmedFor && !isKnownTicker(symbol, parent?.type)) {
    const kind = parent?.type === "crypto" ? "crypto symbol" : "ticker";
    const ok = await confirmModal(
      `"${symbol}" isn't in our list of recognized ${kind}s. If this is real and we're just missing it, you can add it as typed.`,
      { title: `${kind === "crypto symbol" ? "Symbol" : "Ticker"} not recognized`, confirmLabel: "Add anyway" }
    );
    if (!ok) { updateHoldingSymbolTickerHighlight(); return; }
    holdingSymbolOverrideConfirmedFor = symbol;
  }

  // An account with no holdings keeps its own typed-in balance; once it has
  // one, its value IS the sum of its holdings (syncParentAssetValue). So the
  // first holding REPLACES that balance, which is silent money disappearing
  // unless it is said out loud - and this change makes people meet it, because
  // buying is now the way money goes into a retirement account. Only asked
  // when the balance would actually drop.
  if (!wasEditingHolding && parent && Number(parent.value) > totalCostBasis
      && !assets.some((a) => a.parent_asset_id === parentId)) {
    const ok = await confirmModal(
      `${parent.name} is recorded as worth ${fmt(parent.value)} with nothing listed inside it. Once you list something, the account is worth what is inside it, so it would show ${fmt(totalCostBasis)}. Add the rest of what it holds to bring it back up.`,
      { title: "This replaces the account balance", confirmLabel: "Add it" }
    );
    if (!ok) return;
  }

  const row = {
    // A holding inherits its parent's type so INVESTMENT_ASSET_TYPES keeps
    // matching it and the Investments tab picks it up with no special case.
    name: symbol,
    type: parent?.type ?? "investment",
    parent_asset_id: parentId,
    price_symbol: symbol,
    quantity,
    purchase_price: totalCostBasis,
    // No separate "current value" input anymore (removed - a real
    // purchase doesn't have one either, and it only ever mattered as a
    // fallback until a live price arrived). Starting value is just what
    // was paid - not a false "worth $0" claim, and syncParentAssetValue/
    // price-agent takes over the moment a live price actually exists.
    value: totalCostBasis,
    investment_bucket: $("holdingBucket").value.trim() || null,
  };
  const wasEditing = wasEditingHolding;
  // What makes the yearly figure DERIVED rather than self-reported. Written
  // against the PARENT account, which is what contributionLimitUsage() maps to
  // a limit group, and only for an account that actually has a limit - a
  // brokerage purchase is not a contribution to anything. "Buying now" counts
  // whether or not a funding account was picked: within this app an investment
  // account holds no uninvested cash (its value IS the sum of its holdings),
  // so a purchase inside one is new money arriving. "Already own this" counts
  // only when the form was told so, see moneyPutInNow().
  //
  // The contribution, the holding and the money that paid for it are ONE
  // transaction. They used to be up to four requests with a hand-written undo
  // for the second failing, and nothing at all for the third: a failed funding
  // write left the holding bought and no money gone. Which way a partial
  // failure erred was the whole question then (a lost contribution reads LOW
  // and lets an over-limit purchase through); there is no partial failure now.
  //
  // The funding step is re-checked against the real balance, and only a
  // POSITIVE cost-basis delta is ever charged, so an edit that lowers the
  // quantity or price (a correction, not a sale) never moves money.
  const fundingAsset = fundingAccountId && costBasisDelta > 0 ? assetOfAccount(fundingAccountId) : null;
  const { message } = await moneyTx([
    contributionAmount > 0 && contributionGroupFor(parent?.type)
      ? activityStep("contribution", `Put ${fmt(contributionAmount)} into ${parent.name} by buying ${symbol}`,
          contributionAmount, undefined, accounts.find((a) => a.linked_asset_id === parentId)?.id ?? null,
          null, null, parentId, "holding_purchase")
      : null,
    // EXPECTS the shares and cost this form opened with. The amount charged
    // to the paying account and the contribution recorded are both worked out
    // from them, so if another device bought, sold or edited this holding in
    // the meantime, this edit is refused rather than charging the wrong
    // amount and writing over that change.
    holdingBeingEdited
      ? { op: "update", table: "assets", id: holdingBeingEdited.id, set: row,
          expect: { quantity: holdingBeingEdited.quantity, purchase_price: holdingBeingEdited.purchase_price } }
      : { op: "insert", table: "assets", row },
    fundingAsset ? assetMove(fundingAsset, -costBasisDelta, { floor: spendFloor(fundingAsset) }) : null,
    fundingAsset ? activityStep("asset_adjust", `Bought ${quantity} ${symbol}, funded from ${acctName(fundingAccountId)}`,
      -costBasisDelta, undefined, fundingAccountId) : null,
  ]);
  if (message) { flagField(fundingAsset ? "holdingFundingAccount" : "holdingSymbol"); return toast(message, "error"); }
  closeHoldingForm();
  await loadAssets();
  await syncParentAssetValue(parentId);
  if (previousParentId && previousParentId !== parentId) await syncParentAssetValue(previousParentId);
  await loadAssets();
  renderInvestments();
  renderNetWorth();
  // This handler can write TWO history rows - the funding deduction and the
  // contribution - and neither appeared until something else happened to
  // redraw the Log page, because switching to it only reloads subscriptions.
  // That matters most for the contribution: undoing it in Recent History is
  // the documented escape for a rollover, and an escape you cannot see is not
  // one. saveContributionBtn has always done this; this path had not.
  renderRecentTransactions();
  toast(wasEditing ? "Holding updated" : "Holding added");
};

// How much of a holding being saved is money that went into its account THIS
// YEAR, the figure the yearly limit is about.
//
// "Already own this" is how someone writes down a position they have had for
// years. Every save used to count, so a Roth IRA worth $20,000 could not be
// entered at all ("only $7,500 can still go in") and a smaller one used up
// the year's allowance. It counts now only when an account is paying for it,
// or when the box asking whether the money went in this year is ticked.
//
// A holding moved in from outside its limit group brings its whole cost, not
// just what the edit added, so that is the total rather than the difference.
function moneyPutInNow({ buying, funded, ticked, changedGroup, totalCostBasis, costBasisDelta }) {
  if (ticked || buying) return changedGroup ? totalCostBasis : costBasisDelta;
  return funded ? costBasisDelta : 0;
}

// The box is only a question worth asking where a yearly limit exists and
// nothing else on the form has already answered it.
function updateHoldingThisYearRow() {
  const type = assets.find((a) => a.id === $("holdingAccount").value)?.type;
  const ask = !!contributionGroupFor(type) && holdingEntryMode === "own" && !$("holdingFundingAccount").value;
  $("holdingThisYearRow").classList.toggle("hidden", !ask);
}
for (const id of ["holdingAccount", "holdingFundingAccount"]) $(id).addEventListener("change", updateHoldingThisYearRow);

// Which limit group an account type falls in, or null for a type with no IRS
// annual limit (a brokerage, crypto). One lookup so the card, the refusal and
// the "is this account limit-bearing" question cannot disagree about it.
function contributionGroupFor(type) {
  for (const [groupId, group] of Object.entries(CONTRIBUTION_LIMIT_GROUPS)) {
    if (group.types.includes(type)) return { groupId, ...group };
  }
  return null;
}

// Refuses a purchase that would take a limit-bearing account past its yearly
// IRS limit. The credit-side mirror of this is chargeRefusalReason(): a real
// custodian rejects an over-limit contribution, so the app should too.
//
// Deliberately goes through contributionLimitUsage() - the SAME function the
// Contribution limits card renders from - rather than re-deriving the year's
// total here. Two definitions of "how much has gone in this year" would drift
// the first time either was tuned, and the refusal has to state the figure the
// bar is showing or the message reads as a mistake.
function contributionRefusalReason(parentAssetId, amount) {
  if (!(amount > 0)) return null;
  const parent = assets.find((a) => a.id === parentAssetId);
  const group = parent && contributionGroupFor(parent.type);
  if (!group) return null;
  const usage = contributionLimitUsage(
    allInvestmentAssets(),
    accountActivity.filter((a) => a.kind === "contribution"),
    { [group.groupId]: group }
  )[0];
  // FAILS CLOSED. contributionLimitUsage returns nothing for a group with no
  // qualifying asset in the list it is given, and that list excludes archived
  // accounts while this function resolves the parent from the unfiltered one.
  // So an account archived in another tab or on another device - the stale
  // picker this app is full of warnings about - used to come back with no
  // usage row and be READ AS NO LIMIT. A limit check that cannot see the
  // numbers must refuse, not wave it through.
  if (!usage) return `This account is no longer available, so its limit for the year cannot be checked. Reopen the page and try again.`;
  const left = Math.round((usage.limit - usage.contributed) * 100) / 100;
  if (amount <= left) return null;
  // Last year's figure is not something to turn a purchase down over: limits
  // rise most years. confirmUnknownLimit() asks instead.
  if (!usage.limitKnown) return null;
  const year = new Date().getFullYear();
  return left <= 0
    ? `You have already put in the ${fmt(usage.limit)} allowed for ${group.label} in ${year}. You cannot add more this year.`
    : `Only ${fmt(left)} can still go into ${group.label} in ${year}, you have put in ${fmt(usage.contributed)} of ${fmt(usage.limit)}. This costs ${fmt(amount)}.`;
}

// For a year whose limit is not in the app yet. Resolves false only when the
// person says no; with the limit known, or room left, there is nothing to ask.
async function confirmUnknownLimit(parentAssetId, amount) {
  const group = contributionGroupFor(assets.find((a) => a.id === parentAssetId)?.type);
  if (!group || !(amount > 0)) return true;
  const usage = contributionLimitUsage(allInvestmentAssets(),
    accountActivity.filter((a) => a.kind === "contribution"), { [group.groupId]: group })[0];
  if (!usage || usage.limitKnown || amount <= usage.limit - usage.contributed) return true;
  return confirmModal(
    `This would bring what you put into ${usage.label} this year to ${fmt(usage.contributed + amount)}. The ${usage.limitYear} limit was ${fmt(usage.limit)}, and the one for this year is not in the app yet. Check it before you carry on.`,
    { title: "Check this year's limit", confirmLabel: "Add it", danger: false }
  );
}

// ---- CONTRIBUTIONS (Investments tab) -------------------------------------
// One shared panel, retargeted per account - same pattern assetAdjustForm
// already uses for Checking/Cash (openAssetAdjust). Writing 'contribution'
// as a history row (rather than a plain assets.update) is the whole
// point - it's what lets contributionLimitUsage() later tell "new money in"
// apart from a market gain or a manual correction.
let contributingAssetId = null;
function closeContributionForm() {
  $("contributionForm").classList.add("hidden");
  contributingAssetId = null;
}
function openContributionForm(assetId) {
  const asset = assets.find((a) => a.id === assetId);
  if (!asset) return;
  // Tapping the same account's link again while its panel is already open
  // closes it - same toggle-shut convenience openAssetAdjust already has.
  if (contributingAssetId === assetId && !$("contributionForm").classList.contains("hidden")) {
    closeContributionForm();
    return;
  }
  contributingAssetId = assetId;
  $("contributionLabel").textContent = `Log a contribution to ${asset.name}`;
  $("contributionAmount").value = "";
  $("contributionDate").value = localDateISO();
  capBackwardLookingDates();
  $("contributionAmount").classList.remove("field-required");
  $("contributionForm").classList.remove("hidden");
  $("contributionForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
$("cancelContributionBtn").onclick = closeContributionForm;
$("contributionAmount").addEventListener("input", () => {
  $("contributionAmount").classList.toggle("field-required", !$("contributionAmount").value);
});
$("saveContributionBtn").onclick = async () => {
  const asset = assets.find((a) => a.id === contributingAssetId);
  if (!asset) return closeContributionForm();
  if (!$("contributionAmount").value) { flagField("contributionAmount"); return toast("Enter an amount"); }
  const contribFutureErr = futureDateError($("contributionDate").value, "The contribution date");
  if (contribFutureErr) { flagField("contributionDate", contribFutureErr); return toast(contribFutureErr, "error"); }
  const amount = parseFloat($("contributionAmount").value);
  if (!Number.isFinite(amount) || amount <= 0) { flagField("contributionAmount"); return toast("Enter a positive amount"); }
  // A no-op for the accounts this form is still offered on (nothing measures a
  // brokerage contribution), and a real refusal if any path ever reaches a
  // limit-bearing account - the button for those is gone, not the handler.
  const contribLimitErr = contributionRefusalReason(asset.id, amount);
  if (contribLimitErr) { flagField("contributionAmount", contribLimitErr); return toast(contribLimitErr, "error"); }
  if (!(await confirmUnknownLimit(asset.id, amount))) return;
  const occurred_at = $("contributionDate").value || localDateISO();
  // account_id: the linked account if this asset has one (most investment
  // assets are standalone and won't), purely so Recent History's account
  // filter can also surface a contribution the same way it already does
  // for asset_adjust - asset_id (not account_id) is what
  // contributionLimitUsage() actually reads.
  const linkedAccountId = accounts.find((a) => a.linked_asset_id === asset.id)?.id ?? null;
  const { message } = await moneyTx([
    assetMove(asset, amount),
    activityStep("contribution", `Contributed ${fmt(amount)} to ${asset.name}`,
      amount, occurred_at, linkedAccountId, null, null, asset.id),
  ]);
  if (message) { flagField("contributionAmount"); return toast(message, "error"); }
  await syncParentAssetValue(asset.parent_asset_id); // no-op unless asset is itself a holding
  closeContributionForm();
  await loadAssets();
  renderInvestments();
  renderRecentTransactions();
  renderNetWorth();
  toast("Contribution logged");
};

$("investTargetSetBtn").onclick = () => {
  investTargetOpenedFor = loadedForUser;
  $("investTargetSetBtn").classList.add("hidden");
  $("investTargetBody").classList.remove("hidden");
  $("investTargetBucket").focus();
};

$("saveInvestTargetBtn").onclick = async () => {
  // investTargetBucket is a fixed select with no blank option (see
  // populateInvestBucketSelects) - always a real bucket, nothing to
  // validate as "missing" the way a free-text field would need.
  const bucket = $("investTargetBucket").value;
  const target_percent = parseFloat($("investTargetPercent").value);
  if (!Number.isFinite(target_percent) || target_percent < 0 || target_percent > 100) { flagField("investTargetPercent"); return toast("Enter a valid target percent (0-100)"); }
  const { error } = await sb.from("investment_targets")
    .upsert({ bucket, target_percent }, { onConflict: "user_id,bucket" });
  if (error) { flagField("investTargetPercent"); return toast(dbMessage(error)); }
  $("investTargetPercent").value = "";
  await loadInvestmentTargets();
  renderInvestments();
  toast("Target set");
};

// Saved immediately on change, not behind a Save button - it's a single
// reference-only field (see index.html's Investments-view comment), not
// part of the bigger Profile form. Partial upsert (only id + risk_label in
// the payload) leaves every other profiles column untouched, same as
// budgets'/investment_targets' own partial upserts above.
$("investRiskLabel").onchange = async () => {
  const risk_label = $("investRiskLabel").value || null;
  const { error } = await sb.from("profiles").upsert({ id: userId, risk_label }, { onConflict: "id" });
  if (error) { flagField("investRiskLabel"); return toast(dbMessage(error)); }
  profile = { ...(profile || {}), risk_label };
  toast("Risk label saved");
};

// Whichever side of accounts.linked_asset_id/linked_liability_id is set is
// where the live balance actually lives (see the project notes' data model) - an
// account row itself never stores a dollar value.
function accountCurrentBalance(account) {
  if (account.linked_asset_id) return Number(assets.find((a) => a.id === account.linked_asset_id)?.value ?? 0);
  if (account.linked_liability_id) return Number(debts.find((d) => d.id === account.linked_liability_id)?.balance ?? 0);
  return 0;
}

function populateHistoryAccountSelect() {
  const sel = $("historyAccountSelect");
  const prev = sel.value;
  // Archiving acts like deleting for every LISTING, and a picker is a
  // listing. This one was missing the filter every other picker has, so an
  // account that is supposed to act deleted still offered its own chart.
  const visible = accounts.filter((a) => !a.archived_at);
  sel.innerHTML = visible.map((a) => `<option value="${a.id}">${esc(acctLabel(a))}</option>`).join("");
  sel.value = visible.some((a) => a.id === prev) ? prev : (visible[0]?.id ?? "");
}
$("historyAccountSelect").onchange = renderAccountHistory;

// Not scoped to monthSel - see the comment on this card in index.html.
// Dates are built from y/m/d parts rather than `new Date(dateString)`,
// same defensive pattern daysUntil/advanceRenewal already use, since a
// bare "YYYY-MM-DD" is parsed as UTC midnight and can render as the wrong
// calendar day depending on the browser's local timezone.
function renderAccountHistory() {
  const account = accounts.find((a) => a.id === $("historyAccountSelect").value);
  const note = $("historyNote");
  // Same reasoning as renderCashFlowForecast below: a blank chart with no
  // words looks identical to a broken one. Returning early here left the
  // PREVIOUS account's line on screen under the new account's name.
  if (!account) {
    renderLineChart($("historyChart"), [], [], { x: "Date", y: "Balance" });
    note.textContent = "Add an account on the Log page and its balance history will show here.";
    return;
  }
  const points = buildBalanceHistory(account, accountCurrentBalance(account), allExpenses, accountActivity);
  const labels = points.map((p) => shortDay(p.date));
  renderLineChart($("historyChart"), labels, points.map((p) => p.balance),
    { x: dateAxisTitle(points.map((p) => p.date)), y: account.linked_liability_id ? "Amount owed" : "Balance" });
  // One point means the balance has never moved, which a line chart draws as
  // an empty box. Say so rather than leaving the reader to guess.
  note.textContent = points.length < 2
    ? "Nothing has moved through this account yet, so there is no history to draw."
    : "";
}

// Same account-picker shape as populateHistoryAccountSelect above, kept
// as its own separate select (not shared) since a user may reasonably
// want to look at a different account's history vs. its forecast at once.
function populateForecastAccountSelect() {
  const sel = $("forecastAccountSelect");
  const prev = sel.value;
  // Archiving acts like deleting for every LISTING, and a picker is a
  // listing. This one was missing the filter every other picker has, so an
  // archived account still offered a chart - and for the forecast that is
  // worse than cosmetic: autoLogDueSubscriptions() skips an archived
  // account, so its bills sit permanently overdue and would project charges
  // that are never going to be logged.
  const visible = accounts.filter((a) => !a.archived_at);
  sel.innerHTML = visible.map((a) => `<option value="${a.id}">${esc(acctLabel(a))}</option>`).join("");
  sel.value = visible.some((a) => a.id === prev) ? prev : (visible[0]?.id ?? "");
}
$("forecastAccountSelect").onchange = renderCashFlowForecast;

function renderCashFlowForecast() {
  const account = accounts.find((a) => a.id === $("forecastAccountSelect").value);
  const note = $("forecastNote");
  // A blank chart with no words looks identical to a broken one, which is the
  // same reason renderLoadError exists for the list loaders.
  if (!account) {
    renderLineChart($("forecastChart"), [], [], { x: "Date", y: "Balance" });
    note.textContent = "Add an account on the Log page and this will project its balance forward.";
    return;
  }
  const points = forecastCashFlow(account, accountCurrentBalance(account), billsForecast(), incomeSources, 30);
  const labels = points.map((p) => shortDay(p.date));
  renderLineChart($("forecastChart"), labels, points.map((p) => p.balance),
    { x: dateAxisTitle(points.map((p) => p.date)), y: account.linked_liability_id ? "Amount owed" : "Balance" });

  // A rising line means opposite things for the two kinds of account, so the
  // chart has to say which one it is drawing rather than leaving the reader
  // to infer it from the account name.
  const owed = !!account.linked_liability_id;
  const what = owed ? "how much you would owe" : "your balance";
  note.textContent = points.length > 1
    ? `Showing ${what} over the next 30 days, using only bills and pay you have already told the app about. It does not try to guess your everyday spending.`
    : `Nothing is scheduled on this account in the next 30 days, so this is just ${owed ? "what you owe" : "your balance"} today. Add a bill or an income source on the Log page to see it move.`;
}

// Latest monthly report, generated server-side by tools/monthly-report.js.
// RLS-scoped: only the signed-in user's own rows are ever returned.
let monthlyReport; // the one on the card: null when there is none yet, undefined until a load has worked
async function loadInsights() {
  const { data, error } = await sb.from("spending_insights").select("*").order("period", { ascending: false }).limit(1);
  if (error) {
    // A report already on the card stays. With none, "No monthly reports yet"
    // would be stating something this could not find out.
    if (monthlyReport === undefined) renderLoadError("insightsBody", error, loadInsights);
    return;
  }
  const row = (data || [])[0];
  monthlyReport = row || null;
  renderTabDots();

  // plainDashes at RENDER as well as at generation: a row written before the
  // no-em-dash rule covered model output still displays clean, with no data
  // migration over someone's stored reports.
  $("insightsBody").textContent = row ? plainDashes(row.report) : "No monthly reports yet. Each one is written on the evening of the last day of the month.";
  $("insightsBody").classList.toggle("muted", !row);
  // The sentences are counted, and only the suggestion after them is written by
  // the model. Reports from before 101 were all its own work.
  const counted = String(row?.generated_by || "").startsWith("counted");
  const byline = counted ? "Counted from your records" : "AI-written from the figures above";
  $("insightsByline").textContent = row ? byline + (row.generated_by === "counted+gemma" ? ". The suggestion at the end is AI-written" : "") : "";
  $("insightsBody").classList.toggle("text-sm", !row);
  $("insightsPeriod").textContent = row && row.period ? monthLabel(row.period) : "";

  // Counted here rather than read out of the report text. The paragraph is
  // model-written and can be wrong; these cannot, so the exact numbers are
  // always on screen next to the prose describing them.
  const figuresEl = $("insightsFigures");
  if (!row || !row.period) { figuresEl.innerHTML = ""; return; }
  // startsWith(period) is the same month-filter idiom sumBy() and the rest of
  // this file already use against a stored YYYY-MM-DD local date.
  const inMonth = allExpenses.filter((e) => (e.occurred_at || "").startsWith(row.period));
  const total = Math.round(inMonth.reduce((sum, e) => sum + Number(e.amount || 0), 0) * 100) / 100;
  // Purchases can come in, or be corrected, after it was written.
  if (row.figures && cents(row.figures.total - total)) $("insightsByline").textContent = `${byline}, before some of them changed`;
  const top = sumBy(allExpenses, "category", row.period)[0] || null;
  const tiles = [
    { label: "Spent in " + monthLabel(row.period), value: fmt(total) },
    { label: "Biggest category", value: top ? esc(top.label) : "None yet", sub: top ? fmt(top.value) : "" },
    { label: "Subscriptions", value: fmt(totalMonthly(subscriptions)), sub: "a month" },
  ];
  figuresEl.innerHTML = tiles.map((t) => `
    <div class="card">
      <div class="muted" style="font-size:12px">${t.label}</div>
      <div class="big">${t.value}</div>
      ${t.sub ? `<div class="muted" style="font-size:12px">${t.sub}</div>` : ""}
    </div>`).join("");

  renderStandouts();
}

/**
 * The two things app/wiki.js still derives, shown under the monthly report:
 * a month well clear of the median (carrying the user's own note when they
 * wrote one) and a merchant whose price actually moved. Both are counted in
 * code, so unlike the paragraph above them they cannot be wrong.
 *
 * Hidden entirely when there is nothing, rather than saying "nothing stood
 * out" - a quiet month is the normal case and does not need announcing, and
 * an empty section under every report would be noise on most of them.
 */
function renderStandouts() {
  const el = $("insightsStandouts");
  const facts = deriveWikiFacts({ expenses: allExpenses, subscriptions, profile, today: new Date() })
    .filter((f) => f.key.startsWith("month_outlier:") || f.key.startsWith("price_change:"));
  if (!facts.length) { el.innerHTML = ""; return; }
  el.innerHTML = `
    <div class="muted" style="font-size:12px;margin-bottom:4px">What stood out, counted from your records</div>
    ${facts.map((f) => `<div class="meta" style="white-space:normal;margin-bottom:4px">${esc(f.body)}</div>`).join("")}`;
}

// ---- WHAT STOOD OUT (app/wiki.js) ------------------------------------------
// The wiki no longer has a card of its own. It had six fact types and four
// of them restated something the app already showed - "typical month" was
// the Reports stat tile's own figure over the same window and denominator
// rule, and "X is regular" duplicated detectRecurringExpenses(), which does
// it better and has its own card. What survived is the two things no chart
// shows: a month well clear of the median, and a merchant whose price
// actually moved. Those belong with the monthly report, which is already
// where this app explains a month.
//
// Derived fresh on every render rather than stored, for the same reason tier
// 1 derives fresh: a figure shown next to "as of" has to actually be as of
// now, and this is a few passes over data already in memory.

// ---- The answer cache (qa_cache, migration 63) -----------------------------
// Exact repeats within a short window, by explicit choice over invalidating
// on data change. Expected to hit rarely - mostly on a retry after a failure.
// For WRITTEN answers only: a counted one is never stored or replayed, since
// counting again is instant and a stored total goes stale the moment a
// record changes.
const QA_CACHE_TTL_MS = 60 * 60 * 1000;
const normalizeQuestion = (q) => String(q || "").trim().toLowerCase();

async function lookupQaCache(question) {
  const { data } = await sb.from("qa_cache").select("*")
    .eq("question", normalizeQuestion(question))
    .gt("expires_at", new Date().toISOString())
    .limit(1);
  return (data || [])[0] || null;
}

async function saveQaCache(question, answer, answerKind) {
  await sb.from("qa_cache").upsert({
    question: normalizeQuestion(question),
    answer,
    answer_kind: answerKind,
    created_at: new Date().toISOString(),
    expires_at: new Date(Date.now() + QA_CACHE_TTL_MS).toISOString(),
  }, { onConflict: "user_id,question" });
}

// ---- INTERACTIVE Q&A (Gemma, optional/best-effort like Phase 3) -----------

// The rows a question is counted from. What is in memory reaches back
// HISTORY_CACHE_MONTHS and no further, so a question about an older span
// ("last year", "March 2024") is loaded from the database first. Counting it
// from memory added up whichever part of the span happened to be loaded and
// called the result exact: asked in November, "how much did I spend last
// year" came back as December's total.
//
// `from` is the earliest date the returned rows are complete from, which the
// answer path checks its span against. A failed load throws, so a part
// period is never handed over as though it were whole.
async function qaRowsFor(question, today, earliest = null) {
  const cacheFrom = lastMonths(HISTORY_CACHE_MONTHS)[0] + "-01";
  const income = accountActivity.filter((a) => a.kind === "income");
  const range = resolveRange(question, today);
  // `earliest` is the start of a span the reader read itself (a quarter, a
  // season, exact days), which resolveRange does not know.
  const asked = [range && range.from, ...resolveMonths(question, today).map((m) => `${m}-01`), earliest].filter(Boolean).sort()[0];
  if (!asked || asked >= cacheFrom) return { expenses: allExpenses, income, from: cacheFrom };
  const [olderExpenses, olderIncome] = await Promise.all([
    // `id` breaks every tie, which is what makes paging on a date sound.
    fetchAllPages(() => sb.from("expenses").select("*")
      .gte("occurred_at", asked).lt("occurred_at", cacheFrom)
      .order("occurred_at", { ascending: false })
      .order("created_at", { ascending: false })
      .order("id", { ascending: false })),
    fetchAllPages(() => sb.from("account_activity").select("*").eq("kind", "income")
      .gte("occurred_at", asked).lt("occurred_at", cacheFrom)
      .order("occurred_at", { ascending: false })
      .order("id", { ascending: false })),
  ]);
  return { expenses: [...allExpenses, ...olderExpenses], income: [...income, ...olderIncome], from: asked };
}

// RAG retrieval, additive to buildVerifiedContext's recent-window data (see
// supabase/45_expense_embeddings.sql's header for the full rationale).
// Embeds the question, vector-searches expense_embeddings for whatever's
// semantically relevant, and only ever looks at transactions strictly
// older than `sinceDate` (the same recent-window boundary that context uses) so
// nothing gets double-counted between the two sources. Best-effort by
// design, matching every other Gemma call in this app: a retrieval
// failure (embeddings not indexed yet, home machine unreachable, RPC
// error) must never block the actual answer, so any failure here just
// returns an empty array rather than throwing.
async function retrieveRelevantHistory(question, sinceDate) {
  try {
    const vector = await embedText(question, { endpoint: GEMMA_EMBED_ENDPOINT, model: GEMMA_EMBED_MODEL || "nomic-embed-text", key: GEMMA_AUTH_KEY });
    const { data: matches } = await sb.rpc("match_expense_embeddings", {
      query_embedding: vector, match_count: 10, before_date: sinceDate,
    });
    if (!matches?.length) return [];
    const ids = matches.map((m) => m.expense_id);
    const { data: rows } = await sb.from("expenses").select("*").in("id", ids);
    return (rows || []).map((e) => ({
      date: e.occurred_at,
      amount: Number(e.amount),
      category: e.category || null,
      description: e.description || e.merchant || null,
      payment_type: e.payment_type || null,
    }));
  } catch {
    return [];
  }
}

// Shows an answer together with HOW it was produced. The label is not
// decoration: a computed answer is exact by construction and a written one
// is a model restating figures it was handed, and the reader should never
// have to guess which they are looking at.
function showQaAnswer(answer, kind, note = "", counted = "") {
  const label = kind === "computed"
    ? "Exact, counted from your own records, no AI involved"
    : kind === "read"
      ? "Exact, counted from your own records. An AI model only read the question."
      : kind === "related"
        ? "Not an exact answer. This is what your records say about it now."
        : "AI-written from figures this app calculated";
  // What was counted, said first, so a question that was read differently
  // from what was meant is plain to see rather than silently answered.
  const countedLine = counted ? `<div class="qa-counted"><strong>Counted:</strong> ${esc(counted)}</div>` : "";
  const exact = kind === "computed" || kind === "read";
  const body = exact || kind === "related"
    ? String(answer).split("\n").map((l) => (l.startsWith("• ") ? `<div class="qa-item">${esc(l.slice(2))}</div>` : `<div>${esc(l)}</div>`)).join("")
    : esc(answer);
  $("qaAnswer").innerHTML = `<div class="qa-kind muted">${label}</div>${countedLine}<div class="qa-text${exact ? " is-exact" : ""}">${body}</div>`;
  $("qaAnswer").classList.remove("hidden");
  $("qaStatus").textContent = note;
}

// The net worth and debt figures a question is answered with: the SAME ones
// the Net worth card shows, live prices included. It used to leave the live
// prices out, so the Q&A and the card could give two different net worths.
function qaBalances() {
  const nw = computeNetWorth(netWorthAssets(), countableDebts());
  return { assets: nw.assetsTotal, liabilities: nw.liabilitiesTotal, net: nw.netWorth };
}

// Tier 1b, the reader: the model reads the question into a fixed-format
// request, qaReader.js checks it against the app's own reading, and wiki.js
// counts. Returns { answer, counted } or { decline } or { open: true } for a
// question that is not asking for a figure.
async function answerByReading(question, liveFacts) {
  const today = new Date();
  const byKey = new Map();
  for (const n of [...allExpenses.map((e) => e.merchant), ...subscriptions.map((x) => x.name)]) {
    const name = String(n || "").trim();
    if (name.length > 2 && !byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
  }
  const names = [...byKey.values()].sort((a, b) => a.localeCompare(b));
  const categories = [...new Set([...CATEGORIES, ...allExpenses.map((e) => e.category).filter(Boolean)])];
  const acctList = qaAccounts();
  const labels = [...new Set(acctList.map((a) => a.label))];
  const gemma = { endpoint: GEMMA_ENDPOINT, model: GEMMA_MODEL, key: GEMMA_AUTH_KEY };
  $("qaStatus").textContent = "Reading your question...";
  const query = await gemmaJson(
    queryPrompt(question, { categories, names, accounts: labels, today }),
    querySchema({ categories, names, accounts: labels, periods: periodValues(today) }),
    gemma,
  );
  qaReadyAt = Date.now();
  // Only a question that is not asking for a figure goes on to be written.
  if (query.measure === "open_question") return ASKS_FOR_FIGURE.test(question) ? { decline: declineMessage("figure") } : { open: true };
  const reading = appReading(question, { today, accounts: acctList, placeNames: names, expenses: allExpenses, future: query.measure === "bills_due", measure: query.measure });
  const why = checkQuery(question, query, reading, { expenses: allExpenses, today });
  if (why) return { decline: declineMessage(why) };
  const earliest = reading.spans.map((x) => x.from).sort()[0] || null;
  const rows = await qaRowsFor(question, today, query.measure === "bills_due" ? null : earliest);
  const result = runQuery(question, query, reading, qaData(rows, liveFacts, today));
  if (result.decline) return { decline: declineMessage(result.decline) };
  return { answer: result.answer, counted: result.counted };
}

// Everything runQuery() counts from, for the reader and the records path.
function qaData(rows, liveFacts, today) {
  return {
    expenses: rows.expenses, subscriptions, income: rows.income, facts: liveFacts,
    balances: qaBalances(), typical: typicalMonth(),
    history: { from: rows.from, months: HISTORY_CACHE_MONTHS }, today,
    accounts: qaAccounts(), budgets: qaBudgets(), portfolio: qaPortfolio(),
    activity: accountActivity, activityFrom: lastMonths(HISTORY_CACHE_MONTHS)[0] + "-01",
  };
}

// Every record the app holds, in the one shape qaRecords.js reads. Each
// figure comes from the function the page showing it uses, so an answer and
// its card cannot disagree, and anything archived or being deleted is left
// out the same way it is everywhere else.
function qaBook(today = new Date()) {
  const t0 = localDateISO(today);
  const owned = new Map(netWorthAssets().map((a) => [a.id, a]));
  const owing = new Map(countableDebts().map((d) => [d.id, d]));
  const bills = subscriptions.filter((x) => x.is_active);
  const fromAsset = (a) => ({
    assetId: a.id, type: a.type, typeLabel: assetTypeLabel(a.type), side: "has", value: Number(a.value || 0),
    rate: Number(a.interest_rate) || null, earns: INTEREST_BEARING_ASSET_TYPES.has(a.type) || Number(a.interest_rate) > 0,
    maturity: a.maturity_date || null, investment: INVESTMENT_ASSET_TYPES.has(a.type) || a.type === "investment",
  });
  const fromDebt = (d) => {
    const drawing = helocPhaseInfo(d, today)?.phase === "draw";
    const autopay = bills.filter((b) => b.pays_liability_id === d.id && b.next_renewal >= t0).map((b) => b.next_renewal).sort()[0];
    return {
      debtId: d.id, type: d.type, typeLabel: DEBT_TYPE_LABEL[d.type] || cap(d.type), side: "owed", value: Number(d.balance || 0),
      rate: d.interest_rate == null ? null : Number(d.interest_rate), minimum: Number(d.minimum_payment) || null,
      hasLimit: CREDIT_LIMIT_LIABILITY_TYPES.has(d.type), limit: Number(d.credit_limit) || null, limitNoun: creditLimitNoun(d.type),
      statementDay: d.statement_day || null,
      due: d.due_day ? nextDayOfMonth(d.due_day, today) : d.due_date && d.due_date >= t0 ? d.due_date : autopay || null,
      payoff: d.interest_rate == null || d.minimum_payment == null || drawing ? null : payoffProjection(d.balance, d.interest_rate, d.minimum_payment, today),
    };
  };
  const money = []; const linked = new Set();
  for (const a of accounts) {
    const row = a.linked_asset_id ? owned.get(a.linked_asset_id) : a.linked_liability_id ? owing.get(a.linked_liability_id) : null;
    linked.add(a.linked_asset_id || a.linked_liability_id);
    if (a.archived_at || !row) continue;
    money.push({ id: a.id, label: acctLabel(a), bank: a.bank_name || "", alias: a.bank_name ? `${a.bank_name} ${a.name}` : "", isAccount: true, ...(a.linked_asset_id ? fromAsset(row) : fromDebt(row)) });
  }
  for (const a of owned.values()) if (!linked.has(a.id)) money.push({ id: a.id, label: a.name, bank: "", isAccount: !["property", "vehicle", "other"].includes(a.type), ...fromAsset(a) });
  for (const d of owing.values()) if (!linked.has(d.id)) money.push({ id: d.id, label: d.name, bank: "", isAccount: false, ...fromDebt(d) });

  const countable = countableInvestmentAssets();
  const holdings = investmentHoldings(countable, pricedAssetFindings());
  const named = (sym) => { const n = trackedCompanyName(sym); return { symbol: sym, company: n, label: n ? `${n} (${sym})` : sym }; };
  const targeted = new Set(investmentTargets.map((t) => t.bucket));
  const untargeted = [...new Set(countable.map((a) => a.investment_bucket).filter((b) => b && !targeted.has(b)))];
  const budgetRows = qaBudgets();
  const goals = sinkingFundStatus(sinkingFunds, today);
  const followed = marketIndexSummary(moverSymbols(), pricedMarketFindings());
  return {
    money, goals, budgets: budgetRows,
    bills: bills.map((b) => ({ id: b.id, label: b.name, amount: Number(b.amount || 0), cycle: b.billing_cycle, monthly: monthlyAmount(b), next: b.next_renewal || null, account: acctName(b.account_id), accountId: b.account_id })),
    income: incomeSources.filter((x) => x.is_active !== false).map((x) => ({ id: x.id, label: x.source, amount: Number(x.amount || 0), cadence: x.cadence, yearly: annualIncome([x]), next: x.next_expected || null, day1: x.semimonthly_day_1, day2: x.semimonthly_day_2, account: acctName(x.account_id), accountId: x.account_id })),
    safe: safeToSpend(budgetRows, billsForecast(), sinkingFundMonthlyTotal(goals), today),
    holdings: holdings.map((h) => ({
      id: h.asset.id, parentId: h.asset.parent_asset_id, ...named(h.symbol), quantity: h.quantity, price: h.latestPrice, value: h.currentValue,
      cost: h.costBasis, gain: h.gainLoss, gainPct: h.gainLossPct, dayChange: h.dayChange, dayPct: h.dayChangePct,
    })),
    tracked: moverSymbols().map((sym) => ({ ...named(sym), price: followed.find((f) => f.label === sym)?.price ?? null })),
    trips: trips.map((t) => ({ id: t.id, name: t.name, range: tripDateRange(t), start: t.start_date, end: t.end_date })),
    limits: yearlyLimits(today).map((g) => ({ ...g, types: CONTRIBUTION_LIMIT_GROUPS[g.groupId].types })),
    split: allocationVsTarget(countable, holdings, [...investmentTargets, ...untargeted.map((bucket) => ({ bucket, target_percent: 0 }))])
      .map((x) => ({ bucket: x.bucket, value: x.currentValue, target: targeted.has(x.bucket) ? x.targetPercent : null })),
    sales: holdingSales.map((x) => ({ symbol: (x.symbol || "").toUpperCase(), quantity: Number(x.quantity || 0), proceeds: Number(x.proceeds || 0), gain: Number(x.realized_gain || 0), date: x.sold_on })),
    activity: accountActivity, activityFrom: lastMonths(HISTORY_CACHE_MONTHS)[0] + "-01", activityMonths: HISTORY_CACHE_MONTHS,
    netWorth: qaBalances().net,
  };
}

// What the Q&A may say about accounts, budgets and investments: the same
// figures the account circles, the Plan page's Budgets card and the
// Investments tiles show, from the same functions.
function qaAccounts() {
  return accounts.filter((a) => !a.archived_at).map((a) => ({
    id: a.id, label: acctLabel(a), bank: a.bank_name || "", name: a.name || "",
    balance: accountCurrentBalance(a), side: a.linked_liability_id ? "owed" : "has",
  }));
}
function qaBudgets() {
  return budgetStatus(budgets, sumBy(allExpenses, "category", monthKey()));
}
function qaPortfolio() {
  const countable = countableInvestmentAssets();
  return { ...portfolioTotals(investmentHoldings(countable, pricedAssetFindings()), countable), count: allInvestmentAssets().length };
}

// Enter asks. A new line has no use in a question. Nothing happens while an answer is on its way: the button is
// disabled then, and click() on a disabled button does nothing.
$("qaQuestion").addEventListener("keydown", (ev) => {
  if (ev.key !== "Enter" || ev.isComposing) return;
  ev.preventDefault();
  $("qaAskBtn").click();
});
$("qaQuestion").addEventListener("focus", readyQaModel);
// One line until the question needs more.
$("qaQuestion").addEventListener("input", () => {
  const box = $("qaQuestion");
  box.style.height = "auto";
  box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
});

// Spending, which only the reader can count, and words for things it can
// count better than a plain list of records answers them.
const ABOUT_PURCHASES = /\b(?:spen[dt]|spending|spendings|bought|buy|purchases?|purchased|transactions?|refund(?:s|ed)?|put on|charged on|withdr[ae]wn?|took out|take out)\b/i;
const NEEDS_THE_READER = /\b(?:budgets?|bills?|subscriptions?|investments?|portfolio|today|yesterday|this|next|paid|pay|paying|cost|costs|earn(?:ed|ing|ings)?|made|make|income|came in|come in|interest|average|usually|typical|most|least|last|since|between|during|compared?|than|ago|january|february|march|april|may|june|july|august|september|october|november|december|20\d\d)\b/i;

$("qaAskBtn").onclick = async () => {
  // Pasted text can still carry line breaks.
  const question = $("qaQuestion").value.replace(/\s+/g, " ").trim();
  if (!question) { flagField("qaQuestion"); return toast("Type a question first"); }
  // On a phone the keyboard would otherwise sit over the answer.
  if (window.matchMedia("(pointer: coarse)").matches) $("qaQuestion").blur();
  $("qaAskBtn").disabled = true;
  $("qaAnswer").classList.add("hidden");
  $("qaProgress").textContent = "";
  $("qaStatus").textContent = "";

  try {
    if (!allExpenses.length) await loadExpenses();
    // An answer counted from a list that never loaded would be exact about
    // nothing: "you have no accounts".
    if (!MONEY_LOADS.every((n) => loadedOnce.has(n))) {
      $("qaStatus").textContent = "Some of your records did not load, so there is no answer to give. Try again in a moment.";
      return;
    }

    // Tier 1: computed outright. Exact by construction and instant, because
    // no model runs at all. Returns null rather than guessing at a question
    // whose shape it does not recognise.
    // Derived fresh, never stored. An answer labelled "exact" that is a day
    // behind is not exact, and this is a few passes over data already in
    // memory. The same facts feed tier 2's context below.
    const liveFacts = deriveWikiFacts({ expenses: allExpenses, subscriptions, profile, today: new Date() });
    // A question naming a trip is answered from that trip's report, the same
    // figures its sheet shows, or not at all. It never reaches the paths
    // below or the model: "New York 2026" holds a year, and would otherwise
    // be answered with everything spent in 2026.
    const namedTrips = resolveTrips(question, trips);
    if (namedTrips.length) {
      const summaries = trips.map((t) => ({ trip: t, report: tripExpensesError ? null : tripReport(t, rowsForTrip(t), localDateISO(), { days: false }), dateRange: tripDateRange(t) }));
      const answer = answerQuestion(question, { expenses: allExpenses, trips: summaries, accounts, today: new Date() });
      if (answer) { showQaAnswer(answer.answer, "computed"); return; }
      $("qaStatus").textContent = tripExpensesError
        ? "That trip's expenses did not load, so there is no answer to give. Try again in a moment."
        : namedTrips.length > 1
          ? "That names more than one trip. Ask about one at a time."
          : /\b(earn|earned|income|salary|wages|paycheck|paid me|came in|got paid|was paid)\b/i.test(question)
            ? `A trip only holds spending, so there is nothing about money coming in to count for ${namedTrips[0].name}.`
            : `Ask how much you spent on ${namedTrips[0].name}, how much a day, on one category, or how long it was. Its full report is under Trips on this page.`;
      return;
    }
    let rows;
    try {
      rows = await qaRowsFor(question, new Date());
    } catch (err) {
      // Not a model problem, so it must not reach the catch below and be
      // reported as one.
      $("qaStatus").textContent = "Could not load records that far back, so there is no answer to give. Try again in a moment.";
      return;
    }
    // The same figures the Net worth card shows, passed in rather than
    // recomputed: this module cannot see archived accounts or parent-rolled
    // holdings, so a second calculation could only disagree with the card.
    const computed = answerQuestion(question, {
      expenses: rows.expenses, subscriptions, income: rows.income, facts: liveFacts,
      balances: qaBalances(),
      typical: typicalMonth(),
      history: { from: rows.from, months: HISTORY_CACHE_MONTHS },
      today: new Date(),
    });
    if (computed) {
      // Never stored. It costs nothing to count again, and a stored one was
      // replayed for an hour as "exact" after the records under it changed:
      // log an expense, ask the same thing, get the old total.
      showQaAnswer(computed.answer, "computed");
      return;
    }

    // What the app holds rather than what was spent: accounts, debts, bills,
    // pay, goals, budgets, investments, net worth over time. Counted from the
    // records with no model, and understood word for word or not at all.
    const now = new Date();
    const book = qaBook(now);
    const data = qaData(rows, liveFacts, now);
    let held = answerRecords(question, book, data, { today: now });
    if (held?.needs === "snapshots") {
      const { data: points, error } = await sb.from("net_worth_snapshots").select("snapshot_date, net_worth").order("snapshot_date", { ascending: false }).limit(1000);
      if (error) { $("qaStatus").textContent = "Could not load your net worth history, so there is no answer to give. Try again in a moment."; return; }
      book.snapshots = points.map((p) => ({ date: p.snapshot_date, value: Number(p.net_worth) }));
      held = answerRecords(question, book, data, { today: now });
    }
    if (held?.answer) { showQaAnswer(held.answer, "computed", "", held.counted); return; }
    if (held?.decline) { $("qaStatus").textContent = declineMessage(held.decline); return; }

    // When nothing can answer it exactly, what the records say about the
    // things it names is still worth having, labelled as not the answer.
    // A question about what was spent or bought gets no such stand-in: the
    // balance of a card says nothing about what was put on it.
    const related = ADVICE.test(question) || ABOUT_PURCHASES.test(question) ? null : relatedRecords(question, book, data, { today: now });
    if (related && !NEEDS_THE_READER.test(question)) { showQaAnswer(related, "related"); return; }

    // Tier 1b: anything tier 1 did not understand word for word is READ by
    // the model and counted here. A question asking for a figure gets an
    // exact one or a reason it cannot; only a question that is not asking for
    // a figure goes on to the written answer below, which can never be as
    // exact. Advice goes straight there.
    if (GEMMA_ENDPOINT && !ADVICE.test(question)) {
      let read;
      try {
        read = await answerByReading(question, liveFacts);
      } catch (err) {
        if (related) { showQaAnswer(related, "related"); return; }
        $("qaStatus").textContent = "Couldn't reach the AI model that reads questions, so this one can't be answered right now. A plain question like \"how much did I spend on food last month\" is answered without it.";
        return;
      }
      if (read.answer) { showQaAnswer(read.answer, "read", "", read.counted); return; }
      if (related) { showQaAnswer(related, "related"); return; }
      if (read.decline) { $("qaStatus").textContent = read.decline; return; }
      $("qaStatus").textContent = "";
    }

    // An identical question asked recently, for WRITTEN answers only, which
    // take about a minute to produce. Sits below tier 1 so a counted answer
    // is always counted now. Rows of the "computed" kind were stored by an
    // earlier version and are ignored until they expire.
    const cached = await lookupQaCache(question);
    if (cached && cached.answer_kind !== "computed") {
      showQaAnswer(cached.answer, cached.answer_kind, "Answered a moment ago, reused.");
      return;
    }

    // Nothing reaches the model until the question is established as being
    // about this person's own records. Tier 1 answering is itself proof of
    // that, which is why this sits here and not at the top - re-checking a
    // question already answered correctly could only produce a false
    // refusal.
    if (!isAboutOwnMoney(question, { expenses: allExpenses, accounts, subscriptions, trips, today: new Date() })) {
      $("qaStatus").textContent = "This only answers questions about your own money: what you spent, earned, owe or have saved. Try something like \"how much did I spend on groceries last month\".";
      return;
    }

    // Tier 2: the model, but handed ONLY figures this app calculated, and
    // checked afterwards against them.
    if (!GEMMA_ENDPOINT) {
      if (related) { showQaAnswer(related, "related"); return; }
      $("qaStatus").textContent = "That one needs the AI assistant, which is not set up. Try asking about a category or a month, which this app can answer exactly on its own.";
      return;
    }
    // CONTEXT_WINDOW_MONTHS, not a bare 6: the vector search looks only at
    // transactions OLDER than the window buildVerifiedContext sends below,
    // so these two are the same boundary read from opposite sides. As two
    // independent 6s, one being tuned would silently make the Q&A either
    // double-count a month or skip one.
    const since = lastMonths(CONTEXT_WINDOW_MONTHS)[0] + "-01";
    const relevantHistory = await retrieveRelevantHistory(question, since);
    const { context, allowed, checks } = buildVerifiedContext({
      expenses: allExpenses, subscriptions, facts: liveFacts, profile, today: new Date(),
    });
    // Balances, debts, bills, pay, goals and budgets, so a question like
    // "should I pay off my card or save" is answered from the real ones.
    const holds = recordsContext(book);
    Object.assign(context, holds.context);
    allowed.push(...holds.figures);
    // An amount in the question ("a $500 trip") may be said back.
    allowed.push(...statedFigures(question).map((f) => f.value));
    checks.counts.push(...holds.counts);
    checks.dates.push(...holds.dates);
    if (relevantHistory.length) {
      context.relevant_history = relevantHistory;
      // Rows it was handed may be quoted, so their amounts and days count as
      // known. They were left out before, which refused any answer quoting one.
      for (const r of relevantHistory) {
        if (Number.isFinite(Number(r.amount))) allowed.push(Math.round(Number(r.amount) * 100) / 100);
        if (r.date) checks.dates.push(r.date);
      }
    }

    $("qaStatus").textContent = "Working it out… this usually takes about a minute, and the answer is written by an AI model on a computer belonging to the person who runs this app.";
    // Streams, but buffers: onProgress carries counts only, never the text,
    // so nothing unvalidated can reach the screen (see readStreamedAnswer()).
    let lastProgressAt = 0;
    const answer = await askGemma(question, context, {
      endpoint: GEMMA_ENDPOINT, model: GEMMA_MODEL, key: GEMMA_AUTH_KEY,
      onProgress: ({ words }) => {
        const now = Date.now();
        if (!words || now - lastProgressAt < 250) return;
        lastProgressAt = now;
        $("qaProgress").textContent = `Writing your answer… ${words} word${words === 1 ? "" : "s"} so far`;
      },
    });
    $("qaProgress").textContent = "";

    // Tier 3: every figure must trace back to one this app calculated. A
    // number that matches none of them cannot have come from the user's own
    // data, so the answer is discarded rather than shown - the whole point
    // of the accuracy rule, and the reason this declines instead of
    // displaying something plausible.
    const check = verifyAnswerFigures(answer, allowed, checks);
    if (!check.ok) {
      const why = "The written answer stated a figure, count or date that does not match your records, so it was thrown away.";
      const instead = /\b(?:afford|enough)\b/i.test(question)
        ? answerRecords("give me an overview of my money", book, data, { today: now })?.answer
        : ABOUT_PURCHASES.test(question) ? null : relatedRecords(question, book, data, { today: now });
      if (instead) { showQaAnswer(instead, "related", why); return; }
      $("qaStatus").textContent = "That answer stated a figure, count or date that does not match your records, so it has been discarded. Try asking about one category, one place or one month, which can be answered exactly.";
      return;
    }

    showQaAnswer(answer, "model", relevantHistory.length
      ? `Also found ${relevantHistory.length} older transaction${relevantHistory.length === 1 ? "" : "s"} related to this question.`
      : "");
    await saveQaCache(question, answer, "model");
  } catch (err) {
    // A rejected answer (validateQaAnswer(), gemma.js) is not a connectivity
    // problem - the model answered fine and the answer was discarded on
    // purpose, so it gets its own message rather than "is Gemma reachable?",
    // which would be actively misleading here.
    $("qaStatus").textContent = err instanceof QaAdviceRejectedError || err instanceof QaCutOffError
      ? err.message
      : "Couldn't get an answer, is Gemma reachable? (" + err.message + ")";
  } finally {
    $("qaAskBtn").disabled = false;
    $("qaProgress").textContent = "";
  }
};

// Budget against reality for the PICKED period. Reads budget_periods, the
// record of what was budgeted AT THE TIME, never the live `budgets` table -
// comparing August against a limit set in September measures it against a
// number that did not exist then.
//
// Three genuinely different states, and collapsing any two of them would state
// something false:
//   - no history at all      -> the card is hidden; this user does not budget
//   - history, none that month -> "no budget recorded", a real answer
//   - a year is selected     -> hidden; a monthly limit has nothing to compare
//                               against twelve months of spending
async function renderBudgetVsActual(period, periodExpenses, loadError, current = () => true) {
  const card = $("budgetActualCard");
  const body = $("budgetActualBody");
  const hide = () => { card.classList.add("hidden"); body.innerHTML = ""; };
  if (loadError) return hide();
  // Written BEFORE the fetch, alongside the other period-dependent labels
  // renderReports sets up front and for the same reason: the error path below
  // reveals the card, and leaving the heading on the previous period told the
  // reader that September had failed when they had asked for August.
  $("budgetActualTitle").textContent = `How ${period.label} went against your budget`;

  let rows, everUsed = true;
  try {
    rows = await loadBudgetPeriods(period.key);
    // Only asked when there is nothing for this period: with rows in hand the
    // answer is already yes, and this was a second round trip on every render.
    if (!rows.length) everUsed = await hasAnyBudgetHistory();
  } catch (error) {
    if (!current()) return;
    // A failed read is not "you had no budget" - saying so would assert
    // something about a month we could not read. Same rule as the fig() dash.
    card.classList.remove("hidden");
    renderLoadError("budgetActualBody", error, () => renderReports());
    return;
  }
  if (!current()) return;
  if (!everUsed) return hide();

  card.classList.remove("hidden");
  if (!rows.length) {
    body.innerHTML = `<p class="muted">No budget was recorded for ${esc(period.label)}. A month is recorded the first time the app is opened during it, so months before you started budgeting have nothing to compare.</p>`;
    return;
  }

  // A year sums each category over ITS OWN recorded months, which is why it
  // cannot just reuse the month path: budget Food from March and Transport
  // from July and a single year-wide month set would charge each of them for
  // months it was never budgeted in.
  const isYear = period.scope === "year";
  const year = isYear ? budgetYearStatus(rows, periodExpenses) : null;
  const statuses = isYear ? year.rows : budgetStatus(rows, sumBy(periodExpenses, "category", period.key));
  // No sinking-fund figure for a past period: contributions are kept as a
  // running total and never dated, so there is nothing to attribute to it.
  // Passing 0 keeps savings honest - it counts only what was actually tagged
  // savings and spent.
  const split = budgetSplit(statuses, 0);
  const totalLimit = statuses.reduce((t, x) => t + x.limit, 0);
  const totalSpent = statuses.reduce((t, x) => t + x.spent, 0);
  const overBy = totalSpent - totalLimit;

  // Scoped in words to the budgeted categories, because this total covers ONLY
  // them while the "Spent in ..." tile higher up the same page covers every
  // category. Two figures a scroll apart both labelled "spent" is the
  // two-answers-to-one-question failure that got averageMonth() unified.
  const headline = overBy > 0
    ? `Across the categories you budgeted, you spent ${fmt(totalSpent)} of ${fmt(totalLimit)}, over by ${fmt(overBy)}.`
    : `Across the categories you budgeted, you spent ${fmt(totalSpent)} of ${fmt(totalLimit)}, leaving ${fmt(-overBy)}.`;
  const splitLine = split
    ? `<p class="muted" style="margin:8px 0 0">The plan was ${split.need.pct}% needs, ${split.want.pct}% wants, ${split.savings.pct}% savings, of ${fmt(split.taggedTotal)} tagged.</p>`
    : "";

  // A year is almost never twelve recorded months, and saying which months
  // went in is what stops the total reading as a full year. The current month
  // is called out separately because it is the one that is genuinely half
  // counted: a whole month's limit against a part month's spending.
  const includesThisMonth = isYear && rows.some((r) => r.period === monthKey());
  const coverage = isYear
    ? ` Covers the ${year.monthsCovered} ${year.monthsCovered === 1 ? "month" : "months"} of ${esc(period.label)} with budgets recorded${includesThisMonth ? ", including this one, which is not finished yet" : ""}.`
    : "";
  const unbudgeted = isYear && year.unbudgetedSpend > 0
    ? ` A further ${fmt(year.unbudgetedSpend)} was spent in months or categories with no budget recorded, so it is not counted above.`
    : "";

  body.innerHTML = `
    <p style="font-size:14px;margin:0 0 12px">${headline}</p>
    ${statuses.map((x) => budgetRowHtml(x)).join("")}
    ${splitLine}
    <p class="muted" style="margin:8px 0 0">Measured against the limits recorded for ${esc(period.label)}, not against your limits today.${coverage}${unbudgeted}</p>`;
}

// Overlapping renders settle by sequence, the same idiom wireTogglePills uses
// for overlapping pill clicks. This page used to resolve a month switch
// straight from the in-memory expense cache, so there was no real await
// window; it now reads budget_periods, and two fast month changes could
// finish out of order and leave one month's card under another month's
// picker. Only the newest render may write.
let reportsSeq = 0;

async function renderReports() {
  const mine = ++reportsSeq;
  const current = () => mine === reportsSeq;
  await ensureBudgetPeriodCurrent(); // the month may have rolled over under a long-open tab
  const period = reportPeriod();
  const ym = period.key; // a date PREFIX: "2026-09" for a month, "2026" for a year

  // Every label that depends only on WHICH PERIOD is selected is written
  // before the rows are fetched, deliberately. A year is a real query that can
  // fail, and on failure the page would otherwise keep the previous period's
  // wording - a header reading "Spent this month" above a picker showing 2026.
  // Labels first means a failed load is visibly a failed load of the thing you
  // actually asked for, rather than looking like stale or wrong numbers.
  $("rptTotalLabel").textContent = `Spent in ${period.label}`;
  $("rptExpListTitle").textContent = `Expenses in ${period.label}`;
  $("rptEmptyText").textContent = `No expenses in ${period.label} yet.`;
  $("savingsRateLabel").textContent = period.scope === "year"
    ? `Of what you earned in ${period.label}, you kept:`
    : "Of what you earned this month, you kept:";
  $("trendCardTitle").textContent = period.scope === "year"
    ? `Money in and out through ${period.label}`
    : "Money in and out";

  // A year fetch can fail where a month never could, because a month is already
  // in memory. Rather than returning early - which left the previous period's
  // numbers under the new period's label, measured as "Spent in 2026: $412.55"
  // with September's total underneath - the failure renders through the NORMAL
  // path with no rows. Every figure is then cleared by the same code that
  // populates it, so a figure added here later cannot be forgotten by a
  // separate blank-everything helper.
  let rows, loadError = null;
  try {
    rows = await reportRows(period);
  } catch (error) {
    rows = { expenses: [], income: [] };
    loadError = error;
  }
  // A superseded render must not paint: everything below writes to the DOM.
  if (!current()) return;
  // The one thing empty rows get wrong: a total of zero would ASSERT nothing
  // was spent. A period we could not load has no figure, so say so.
  const fig = (v) => (loadError ? "-" : fmt(v));
  const periodExpenses = rows.expenses;
  const byCat = sumBy(periodExpenses, "category", ym);
  const byAcct = sumBy(periodExpenses, "account", ym, acctName);
  // sumBy reads e.payment_type raw - fine for the original debit/credit/cash
  // values, but a snake_case type like "retirement_employer" would show up
  // unformatted in the chart. Pre-labels a throwaway copy rather than
  // teaching the generic chart helper about account types.
  const labeledByPayment = periodExpenses.map((e) => ({ ...e, payment_type: accountTypeLabel(e.payment_type) }));
  const byPayment = sumBy(labeledByPayment, "payment_type", ym);
  const total = byCat.reduce((s, d) => s + d.value, 0);
  const subs = byCat.filter((d) => d.label === "Subscriptions").reduce((s, d) => s + d.value, 0);

  // Names the actual month rather than "Selected month", so the number is
  // self-describing even when scrolled away from the picker.
  $("rptTotal").textContent = fig(total);
  $("rptSubs").textContent = fig(subs);
  // This tile counts expenses CATEGORISED as Subscriptions in the chosen
  // month, which is a different number from what the Subscriptions page
  // shows (the cost of the subscriptions themselves). They diverge whenever
  // a charge has not been logged as an expense yet, and a bare "$0.00"
  // sitting next to a "$5.99/month" on another page just looks broken. Only
  // said when there is actually a discrepancy worth explaining.
  const subsMonthlyCost = totalMonthly(subscriptions);
  // Not while a load failed: with no rows `subs` is 0 for a reason that has
  // nothing to do with what was logged, and "none logged as spending yet"
  // would state a fact about a period we could not read.
  $("rptSubsNote").textContent = !loadError && subs === 0 && subsMonthlyCost > 0
    ? "none logged as spending yet"
    : "";

  // Awaited deliberately rather than fired and forgotten: it reads two rows
  // from the database, and letting it settle after the rest of the page has
  // painted would pop a card in underneath content the reader is already
  // looking at.
  await renderBudgetVsActual(period, periodExpenses, loadError, current);

  // Typical monthly spending, replacing the old emergency-fund runway.
  //
  // That tile divided liquid savings by average logged spending, and
  // DIVIDING AMPLIFIES BAD DATA: a single $14 lunch became "75 years",
  // a figure so far from reality it told the reader nothing and hid its
  // own cause. The same thin data shown as an average reads "$4.67 a
  // month" - still wrong, but obviously and legibly wrong, and it points
  // straight at the reason (almost nothing logged yet). The error stays
  // the same size instead of exploding.
  //
  // It also does not need a second concept explained alongside it, which
  // is what made the old tile hard to label: "Emergency fund" sounded
  // like an amount, and every attempt to caption the ratio was still
  // teaching the reader a formula.
  //
  // Anchored to today (monthKey()), not the page's month picker, matching
  // the account-history and net-worth-trend cards - a "typical month" is
  // not a property of whichever month is being browsed.
  // The third tile answers whichever question the data can actually support.
  //
  // With income recorded it shows NET - what was left over in a typical
  // month - because "am I ahead or behind" is more useful than "what do I
  // spend", which says nothing about whether it was affordable.
  //
  // With NO income recorded it falls back to spending, because net would
  // then be a subtraction with an empty side: it would read "-$14 a month"
  // and state, confidently and wrongly, that money is being lost. An
  // understated magnitude is survivable; a wrong DIRECTION is not. The label
  // changes with the number, so which of the two is on screen is never
  // ambiguous.
  // averageMonth() is shared with the Q&A, which answers "what do I usually
  // spend in a month" from this exact function - see charts.js for why that
  // had to stop being two separate calculations.
  const avg = typicalMonth();
  const hasIncome = avg.hasIncome;
  const avgValue = avg.monthsCounted ? (hasIncome ? avg.net : avg.spend) : null;

  $("rptAvgSpendLabel").textContent = hasIncome ? "Left over in a typical month" : "Spent in a typical month";
  // A sign, not a colour. Direction is the whole point of the net figure, but
  // this page deliberately keeps no colour or threshold framing on its money
  // stats - the same restraint the savings-rate line below already holds.
  $("rptAvgSpend").textContent = avgValue == null
    ? "-"
    : hasIncome
      ? `${avgValue > 0 ? "+" : avgValue < 0 ? "-" : ""}${fmt(Math.abs(avgValue))}`
      : fmt(avgValue);
  // Says what the figure rests on, so a thin average is visibly thin rather
  // than passing as settled - the same qualify-rather-than-overstate rule
  // priceRangeStats() follows for a range shorter than a year.
  $("rptAvgSpendNote").textContent = avgValue == null
    ? "nothing logged yet"
    : (avg.monthsCounted === 1 ? "based on 1 month so far" : `averaged over ${avg.monthsCounted} months`)
      + (hasIncome ? " (money in minus money out)" : "");

  // Never while a load failed: "No expenses in 2026 yet" would state as fact
  // the very thing the failure means we do not know.
  const empty = total === 0 && !loadError;
  $("rptEmpty").classList.toggle("hidden", !empty);

  const periodRows = periodExpenses.filter((r) => (r.occurred_at || "").startsWith(ym));
  // A month never exceeded ~100 rows, so this list was always built whole. A
  // year can hold thousands, and every scope toggle and picker change rebuilds
  // it synchronously. Cap what is DRAWN and say so; the exports below still
  // read the full `periodRows`, so nothing is actually lost.
  const shown = periodRows.slice(0, REPORT_LIST_MAX);
  renderExpenseList("rptExpList", shown, `No expenses in ${period.label}.`);
  $("rptExpListNote").textContent = periodRows.length > shown.length
    ? `Showing the ${shown.length} most recent of ${periodRows.length}. CSV below saves all of them.`
    : "";
  if (loadError) renderLoadError("rptExpList", loadError, renderReports);

  // All three still render every time. They are cheap (already-loaded
  // expenses, no query) and Chart.js needs a laid-out canvas to size
  // itself, so drawing only the visible one would leave the other two blank
  // when their pill is first tapped.
  renderBreakdownBar($("catChart"), byCat, { x: "Category", y: "Spent" });
  renderBreakdownBar($("acctChart"), byAcct, { x: "Account", y: "Spent" });
  renderBreakdownBar($("payChart"), byPayment, { x: "How you paid", y: "Spent" });
  const trailing = reportTrendMonths(period);
  const ive = incomeVsExpense(rows.income, periodExpenses, trailing);
  renderTrendBar($("incomeExpenseChart"), trailing, ive.map((r) => r.expense), {
    label: "Money in", data: ive.map((r) => r.income),
  }, { x: "Month", y: "Amount" });

  // The savings rate is for the PERIOD, so a year rate is the year's income
  // against the year's spending - not one month's rate left over from before
  // the toggle was switched, which is what reading `ive` by month key would
  // have given. Computed here rather than picked out of the chart's rows for
  // exactly that reason.
  const periodIncome = rows.income
    .filter((a) => (a.occurred_at || "").startsWith(ym))
    .reduce((sum, a) => sum + Number(a.amount || 0), 0);
  $("savingsRateStat").textContent = periodIncome > 0
    ? signedPct(Math.round(((periodIncome - total) / periodIncome) * 1000) / 10)
    : "-";
}

// Three views of one month's spending behind pills, rather than three
// separate cards stacked down the page. Persisted per device like the
// Investments sub-tabs, with a stale-value fallback to the default.
const BREAKDOWN_VIEWS = { cat: "breakdownBoxCat", acct: "breakdownBoxAcct", pay: "breakdownBoxPay" };
const breakdownPills = wireTogglePills({
  attr: "data-breakdown",
  storageKey: "reportsBreakdown",
  options: Object.keys(BREAKDOWN_VIEWS),
  fallback: "cat",
  apply: (key) => {
    for (const [name, boxId] of Object.entries(BREAKDOWN_VIEWS)) {
      $(boxId).classList.toggle("hidden", name !== key);
    }
  },
});
breakdownPills.select(breakdownPills.current()); // show the remembered view

// ---- MONTH REPORT EXPORT (the project notes, Reports & Net Worth #3) --------
// Recomputes the period and its rows fresh rather than reading renderReports()'s
// locals - cheap (already-loaded allExpenses, no new query) and avoids
// threading extra state through just for these two buttons.
// Confirms first, same bar as downloadDataBtn below and for the same
// reason: this writes a readable file of real spending to the device's
// downloads folder, which is a real consequence on a shared or borrowed
// computer. A file export is not undoable once it has left the app.
// Every export needs the selected period's rows, and in year mode that is a
// real query that can fail. Without this each handler rejected straight out of
// its click listener: no toast, no dialog, nothing, and trackBusy's `finally`
// re-enabled the button so it read as dead. Returns null once it has told the
// user, so callers just bail.
async function exportRowsOrExplain(period) {
  try {
    return await reportRows(period);
  } catch (error) {
    toast(error?.message || `Could not load ${period.label}`, "error");
    return null;
  }
}

$("exportCsvBtn").onclick = async () => {
  const period = reportPeriod();
  const rows = await exportRowsOrExplain(period);
  if (!rows) return;
  const periodRows = rows.expenses.filter((r) => (r.occurred_at || "").startsWith(period.key));
  if (!periodRows.length) return toast(`Nothing logged in ${period.label} to save`);
  const ok = await confirmModal(
    `This saves ${periodRows.length} transaction${periodRows.length === 1 ? "" : "s"} from ${period.label} to your device as a spreadsheet file. It lists what you bought and how much, and anyone who can open the file can read it.`,
    { title: `Save this ${period.noun} to a file?`, confirmLabel: "Save file" }
  );
  if (!ok) return;
  const csv = buildExpensesCsv(periodRows, acctName);
  downloadBlob(new Blob([csv], { type: "text/csv;charset=utf-8" }), `expenses-${period.key}.csv`);
  toast(`Saved ${periodRows.length} transaction${periodRows.length === 1 ? "" : "s"} from ${period.label}`);
};

// window.print() against an isolated new-tab document, not a CDN PDF
// library (jsPDF etc.) and not @media print CSS fighting the live app's
// own layout - a clean report built fresh in its own tab is far more
// robust than trying to make the whole SPA shell print sensibly. The
// user picks "Save as PDF" as the print destination themselves; nothing
// here writes a PDF directly.
$("exportPdfBtn").onclick = async () => {
  const period = reportPeriod();
  const rows = await exportRowsOrExplain(period);
  if (!rows) return;
  const expenses = rows.expenses;
  const ym = period.key;
  const periodRows = expenses.filter((r) => (r.occurred_at || "").startsWith(ym));
  if (!periodRows.length) return toast(`Nothing logged in ${period.label} to print`);
  const ok = await confirmModal(
    `This opens a printable report of ${period.label} in a new tab, listing every one of your ${periodRows.length} transaction${periodRows.length === 1 ? "" : "s"} from that ${period.noun}. From there you can print it or save it as a PDF.`,
    { title: "Open a printable report?", confirmLabel: "Open report" }
  );
  if (!ok) return;
  const byCat = sumBy(expenses, "category", ym);
  const total = byCat.reduce((s, d) => s + d.value, 0);
  const win = window.open("", "_blank");
  if (!win) { toast("Allow pop-ups to print/export a PDF"); return; }
  // esc() here for the same reason every innerHTML site has it: this is
  // document.write of a full HTML page, so a description, merchant or
  // category containing markup would execute in the print window. Category
  // is not safe just because the picker offers a fixed list - csvImport.js
  // writes whatever the file's category column contained, unvalidated.
  const rowsHtml = periodRows.map((r) =>
    `<tr><td>${esc(r.occurred_at)}</td><td>${esc(r.description || r.merchant || "")}</td><td>${esc(r.category || "")}</td><td style="text-align:right">${fmt(r.amount)}</td></tr>`
  ).join("");
  const catHtml = byCat.map((c) => `<tr><td>${esc(c.label)}</td><td style="text-align:right">${fmt(c.value)}</td></tr>`).join("");
  // The only colour literals left in this file, and they stay. This is a
  // separate document written for PAPER: it never sees the app's stylesheet,
  // so it has no tokens to read, and it is black-on-white however the
  // app itself looks.
  win.document.write(`<!doctype html><html><head><title>${period.label} report</title>
<meta charset="utf-8">
<style>
@font-face{font-family:Inter;font-weight:100 900;src:url(${new URL("fonts/inter-latin.woff2", location.href)}) format("woff2")}
body{font-family:Inter,-apple-system,Helvetica,Arial,sans-serif;padding:24px;color:#111}
h1{font-size:20px;margin:0 0 4px} h2{font-size:15px;margin:24px 0 8px}
table{width:100%;border-collapse:collapse}
td,th{padding:6px 8px;border-bottom:1px solid #ddd;text-align:left;font-size:13px;font-variant-numeric:tabular-nums}
.total{font-size:15px;font-weight:700;margin:8px 0 0}
</style></head><body>
<h1>${period.label}</h1>
<div class="total">Total: ${fmt(total)}</div>
<h2>By category</h2>
<table>${catHtml}</table>
<h2>Expenses</h2>
<table><tr><th>Date</th><th>Description</th><th>Category</th><th>Amount</th></tr>${rowsHtml}</table>
</body></html>`);
  win.document.close();
  win.focus();
  // Printing before the font arrives puts the fallback on paper, and a font
  // that never arrives must not stop the report from printing.
  await Promise.race([
    win.document.fonts.load("12px Inter").catch(() => {}),
    new Promise((done) => setTimeout(done, 1500)),
  ]);
  win.print();
};

// ---- SUBSCRIPTIONS ---------------------------------------------------------
// Suggestions only, not a fixed enum - sCategory (index.html) is a free-text
// input with a <datalist>, the same "pick a suggestion or type your own"
// pattern acctBank already uses for bank_name. Category values in the DB are
// therefore whatever the user actually typed, not one of these fixed
// strings - don't add a CHECK constraint or validate against this list.
// Set drawn from docs/subscription-bill-types-research.md §18.1.
const SUBSCRIPTION_CATEGORY_SUGGESTIONS = [
  "Utilities", "Housing", "Insurance", "Streaming & Media", "Software & Cloud",
  "Memberships & Dues", "Subscription Commerce", "Financial & Fees",
  "Health & Wellness", "Family & Education", "Transportation",
  "Charitable & Dues", "Other",
];

async function loadSubscriptions() {
  const { data, error } = await sb.from("subscriptions").select("*").order("next_renewal", { ascending: true });
  if (!noteLoad("bills", error)) { renderLoadError("subList", error, loadSubscriptions); return; }
  subscriptions = data || [];
  renderSubscriptions();
  renderDeals();
  renderDealFindings();
  renderNetWorth();
  renderRecurringCandidates();
  // Merge in every category the user has already typed, same as
  // loadAccounts() does for bankSuggestions - lets a custom category the
  // user invented once show back up as a suggestion next time.
  const cats = [...new Set([...SUBSCRIPTION_CATEGORY_SUGGESTIONS, ...subscriptions.map((s) => s.category).filter(Boolean)])].sort();
  $("subCategorySuggestions").innerHTML = cats.map((c) => `<option value="${esc(c)}"></option>`).join("");
  renderSetupStrip();
}

async function loadIncome() {
  const { data, error } = await sb.from("income").select("*").order("next_expected", { ascending: true });
  if (!noteLoad("income", error)) { renderLoadError("incomeList", error, loadIncome); return; }
  incomeSources = data || [];
  renderIncomeList();
  renderRegularIncome();
  renderSetupStrip();
}

// A subscription's next_renewal reaching today means the real-world charge
// already happened, so - unlike the manual markPaidBtn below, which this
// shares its logic with - this runs unprompted on every app load and logs
// it automatically: same expense insert, same chargeSteps(), same
// assetDeltaError negative-balance guard. Catches
// up on however many cycles were missed since the app was last opened
// (capped at 36, so a stale date can't loop forever), stopping a given
// subscription's catch-up the moment a cycle would push its account
// negative rather than logging a charge with nowhere to come from - the
// remaining missed cycles wait for the next load, a top-up, or manual
// "Mark as paid". Every cycle advanceRenewal defines an interval for
// (monthly/quarterly/semiannual/annual - not 'other') with a linked
// account is eligible; everything else is unchanged here, same as
// before this existed.
//
// moneyTx() puts the figures the database wrote into the cached arrays after
// every cycle, so the NEXT cycle in this loop (or another bill on the same
// account) is checked against the real balance without a reload per
// iteration. loadAssets/loadDebts at the end resync everything regardless.
// A bill that pays down a debt is a PAYMENT, not spending: it lowers what is
// owed and the account it leaves, and writes the same liability_payment the Pay
// button does, never a row in expenses (so it cannot inflate spending, a
// category budget or the savings rate). Shared by the automatic run and Mark as
// paid so the two cannot disagree about what such a bill does.
//
// Pays the LESSER of the bill and what is owed: paying more than is owed is
// refused everywhere else in this app, and an autopay that keeps running after
// a loan is cleared must stop moving money rather than fail. Nothing owed means
// nothing leaves the account.
//
// Builds the payment as STEPS rather than writing it, so the caller puts the
// cycle claim and the payment in one transaction: money leaves the account,
// the debt goes down and the history row is written together, or none of it.
// This used to be two writes with a hand-written undo of the first.
//
// Returns {steps, paid}, {blocked} with the reason when the account cannot
// cover it, or {error} when what it pays from or toward is gone.
function payBillTowardDebt(sub, occurredAt) {
  const debt = debts.find((d) => d.id === sub.pays_liability_id);
  const account = accounts.find((a) => a.id === sub.account_id);
  const asset = account?.linked_asset_id ? assets.find((a) => a.id === account.linked_asset_id) : null;
  if (!debt) return { error: "The debt this bill pays down is no longer there." };
  if (!asset) return { error: "Pick a checking or savings account to pay from, a credit card cannot pay a debt." };
  const owed = Number(debt.balance);
  if (!(owed > 0)) return { steps: [], paid: 0 };
  const pay = Math.min(Number(sub.amount), owed);
  const blocked = assetDeltaError([{ accountId: sub.account_id, paymentType: account.type, amount: pay, sign: -1 }]);
  if (blocked) return { blocked };
  const debtAccountId = accounts.find((a) => a.linked_liability_id === debt.id)?.id ?? null;
  // If what is owed fell below `pay` on another device, the database refuses
  // the payment rather than flooring the debt and losing the rest.
  return {
    paid: pay,
    steps: [
      assetMove(asset, -pay, { floor: spendFloor(asset) }),
      ...payDebtSteps(debt, pay, occurredAt, "bill"),
      activityStep("liability_payment", `Paid ${fmt(pay)} to ${debt.name} from ${asset.name} (${sub.name})`,
        pay, occurredAt, account.id, debtAccountId, debt.id, null, "bill"),
    ],
  };
}


// A bill charged to an account whose purchases a connected bank reports. The
// bank's own charge is the record, so the app never writes one down for it.
const billFromBank = (sub) => !!sub.account_id && bankReports(sub.account_id);
// Past its date, with the charge not in the records yet.
const billAwaited = (sub, today = localDateISO()) => !!sub.is_active && !!sub.next_renewal && sub.next_renewal <= today
  && billFromBank(sub) && !billAutoLogBlocker(sub, accounts);
// The bills as a forecast has to see them.
const billsForecast = () => subscriptions.map((s) => (billAwaited(s) ? { ...s, awaited: true } : s));

// Finds each of those bills' real charges, moves its date on and takes the
// amount that was charged. No money moves here: the charge is already saved.
async function followBills() {
  const today = localDateISO();
  const used = new Set();
  const mine = subscriptions.filter((s) => billFromBank(s) && !billAutoLogBlocker(s, accounts));
  let moved = false;
  for (const sub of mine) {
    const charges = sub.pays_liability_id
      ? accountActivity.filter((a) => a.kind === "liability_payment" && a.account_id === sub.account_id && a.liability_id === sub.pays_liability_id)
        .map((a) => ({ id: a.id, amount: a.amount, date: a.occurred_at, sure: true }))
      : allExpenses.filter((e) => e.account_id === sub.account_id)
        .map((e) => ({ id: e.id, amount: e.amount, date: e.occurred_at, text: `${e.merchant || ""} ${e.description || ""}` }));
    const to = followBill(sub, charges, today, used, mine.filter((s) => s.account_id === sub.account_id));
    if (!to) continue;
    const set = { next_renewal: to.date, ...(to.amount == null ? {} : { amount: to.amount }) };
    // Only from the date read here, so another device doing the same is not undone.
    const { error } = await moneyTx([{ op: "update", table: "subscriptions", id: sub.id, set, expect: { next_renewal: sub.next_renewal } }], { reloadActivity: false });
    if (!error) { Object.assign(sub, set); moved = true; }
  }
  if (moved) await loadSubscriptions();
}

async function autoLogDueSubscriptions() {
  await followBills();
  const today = localDateISO();
  let loggedCount = 0;
  const blockedNames = new Set();

  for (const sub of subscriptions) {
    // One definition of "this bill cannot run", shared with the Finish
    // setting up strip so the two cannot disagree about a bill. It covers
    // what the inline test here used to: inactive, no date, no account, a
    // cycle with no interval to step by, and an account that is gone or
    // archived (a real delete nulls account_id; archiving has to stop the
    // loop the same way, or it would keep charging an account that is meant
    // to act deleted every time the app loads).
    if (billAutoLogBlocker(sub, accounts)) continue;
    if (billFromBank(sub)) continue; // followBills() has it
    const account = accounts.find((a) => a.id === sub.account_id);
    const paymentType = account.type;
    const amount = Number(sub.amount);

    let renewal = sub.next_renewal;
    let cycles = 0;
    while (renewal <= today && cycles < 36) {
      // Stepped before anything is written, so a cycle that cannot advance is
      // left alone rather than logged with nowhere for the date to go.
      const next = advanceRenewal(renewal, sub.billing_cycle);
      if (!next || next === renewal) break;
      // A connected bank already reported this one and it was added from
      // there, so only the date moves.
      if (bankAlreadyHas(sub.pays_liability_id ? accountActivity.filter((a) => a.kind === "liability_payment") : allExpenses,
        { accountId: sub.account_id, amount, date: renewal })) {
        const { error } = await moneyTx([claimStep("subscriptions", sub.id, "next_renewal", renewal, next)], { reloadActivity: false });
        if (error) break;
        renewal = next;
        sub.next_renewal = next;
        cycles++;
        continue;
      }
      if (sub.pays_liability_id) {
        const plan = payBillTowardDebt(sub, renewal);
        if (plan.blocked || plan.error) { blockedNames.add(sub.name); break; }
        // The claim and the payment are one transaction, so a payment that
        // cannot be made leaves the date where it was, with nothing to hand
        // back. money_stale means another device took this cycle first.
        const { error } = await moneyTx([claimStep("subscriptions", sub.id, "next_renewal", renewal, next), ...plan.steps], { reloadActivity: false });
        if (error) { if (error.message !== "money_stale") blockedNames.add(sub.name); break; }
        if (plan.paid) loggedCount++;
        renewal = next;
        sub.next_renewal = next;
        cycles++;
        continue;
      }
      // Everything that can simply refuse comes BEFORE the claim, so a bill
      // held back for lack of funds never touches its date at all.
      const assetErr = assetDeltaError([{ accountId: sub.account_id, paymentType, amount, sign: -1 }]);
      if (assetErr) { blockedNames.add(sub.name); break; }
      // A renewal that would breach the card's limit is held back rather
      // than silently pushing the balance over, exactly like an
      // insufficient-funds renewal already is.
      if (chargeRefusalReason([{ accountId: sub.account_id, amount, sign: +1 }])) {
        blockedNames.add(sub.name);
        break;
      }

      // The claim, the charge and what it does to the account are ONE
      // transaction. money_stale means another tab or device already took this
      // cycle; any other refusal means the balance moved and it cannot be
      // covered now. Either way nothing was written, the date included, so the
      // next load tries again.
      const { error } = await moneyTx([
        claimStep("subscriptions", sub.id, "next_renewal", renewal, next),
        { op: "insert", table: "expenses", row: {
          amount, description: sub.name, merchant: sub.name,
          category: "Subscriptions", payment_type: paymentType,
          account_id: sub.account_id, occurred_at: renewal, source: "manual",
        } },
        ...chargeSteps(sub.account_id, amount, +1),
      ], { reloadActivity: false });
      if (error) {
        if (error.code && error.message !== "money_stale") blockedNames.add(sub.name);
        break;
      }
      loggedCount++;
      renewal = next;
      sub.next_renewal = next;
      cycles++;
    }
    // No date write here any more: each cycle's claim already moved it.
  }

  if (loggedCount) { await loadAssets(); await loadDebts(); await loadExpenses(); await loadSubscriptions(); await loadAccountActivity(); }
  if (blockedNames.size) {
    toast(`Logged ${loggedCount} charge${loggedCount === 1 ? "" : "s"}, couldn't cover ${[...blockedNames].join(", ")}`);
  } else if (loggedCount) {
    toast(`Logged ${loggedCount} subscription/bill charge${loggedCount === 1 ? "" : "s"} automatically`);
  }
}

// Exact mirror of autoLogDueSubscriptions() above, deliberately - runs
// unprompted on every app load, no confirm-first step (checked the real
// subscription auto-logging behavior before assuming otherwise; there
// isn't one). A received paycheck increases an asset, so this uses
// a +amount asset step instead of the expense-shaped insert and charge steps
// subscriptions use, and logs to account_activity (kind: "income") rather
// than expenses, since income isn't spending - everything else (the
// per-source catch-up loop, the 36-cycle cap, updating next_expected only
// if it actually moved) is the same shape.
async function autoLogDueIncome() {
  const today = localDateISO();
  let loggedCount = 0;

  for (const src of incomeSources) {
    // The whole skip test, shared with the Finish setting up strip. It also
    // carries the cadence whitelist and the semimonthly pay-day check that
    // used to sit below the one_time branch: a cadence advanceIncomeDate()
    // has no interval for returns the date unchanged, so the catch-up loop
    // would log the same deposit 36 times, write nothing back, and do it
    // again on the next load. one_time is exempt from that list inside the
    // blocker, exactly as it was here.
    if (incomeAutoLogBlocker(src, accounts)) continue;
    const amount = Number(src.amount);
    // On a connected account the bank says what really arrived, and pay is
    // rarely the same twice: adding the expected figure as well would count the
    // money twice whenever the two differ. Only the date moves on.

    // one_time never advances (advanceIncomeDate returns it unchanged),
    // so it's handled as its own single-shot case rather than the
    // while-loop below - looping it would either infinite-loop (bounded
    // only by the 36-cycle cap) or double-log the same deposit repeatedly
    // across future app loads. Deactivating it here is what actually
    // stops that, not just the cap.
    if (src.cadence === "one_time") {
      if (src.next_expected > today) continue;
      const fromBank = bankReports(src.account_id) || bankAlreadyHas(accountActivity.filter((a) => a.kind === "income"),
        { accountId: src.account_id, amount, date: src.next_expected });
      // Switched off only while it is still on: the same claim the recurring
      // kinds make on their date, since this one has no date to move. In the
      // same transaction as the deposit, so it is never switched off without
      // the money arriving.
      const { error } = await moneyTx([
        claimStep("income", src.id, "is_active", true, false),
        ...(fromBank ? [] : [
          assetMove(assetOfAccount(src.account_id), amount),
          activityStep("income", src.source, amount, src.next_expected, src.account_id),
        ]),
      ], { reloadActivity: false });
      if (error) continue;
      if (fromBank) src.is_active = false; else loggedCount++;
      continue;
    }

    let expected = src.next_expected;
    let cycles = 0;
    while (expected <= today && cycles < 36) {
      // Step the date BEFORE logging, so a cadence that cannot advance skips
      // the deposit entirely rather than logging one that next_expected will
      // not move past - which would re-log the same deposit on every load.
      const next = advanceIncomeDate(expected, src.cadence, src.semimonthly_day_1, src.semimonthly_day_2);
      if (next === expected) break;
      const fromBank = bankReports(src.account_id) || bankAlreadyHas(accountActivity.filter((a) => a.kind === "income"),
        { accountId: src.account_id, amount, date: expected });
      // The claim, the deposit and its history row are one transaction, for
      // the reason claimStep() gives.
      const { error } = await moneyTx([
        claimStep("income", src.id, "next_expected", expected, next),
        ...(fromBank ? [] : [
          assetMove(assetOfAccount(src.account_id), amount),
          activityStep("income", src.source, amount, expected, src.account_id),
        ]),
      ], { reloadActivity: false });
      if (error) break;
      if (!fromBank) loggedCount++;
      expected = next;
      src.next_expected = next;
      cycles++;
    }
    // No date write here any more: each cycle's claim already moved it.
  }

  if (loggedCount) {
    await loadAssets();
    await loadIncome();
    await loadAccountActivity();
    toast(`Logged ${loggedCount} income deposit${loggedCount === 1 ? "" : "s"} automatically`);
  }
}

// ---- MONTHLY INTEREST ON DEPOSIT ACCOUNTS --------------------------------
// A close mirror of autoLogDueIncome() above, and deliberately so: the
// "fires whenever the app happens to be opened, double-charging or skipping
// months" problem that keeps CREDIT interest manual is already solved by that
// function's shape, a stored marker plus a catch-up loop with a cycle cap.
//
// What makes crediting safe here and not there: not crediting is also wrong,
// and wrong in a guaranteed direction. A savings balance with no interest
// applied falls behind the real one every single month. See
// savingsInterest.js's own header for the full reasoning.
//
// Never silent. It toasts what it added, every payment is an undoable row in
// Recent History, and it only ever touches an account the user gave a rate.
//
// Iterates ACCOUNTS rather than assets because the money has to be attributed
// to an account id: undoActivity()'s income branch resolves the asset via
// account.linked_asset_id, so a standalone asset with no account would log a
// row that could not be undone.
async function autoLogSavingsInterest() {
  const today = localDateISO();
  const rows = [];
  let paidTotal = 0;
  let accountsPaid = 0;
  let mostMonths = 0;
  let anyCapped = false;

  for (const account of accounts) {
    if (!account.linked_asset_id || account.archived_at) continue;
    const asset = assets.find((a) => a.id === account.linked_asset_id);
    if (!asset || !interestEligible(asset)) continue;
    // A holding under a parent is priced by syncParentAssetValue, which would
    // overwrite anything credited here on the next load.
    if (asset.parent_asset_id) continue;

    let { payments, lastPaid, total, capped } = interestPayments(asset, today);
    if (!lastPaid) continue;
    // A connected bank reports the interest it really paid. Only the date
    // moves on, so disconnecting later does not credit these months again.
    if (bankReports(account.id)) { payments = []; total = 0; capped = false; }

    // ONE write, carrying the new balance and the marker together.
    //
    // Two bugs are closed by that being a single statement. Calling
    // applyAssetDelta once per payment read a stale cached balance every time
    // after the first and clobbered its predecessor, so a three-month
    // catch-up credited only the last month while logging all three as
    // income. And updating the balance and the marker separately left a
    // window where the money landed and the marker did not, which re-pays the
    // same months on the next load. Postgres applies one UPDATE atomically,
    // so the balance and the marker now move together or neither does.
    const newValue = total > 0
      ? Math.round((Number(asset.value) + total) * 100) / 100
      : Number(asset.value);
    // Conditional on the marker AND the balance still being what this device
    // read, the same guard loan interest has: two devices opening together
    // cannot both credit the month, and a balance changed elsewhere in the
    // meantime is never overwritten with a stale total. Losing the race is not
    // an error - the next load recomputes from fresh data.
    // The balance, the marker and this account's history rows are ONE
    // transaction, so interest can no longer land without the rows saying
    // so. The update EXPECTS the marker and balance this device read:
    // money_stale means another device credited it first or the balance moved,
    // which is not an error, the next load recomputes from fresh data.
    const historyRows = payments.map((pmt) => ({
      kind: "income",
      description: `Interest from ${asset.name} (${asset.interest_rate}% a year)`,
      amount: pmt.amount,
      occurred_at: pmt.date,
      account_id: account.id,
    }));
    const { error } = await moneyTx([
      { op: "update", table: "assets", id: asset.id,
        set: { value: newValue, interest_last_paid: lastPaid },
        expect: { value: asset.value, interest_last_paid: asset.interest_last_paid } },
      historyRows.length ? { op: "insert", table: "account_activity", rows: historyRows } : null,
    ], { reloadActivity: false });
    if (error) {
      if (error.message !== "money_stale") toast(`Could not add interest to ${asset.name}. ${moneyRefusal(error)}`, "error");
      continue;
    }
    rows.push(...historyRows);
    if (payments.length) {
      accountsPaid++;
      paidTotal = Math.round((paidTotal + total) * 100) / 100;
      mostMonths = Math.max(mostMonths, payments.length);
    }
    if (capped) anyCapped = true;
  }

  if (!rows.length) return;

  // The history went in with each account's interest; one reload for all of
  // them rather than one per account during startup.
  await loadAssets();
  await loadAccountActivity();
  renderRecentTransactions();

  // Counts the real thing in each case: how many accounts were paid, and the
  // longest catch-up among them. paidCount used to be the number of PAYMENTS
  // and was worded as months, so two accounts each paying one month read as a
  // two-month catch-up.
  const where = accountsPaid === 1 ? "" : ` across ${accountsPaid} accounts`;
  const months = mostMonths === 1 ? "" : ` (${mostMonths} months of catch-up)`;
  const more = anyCapped ? " More is still owed and will be added next time you open the app." : "";
  toast(`Added ${fmt(paidTotal)} of interest${where}${months}.${more}`);
}

// Monthly interest on loans (mortgage, auto, student, personal, HELOC ...),
// added to what is owed - see loanInterest.js for why this is automatic when
// card interest is not. Payments reduce the balance by their full amount, so
// without this the owed figure only ever fell and net worth drifted upward.
//
// Same shape as autoLogSavingsInterest, and for the same reasons: ONE write
// carries the new balance and the marker so they move together or not at all,
// and the history rows go in as one batch. It also fixes the two things that
// function still leaves open: the write only lands if the marker AND the
// balance are still what this device read, so two devices opening together
// cannot both charge the month, and a balance changed elsewhere in the
// meantime is never overwritten with a stale total. Losing that race is not an
// error - the next load simply recomputes from fresh data.
async function autoAccrueLoanInterest() {
  const today = localDateISO();
  const hidden = hiddenLiabilityIds();
  const rows = [];
  let chargedTotal = 0;
  let loansCharged = 0;
  let mostMonths = 0;
  let anyCapped = false;

  for (const debt of debts) {
    if (hidden.has(debt.id) || !loanInterestEligible(debt, GRACE_PERIOD_LIABILITY_TYPES)) continue;

    // First sight of a rate: start the clock today rather than charging for
    // months this app has no record of.
    if (!debt.interest_last_accrued) {
      const { error } = await sb.from("liabilities").update({ interest_last_accrued: today }).eq("id", debt.id);
      if (error) toast(`Could not start interest on ${debt.name}: ${error.message}`, "error");
      continue;
    }

    let { payments, lastPaid, total, capped } = loanInterestAccruals(debt, today, GRACE_PERIOD_LIABILITY_TYPES);
    if (!lastPaid) continue;
    const debtAccountId = accounts.find((a) => a.linked_liability_id === debt.id)?.id ?? null;
    // A connected loan's balance already has its interest in it.
    if (debtAccountId && bankReports(debtAccountId)) { payments = []; total = 0; capped = false; }

    const newBalance = Math.round((Number(debt.balance) + total) * 100) / 100;
    // Balance, marker and history rows in one transaction, conditional on the
    // marker and balance this device read: the same shape as deposit interest.
    const historyRows = payments.map((pmt) => ({
      kind: "owed_adjust",
      description: `Interest on ${debt.name} (${debt.interest_rate}% a year, estimated)`,
      amount: pmt.amount,
      occurred_at: pmt.date,
      account_id: debtAccountId,
      liability_id: debt.id,
    }));
    const { error } = await moneyTx([
      { op: "update", table: "liabilities", id: debt.id,
        set: { balance: newBalance, interest_last_accrued: lastPaid },
        expect: { balance: debt.balance, interest_last_accrued: debt.interest_last_accrued } },
      historyRows.length ? { op: "insert", table: "account_activity", rows: historyRows } : null,
    ], { reloadActivity: false });
    if (error) {
      if (error.message !== "money_stale") toast(`Could not add interest to ${debt.name}. ${moneyRefusal(error)}`, "error");
      continue;
    }
    rows.push(...historyRows);
    if (payments.length) {
      loansCharged++;
      chargedTotal = Math.round((chargedTotal + total) * 100) / 100;
      mostMonths = Math.max(mostMonths, payments.length);
    }
    if (capped) anyCapped = true;
  }

  if (!rows.length) return;

  await loadDebts();
  await loadAccountActivity();
  renderRecentTransactions();

  const where = loansCharged === 1 ? "" : ` across ${loansCharged} loans`;
  const months = mostMonths === 1 ? "" : ` (${mostMonths} months of catch-up)`;
  const more = anyCapped ? " More is still owed and will be added next time you open the app." : "";
  toast(`Added ${fmt(chargedTotal)} of interest to what you owe${where}${months}.${more}`);
}

// Interest on credit cards, added to what is owed once each billing cycle closes
// out - see cardInterest.js for the grace-period rule it applies, where the
// statement balance comes from, and why this stopped being a manual charge.
//
// The same shape as autoAccrueLoanInterest and for the same reasons: ONE write
// carries the new balance and the marker, conditional on both still being what
// this device read, so two devices opening together cannot both charge a cycle
// and a balance changed elsewhere in between is never overwritten. It also
// advances the marker for a cycle that turned out to owe nothing (paid in full),
// so that cycle is not judged again on every load.
async function autoAccrueCardInterest() {
  const today = localDateISO();
  const hidden = hiddenLiabilityIds();
  const rows = [];
  let chargedTotal = 0;
  let cardsCharged = 0;
  let anyCapped = false;

  for (const debt of debts) {
    if (hidden.has(debt.id) || !cardInterestEligible(debt, GRACE_PERIOD_LIABILITY_TYPES)) continue;

    // First sight of a rate and cycle days: start the clock, charge nothing for
    // cycles that closed before it was set up.
    if (!debt.interest_last_accrued) {
      const { error } = await sb.from("liabilities")
        .update({ interest_last_accrued: seedCardMarker(debt) }).eq("id", debt.id);
      if (error) toast(`Could not start interest on ${debt.name}: ${error.message}`, "error");
      continue;
    }

    const account = accounts.find((a) => a.linked_liability_id === debt.id) || null;
    let { charges, lastAccrued, capped } = cardInterestCharges({
      debt, account, expenses: allExpenses, activity: accountActivity, cardTypes: GRACE_PERIOD_LIABILITY_TYPES,
    });
    if (!lastAccrued) continue;
    // The same as deposit interest: a connected card's bank reports the charge.
    if (account && bankReports(account.id)) { charges = []; capped = false; }

    const total = Math.round(charges.reduce((sum, c) => sum + c.amount, 0) * 100) / 100;
    const newBalance = Math.round((Number(debt.balance) + total) * 100) / 100;
    // Same one-transaction shape as loan and deposit interest. A cycle that
    // owed nothing still advances the marker, with no history rows.
    const historyRows = charges.map((c) => ({
      kind: "owed_adjust",
      description: `Interest on ${debt.name} (${debt.interest_rate}% APR, estimated on ${fmt(c.remaining)} unpaid at the ${c.date} due date)`,
      amount: c.amount,
      occurred_at: c.date,
      account_id: account?.id ?? null,
      liability_id: debt.id,
    }));
    const { error } = await moneyTx([
      { op: "update", table: "liabilities", id: debt.id,
        set: { balance: newBalance, interest_last_accrued: lastAccrued },
        expect: { balance: debt.balance, interest_last_accrued: debt.interest_last_accrued } },
      historyRows.length ? { op: "insert", table: "account_activity", rows: historyRows } : null,
    ], { reloadActivity: false });
    if (error) {
      if (error.message !== "money_stale") toast(`Could not add interest to ${debt.name}. ${moneyRefusal(error)}`, "error");
      continue;
    }
    rows.push(...historyRows);
    if (charges.length) { cardsCharged++; chargedTotal = Math.round((chargedTotal + total) * 100) / 100; }
    if (capped) anyCapped = true;
  }

  if (!rows.length) return;

  await loadDebts();
  await loadAccountActivity();
  renderRecentTransactions();

  const where = cardsCharged === 1 ? "a card" : `${cardsCharged} cards`;
  const more = anyCapped ? " More is still owed and will be added next time you open the app." : "";
  toast(`Added ${fmt(chargedTotal)} of interest to ${where}.${more}`);
}

// ---- RECURRING-EXPENSE DETECTION (README appendix open decision, the project notes
// Log/Quick Add #1) --------------------------------------------------------
// Depends on both allExpenses and subscriptions, which load in parallel in
// init() (Promise.all) - called from the end of both loadExpenses() and
// loadSubscriptions() so it re-renders correctly once whichever finishes
// second lands, same eventually-consistent pattern renderNetWorth() uses.
function renderRecurringCandidates() {
  const card = $("recurringCard");
  if (!allExpenses.length && !subscriptions.length) { card.classList.add("hidden"); return; }
  const codes = new Map(bankRows.filter((r) => r.expense_id && r.bank_category).map((r) => [r.expense_id, r.bank_category]));
  // Not before the bills are known, or every one already added is offered.
  const candidates = loadedOnce.has("bills") ? findBills(allExpenses, subscriptions, codes) : [];
  card.classList.toggle("hidden", candidates.length === 0);
  if (!candidates.length) return;
  $("recurringList").innerHTML = candidates.map((c, i) => `
    <button type="button" class="trip-row" data-recur-idx="${i}">
      <span style="min-width:0"><span class="trip-name">${esc(c.merchant)}</span><br><span class="meta">${c.occurrenceCount} charges, every ${c.cycleLabel}, last on ${c.lastOccurredAt}${c.varies ? ". The amount changes" : ""}</span></span>
      <span class="amt" style="color:var(--accent)">${fmt(c.amount)} · Add</span>
    </button>`).join("");
  document.querySelectorAll("#recurringList [data-recur-idx]").forEach((el) => {
    el.onclick = () => {
      const c = candidates[Number(el.dataset.recurIdx)];
      // Everything a bill needs is known, so one tap adds it. Without an account
      // or a next date there is something left to fill in.
      if (c.accountId && c.next) return addFoundBill(c);
      openSubForm(null);
      $("sName").value = c.merchant;
      $("sAmount").value = c.amount;
      $("sCycle").value = c.suggestedCycle;
      $("sAccount").value = c.accountId || "";
      $("sCategory").value = c.category || "";
    };
  });
}

async function addFoundBill(c) {
  const { error } = await sb.from("subscriptions").insert({
    name: c.merchant.slice(0, 200), amount: c.amount, category: c.category, billing_cycle: c.suggestedCycle,
    account_id: c.accountId, next_renewal: c.next, is_active: true,
  });
  if (error) return toast(dbMessage(error), "error");
  await loadSubscriptions();
  toast(`${c.merchant} added to your bills`);
}

// ---- DISCOUNT DISCOVERY ----------------------------------------------------
// One question per plan_type eligibilityUpsells() can nudge toward
// (the project notes, Profile & Discount Discovery #2).
const UPSELL_PLAN_LABEL = {
  military: "Are you in the military?",
  first_responder: "Are you a first responder?",
  healthcare: "Are you a healthcare worker?",
  senior: "Are you a senior?",
};

function renderDeals() {
  const deals = findDeals(subscriptions, catalog, profile);
  const upsells = studentUpsell(subscriptions, catalog, profile);
  const eligUpsells = eligibilityUpsells(subscriptions, catalog, profile);
  const totalYearly = deals.reduce((s, d) => s + d.yearlySavings, 0);
  $("dealsTotal").textContent = totalYearly > 0 ? `up to ${fmt(totalYearly)}/yr` : "";

  const parts = [];

  for (const d of deals) {
    const link = safeHref(d.url) ? extLink(d.url, "view plan →", "color:var(--accent)") : "";
    parts.push(`
      <div class="exp" style="cursor:default">
        <div>
          <div>${esc(d.service)} · <span style="color:var(--ok)">save ${fmt(d.monthlySavings)}/mo</span></div>
          <div class="meta">You pay ${fmt(d.currentMonthly)}/mo · ${esc(d.planType)} plan is ${fmt(d.planPrice)}/${d.planCycle === "annual" ? "yr" : "mo"}${d.eligibility ? " (" + esc(d.eligibility) + ")" : ""} ${link}</div>
        </div>
        <span class="amt" style="color:var(--ok)">${fmt(d.yearlySavings)}/yr</span>
      </div>`);
  }

  // Gentle student upsell if the user hasn't set student status.
  if (upsells.length) {
    const svc = upsells.map((u) => `${esc(u.service)} (${fmt(u.potentialYearly)}/yr)`).join(", ");
    parts.push(`
      <div class="exp" style="cursor:pointer;border-top:1px dashed var(--border)" id="upsellRow">
        <div>
          <div>Are you a student?</div>
          <div class="meta">Set your status to Student to unlock deals on: ${svc}. Tap to update your profile.</div>
        </div>
      </div>`);
  }

  // Eligibility upsells (military/first_responder/healthcare/senior) - one
  // row per matched plan type, same "tap to open profile" pattern as the
  // student upsell above. Currently always empty in practice, since no
  // real catalog rows exist yet for these plan types (seeding real
  // researched prices was explicitly deferred - see the project notes); the
  // mechanism is complete and will start surfacing rows the moment real
  // catalog data exists.
  const byPlanType = new Map();
  for (const u of eligUpsells) {
    if (!byPlanType.has(u.planType)) byPlanType.set(u.planType, []);
    byPlanType.get(u.planType).push(u);
  }
  for (const [planType, items] of byPlanType) {
    const svc = items.map((u) => `${esc(u.service)} (${fmt(u.potentialYearly)}/yr)`).join(", ");
    parts.push(`
      <div class="exp" style="cursor:pointer;border-top:1px dashed var(--border)" data-upsell-plantype="${planType}">
        <div>
          <div>${UPSELL_PLAN_LABEL[planType] || "You may be eligible for a discount"}</div>
          <div class="meta">Update your profile to unlock deals on: ${svc}. Tap to update your profile.</div>
        </div>
      </div>`);
  }

  if (!parts.length) {
    // Deliberately says "checked plans" rather than "nothing found": the
    // unverified section directly below may well have something, and the
    // two used to be separate cards that could contradict each other at a
    // glance ("No cheaper plans" above "here is a cheaper plan").
    const hint = subscriptions.some((s) => s.is_active)
      ? "No cheaper plan in the checked list for what you have now."
      : "Add subscriptions to see cheaper plans you qualify for.";
    $("dealsList").innerHTML = `<p class="muted">${hint}</p>`;
    return;
  }
  $("dealsList").innerHTML = parts.join("");
  const up = $("upsellRow");
  if (up) up.onclick = () => $("profileBtn").click();
  document.querySelectorAll("[data-upsell-plantype]").forEach((el) => {
    el.onclick = () => $("profileBtn").click();
  });
}

// Machine-found deals (F6 stretch). Now a labeled section INSIDE the
// Savings found card rather than a card of its own - "where can I save
// money" is one question, and two cards each answering it separately meant
// two "nothing found" messages side by side.
//
// The trust separation that mattered is unchanged: these rows stay visibly
// marked unverified, keep their own source links and Promote/Reject, and
// are still never added into the card header's yearly total, which only
// ever sums curated plans the app can stand behind.
// The stored snippet is raw scraped markdown, so it arrives with heading
// hashes and hard line breaks mid-sentence ("y ## 6 Premium accounts...").
// This is the only grounding the user has for an unverified number, so it
// has to be readable: strip the markup, collapse the whitespace, and cut on
// a word boundary rather than mid-word.
function cleanSnippet(raw, max = 150) {
  const text = String(raw || "").replace(/[#*`>]+/g, " ").replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > max * 0.6 ? cut.slice(0, lastSpace) : cut) + "...";
}

function renderDealFindings() {
  const section = $("dealFindingsSection");
  if (!section) return;
  if (!DEAL_FINDINGS_ENABLED) { section.classList.add("hidden"); return; }
  section.classList.remove("hidden");
  renderAgentFreshness("deal-agent", "dealFindingsFreshness", "dealFindingsWarning");

  // One row per subscription, cheapest only, and only when it genuinely
  // beats what is already being paid - see bestFindingPerSubscription().
  // Listing every match instead produced eight rows for one Spotify
  // subscription in production, four of them the same price from the same
  // URL, and most of them not actually cheaper than the current plan.
  const best = bestFindingPerSubscription(subscriptions, dealFindings, matchService);

  if (!best.length) {
    // Nothing to show, so the whole section goes away rather than adding a
    // second "nothing found" line under the one the card already shows.
    // The exception is a currently-warning agent run: an empty result then
    // has a REASON the user should see, and hiding it would leave them
    // wondering whether the search is even running.
    const warningShown = !$("dealFindingsWarning").classList.contains("hidden");
    section.classList.toggle("hidden", !warningShown);
    $("dealFindingsList").innerHTML = warningShown
      ? `<p class="muted">No cheaper option found online in that run.</p>`
      : "";
    return;
  }
  $("dealFindingsList").innerHTML = best.map((d) => {
    const f = d.finding;
    const link = safeHref(f.url) ? extLink(f.url, "check source →", "color:var(--accent)") : "";
    // No Promote/Reject buttons any more. Reviewing a finding is a
    // maintainer action through service_role now (tools/deal-review.mjs),
    // because deal_findings holds shared public pricing with no owner: the
    // old policy could only ask "is this anyone signed in", so one user's
    // Reject removed a finding from everybody's card. A control that can no
    // longer act must not stay on screen - that is the silent-no-op shape
    // this repo keeps recording - so the row states where it stands instead.
    const actions = f.status === "candidate"
      ? `<span class="muted" style="font-size:12px">not checked yet</span>`
      : `<span class="muted" style="font-size:12px">${f.status === "verified" ? "✓ verified" : esc(f.status)}</span>`;
    // A trial changes what the price means, so it is stated on its own line
    // next to the figure it qualifies rather than left buried in the
    // snippet - "then" makes clear the number is the post-trial rate.
    const trial = d.trial
      ? `<div style="font-size:12px;color:var(--warn);margin-top:2px">${esc(d.trial.label)}, then ${fmt(d.monthly)}/mo</div>`
      : "";
    return `
      <div class="exp" style="cursor:default;flex-wrap:wrap;gap:8px">
        <div>
          <div>${esc(d.subscriptionName)}${f.plan_type ? " · " + esc(f.plan_type) : ""}</div>
          <div class="meta">${fmt(d.monthly)}/mo vs ${fmt(d.currentMonthly)} now · saves ${fmt(d.yearlySavings)}/yr ${link}</div>
          ${trial}
          ${f.eligibility ? `<div class="muted" style="font-size:12px">${esc(f.eligibility)}</div>` : ""}
          ${f.raw_snippet ? `<div class="muted" style="font-size:12px;margin-top:2px">From the page: "${esc(cleanSnippet(f.raw_snippet))}"</div>` : ""}
        </div>
        <span class="amt">${actions}</span>
      </div>`;
  }).join("");
}

// Promote and Reject used to live here, as two client writes: an insert into
// subscription_catalog and a status update on deal_findings. Both are gone,
// and 82_deal_review_is_maintainer_only.sql revoked the grants that made them
// possible, so re-adding them would now fail with 42501 rather than silently
// affecting zero rows. Reviewing a finding is `node tools/deal-review.mjs`,
// which runs with service_role on a machine that has the key.
function renderSubscriptions() {
  const monthly = totalMonthly(subscriptions);
  $("subsTotalMonthly").textContent = fmt(monthly);
  $("subsTotalYearly").textContent = fmt(monthly * 12);

  // Upcoming renewals (next 30 days) - display only, not editable here;
  // edit from the full list below instead.
  const up = upcomingRenewals(subscriptions, 30);
  $("subUpcoming").innerHTML = up.length
    ? up.map((s) => `
      <div class="exp" style="cursor:default">
        <div><div>${esc(s.name)}</div><div class="meta">${s.next_renewal} · ${billAwaited(s) ? "waiting for your bank" : renewalLabel(s.days)}${acctName(s.account_id) ? " · " + esc(acctName(s.account_id)) : ""}</div></div>
        <span class="amt">${fmt(s.amount)}${s.billing_cycle === "annual" ? "/yr" : "/mo"}</span>
      </div>`).join("")
    : `<p class="muted">None in the next 30 days.</p>`;

  // Full list (active first, then inactive)
  const sorted = [...subscriptions].sort((a, b) => (b.is_active - a.is_active) || a.name.localeCompare(b.name));
  $("subList").innerHTML = sorted.length
    ? sorted.map((s) => `
      <div class="exp" data-sub="${s.id}" style="${s.is_active ? "" : "opacity:.5"}">
        <div>
          <div>${esc(s.name)}${s.is_essential ? " · Essential" : ""}${s.is_active ? "" : " · (inactive)"}</div>
          <div class="meta">${s.pays_liability_id ? "Pays down " + esc(debts.find((d) => d.id === s.pays_liability_id)?.name || "a debt") + " · " : (s.category ? esc(s.category) + " · " : "")}${fmt(monthlyAmount(s))}/mo${s.billing_cycle !== "monthly" ? " (" + (BILLING_CYCLE_LABEL[s.billing_cycle] || cap(s.billing_cycle)) + ")" : ""}${s.next_renewal ? (billAwaited(s) ? ` · due ${s.next_renewal}, waiting for your bank` : " · renews " + s.next_renewal) : ""}${s.is_active && billFromBank(s) && !billAwaited(s) ? " · your bank records it" : ""}</div>
        </div>
        <span class="amt">${fmt(s.amount)}</span>
      </div>`).join("")
    : `<p class="muted">No subscriptions or bills yet, add one above.</p>`;

  // Scoped to #subList only - the upcoming-renewals block above is display-only.
  document.querySelectorAll("#subList [data-sub]").forEach((el) => {
    el.onclick = () => {
      const sub = subscriptions.find((x) => x.id === el.dataset.sub);
      if (sub) openSubForm(sub);
    };
  });
}

const openNewSubForm = () => openSubForm(null);
$("addSubBtn").onclick = openNewSubForm;
$("addSubBtnBottom").onclick = openNewSubForm;
$("cancelSubBtn").onclick = closeSubForm;

function openSubForm(sub) {
  editingSub = sub;
  $("subFormTitle").textContent = sub ? "Edit subscription/bill" : "New subscription/bill";
  $("sName").value = sub?.name ?? "";
  $("sCategory").value = sub?.category ?? "";
  $("sAmount").value = sub?.amount ?? "";
  $("sCycle").value = sub?.billing_cycle ?? "monthly";
  $("sRenewal").value = sub?.next_renewal ?? "";
  subFormOpenedDate = $("sRenewal").value;
  $("sAccount").value = sub?.account_id ?? "";
  // Rebuilt on every open, since debts come and go. Every counted debt is
  // offered, cards included - paying a card in full each month is a real
  // autopay - and the blank choice is the ordinary spending bill.
  $("sPaysDebt").innerHTML = `<option value="">No, this is spending</option>`
    + countableDebts().map((d) => `<option value="${d.id}">${esc(d.name)}</option>`).join("");
  $("sPaysDebt").value = sub?.pays_liability_id ?? "";
  $("sActive").checked = sub ? !!sub.is_active : true;
  $("sEssential").checked = !!sub?.is_essential;
  $("sNotes").value = sub?.notes ?? "";
  $("deleteSubBtn").classList.toggle("hidden", !sub);
  // Only makes sense for an existing, currently-active subscription, and never
  // for one the bank records: its real charge would come in as well.
  $("markPaidBtn").classList.toggle("hidden", !sub || !sub.is_active || billFromBank(sub));
  updateSubAutoLogNote();
  $("subForm").classList.remove("hidden");
  $("subForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function closeSubForm() { $("subForm").classList.add("hidden"); editingSub = null; }

// The renewal date the bill form showed when it opened. A form can stay open
// across a reload, and the catch-up loop can log a cycle and move the stored
// date on in that time (another device, or this one coming back after
// midnight). Saving the date the form still shows would then put the old one
// back, and the next load would log the same charge a second time. So an
// edit sends the date only when the person actually changed it; untouched,
// whatever the database now holds stands.
let subFormOpenedDate = "";
// Whether a form's date field should be written on save: always for a new
// row, and for an edit only when it differs from what the form opened with.
const dateWasChanged = (editing, now, opened) => !editing || now !== opened;

// One sentence for "this date has passed, and here is what catching up will
// do", shared by the bill form and the income form so they describe the same
// mechanism in the same words. Returns "" when there is nothing to catch up.
function catchUpSentence(preview, { noun, amount, effect }) {
  if (!preview.count) return "";
  const each = Number.isFinite(amount) && amount > 0 ? ` of ${fmt(amount)}` : "";
  if (preview.count === 1) {
    return `The next time the app opens it will write down one ${noun}${each}, dated ${shortDay(preview.first)}, ${effect}.`;
  }
  return `That date has already passed. The next time the app opens it will write down ${preview.count} ${noun}s${each}${each ? " each" : ""}, dated ${shortDay(preview.first)} to ${shortDay(preview.last)}, ${effect}.`;
}

// What saving this bill will actually do, said before it does it. The form
// used to say nothing in either direction: nothing that a bill with no
// account is only a reminder (so two bills sat "due" from August to November
// with no charge ever written down), and nothing that fixing it by picking an
// account makes the catch-up loop log every month since, against a balance
// that was corrected by hand in the meantime and already includes them.
//
// A note, never a block. Catching up is right for someone who really was
// away for three months, so the form says what will happen and offers the one
// tap that avoids it. Same shape as updateIncomeAutoLogNote() below.
function updateSubAutoLogNote() {
  const note = $("subAutoLogNote");
  const nextBtn = $("subUseNextDateBtn");
  const accountId = $("sAccount").value;
  const date = $("sRenewal").value;
  const cycle = $("sCycle").value;
  let text = "";
  let warn = false;
  let nextDate = null;
  if (!$("sActive").checked) {
    text = "";
  } else if (!accountId) {
    text = "With no account chosen this is only a reminder. Nothing is written down as spending when it comes due.";
  } else if (bankReports(accountId)) {
    text = `Your bank tells the app what is charged to ${acctName(accountId)}, so nothing is written down until the real charge comes in. Then the amount here follows it${AUTO_LOG_BILLING_CYCLES.includes(cycle) ? ` and the date moves on.${date ? "" : " Add the date it is next due, so the app knows when to look."}` : "."}`;
  } else if (!date) {
    text = "Add the date it is next due, and the app will write the charge down for you each time.";
  } else if (!AUTO_LOG_BILLING_CYCLES.includes(cycle)) {
    text = "A bill with no set gap between charges is never written down on its own. Use Mark as paid each time it is charged.";
  } else {
    const preview = billCatchUp({ next_renewal: date, billing_cycle: cycle }, localDateISO());
    const debtId = $("sPaysDebt").value;
    const debt = debtId ? debts.find((d) => d.id === debtId) : null;
    const account = accounts.find((a) => a.id === accountId);
    const them = preview.count === 1 ? "it" : "them";
    // The sentence names what really happens to the money, which depends on
    // where it goes: out of a balance, onto a card, or toward a debt.
    const effect = debt
      ? `and pay ${them} toward ${debt.name} from ${acctName(accountId)}`
      : account?.linked_liability_id
        ? `and add ${them} to what you owe on ${acctName(accountId)}`
        : `and take ${them} out of ${acctName(accountId)}`;
    const amount = parseFloat($("sAmount").value);
    text = catchUpSentence(preview, { noun: debt ? "payment" : "charge", amount, effect });
    // payBillTowardDebt() pays the LESSER of the bill and what is owed, then
    // nothing, so a debt smaller than the payments being caught up takes less
    // than the sentence above would promise, and a cleared one takes none.
    const owed = debt ? Number(debt.balance) : null;
    if (debt && preview.count && !(owed > 0)) {
      text = `Nothing is owed on ${debt.name} right now, so when this comes due no money moves, the date just moves on.`;
    } else if (debt && preview.count && amount > 0 && owed < preview.count * amount) {
      text = `The next time the app opens it will pay the ${fmt(owed)} still owed on ${debt.name} from ${acctName(accountId)}, and nothing after that.`;
      if (preview.count > 1) {
        warn = true;
        nextDate = preview.next;
        text += " If your balance already includes it, use the next date instead.";
      }
    } else if (preview.count > 1) {
      // Only a run of more than one is the hazard. A single charge dated
      // today or yesterday is the feature doing its job.
      warn = true;
      nextDate = preview.next;
      text += " If your balance already includes them, use the next date instead.";
    }
  }
  note.textContent = text;
  note.classList.toggle("hidden", !text);
  note.classList.toggle("warn", warn);
  nextBtn.classList.toggle("hidden", !nextDate);
  nextBtn.dataset.date = nextDate || "";
  nextBtn.textContent = nextDate ? `Use the next date, ${shortDay(nextDate)}` : "";
}
$("subUseNextDateBtn").onclick = () => {
  const date = $("subUseNextDateBtn").dataset.date;
  if (!date) return;
  $("sRenewal").value = date;
  // Setting .value fires no event, so the note is refreshed by hand or it
  // would go on describing the date that was just replaced.
  updateSubAutoLogNote();
  $("sRenewal").focus();
};
for (const id of ["sAmount", "sRenewal"]) $(id).addEventListener("input", updateSubAutoLogNote);
// change as well as input: a select and a date picker report a mouse-driven
// choice as change, the same reason the income form listens for both.
for (const id of ["sRenewal", "sAccount", "sCycle", "sPaysDebt", "sActive"]) $(id).addEventListener("change", updateSubAutoLogNote);

$("saveSubBtn").onclick = async () => {
  const name = $("sName").value.trim();
  const amount = parseFloat($("sAmount").value);
  if (!name) { flagField("sName"); return toast("Service name required"); }
  if (!amount || amount <= 0) { flagField("sAmount"); return toast("Enter a valid amount"); }
  const row = {
    name, amount,
    category: $("sCategory").value.trim() || null,
    billing_cycle: $("sCycle").value,
    account_id: $("sAccount").value || null,
    is_active: $("sActive").checked,
    is_essential: $("sEssential").checked,
    notes: $("sNotes").value.trim() || null,
    pays_liability_id: $("sPaysDebt").value || null,
  };
  if (dateWasChanged(editingSub, $("sRenewal").value, subFormOpenedDate)) {
    row.next_renewal = $("sRenewal").value || null;
  }
  if (row.pays_liability_id) {
    const payer = accounts.find((a) => a.id === row.account_id);
    if (!payer || !payer.linked_asset_id) {
      flagField("sAccount", "Pick a checking or savings account to pay from.");
      return toast("A bill that pays down a debt needs a checking or savings account to pay from", "error");
    }
  }
  $("saveSubBtn").disabled = true;
  const q = editingSub
    ? sb.from("subscriptions").update(row).eq("id", editingSub.id)
    : sb.from("subscriptions").insert(row);
  const { error } = await q;
  $("saveSubBtn").disabled = false;
  if (error) { flagField("sName"); return toast(dbMessage(error)); }
  // Read BEFORE closing: closeSubForm() clears editingSub, so the toast below
  // tested a value that was always null and said "added" after every edit.
  const wasEdit = !!editingSub;
  closeSubForm();
  await loadSubscriptions();
  toast(wasEdit ? "Subscription/bill updated" : "Subscription/bill added");
};

// A subscription's amount/cycle is just a forecast (see networth.js) until
// an actual charge is logged - this is what turns "will cost $X/mo" into a
// real, dated expense that hits the linked account like any other purchase,
// through the exact same asset/liability-delta + negative-balance guard as
// quick-add. Operates on the saved editingSub, not unsaved form edits -
// Save first if you changed the amount or account.
$("markPaidBtn").onclick = async () => {
  if (!editingSub) return;
  const sub = editingSub;
  if (!sub.account_id) { flagField("sAccount"); return toast("Link an account to this subscription/bill first, then save, then mark as paid."); }
  const account = accounts.find((a) => a.id === sub.account_id);
  if (!account) { flagField("sAccount"); return toast("Linked account not found, pick one, save, then mark as paid."); }
  const amount = Number(sub.amount);
  const paymentType = account.type;
  // This cycle is TAKEN before anything is logged, through the same claim the
  // catch-up loop uses, so a charge the loop already wrote down (on another
  // device, or in this tab while the form sat open) cannot be written down a
  // second time here. A bill with no date, or on a cycle with no set gap, has
  // nothing to claim and nothing the loop would ever log on its own, so it
  // just logs.
  const nextRenewal = sub.next_renewal ? advanceRenewal(sub.next_renewal, sub.billing_cycle) : null;
  const claims = !!nextRenewal && nextRenewal !== sub.next_renewal;
  // The claim goes in the SAME transaction as the charge, so a charge that
  // cannot be written leaves the date exactly where it was, and nothing has to
  // be handed back afterwards.
  const claimSteps = claims ? [claimStep("subscriptions", sub.id, "next_renewal", sub.next_renewal, nextRenewal)] : [];
  const refused = async (error, message) => {
    if (error?.message === "money_stale") {
      closeSubForm();
      await loadSubscriptions();
      return toast("This bill was updated somewhere else, so nothing was logged. Open it again to see where it is now.", "error");
    }
    flagField("sAccount");
    return toast(message, "error");
  };
  if (sub.pays_liability_id) {
    const plan = payBillTowardDebt(sub, localDateISO());
    if (plan.blocked || plan.error) { flagField("sAccount"); return toast(plan.blocked || plan.error, "error"); }
    $("markPaidBtn").disabled = true;
    const { error, message } = await moneyTx([...claimSteps, ...plan.steps]);
    $("markPaidBtn").disabled = false;
    if (error) return refused(error, message);
    closeSubForm();
    await loadAssets(); await loadDebts(); await loadSubscriptions();
    return toast(plan.paid ? `Paid ${fmt(plan.paid)} toward ${debts.find((d) => d.id === sub.pays_liability_id)?.name || "the debt"}` : "Nothing is owed on that debt, so nothing was paid");
  }
  const assetErr = assetDeltaError([{ accountId: sub.account_id, paymentType, amount, sign: -1 }]);
  if (assetErr) { flagField("sAccount"); return toast(assetErr); }
  const limitErr = chargeRefusalReason([{ accountId: sub.account_id, amount, sign: +1 }]);
  if (limitErr) { flagField("sAccount"); return toast(limitErr); }

  const row = {
    amount, description: sub.name, merchant: sub.name,
    category: "Subscriptions", payment_type: paymentType,
    account_id: sub.account_id, occurred_at: localDateISO(),
    source: "manual",
  };
  $("markPaidBtn").disabled = true;
  const { error, message } = await moneyTx([
    ...claimSteps,
    { op: "insert", table: "expenses", row },
    ...chargeSteps(sub.account_id, amount, +1),
  ]);
  $("markPaidBtn").disabled = false;
  if (error) return refused(error, message);
  closeSubForm();
  await loadAssets(); await loadDebts(); await loadExpenses(); await loadSubscriptions();
  toast(nextRenewal && nextRenewal !== sub.next_renewal ? `Logged, renews ${nextRenewal}` : "Logged");
};

$("deleteSubBtn").onclick = async () => {
  if (!editingSub) return;
  if (!(await confirmModal("Its past charges stay in your history. You can undo this straight afterwards.",
      { title: `Delete ${editingSub.name}?` }))) return;
  const row = editingSub;
  closeSubForm();
  await deleteLeafRowWithUndo({
    table: "subscriptions", row, label: row.name,
    restoredMsg: "Subscription/bill restored",
    after: loadSubscriptions,
  });
};

// ---- INCOME SOURCES (structurally mirrors subscriptions above) -----------
function renderIncomeList() {
  const sorted = [...incomeSources].sort((a, b) => (b.is_active - a.is_active) || a.source.localeCompare(b.source));
  $("incomeList").innerHTML = sorted.length
    ? sorted.map((s) => `
      <div class="exp" data-income="${s.id}" style="${s.is_active ? "" : "opacity:.5"}">
        <div>
          <div>${esc(s.source)}${s.is_active ? "" : " · (inactive)"}</div>
          <div class="meta">${INCOME_CADENCE_LABEL[s.cadence] || cap(String(s.cadence).replace("_", " "))}${s.next_expected ? " · next " + s.next_expected : ""}${acctName(s.account_id) ? " · " + esc(acctName(s.account_id)) : ""}</div>
        </div>
        <span class="amt">${fmt(s.amount)}</span>
      </div>`).join("")
    : `<p class="muted">No income sources yet, add one above.</p>`;

  document.querySelectorAll("#incomeList [data-income]").forEach((el) => {
    el.onclick = () => {
      const src = incomeSources.find((x) => x.id === el.dataset.income);
      if (src) openIncomeForm(src);
    };
  });
}

// Pay the deposits already here show arriving, that is not a source yet.
function renderRegularIncome() {
  const found = loadFailedOutright("income") || !loadedOnce.has("income") ? [] : detectRegularIncome(accountActivity, incomeSources, localDateISO());
  $("regularIncomeCard").classList.toggle("hidden", !found.length);
  $("regularIncomeList").innerHTML = found.map((p, i) => `
    <button type="button" class="trip-row" data-regular="${i}">
      <span style="min-width:0"><span class="trip-name">${esc(p.source)}</span><br><span class="meta">${INCOME_CADENCE_LABEL[p.cadence]}, last on ${p.last}${acctName(p.accountId) ? " into " + esc(acctName(p.accountId)) : ""}</span></span>
      <span class="amt" style="color:var(--accent)">${fmt(p.amount)} · Add</span>
    </button>`).join("");
  document.querySelectorAll("#regularIncomeList [data-regular]").forEach((el) => {
    el.onclick = () => {
      const p = found[Number(el.dataset.regular)];
      openIncomeForm(null);
      $("incSource").value = p.source;
      $("incAmount").value = p.amount;
      $("incCadence").value = p.cadence;
      $("incSemimonthlyDay1").value = p.day1 ?? "";
      $("incSemimonthlyDay2").value = p.day2 ?? "";
      $("incNextExpected").value = p.next;
      $("incAccount").value = p.accountId ?? "";
      updateIncomeSemimonthlyVisibility();
      updateIncomeFieldHighlighting();
    };
  });
}

function updateIncomeSemimonthlyVisibility() {
  $("incomeSemimonthlyRow").classList.toggle("hidden", $("incCadence").value !== "semimonthly");
}
fillEnumSelect($("incCadence"), INCOME_CADENCE_LABEL);
fillEnumSelect($("sCycle"), BILLING_CYCLE_LABEL);
$("incCadence").addEventListener("change", updateIncomeSemimonthlyVisibility);

const openNewIncomeForm = () => openIncomeForm(null);
$("addIncomeBtn").onclick = openNewIncomeForm;
$("cancelIncomeBtn").onclick = closeIncomeForm;

function openIncomeForm(src) {
  editingIncome = src;
  $("incomeFormTitle").textContent = src ? "Edit income source" : "New income source";
  $("incSource").value = src?.source ?? "";
  $("incAmount").value = src?.amount ?? "";
  $("incCadence").value = src?.cadence ?? "monthly";
  $("incSemimonthlyDay1").value = src?.semimonthly_day_1 ?? "";
  $("incSemimonthlyDay2").value = src?.semimonthly_day_2 ?? "";
  $("incNextExpected").value = src?.next_expected ?? "";
  incomeFormOpenedDate = $("incNextExpected").value;
  incomeFormOpenedActive = src ? !!src.is_active : true;
  $("incAccount").value = src?.account_id ?? "";
  $("incActive").checked = src ? !!src.is_active : true;
  $("incNotes").value = src?.notes ?? "";
  $("deleteIncomeBtn").classList.toggle("hidden", !src);
  updateIncomeSemimonthlyVisibility();
  updateIncomeFieldHighlighting();
  $("incomeForm").classList.remove("hidden");
  $("incomeForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
}
function closeIncomeForm() { $("incomeForm").classList.add("hidden"); editingIncome = null; }
// Same reason as subFormOpenedDate: the catch-up loop moves next_expected on
// by itself, and a form opened before that must not move it back.
let incomeFormOpenedDate = "";
let incomeFormOpenedActive = true;

// Same live "still empty" red border as REQUIRED_QUICK_ADD_FIELDS and
// REQUIRED_HOLDING_FIELDS - this form had neither, so nothing on it showed
// as required until a rejected Save said so in a toast.
//
// The two semimonthly day fields are checked separately rather than sitting
// in the list: they are required only for that one cadence, and painting a
// red border on a row that is currently hidden would flag a field the user
// cannot even see.
const REQUIRED_INCOME_FIELDS = ["incSource", "incAmount"];
function updateIncomeFieldHighlighting() {
  for (const id of REQUIRED_INCOME_FIELDS) {
    $(id).classList.toggle("field-required", !$(id).value.trim());
  }
  const semimonthly = $("incCadence").value === "semimonthly";
  for (const id of ["incSemimonthlyDay1", "incSemimonthlyDay2"]) {
    $(id).classList.toggle("field-required", semimonthly && !$(id).value);
  }
  updateIncomeAutoLogNote();
}

// next_expected and account_id are deliberately NOT required to save: a
// source with neither still counts for hasAnyIncome() and the Q&A,
// which is a real thing to want ("I earn this, but do not touch my
// balances"). But autoLogDueIncome() skips any source missing either one, so
// leaving them blank silently disables the one thing this form promises -
// the exact silent-no-op class of bug the project notes already record two of.
// Stating the consequence keeps the legitimate state available without
// letting it fail quietly.
//
// It has a second job, added with the Finish setting up strip, and it is the
// same one updateSubAutoLogNote() has: once both are filled in and the date
// has already passed, the next open adds every pay day since. For pay that
// really was missed that is right; for a balance already corrected by hand it
// counts the same money twice, so the form says how many and offers the next
// date instead.
function updateIncomeAutoLogNote() {
  const note = $("incomeAutoLogNote");
  const nextBtn = $("incomeUseNextDateBtn");
  const date = $("incNextExpected").value;
  const accountId = $("incAccount").value;
  const missing = [];
  if (!date) missing.push("the next pay day");
  if (!accountId) missing.push("an account");
  let text = "";
  let warn = false;
  let nextDate = null;
  if (missing.length) {
    text = `Add ${missing.join(" and ")}, and the app will add this money for you each time it arrives. Left blank, it is only a note and no money is ever added anywhere.`;
  } else if ($("incActive").checked && bankReports(accountId)) {
    text = `Your bank reports ${acctName(accountId)}, so each deposit is read from there and the app adds nothing itself. The forecast on Plan uses this.`;
  } else if ($("incActive").checked) {
    const cadence = $("incCadence").value;
    const preview = incomeCatchUp({
      next_expected: date, cadence,
      semimonthly_day_1: parseInt($("incSemimonthlyDay1").value, 10) || null,
      semimonthly_day_2: parseInt($("incSemimonthlyDay2").value, 10) || null,
    }, localDateISO());
    text = catchUpSentence(preview, {
      noun: "deposit",
      amount: parseFloat($("incAmount").value),
      effect: `and add ${preview.count === 1 ? "it" : "them"} to ${acctName(accountId)}`,
    });
    if (preview.count > 1) {
      warn = true;
      nextDate = preview.next;
      text += " If your balance already includes them, use the next date instead.";
    }
  }
  note.textContent = text;
  note.classList.toggle("hidden", !text);
  note.classList.toggle("warn", warn);
  nextBtn.classList.toggle("hidden", !nextDate);
  nextBtn.dataset.date = nextDate || "";
  nextBtn.textContent = nextDate ? `Use the next date, ${shortDay(nextDate)}` : "";
}
$("incomeUseNextDateBtn").onclick = () => {
  const date = $("incomeUseNextDateBtn").dataset.date;
  if (!date) return;
  $("incNextExpected").value = date;
  updateIncomeFieldHighlighting(); // refreshes the note too, since .value fires no event
  $("incNextExpected").focus();
};
$("incActive").addEventListener("change", updateIncomeAutoLogNote);

for (const id of [...REQUIRED_INCOME_FIELDS, "incSemimonthlyDay1", "incSemimonthlyDay2", "incNextExpected"]) {
  $(id).addEventListener("input", updateIncomeFieldHighlighting);
}
// change, not input: a <select> and a date picker both report a mouse-driven
// choice as change, and incNextExpected needs both (typed vs. picked).
for (const id of ["incCadence", "incAccount", "incNextExpected"]) {
  $(id).addEventListener("change", updateIncomeFieldHighlighting);
}

$("saveIncomeBtn").onclick = async () => {
  updateIncomeFieldHighlighting();
  const source = $("incSource").value.trim();
  const amount = parseFloat($("incAmount").value);
  if (!source) { flagField("incSource", "Give this income source a name."); return toast("Source required", "error"); }
  if (!amount || amount <= 0) { flagField("incAmount", "Enter an amount greater than 0."); return toast("Enter a valid amount", "error"); }
  const cadence = $("incCadence").value;
  let semimonthlyDay1 = null;
  let semimonthlyDay2 = null;
  if (cadence === "semimonthly") {
    semimonthlyDay1 = parseInt($("incSemimonthlyDay1").value, 10) || null;
    semimonthlyDay2 = parseInt($("incSemimonthlyDay2").value, 10) || null;
    // Range-checked, not just present. This used to test only truthiness, so
    // a typed -3 passed (parseInt gives -3, which is truthy) and
    // advanceIncomeDate then produced the malformed string "2026-09--3" for
    // a `date` column. The identical field on the liability form has always
    // been validated this way; the income form simply never was.
    for (const [label, v, id] of [["First pay day", semimonthlyDay1, "incSemimonthlyDay1"],
                                  ["Second pay day", semimonthlyDay2, "incSemimonthlyDay2"]]) {
      if (v !== null && (!Number.isInteger(v) || v < 1 || v > 31)) {
        flagField(id, "Enter a day of the month from 1 to 31.");
        return toast(`${label} must be a day from 1 to 31`, "error");
      }
    }
    if (!semimonthlyDay1 || !semimonthlyDay2) {
      flagField(["incSemimonthlyDay1", "incSemimonthlyDay2"]);
      return toast("Enter both pay days for a semimonthly source");
    }
  }
  const row = {
    source, amount, cadence,
    semimonthly_day_1: semimonthlyDay1,
    semimonthly_day_2: semimonthlyDay2,
    account_id: $("incAccount").value || null,
    notes: $("incNotes").value.trim() || null,
  };
  if (dateWasChanged(editingIncome, $("incNextExpected").value, incomeFormOpenedDate)) {
    row.next_expected = $("incNextExpected").value || null;
  }
  // The same for Active, which the loop also writes: a one-off deposit is
  // claimed by switching it OFF the moment it is added. A form opened before
  // that and saved untouched would switch it back on, and the next load would
  // add the same money again.
  if (!editingIncome || $("incActive").checked !== incomeFormOpenedActive) {
    row.is_active = $("incActive").checked;
  }
  $("saveIncomeBtn").disabled = true;
  const q = editingIncome
    ? sb.from("income").update(row).eq("id", editingIncome.id)
    : sb.from("income").insert(row);
  const { error } = await q;
  $("saveIncomeBtn").disabled = false;
  if (error) { flagField("incSource"); return toast(dbMessage(error)); }
  // Read before closing, for the reason saveSubBtn records: the close clears
  // editingIncome, so this toast said "added" after every edit.
  const wasEdit = !!editingIncome;
  closeIncomeForm();
  await loadIncome();
  toast(wasEdit ? "Income source updated" : "Income source added");
};

$("deleteIncomeBtn").onclick = async () => {
  if (!editingIncome) return;
  if (!(await confirmModal("Deposits already logged from it stay in your history. You can undo this straight afterwards.",
      { title: `Delete ${editingIncome.source}?` }))) return;
  const row = editingIncome;
  closeIncomeForm();
  await deleteLeafRowWithUndo({
    table: "income", row, label: row.source,
    restoredMsg: "Income source restored",
    after: loadIncome,
  });
};

// ---- PROFILE (feeds discount matching) -------------------------------------
// Graduation year and school only mean anything for a current student, so the
// pair is revealed by status rather than always asked. Graduation year is the
// one that does real work: qualificationsFor() drops "student" once it has
// passed, which is what stops a stale profile being shown student pricing
// that verification would reject.
function toggleStudentFields() {
  $("pStudentFields").classList.toggle("hidden", $("pStatus").value !== "student");
}
$("pStatus").onchange = toggleStudentFields;

async function loadProfile() {
  // A profile row is auto-created on sign-up by the DB trigger; fetch it.
  const { data, error } = await sb.from("profiles").select("*").eq("id", userId).maybeSingle();
  if (noteLoad("profile", error)) profile = data || null;
}
const PROFILE_NOT_LOADED = "Your details have not loaded, so they cannot be changed yet. Check your connection, then close this and open it again.";



$("profileBtn").onclick = async () => {
  // Blank boxes for a profile that did not load look like a profile with
  // nothing in it, and Save then wrote those blanks over everything. The
  // sheet still opens, because Sign out is in it.
  if (!loadedOnce.has("profile")) await loadProfile();
  if (!loadedOnce.has("profile")) toast(PROFILE_NOT_LOADED, "error");
  $("pEmail").value = userEmail ?? "";
  $("pName").value = profile?.display_name ?? "";
  $("pStatus").value = profile?.status ?? "other";
  $("pMilitary").checked = !!profile?.is_military;
  $("pFirstResponder").checked = !!profile?.is_first_responder_healthcare;
  $("pBirthYear").value = profile?.birth_year ?? "";
  $("pOccupation").value = profile?.occupation ?? "";
  $("pEmployer").value = profile?.employer ?? "";
  $("pGradYear").value = profile?.graduation_year ?? "";
  $("pSchool").value = profile?.school ?? "";
  toggleStudentFields();
  $("pHousing").value = profile?.housing_status ?? "";
  $("pEmployment").value = profile?.employment_status ?? "";
  $("pHouseholdSize").value = profile?.household_size ?? "";
  $("pDependents").value = profile?.dependents ?? "";
  $("pGoals").value = profile?.financial_goals ?? "";
  $("pNotes").value = profile?.notes ?? "";
  openModal("profileModal");
};
$("profileClose").onclick = () => closeModal("profileModal");
$("openPrivacyBtn").onclick = () => {
  openModal("privacyModal");
  renderBackupLine();
  // Fresh, because the sheet states a fact about last night and the copy
  // loaded at startup may be from yesterday on an icon left open.
  loadAgentRunStatus().then(renderBackupLine);
};

// The backup job (tools/backup-database.mjs) reports to agent_run_status as
// "backup": ok, degraded (it fell back to its built-in table list, so a table
// added recently could be missing) or failed. A failed run records when it
// failed, not when the last good copy was made, so it says only that.
const BACKUP_LATE_MS = 36 * 3600 * 1000; // daily, with room for a late night
function backupLineText(row, now = Date.now()) {
  if (!row?.ran_at) return "";
  const when = timeAgo(row.ran_at);
  if (row.status === "failed") return `The latest daily copy, ${when}, did not finish, so the newest complete copy is older than that.`;
  const late = now - new Date(row.ran_at).getTime() > BACKUP_LATE_MS;
  if (late) return `The latest copy was saved ${when}, so the daily copy seems to have stopped.`;
  if (row.status === "degraded") return `The latest copy was saved ${when}, though it may have missed something added to the app recently.`;
  return `The latest copy was saved ${when}.`;
}
function renderBackupLine() {
  const el = $("privacyBackupLine");
  el.textContent = backupLineText(agentRunStatus.backup);
  el.classList.toggle("hidden", !el.textContent);
}
$("privacyClose").onclick = () => closeModal("privacyModal");
$("openTermsBtn").onclick = () => openModal("termsModal");
$("termsClose").onclick = () => closeModal("termsModal");

// ---- FINISH SETTING UP, AND THE MONTHLY BALANCE CHECK-IN -----------------
// Two things with one cause. This app only knows what is typed into it, and
// what it does on its own (writing a bill down when it is due, adding pay
// when it arrives) only runs once a bill or a source has an account and a
// date. Measured across every account on 2026-11-12: two logged expenses and
// six balance corrections in total, and on the busiest account two bills
// "due" since August plus an income source, none attached to anything. All of
// it was set up, none of it could run, and no screen said so.
//
// The strip says so. The check-in is the other half: for anyone who would
// rather correct a balance once a month than write down every purchase, that
// IS the way this app is used, so it gets a real sheet and a date instead of
// six separate trips into six account panels.
let setupReady = false;   // true once init() has loaded everything the strip reads
let setupItemsShown = []; // what is drawn, so a click can find its action by index
let setupStripSignature = null; // what the drawn rows say, so an identical redraw is skipped
let checkinRowsShown = [];

// Every balance a person types in by hand, which is exactly the set that
// drifts. Left out, on purpose: anything priced from the market and any
// account holding positions (investmentLiveValues() is the same set the net
// worth figure treats as price-driven, and a figure typed there is overwritten
// on the next load), and a car the app already works out the value of.
// Archived accounts and anything with a delete pending are already gone,
// because both lists come through the helpers every total uses.
function handTypedBalances() {
  const live = investmentLiveValues();
  const day = (stamp) => (stamp ? localDateISO(new Date(stamp)) : null);
  const rows = [];
  for (const a of topLevelAssets()) {
    if (live.has(a.id)) continue;
    if (a.type === "vehicle" && estimateValue(a.purchase_price, a.purchase_date, a.depreciation_rate) !== null) continue;
    rows.push({ kind: "asset", id: a.id, name: a.name, current: Number(a.value || 0), changedOn: day(a.updated_at) });
  }
  for (const d of countableDebts()) {
    rows.push({ kind: "debt", id: d.id, name: d.name, current: Number(d.balance || 0), changedOn: day(d.updated_at) });
  }
  return rows;
}

// "Netflix", "Netflix and Rent", "Netflix, Rent and 2 more". A strip row is
// one line on a phone, so it names enough to be recognised and counts the rest.
function nameList(names) {
  if (names.length <= 2) return names.join(" and ");
  return `${names.slice(0, 2).join(", ")} and ${names.length - 2} more`;
}
// "an account to pay from and the date it is next due".
const andList = (parts) => (parts.length <= 1 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);
// Short and stable, so "Not now" is forgotten the moment the set of things it
// was said about changes: a third bill left without an account raises the row
// again even though two were put aside last week.
const setupKey = (prefix, rows) => `${prefix}:${rows.map((r) => String(r.id).slice(0, 8)).sort().join("+")}`;

const BILL_NEEDS = {
  no_account: "an account to pay from",
  no_date: "the date it is next due",
  account_gone: "a new account, the one it used is no longer here",
};
const INCOME_NEEDS = {
  no_account: "an account to go into",
  no_date: "the next pay day",
  account_gone: "a new account to go into, the one it used is no longer here",
  no_pay_days: "both of its pay days",
};

function setupItems() {
  const today = localDateISO();
  const items = [];

  // Someone who has only the Cash account the app made for them, and has not
  // written anything down. Past that point they have either added an account
  // or shown they are happy tracking cash, and neither needs telling.
  const open = accounts.filter((a) => !a.archived_at);
  if (open.length && open.every((a) => a.type === "cash") && !allExpenses.length) {
    items.push({
      key: "first-account",
      title: "Add the account you use most",
      detail: "A checking account or a card. It is what lets the app keep a balance for you.",
      action: "Add an account",
      run: () => {
        showSubTabFor("logSubOverview");
        if ($("acctForm").classList.contains("hidden")) $("addAcctBtn").click();
        $("acctForm").scrollIntoView({ behavior: "smooth", block: "nearest" });
      },
    });
  }

  // billAutoLogBlocker() is the loop's own skip test, so a bill is listed here
  // for exactly the reason the loop would pass over it. Only the reasons a
  // person can clear are raised: a bill switched off, or one on a schedule
  // with no set gap, is the user's own choice and not something to fix.
  const stuckBills = subscriptions
    .map((sub) => ({ sub, why: billAutoLogBlocker(sub, accounts) }))
    .filter((b) => FIXABLE_BLOCKERS.has(b.why));
  if (stuckBills.length) {
    const first = stuckBills[0];
    const one = stuckBills.length === 1;
    // What to fill in comes from billMissing(), which lists every gap, so a
    // bill short of both an account and a date is told about both at once.
    const firstNeeds = billMissing(first.sub, accounts);
    const allNeeds = [...new Set(stuckBills.flatMap((b) => billMissing(b.sub, accounts)))];
    items.push({
      key: setupKey("bills", stuckBills.map((b) => b.sub)),
      title: one ? `${first.sub.name} is only a reminder right now` : `${stuckBills.length} bills are only reminders right now`,
      detail: one
        ? `It needs ${andList(firstNeeds.map((n) => BILL_NEEDS[n]))} before the app can write its charge down for you.`
        : `${nameList(stuckBills.map((b) => b.sub.name))}. Each needs ${allNeeds.length === 1 ? BILL_NEEDS[allNeeds[0]] : "an account to pay from and a next date"} before the app can write the charge down for you.`,
      action: one ? "Fix it" : "Fix the first",
      run: () => {
        showSubTabFor("logSubBills");
        openSubForm(first.sub);
        flagField(firstNeeds.map((n) => (n === "no_date" ? "sRenewal" : "sAccount")));
      },
    });
  }

  const stuckIncome = incomeSources
    .map((src) => ({ src, why: incomeAutoLogBlocker(src, accounts) }))
    .filter((b) => FIXABLE_BLOCKERS.has(b.why));
  if (stuckIncome.length) {
    const first = stuckIncome[0];
    const one = stuckIncome.length === 1;
    const firstNeeds = incomeMissing(first.src, accounts);
    const allNeeds = [...new Set(stuckIncome.flatMap((b) => incomeMissing(b.src, accounts)))];
    const fieldFor = { no_account: ["incAccount"], account_gone: ["incAccount"], no_date: ["incNextExpected"], no_pay_days: ["incSemimonthlyDay1", "incSemimonthlyDay2"] };
    items.push({
      key: setupKey("income", stuckIncome.map((b) => b.src)),
      title: one ? `${first.src.source} is not being added to any balance` : `${stuckIncome.length} kinds of income are not being added to any balance`,
      detail: one
        ? `It needs ${andList(firstNeeds.map((n) => INCOME_NEEDS[n]))} before the app can add it for you when it arrives.`
        : `${nameList(stuckIncome.map((b) => b.src.source))}. Each needs ${allNeeds.length === 1 ? INCOME_NEEDS[allNeeds[0]] : "an account to go into and a next pay day"} before the app can add it for you.`,
      action: one ? "Fix it" : "Fix the first",
      run: () => {
        showSubTabFor("logSubIncome");
        openIncomeForm(first.src);
        flagField(firstNeeds.flatMap((n) => fieldFor[n]));
      },
    });
  }

  items.push(...bankSetupItems());

  const due = checkinDue({ rows: handTypedBalances(), lastChecked: profile?.balances_checked_at ?? null, today });
  if (due) {
    items.push({
      // Keyed by month, so putting it aside lasts until the next one.
      key: `checkin:${today.slice(0, 7)}`,
      title: due.never
        ? "Check your balances against your bank"
        : `It has been ${sinceWords(due.days)} since you checked your balances`,
      detail: due.never
        ? `Some of these figures have not changed in ${sinceWords(due.days)}. A look once a month keeps them matching your bank.`
        : "A look once a month keeps the figures here matching your bank.",
      action: "Check balances",
      run: () => openCheckin(),
    });
  }
  return items;
}

const setupDismissed = (key) => prefGet(`setupDismissed:${key}`) === "1";

function renderSetupStrip() {
  const strip = $("setupStrip");
  if (!strip) return;
  // Nothing before init() has finished: half-loaded data reads as "nothing is
  // set up", which is the one thing this must never say by mistake.
  // The same goes for a list that failed to load.
  const items = setupReady && MONEY_LOADS.every((n) => loadedOnce.has(n))
    ? setupItems().filter((it) => !setupDismissed(it.key)) : [];
  setupItemsShown = items;
  strip.classList.toggle("hidden", !items.length);
  $("navLogTodo").classList.toggle("hidden", !items.length);
  // Six loaders and the five-minute price tick all call this. Rebuilding
  // identical rows replaced the button someone had tabbed to and dropped
  // their focus, so the list is only rewritten when what it says changed.
  // setupItemsShown is still refreshed above, so a press runs today's action.
  const signature = items.map((it) => `${it.key}|${it.title}|${it.detail}|${it.action}`).join("\n");
  if (signature === setupStripSignature) return;
  setupStripSignature = signature;
  $("setupStripList").innerHTML = items.map((it, i) => `
    <li class="setup-item">
      <div class="setup-text"><strong>${esc(it.title)}</strong><span>${esc(it.detail)}</span></div>
      <div class="setup-actions">
        <button type="button" class="btn-sm" data-setup-run="${i}">${esc(it.action)}</button>
        <button type="button" class="secondary btn-sm" data-setup-dismiss="${i}" aria-label="Not now, hide: ${esc(it.title)}">Not now</button>
      </div>
    </li>`).join("");
}

// ---- THE DOTS BESIDE PLAN, INVESTMENTS AND REPORTS ------------------------
// Each line is one thing worth a dot: what is on the page now (keys), the card
// that shows it, and the tabs that lead there. The dot goes once that card has
// been on screen, not when the page is opened, because a new recap can be a
// long way down, or on the half of Investments that is not showing. What has
// been seen is kept on this device, for each person who signs in on it.
const TAB_NEWS = [
  { name: "budgets", card: "budgetsCard", dots: ["navPlanDot"], keys: () => budgetKeys(budgetWarnings, budgetWarningsMonth) },
  { name: "goals", card: "sinkingFundsCard", dots: ["navPlanDot"], keys: () => goalKeys(sinkingFundStatus(sinkingFunds)) },
  { name: "recap", card: "dailyRecapCard", dots: ["navInvestDot", "investMarketDot"], keys: () => [latestRecap(dailyRecaps)?.tradeDate] },
  { name: "note", card: "portfolioRecapCard", dots: ["navInvestDot", "investPortfolioDot"], keys: () => [shownPortfolioNote()?.trade_date] },
  { name: "report", card: "insightsCard", dots: ["navReportsDot"], keys: () => [monthlyReport?.period] },
];
const cardsOnScreen = new Set();
const seenThisVisit = new Map(); // stands in when the browser blocks storage

function renderTabDots() {
  if (!setupReady) return; // half-loaded data would light or clear a dot by mistake
  const lit = new Set();
  for (const news of TAB_NEWS) {
    const keys = news.keys().filter(Boolean);
    if (!keys.length) continue;
    const pref = `tabSeen:${news.name}:${userId}`;
    let seen = null;
    try { seen = JSON.parse(prefGet(pref)); } catch { /* unreadable, so nothing is known to be seen */ }
    if (!Array.isArray(seen)) seen = seenThisVisit.get(pref) || [];
    if (cardsOnScreen.has(news.card) && !document.hidden) {
      const now = rememberSeen(keys, seen);
      if (now !== seen) { prefSet(pref, JSON.stringify(now)); seenThisVisit.set(pref, now); }
      seen = now;
    }
    if (unseenKeys(keys, seen).length) news.dots.forEach((id) => lit.add(id));
  }
  for (const id of new Set(TAB_NEWS.flatMap((n) => n.dots))) $(id).classList.toggle("hidden", !lit.has(id));
}

// The bottom margin leaves out the strip a phone's tab bar covers, and a little
// more, so a card counts once its heading can be read. A hidden page or half
// never counts, because nothing in it is drawn.
const cardWatcher = new IntersectionObserver((entries) => {
  for (const e of entries) cardsOnScreen[e.isIntersecting ? "add" : "delete"](e.target.id);
  renderTabDots();
}, { rootMargin: "0px 0px -120px 0px" });
for (const news of TAB_NEWS) cardWatcher.observe($(news.card));

// One delegated listener: the rows are rebuilt on every render, so a handler
// bound to a row would be gone the next time anything loaded.
$("setupStripList").addEventListener("click", (ev) => {
  const runBtn = ev.target.closest("[data-setup-run]");
  if (runBtn) { setupItemsShown[Number(runBtn.dataset.setupRun)]?.run(); return; }
  const dismissBtn = ev.target.closest("[data-setup-dismiss]");
  if (!dismissBtn) return;
  const item = setupItemsShown[Number(dismissBtn.dataset.setupDismiss)];
  if (!item) return;
  // This device only, like the remembered tab: it is a "stop showing me this
  // here", not a fact about the account, and it must never hide the same row
  // from another person signed in to the same household's data elsewhere.
  prefSet(`setupDismissed:${item.key}`, "1");
  renderSetupStrip();
  // The button that was pressed no longer exists, so focus would fall back to
  // the top of the page. Hand it to the next row, or to the page's own tabs.
  (document.querySelector("#setupStripList [data-setup-run]")
    || document.querySelector("#logSubTabs .subtab-pill"))?.focus();
});

function renderCheckinLine() {
  const el = $("checkinLastLine");
  if (!el) return;
  if (!setupReady) { el.textContent = ""; return; } // the profile may not have arrived yet
  const last = profile?.balances_checked_at;
  if (!last) { el.textContent = "Not checked against your bank yet"; return; }
  const days = daysBetweenISO(last, localDateISO());
  el.textContent = days == null || days <= 0 ? "Balances checked today" : `Balances last checked ${sinceWords(days)} ago`;
}

function checkinRowHtml(row, today) {
  const days = row.changedOn ? daysBetweenISO(row.changedOn, today) : null;
  const age = days == null ? "" : days <= 0 ? ", changed today" : `, last changed ${sinceWords(days)} ago`;
  const holds = row.kind === "asset" ? `The app has ${fmt(row.current)}` : `The app has ${fmt(row.current)} owed`;
  return `
    <div class="checkin-item">
      <label for="checkin-${row.id}">${esc(row.name)}<small>${holds}${age}</small></label>
      <input id="checkin-${row.id}" type="number" step="0.01" inputmode="decimal" autocomplete="off" />
    </div>`;
}

function drawCheckinRows() {
  const today = localDateISO();
  const rows = handTypedBalances();
  checkinRowsShown = rows;
  const group = (title, list) => (list.length ? `<h3>${title}</h3>${list.map((r) => checkinRowHtml(r, today)).join("")}` : "");
  $("checkinList").innerHTML = rows.length
    ? group("What you have", rows.filter((r) => r.kind === "asset")) + group("What you owe", rows.filter((r) => r.kind === "debt"))
    : `<p class="muted">There is nothing to check yet. Add an account first, and it will be listed here.</p>`;
  $("checkinSave").classList.toggle("hidden", !rows.length);
  // Saying what is missing, and why, so its absence does not read as the app
  // having lost an account.
  const listed = new Set(rows.filter((r) => r.kind === "asset").map((r) => r.id));
  const leftOut = topLevelAssets().filter((a) => !listed.has(a.id)).length;
  $("checkinLeftOut").textContent = leftOut
    ? `${leftOut} ${leftOut === 1 ? "thing is" : "things are"} not listed because the app works ${leftOut === 1 ? "its" : "their"} value out for you, from market prices or from a car's age.`
    : "";
  $("checkinLeftOut").classList.toggle("hidden", !leftOut);
}

async function openCheckin() {
  // Fresh figures first. A correction is stored as the DIFFERENCE from what
  // the app held, so one measured from a figure another device has since
  // changed would undo to the wrong place.
  await Promise.all([loadAssets(), loadDebts()]);
  drawCheckinRows();
  openModal("checkinModal");
  // Not awaited: the sheet is usable at once, and the line arrives after.
  loadCheckinBooks();
}

// Whether each balance adds up with its history: what it was when the app
// started keeping earlier versions, plus every record since, against what it
// is now. The database works it out (reconcile_balances, 89), as the person
// asking, so only their own balances come back. The server runs the same
// check every night for everyone, but only a count reaches the status table
// every user can read; this is where a person can see their own.
//
// A difference means a balance changed with nothing recorded to explain it.
// Correcting the figure here would not fix that, because a correction is
// itself recorded, so the line asks for a report instead of suggesting one.
async function loadCheckinBooks() {
  const el = $("checkinBooks");
  el.classList.remove("hidden");
  el.innerHTML = `<p class="muted">Checking your history...</p>`;
  const { data, error } = await sb.rpc("reconcile_balances");
  if (error) { renderLoadError("checkinBooks", error, loadCheckinBooks); return; }
  el.innerHTML = checkinBooksHtml(data || []);
  el.classList.toggle("hidden", !el.innerHTML);
}

function checkinBooksHtml(rows) {
  if (!rows.length) return "";
  const off = rows.filter((r) => Math.abs(Number(r.difference)) >= 0.005);
  if (!off.length) {
    return `<p class="muted">Your history checks out: every balance here matches what your records say happened to it.</p>`;
  }
  const nameOf = (r) => (r.balance_table === "assets" ? assets : debts).find((x) => x.id === r.balance_id)?.name || "A balance";
  const lines = off.map((r) => {
    const d = Number(r.difference);
    const owed = r.balance_table === "liabilities";
    return `<li>${esc(nameOf(r))} ${owed ? "owes" : "holds"} ${fmt(Math.abs(d))} ${d > 0 ? "more" : "less"} than its history adds up to.</li>`;
  }).join("");
  return `<p><strong>${off.length === 1 ? "One balance does not" : `${off.length} balances do not`} match ${off.length === 1 ? "its" : "their"} history.</strong></p>`
    + `<ul style="margin:var(--sp-1) 0;padding-left:var(--sp-6)">${lines}</ul>`
    + `<p class="muted">Something changed ${off.length === 1 ? "it" : "them"} without a record, which should not happen. Please report it with Feedback, at the top of any page. Correcting the figure here will not clear this.</p>`;
}
$("checkinOpenBtn").onclick = () => openCheckin();
$("checkinClose").onclick = () => closeModal("checkinModal");

$("checkinSave").onclick = async () => {
  // Every cheap rejection first, across the whole sheet, so nothing is
  // written until all of it can be. A blank box means "that one is right".
  const changes = [];
  for (const row of checkinRowsShown) {
    const input = $(`checkin-${row.id}`);
    // A number box that holds text it cannot read reports its value as "",
    // which is indistinguishable from a box left blank on purpose. Safari
    // lets "2,350" or "$2350" be typed into one, so a real correction was
    // skipped as "that one is right" and the day stamped as checked anyway.
    if (input && input.validity && input.validity.badInput) {
      const msg = "Type the figure as a plain number, like 2350.50, with no commas or $ sign.";
      flagField(input.id, msg);
      return toast(`Could not read the figure for ${row.name}`, "error");
    }
    const raw = input ? input.value.trim() : "";
    if (!raw) continue;
    const value = parseFloat(raw);
    const target = row.kind === "asset" ? assets.find((a) => a.id === row.id) : debts.find((d) => d.id === row.id);
    if (!target) {
      // Deleted or archived on another device while this sheet was open.
      flagField(input.id, "This is no longer here. Close this and open it again.");
      return toast(`${row.name} is no longer here`, "error");
    }
    const refusal = row.kind === "asset" ? assetBalanceRefusal(target, value) : owedBalanceRefusal(target, value);
    if (refusal) { flagField(input.id, refusal); return toast(refusal, "error"); }
    changes.push({ row, target, value, input });
  }

  // The one confirmation is the LAST gate, after everything that can simply
  // be refused: an extra or a missing digit turns $5,000 into $50,000 or $500,
  // and from here it would go straight into net worth and its history.
  const odd = changes.filter((c) => balanceJumpLooksWrong(c.row.current, c.value));
  if (odd.length) {
    const lines = odd.map((c) => `${c.row.name}, from ${fmt(c.row.current)} to ${fmt(c.value)}`).join(". ");
    const ok = await confirmModal(
      `${lines}. That is a big jump. If it is right, carry on, this is only here to catch an extra or a missing digit.`,
      { title: odd.length === 1 ? "Check this figure" : "Check these figures", confirmLabel: "Yes, that is correct", danger: false }
    );
    if (!ok) return;
  }

  let updated = 0;
  for (const c of changes) {
    const result = c.row.kind === "asset" ? await setAssetBalance(c.target, c.value) : await setOwedBalance(c.target, c.value);
    if (result.error) {
      // The ones before this are saved and stay saved; the setters keep the
      // cache in step, so pressing Save again finds nothing left to do for
      // them and only retries from here.
      flagField(c.input.id, "This one could not be saved. Nothing after it was changed.");
      await Promise.all([loadAssets(), loadDebts(), loadAccountActivity()]);
      renderRecentTransactions();
      return toast(`Could not save ${c.row.name}. ${result.error}`, "error");
    }
    if (result.changed) updated++;
  }

  // Stamped even when nothing changed. "I looked, and it was all right" is
  // the answer this exists to record, and it is the common one.
  const today = localDateISO();
  const { error } = await sb.from("profiles").upsert({ id: userId, balances_checked_at: today }, { onConflict: "id" });
  if (error) {
    console.warn("balance check-in: could not record the date", error);
    toast("Your balances were saved, but the app could not note that you checked them, so it may ask again.", "error");
  } else {
    profile = { ...(profile || {}), balances_checked_at: today };
  }
  await Promise.all([loadAssets(), loadDebts(), loadAccountActivity()]);
  renderRecentTransactions();
  renderCheckinLine();
  renderSetupStrip();
  closeModal("checkinModal");
  if (!error) toast(updated ? `Balances checked, ${updated} updated` : "Balances checked, nothing needed changing");
};

// ---- CONNECTED BANKS --------------------------------------------------------
// Purchases read from the person's own bank. They sign in on the provider's
// page, the Worker (server/bank.js) keeps the key that can only READ, and what
// it brings back waits in a list until it is added here. bank.js decides what
// each row is and whether it is already written down; this part draws the
// three sheets and does the writing.
//
// Only accounts listed in bank_access see any of it (98): the free plan has
// ten connections for the whole app.
const BANK_SERVICE = { name: "Plaid", manage: "https://my.plaid.com/" };
// Never the sealed key, which nothing in the browser has a use for.
const BANK_CONNECTION_COLUMNS = "id,environment,status,institution,pending_count,last_synced_at,created_at";
const BANK_CHECK_EVERY_MS = 60 * 60 * 1000;
const BANK_ASK_AGAIN_MS = 5 * 60 * 1000;
const BANK_ROWS_KEPT_DAYS = 120;
const BANK_ADD_AT_ONCE = 25;
const BANK_CONNECTIONS_MAX = 10;  // the free plan's, for the whole app and for good
let bankAllowed = false;
let bankConnections = [];
let bankAccounts = [];
let bankRows = [];
let bankSlotsUsed = null;         // of BANK_CONNECTIONS_MAX, or null when not known
let bankLinking = null;           // the sign-in being waited for: { id, again }
let bankFinishing = false;
let bankMatching = [];            // the bank accounts the matching sheet is asking about
const bankPicks = new Map();      // row id -> { choice, other } changed by hand
const bankRefusals = new Map();   // row id -> why it could not be added

const bankLive = (c) => c.status === "active" || c.status === "needs_sign_in";
// A made-up bank proves the connection works. Its purchases must never reach
// real records, so outside a copy running on this computer they stop here.
const bankPractice = (c) => c.environment === "sandbox" && !["localhost", "127.0.0.1"].includes(location.hostname);
const bankConnectionOf = (b) => bankConnections.find((c) => c.id === b.connection_id);
const bankAccountOf = (b) => accounts.find((a) => a.id === b.account_id && !a.archived_at);
// Some banks put the last digits in the name already.
const bankAccountName = (b) => `${b.name || "Account"}${b.mask && !String(b.name || "").includes(b.mask) ? ` ending ${b.mask}` : ""}`;
const bankInUse = () => bankAccounts.filter((b) => !b.left_out && bankLive(bankConnectionOf(b) || {}) && !bankPractice(bankConnectionOf(b)));
// An investment account feeds an asset, everything else an account.
const bankAssetOf = (b) => (b.asset_id && !hiddenAssetIds().has(b.asset_id) ? assets.find((a) => a.id === b.asset_id) : undefined);
const bankPlaceOf = (b) => (b.side === "invest" ? bankAssetOf(b) : bankAccountOf(b));
// The connection that keeps this investment account's holdings up to date, or
// undefined when they are the person's own to edit.
const bankKeeperOf = (assetId) => {
  const b = assetId && bankInUse().find((x) => x.side === "invest" && x.asset_id === assetId);
  return b && assets.some((a) => a.parent_asset_id === assetId && a.bank_ref) ? bankConnectionOf(b) : undefined;
};
const bankUnmatched = () => bankInUse().filter((b) => !bankPlaceOf(b) && !bankStillReading(b) && (!b.currency || b.currency === "USD"));
// An account added to a connection already in use arrives before its purchases
// do. Matching it sets its balance to the bank's figure, which includes them,
// so matched too early the last week's would be counted again when they land.
// It waits for them, or until the bank has been asked a good while later and
// there are still none, which is a card that has not been used lately.
const BANK_ADDED_WAIT_MS = 15 * 60 * 1000;
function bankStillReading(b) {
  // An investment account's holdings and a loan's balance come with it, and one
  // that does not share its purchases has none to wait for.
  if (b.side === "invest" || isLoan(b) || b.unread || b.account_id || bankRows.some((r) => r.bank_account_id === b.id)) return false;
  const came = Date.parse(b.created_at);
  const first = Math.min(...bankAccounts.filter((x) => x.connection_id === b.connection_id).map((x) => Date.parse(x.created_at)));
  // Everything in one read is stored at the same moment, so any later is added.
  return came - first > 1000 && Date.parse(bankConnectionOf(b)?.last_synced_at) - came < BANK_ADDED_WAIT_MS;
}
// Whether a bank reports on this account, so the app must not work out its
// interest as well. A loan is only reported on through its balance, and anything
// else through its purchases.
const bankReports = (accountId) => bankInUse().some((b) => b.account_id === accountId && !(isLoan(b) ? b.bank_balance == null : b.unread));
// The connection that says what is owed on this debt, or undefined.
const loanBankOf = (debt) => bankInUse().find((b) => isLoan(b) && b.bank_balance != null && bankConnectionOf(b)?.status === "active" && debtOfAccount(b.account_id)?.id === debt.id);
// Taking a payment off a debt, as steps. When a connected loan's figure already
// has the payment in it, the record is written and what is owed ends where it
// was: taken off again, the same money would count twice.
function payDebtSteps(debt, size, date, source = null) {
  const b = loanBankOf(debt);
  if (!b || !paymentReached(b, { occurred_at: date, source })) return [debtMove(debt, -size)];
  return [
    debtMove(debt, size),
    activityStep("owed_adjust", `${bankConnectionOf(b)?.institution || "Your bank"} had already taken this ${fmt(size)} payment off ${acctLabel(bankAccountOf(b))}`, size, date, b.account_id, null, debt.id, null, "bank"),
    debtMove(debt, -size),
  ];
}
const bankList = () => sortBankRows({ rows: bankRows, bankAccounts: bankInUse(), accounts, expenses: allExpenses, activity: accountActivity, userRules, bills: subscriptions });

async function loadBanks() {
  const access = await sb.from("bank_access").select("user_id").limit(1);
  if (access.error) { noteLoad("banks", access.error); return; }
  bankAllowed = access.data.length > 0;
  if (!bankAllowed) { noteLoad("banks", null); bankConnections = []; bankAccounts = []; bankRows = []; renderBanks(); return; }
  const since = localDateISO(new Date(Date.now() - BANK_ROWS_KEPT_DAYS * 86400000));
  try {
    const [conns, accts, rows, used] = await Promise.all([
      fetchAllPages(() => sb.from("bank_connections").select(BANK_CONNECTION_COLUMNS).neq("status", "removed").order("created_at").order("id")),
      fetchAllPages(() => sb.from("bank_accounts").select("*").order("created_at").order("id")),
      fetchAllPages(() => sb.from("bank_transactions").select("*")
        .or(`status.eq.new,taken_back.is.true,changed_to.not.is.null,posted_on.gte.${since}`)
        .order("posted_on", { ascending: false }).order("id")),
      // Only a number to show, so not getting it is not a failed load.
      sb.rpc("bank_slots_used").then((r) => (r.error ? null : r.data), () => null),
    ]);
    bankSlotsUsed = used;
    // Good only once the lists are in. Noted after the first read alone, a
    // failure here still counted as loaded, and someone with a bank connected
    // was offered another, which uses one of the ten for good.
    noteLoad("banks", null);
    bankConnections = conns; bankAccounts = accts; bankRows = rows;
  } catch (error) {
    noteLoad("banks", error);
    renderBankCard();
    renderLoadError("bankList", error, loadBanks);
    return;
  }
  renderBanks();
  // Which bills the bank records can have changed. Not over a list still to come.
  if (loadsGood(["bills"])) { renderSubscriptions(); renderRecurringCandidates(); }
}

const BANK_PROBLEMS = {
  setup: "The server's bank settings need fixing before this can work.",
  busy: "The bank service is busy. Try again in a few minutes.",
  no_slots: "All 10 free connections have been used, so another bank can't be connected.",
  other_environment: "This was a practice connection. Disconnect it, then connect your real bank.",
  not_allowed: "This account can't connect a bank.",
  "rate limited": "That was a lot of tries in a short time. Wait a minute and try again.",
};
// Returns { data } or { problem } in plain words. Never throws.
async function bankApi(action, body) {
  try {
    const { data: { session } } = await sb.auth.getSession();
    const res = await fetch(`/api/bank/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session?.access_token}` },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data) return { data };
    const said = BANK_PROBLEMS[data?.error] || "The bank service did not answer properly. Try again in a little while.";
    // Waiting fixes "busy". Anything else needs its cause, so it is shown.
    return { problem: data?.reason && data.error !== "busy" ? `${said} (Reason: ${data.reason})` : said };
  } catch {
    return { problem: "Could not reach the bank service. Check your connection and try again." };
  }
}

// ---- Checking for new purchases
// Reads every connected bank that has not been read in the last hour, or sooner
// when something from it is still on its way, then settles what needs no decision. Runs after the app has loaded, and again on
// each full load; "Check now" passes everything.
async function checkBanksIfDue() {
  const due = bankConnections.filter((c) => {
    if (c.status !== "active" || bankPractice(c) || !c.last_synced_at) return false;
    const ago = Date.now() - Date.parse(c.last_synced_at);
    return ago >= BANK_CHECK_EVERY_MS || bankAccounts.some((b) => b.connection_id === c.id && !b.left_out
      && (bankStillReading(b) || (listComing(b) && ago >= BANK_ASK_AGAIN_MS)));
  });
  for (const c of due) await bankApi("sync", { id: c.id });
  if (due.length) await Promise.all([loadBanks(), loadBankHoldings()]);
  await settleBankMatches();
  // Connected but never read, because the page went away during the first read,
  // which takes up to a minute. Practice banks too: left out, one that was cut
  // short stayed empty for good while its card said it worked.
  const unread = bankConnections.filter((c) => c.status === "active" && !c.last_synced_at);
  for (const c of unread) await firstBankRead(c.id);
  if (unread.length) { await loadBanks(); await settleBankMatches(); await loadBankHoldings(); }
  // A sign-in finished after this page was closed still has to be collected.
  const open = bankConnections.find((c) => c.status === "linking" && Date.now() - Date.parse(c.created_at) < 6 * 3600_000);
  if (open && !bankConnectOpen()) {
    const { data } = await bankApi("finish", { id: open.id });
    if (data?.state === "connected") { await bankApi("sync", { id: open.id }); await loadBanks(); }
  }
}

// The database has already made each matched investment account the same as
// the institution's list. This is the app catching up with it. `kept` is
// whether a connection keeps an account here, or did until a moment ago.
async function loadBankHoldings(kept = bankAccounts.some((b) => b.asset_id)) {
  if (!kept) return;
  await loadAssets();
  await syncHoldingsIntoWatchlist();
  if (pricesGood()) await syncAllParentAssetValues();
  renderInvestments();
  renderNetWorth();
}

// The first read of a new connection. The provider needs up to a minute to
// fetch anything at all, so this asks again until it has, and twice more past a
// failure that is usually over in a moment.
async function firstBankRead(id) {
  for (let i = 0; ; i++) {
    const { data, problem } = await bankApi("sync", { id });
    if (problem ? i >= 2 : data?.state !== "getting_ready" || i >= 11) return { state: data?.state, problem };
    await new Promise((done) => setTimeout(done, 5000));
  }
}

const bankMark = (row, set) => ({ op: "update", table: "bank_transactions", id: row.id, set, expect: { status: row.status, expense_id: null, activity_id: null } });
const bankMatchSet = (match) => ({ status: "matched", expense_id: match.type === "expense" ? match.id : null, activity_id: match.type === "activity" ? match.id : null });

// Ties each row that is certainly a record already here to that record, and
// puts away the ones from before the account was matched that have nothing to
// add. No money moves. A failure changes nothing and is tried on the next load.
async function settleBankMatches() {
  if (!loadsGood(["banks", "accounts", "expenses", "activity"])) return;
  const { already, passed } = bankList();
  const steps = [
    ...already.map((i) => bankMark(i.row, bankMatchSet(i.match))),
    ...passed.map((i) => bankMark(i.row, { status: "skipped" })),
  ];
  for (let i = 0; i < steps.length; i += 200) {
    const { error } = await moneyTx(steps.slice(i, i + 200), { reloadActivity: false });
    if (error) break;
  }
  if (steps.length) await loadBanks();
  await followLoans();
}

// A connected loan has nothing to look through: what is owed is simply what the
// bank says, each time it is read. Every change leaves a line in Recent History.
async function followLoans() {
  const loans = bankInUse().filter((b) => isLoan(b) && bankAccountOf(b) && bankConnectionOf(b).status === "active");
  if (!loans.length) return;
  // Read again first: a payment written down on a phone is not known to a laptop
  // that has been open since before it, and would be undone.
  await Promise.all([loadDebts(), loadAccountActivity()]);
  if (!loadsGood(["debts", "activity"])) return;
  let moved = false;
  for (const b of loans) {
    const account = bankAccountOf(b), debt = debtOfAccount(account.id);
    if (!debt) continue;
    const to = loanFollows({ bankAccount: b, owed: debt.balance, liabilityId: debt.id, activity: accountActivity });
    if (to == null) continue;
    // Only while it is still what was just read. Losing that race is no error:
    // the next check works it out again.
    const { error } = await moneyTx([
      { op: "update", table: "liabilities", id: debt.id, set: { balance: to }, expect: { balance: debt.balance } },
      activityStep("owed_adjust", `${bankConnectionOf(b)?.institution || "Your bank"} says ${fmt(b.bank_balance)} is owed on ${acctLabel(account)}${cents(to - Math.max(0, b.bank_balance)) ? ", less a payment it has not had yet" : ""}`, to - Number(debt.balance), undefined, account.id, null, debt.id, null, "bank"),
    ]);
    moved ||= !error;
  }
  if (moved) await loadDebts();
  renderRecentTransactions();
  renderBankCard();
}

$("bankCheckBtn").onclick = async () => {
  const live = bankConnections.filter(bankLive);
  const before = bankList().fresh.length;
  let problem = null, notReady = false;
  for (const c of live) {
    const r = await bankApi("sync", { id: c.id });
    problem = r.problem || problem;
    notReady ||= r.data?.state === "getting_ready";
  }
  await loadBanks();
  await loadBankHoldings();
  await settleBankMatches();
  if (problem) return toast(problem, "error");
  if (notReady) return toast("Your bank is still getting your accounts ready. Try again in a few minutes.");
  const now = bankList().fresh.length;
  toast(now > before ? `${now - before} new to look through` : now ? "Nothing new since last time" : "Nothing new to add");
};

// ---- The card on Log, and its rows in Finish setting up
function renderBanks() {
  renderBankCard();
  // Holdings are drawn differently once a connection keeps them.
  if (bankAccounts.some((b) => b.asset_id)) renderInvestments();
  renderSetupStrip();
}
// Also drawn with the net worth figure, since each account's line compares the
// bank's balance with the one here.
function renderBankCard() {
  const live = bankConnections.filter(bankLive);
  const failed = loadFailedOutright("banks");
  // One way in at a time: the card at the top until a bank is connected, then
  // the list on Spending, which has its own button for another. A list that
  // could not load shows its own message, never an offer to connect a bank
  // that may already be connected. A practice bank does not count: the real one
  // still has to be connected, so the card stays and the list drops its button.
  const start = bankAllowed && !failed && !live.some((c) => !bankPractice(c));
  $("bankStartCard").classList.toggle("hidden", !start);
  $("bankConnectBtn").classList.toggle("hidden", start);
  $("banksCard").classList.toggle("hidden", !bankAllowed || !(live.length || failed));
  $("investConnectBtn").classList.toggle("hidden", !bankAllowed || failed);
  if (!bankAllowed || failed) return;
  const list = bankList();
  const waiting = list.fresh.length + list.changes.length;
  $("bankReviewBtn").classList.toggle("hidden", !waiting && !list.earlier.length);
  $("bankReviewBtn").textContent = waiting ? `Look through ${waiting} new` : `Fill in ${list.earlier.length} from before`;
  $("bankList").innerHTML = live.map((c) => bankConnectionHtml(c, list)).join("");
  renderMoneyIn(); // it says how many deposits are waiting
  // Counted by the database, because disconnected ones still count and are not
  // in the list above.
  $("bankSlots").textContent = Number.isFinite(bankSlotsUsed)
    ? `${bankSlotsUsed} of ${BANK_CONNECTIONS_MAX} connections used. Disconnecting a bank doesn't give one back.` : "";
}

function bankConnectionHtml(c, list) {
  const mine = bankAccounts.filter((b) => b.connection_id === c.id);
  const practice = bankPractice(c);
  const state = c.status === "needs_sign_in" ? "Needs you to sign in again before it can be read"
    : c.last_synced_at ? `Read ${timeAgo(c.last_synced_at)}${c.pending_count ? `, ${c.pending_count} still being processed by the bank` : ""}` : "Not read yet";
  return `<div class="bank-conn">
    <h3>${esc(c.institution || "Your bank")}${practice ? " (practice)" : ""}</h3>
    <p class="muted caption">${esc(state)}</p>
    ${practice && !c.last_synced_at ? `<p class="text-sm">Signed in. Its made-up accounts have not come through yet, which can take a minute. If they don't, press Check now.</p>`
      : practice ? `<p class="text-sm">It works: ${mine.length} made-up account${mine.length === 1 ? "" : "s"} came through. Nothing from it is added to your records, so you can disconnect it.</p>`
      : `<ul class="bank-accts">${mine.map((b) => bankAccountHtml(b, list)).join("")}</ul>`}
    <div class="setup-actions">
      ${c.status === "needs_sign_in" ? `<button type="button" class="btn-sm" data-bank-again="${esc(c.id)}">Sign in again</button>`
        : practice ? "" : `<button type="button" class="secondary btn-sm" data-bank-add="${esc(c.id)}" aria-label="Add an account at ${esc(c.institution || "this bank")}">Add an account</button>`}
      <button type="button" class="secondary btn-sm" data-bank-remove="${esc(c.id)}" aria-label="Disconnect ${esc(c.institution || "this bank")}">Disconnect</button>
    </div>
  </div>`;
}

// Two at one company can share a name, so the kind is said as well.
const investLabel = (a) => (a.name.toLowerCase().includes(assetTypeLabel(a.type).toLowerCase()) ? a.name : `${a.name} ${assetTypeLabel(a.type)}`);

// An investment account's line: which one here it keeps, and anything its list
// has that this app can't hold, or its total has that the list does not.
function bankInvestmentSays(b, change) {
  const asset = bankAssetOf(b);
  if (!asset) return { says: `Not matched to an account yet. ${change("Choose")}`, off: "" };
  const { left, short } = holdingsCheck(b);
  const where = esc(bankConnectionOf(b)?.institution || "it");
  const notes = [];
  const typed = assets.some((a) => a.parent_asset_id === asset.id && isTypedIn(a));
  const since = listSince(b, bankConnectionOf(b)?.last_synced_at);
  if (left.length) notes.push(`${left.length === 1 ? "One thing" : `${left.length} things`} on its list can't be kept here (${esc(nameList(left.map((h) => h.name || "unnamed")))}), because ${left.length === 1 ? "it is" : "they are"} owed, not in US dollars, or came with no value.`);
  else if (short != null) notes.push(short > 0 ? `${where} says it is worth ${fmt(short)} more than the things it lists add up to. What you see here is only what it lists.` : `The things ${where} lists add up to ${fmt(-short)} more than the total it gives.`);
  if (since) notes.push(`${where} has not said what is in it since ${shortDay(since)}, so what is here is from then.`);
  if (b.unread === "ask") notes.push(`${where} needs your OK before it shares what is in it. Press Add an account and sign in, and it asks you.`);
  else if (b.unread === "none") notes.push(`${where} doesn't share what is in it, only what it is worth.${typed ? " What you typed in stays." : ""}`);
  else if (since) { /* said above */ }
  else if (onlyTotal(b) && assets.some((a) => a.parent_asset_id === asset.id && a.bank_ref && a.bank_ref !== "whole")) notes.push(`${where} didn't say what is in it this time, so what is here is from the last time it did.`);
  else if (onlyTotal(b)) notes.push(`${where} has only sent the total so far, not what is in it. The app asks again each time it checks.${typed ? " What you typed in stays until the list comes, and then the list takes its place." : ""}`);
  else if (!bankKeeperOf(asset.id)) notes.push("Its holdings have not come through, so what you have here is unchanged.");
  return { says: `${bankKeeperOf(asset.id) && !since ? `Keeps ${esc(investLabel(asset))} up to date` : `Goes into ${esc(investLabel(asset))}`}. ${change("Change")}`, off: notes.map((n) => `<p class="text-sm">${n}</p>`).join("") };
}

function bankAccountHtml(b, list) {
  const account = bankAccountOf(b);
  const change = (word) => `<button type="button" class="link-action" data-bank-change="${esc(b.id)}" aria-label="${word} where ${esc(bankAccountName(b))} goes">${word}</button>`;
  let says, off = "";
  if (b.currency && b.currency !== "USD") says = "Not in US dollars, so it can't be used here";
  else if (b.left_out) says = `Not used. ${change("Use it")}`;
  else if (b.side === "invest") ({ says, off } = bankInvestmentSays(b, change));
  else if (!account && bankStillReading(b)) says = "Added. Its purchases are still being fetched, which can take a few minutes.";
  else if (!account) says = `Not matched to an account yet. ${change("Choose")}`;
  else if (isLoan(b)) {
    const owed = accountCurrentBalance(account), should = bankBalanceShouldBe(b, list);
    says = `Keeps ${esc(acctLabel(account))} up to date. ${change("Change")}`;
    if (should == null) off = `<p class="text-sm">The bank doesn't say what is owed on it, so that stays yours to update.</p>`;
    else if (cents(owed - Math.max(0, b.bank_balance))) {
      off = `<p class="text-sm">It has ${fmt(owed)} here, ${cents(owed - should) ? "because it was changed here since the bank was last read. The next read puts back what the bank says"
        : "because a payment you wrote down may not have reached the bank yet"}.</p>`;
    }
  } else {
    says = `Goes into ${esc(acctLabel(account))}. ${change("Change")}`;
    // Purchases first: "doesn't say what you owe" alone was read as the
    // connection not bringing anything in.
    if (b.bank_balance == null) {
      const typed = !bankNeedsBalance().includes(b);
      off = `<p class="text-sm">New purchases and payments come in by themselves. The one thing ${esc(bankConnectionOf(b)?.institution || "your bank")} doesn't send is ${b.side === "debt" ? "the total you owe" : "the total in it"}, so ${typed ? `that goes by what you typed in and everything since. To correct it, tap the ${b.side === "debt" ? "card" : "account"} on the Overview tab` : "type that in once and they keep it up to date"}.</p>
        ${typed ? "" : `<button type="button" class="secondary btn-sm" data-bank-type="${esc(b.id)}" aria-label="Type in ${b.side === "debt" ? "what you owe on" : "what is in"} ${esc(acctLabel(account))}">${b.side === "debt" ? "Type in what you owe" : "Type in the balance"}</button>`}`;
    }
    const should = bankBalanceShouldBe(b, list);
    const has = accountCurrentBalance(account);
    if (should != null && cents(should - has)) {
      off = `<p class="text-sm">It has ${fmt(has)} here. Going by the bank, with what hasn't reached it yet, it should be ${fmt(should)}.</p>
        <button type="button" class="secondary btn-sm" data-bank-balance="${esc(b.id)}" aria-label="Set ${esc(acctLabel(account))} to ${fmt(should)}">Use ${fmt(should)}</button>`;
    } else if (should != null) says += " Matches the bank.";
  }
  // Without this a card that can never bring anything in looks like one not used.
  if (b.unread && b.side !== "invest" && !b.left_out) {
    const from = esc(bankConnectionOf(b)?.institution || "Your bank");
    off = `<p class="text-sm">${b.unread === "ask" ? `${from} needs your OK before it shares its purchases, so none come in yet. Press Add an account and sign in, and it asks you.` : `${from} doesn't share its purchases, only its balance.`}</p>${off}`;
  }
  return `<li><div class="bank-line"><span>${esc(bankAccountName(b))}</span><span class="amt">${b.bank_balance == null ? "" : `${fmt(b.bank_balance)}${b.side === "debt" ? " owed" : ""}`}</span></div>
    <div class="muted text-sm">${says}</div>${off}</li>`;
}

// The app cannot hold a card that owes the person money, so that reads as $0.
function bankBalanceShouldBe(b, list = bankList()) {
  if (isLoan(b)) return loanShouldBe({ bankAccount: b, liabilityId: debtOfAccount(b.account_id)?.id, activity: accountActivity });
  const should = expectedBalance({ bankAccount: b, rows: bankRows, items: list.all, expenses: allExpenses, activity: accountActivity, today: localDateISO() });
  return should != null && b.side === "debt" ? Math.max(0, should) : should;
}

async function setToBankBalance(b) {
  const account = bankAccountOf(b);
  const should = account ? bankBalanceShouldBe(b) : null;
  if (should == null) return null;
  const debt = b.side === "debt" ? debtOfAccount(account.id) : null;
  const asset = debt ? null : assetOfAccount(account.id);
  if (!debt && !asset) return null;
  const refusal = debt ? owedBalanceRefusal(debt, should) : assetBalanceRefusal(asset, should);
  return refusal || (debt ? await setOwedBalance(debt, should) : await setAssetBalance(asset, should, account.id)).error || null;
}

function bankSetupItems() {
  if (!bankAllowed || !loadedOnce.has("banks")) return [];
  const items = [];
  const again = bankConnections.find((c) => c.status === "needs_sign_in" && !bankPractice(c));
  if (again) {
    items.push({
      key: `banksignin:${again.id.slice(0, 8)}:${localDateISO().slice(0, 7)}`,
      title: `${again.institution || "Your bank"} needs you to sign in again`,
      detail: "Nothing new can be read from it until you do. Banks ask for this now and then.",
      action: "Sign in again",
      run: () => openBankConnect(again.id),
    });
  }
  const unmatched = bankUnmatched();
  if (unmatched.length) {
    items.push({
      key: setupKey("bankmatch", unmatched),
      title: unmatched.length === 1 ? "Say where a bank account goes" : `Say where ${unmatched.length} bank accounts go`,
      detail: `${nameList(unmatched.map(bankAccountName))}. Nothing from ${unmatched.length === 1 ? "it" : "them"} is added until you do.`,
      action: "Choose",
      run: () => openBankMatch(unmatched),
    });
  }
  for (const b of bankNeedsBalance()) {
    const label = acctLabel(bankAccountOf(b)), from = bankConnectionOf(b)?.institution || "Your bank";
    items.push({
      key: `bankbalance:${b.id.slice(0, 8)}`,
      title: b.side === "debt" ? `Type in what you owe on ${label}` : `Type in what is in ${label}`,
      detail: `${from} doesn't tell this app. Use the current balance on ${from}'s own site, without purchases still pending. After that it keeps itself up to date.`,
      action: "Type it in",
      run: () => typeBankBalance(b),
    });
  }
  const { fresh, changes } = bankList();
  const waiting = [...changes, ...fresh];
  if (waiting.length) {
    items.push({
      key: `bank:${waiting.length}:${waiting[0].id.slice(0, 8)}`,
      title: waiting.length === 1 ? "1 thing from your bank to look at" : `${waiting.length} things from your bank to look at`,
      detail: `${nameList([...new Set(waiting.map((i) => i.name))])}. Add them all at once, or change any first.`,
      action: "Look through",
      run: () => openBankReview(),
    });
  }
  return items;
}

// ---- Connecting: the sign-in happens on the provider's page
// `pick` with a connection adds an account to it instead of just signing in.
// `investOnly` is for a company where the person has nothing but investments,
// offered only after the ordinary sign-in has ended with nothing connected.
async function openBankConnect(againId = null, pick = false, investOnly = false) {
  const c = againId ? bankConnections.find((x) => x.id === againId) : null;
  const have = c ? [] : bankConnections.filter((x) => bankLive(x) && !bankPractice(x) && x.institution).map((x) => x.institution);
  bankLinking = null;
  $("bankConnectTitle").textContent = pick ? `Add an account at ${c?.institution || "your bank"}` : c ? `Sign in to ${c.institution || "your bank"} again` : "Connect an account";
  $("bankConnectLead").textContent = pick
    ? "Sign in and tick the account to add, of any kind: a card, savings, investments, retirement or a loan. Leave the ones you already use ticked, or the app stops getting them. This uses the same connection, not another one."
    : c
    ? "Your bank asks for this now and then. It uses the same connection, not another one."
    : `You sign in on a page run by ${BANK_SERVICE.name}, the company that reads accounts for the app, or on your bank's own page. ${investOnly ? "Tick every account you want" : "Tick every account you want there, of any kind: cards, checking, savings, investments, retirement and loans"}. They all share one connection. This app never sees your password, and it can only read, never move money.${have.length ? ` For anything else at ${nameList(have)}, close this and press Add an account instead, which doesn't use up a connection.` : ""}`;
  for (const el of ["bankConnectLink", "bankConnectDone", "bankConnectOther", "bankPracticeNote"]) $(el).classList.add("hidden");
  $("bankConnectStatus").textContent = "Getting the sign-in page ready...";
  openModal("bankConnectModal");
  const { data, problem } = await bankApi("start", againId ? { id: againId, pick } : investOnly ? { kind: "investments" } : {});
  const href = safeHref(data?.url);
  if (problem || !href) { $("bankConnectStatus").textContent = problem || BANK_PROBLEMS.busy; return; }
  const had = bankAccounts.filter((b) => b.connection_id === data.id);
  bankLinking = { id: data.id, again: !!againId, pick, investOnly, had: new Set(had.map((b) => b.id)), asking: had.filter((b) => b.unread === "ask" && !b.left_out).map((b) => b.id) };
  // A real link, not a window opened from here: a phone blocks a page that
  // opens after waiting for an answer, and the home-screen app always does.
  $("bankConnectLink").href = href;
  $("bankConnectLink").classList.remove("hidden");
  $("bankConnectDone").classList.remove("hidden");
  $("bankPracticeNote").classList.toggle("hidden", data.environment !== "sandbox");
  $("bankConnectStatus").textContent = "Open the page, sign in, then come back here.";
  if (!againId) {
    const { data: used } = await sb.rpc("bank_slots_used");
    if (data.environment === "production" && Number.isFinite(used)) {
      $("bankConnectStatus").textContent += ` This will be connection ${used + 1} of the ${BANK_CONNECTIONS_MAX} the free plan allows, and one can't be got back once used, so connect only what you mean to keep.`;
    }
  }
}
$("bankConnectBtn").onclick = () => openBankConnect();
$("bankStartBtn").onclick = () => openBankConnect();
$("investConnectBtn").onclick = () => openBankConnect();
$("bankConnectOther").onclick = () => openBankConnect(null, false, true);
$("bankConnectClose").onclick = () => closeModal("bankConnectModal");
$("bankConnectDone").onclick = () => finishBankConnect(true);
const bankConnectOpen = () => bankLinking && !$("bankConnectModal").classList.contains("hidden");
document.addEventListener("visibilitychange", () => { if (!document.hidden && bankConnectOpen()) finishBankConnect(false); });

// Asked when the person comes back, and by the button for a phone that never
// says they left. `asked` is the button, which always gets an answer.
async function finishBankConnect(asked) {
  if (!bankLinking || bankFinishing) return;
  bankFinishing = true;
  const { id, again, investOnly } = bankLinking;
  const say = (text) => { $("bankConnectStatus").textContent = text; };
  try {
    if (bankLinking.pick) return await finishBankAdd(say);
    if (!again) {
      const { data, problem } = await bankApi("finish", { id });
      if (problem) return say(problem);
      if (data.state !== "connected") {
        const over = data.state === "not_connected";
        if (!over && !asked) return;
        // Only once this sign-in can't be finished any more. Offered while it
        // was still open, both could be, and that is two of the ten gone.
        if (!over) return say(`Nothing has come back from the sign-in page yet. Finish there first, then press I have signed in again.${investOnly ? "" : " If it says none of your accounts can be used, leave that page with its own close button first."}`);
        for (const el of ["bankConnectLink", "bankConnectDone"]) $(el).classList.add("hidden");
        $("bankConnectOther").classList.toggle("hidden", investOnly);
        return say(`The sign-in ended before anything was connected. Close this and start again.${investOnly ? "" : " If investments or retirement are all you have at that company, use the button below: they have to be asked for differently."}`);
      }
    }
    for (const el of ["bankConnectLink", "bankConnectDone", "bankConnectOther"]) $(el).classList.add("hidden");
    say("Signed in. Reading your accounts, which can take a minute the first time...");
    const { state, problem } = await firstBankRead(id);
    if (again && state === "needs_sign_in") {
      $("bankConnectLink").classList.remove("hidden");
      $("bankConnectDone").classList.remove("hidden");
      return say("Your bank still needs you to sign in. Open the page and finish there.");
    }
    bankLinking = null;
    await loadBanks();
    if (state !== "done") return say(`${again ? "Signed in" : "Connected"}, but your accounts are not here yet. The app looks again by itself, so there is nothing to connect a second time.${problem ? ` (${problem})` : ""}`);
    await settleBankMatches();
    if (again) await loadBankHoldings();
    closeModal("bankConnectModal");
    const unmatched = bankUnmatched().filter((b) => again || b.connection_id === id || !bankPlaceOf(b));
    if (unmatched.length) openBankMatch(unmatched);
    else toast(again ? "Signed in again" : "Connected");
  } finally {
    bankFinishing = false;
  }
}

// The sign-in page does not say whether an account was added, so this looks for
// one that was not here before.
async function finishBankAdd(say) {
  const { id, had, asking } = bankLinking;
  // One already here that now shares the rest of itself is what was wanted too.
  const opened = () => bankAccounts.filter((b) => asking.includes(b.id) && !b.unread);
  say("Looking for the new account...");
  let added = [], shared = null;
  for (let i = 0; i < 12 && bankConnectOpen(); i++) {
    if (i) await new Promise((done) => setTimeout(done, 5000));
    const { data, problem } = await bankApi("sync", { id });
    if (problem) return say(problem);
    if (data.state === "needs_sign_in") return say("Your bank still needs you to sign in. Open the page and finish there.");
    shared = data.shared || shared;
    await loadBanks();
    added = bankAccounts.filter((b) => b.connection_id === id && !had.has(b.id));
    if (added.length ? !added.some(bankStillReading) : opened().length || (i >= 2 && data.state !== "getting_ready")) break;
  }
  const gone = shared ? bankAccounts.filter((b) => b.connection_id === id && (b.account_id || b.asset_id) && !shared.includes(b.bank_ref)) : [];
  if (gone.length) return say(`${nameList(gone.map(bankAccountName))} was unticked, so the app no longer gets it. Open the page again and tick it as well.`);
  if (!bankConnectOpen()) return;
  const more = opened();
  if (!added.length && !more.length) return say("No new account has come through yet. If you have ticked it on the sign-in page, wait a minute, then press I have signed in.");
  bankLinking = null;
  await settleBankMatches();
  if (more.length) {
    await loadBankHoldings();
    // What came with it is from before, so its balance starts from the bank's,
    // the same as when an account is first matched.
    for (const b of more) if (b.side !== "invest" && bankAccountOf(b)) await setToBankBalance(b);
    await Promise.all([loadAssets(), loadDebts()]);
    renderRecentTransactions();
    renderBanks();
  }
  closeModal("bankConnectModal");
  const ready = added.filter((b) => bankUnmatched().includes(b));
  if (ready.length) openBankMatch(ready);
  else if (!added.length) toast(`Everything in ${nameList(more.map(bankAccountName))} can be read now`);
  else toast(`${nameList(added.map(bankAccountName))} was added. Its purchases are still being fetched, so look again in a few minutes.`);
}

// ---- Which of the app's accounts each one at the bank is
function openBankMatch(list) {
  bankMatching = list;
  $("bankMatchList").innerHTML = list.map((b) => {
    const invest = b.side === "invest", from = bankConnectionOf(b)?.institution;
    const options = invest ? possibleInvestments(b, allInvestmentAssets().filter((a) => !a.parent_asset_id), bankInUse()) : possibleAccounts(b, accounts, bankInUse());
    // A loan could be a debt typed in on its own, so having either means asking.
    const owed = isLoan(b) ? possibleDebts(countableDebts(), accounts) : [];
    // Already coming in through another connection: this one takes it over.
    const place = bankPlaceOf(b) ? null : bankPlaceOf(sameElsewhere(b, bankInUse(), (x) => bankConnectionOf(x)?.institution) || {});
    const chosen = bankPlaceOf(b)?.id ?? place?.id ?? (invest ? suggestInvestment(b, from, options) : likelyAccount(b, from, options)?.id ?? (isLoan(b) && options.length + owed.length ? "" : "new"));
    const opt = (value, label) => `<option value="${esc(value)}"${value === chosen ? " selected" : ""}>${esc(label)}</option>`;
    return `<div class="checkin-item">
      <label for="bankmatch-${esc(b.id)}">${esc(bankAccountName(b))}<small>${b.bank_balance == null ? "" : `The bank says ${fmt(b.bank_balance)}${b.side === "debt" ? " owed" : ""}`}</small></label>
      ${place ? `<p class="text-sm">You already get this one through your other ${esc(from)} sign-in. It will come through this one instead, so nothing is counted twice.</p>` : ""}
      <select id="bankmatch-${esc(b.id)}">
        ${chosen ? "" : opt("", "Is it one of these?")}
        ${place ? opt(place.id, invest ? investLabel(place) : acctLabel(place)) : ""}
        ${options.map((a) => opt(a.id, invest ? investLabel(a) : acctLabel(a))).join("")}
        ${owed.map((d) => opt(`debt:${d.id}`, `${d.name}, ${fmt(d.balance)} owed`)).join("")}
        ${opt("new", "Add it as a new account")}
        ${opt("none", "Don't use this one")}
      </select>
    </div>`;
  }).join("");
  openModal("bankMatchModal");
}
$("bankMatchClose").onclick = () => closeModal("bankMatchModal");

// A new investment account: one asset, which its holdings then go under.
async function openInvestmentForBank(b) {
  const type = newInvestmentType(b), id = crypto.randomUUID();
  let name = `${String(bankConnectionOf(b)?.institution || "").replace(/ Investments$/i, "") || "My"} ${ASSET_TYPE_LABEL[type]}`;
  if (assets.some((a) => !a.parent_asset_id && a.name === name)) name += ` ${b.mask || assets.length}`;
  const { message } = await moneyTx([{ op: "insert", table: "assets", row: { id, name: name.slice(0, 200), type, value: 0 } }]);
  return message ? { message } : { id };
}

// A new account for one at the bank: the same transaction Add account makes. For
// a loan already typed in as something owed, that debt gets the account.
async function openAccountForBank(b, debtId = null) {
  const known = debtId ? debts.find((d) => d.id === debtId) : null;
  const type = known && AUTO_LIABILITY_TYPE[known.type] ? known.type : newAccountType(b);
  const bank_name = bankConnectionOf(b)?.institution || "My bank";
  const product = type === "credit" ? String(b.name || "").replace(/\s*[-–]?\s*\d{4}$/, "").trim() : "";
  const id = crypto.randomUUID(), linked = debtId || crypto.randomUUID();
  const debt = AUTO_LIABILITY_TYPE[type];
  const { message } = await moneyTx([
    debtId ? null : { op: "insert", table: debt ? "liabilities" : "assets", row: debt
      ? { id: linked, name: bank_name, type: debt, balance: 0 } : { id: linked, name: bank_name, type: AUTO_ASSET_TYPE[type], value: 0 } },
    { op: "insert", table: "accounts", row: { id, name: ACCOUNT_TYPE_NAME[type], bank_name, type,
      linked_asset_id: debt ? null : linked, linked_liability_id: debt ? linked : null,
      card_product: product && !/^(plaid )?credit card$/i.test(product) ? product : null } },
    activityStep("account_created", `Opened ${bank_name} ${ACCOUNT_TYPE_NAME[type]}`, 0, undefined, id),
  ]);
  return message ? { message } : { id };
}

$("bankMatchSave").onclick = async () => {
  const picks = bankMatching.map((b) => ({ b, field: `bankmatch-${b.id}`, value: $(`bankmatch-${b.id}`).value }));
  const twice = picks.find((p, i) => p.value && !["new", "none"].includes(p.value) && picks.findIndex((q) => q.value === p.value) !== i);
  if (twice) {
    flagField(twice.field, "Two bank accounts can't go into the same account here.");
    return toast("Pick a different account for each", "error");
  }
  const unsaid = picks.filter((p) => !p.value).map((p) => p.field);
  if (unsaid.length) {
    flagField(unsaid, "Say whether it is one you already have here. Adding it again would count the money twice.");
    return toast("Choose where each one goes", "error");
  }
  for (const { b, value } of picks) {
    if (value !== "new" || b.side === "invest" || isLoan(b)) continue;
    const from = bankConnectionOf(b)?.institution, here = couldBe(b, from, accounts, bankInUse());
    if (here && !(await confirmModal(`You already have ${acctLabel(here)} here. If ${bankAccountName(b)} is the same one, adding it again counts every purchase twice.`,
      { title: "Is this a different account?", confirmLabel: "It's a different one", danger: false }))) return;
  }
  // Said first, because what someone typed in goes when its place is taken by
  // the institution's own list.
  for (const { b, value } of picks) {
    if (b.side !== "invest" || ["new", "none"].includes(value) || value === b.asset_id) continue;
    const inIt = assets.filter((a) => a.parent_asset_id === value && isTypedIn(a));
    const from = bankConnectionOf(b)?.institution || "The company";
    if (listComing(b) && inIt.length) {
      if (!(await confirmModal(b.unread === "none" ? `${from} doesn't share what is in ${bankAccountName(b)}, only what it is worth, so what you typed in stays as it is.`
        : `${from} hasn't sent the list of what is in ${bankAccountName(b)} yet. What you typed in stays for now. When ${from}'s own list comes, it takes the place of yours.`,
        { title: b.unread === "none" ? "It only gives a total" : "Its list is still coming", confirmLabel: "OK", danger: false }))) return;
      continue;
    }
    const going = typedInOnly(b, inIt);
    if (!going.length) continue;
    const why = b.holdings.length ? `${from} doesn't list ${nameList(going.map((a) => a.name))} in ${bankAccountName(b)}` : `${from} says there is nothing in ${bankAccountName(b)}`;
    if (!(await confirmModal(`${why}, so ${going.length === 1 ? "it comes" : `those ${going.length} come`} out of ${assets.find((a) => a.id === value)?.name}. After that it always shows what ${from} says.`,
      { title: "Replace what you typed in?", confirmLabel: "Replace" }))) return;
  }
  const matched = [];
  for (const { b, field, value } of picks) {
    // The other connection lets go first: one account here is fed by one.
    const other = ["new", "none"].includes(value) ? null : bankInUse().find((o) => o.id !== b.id && (b.side === "invest" ? o.asset_id : o.account_id) === value);
    if (other) {
      const { error } = await sb.from("bank_accounts").update({ account_id: null, asset_id: null, left_out: true, started_on: null }).eq("id", other.id);
      if (error) { flagField(field, dbMessage(error)); return toast(dbMessage(error), "error"); }
    }
    if (b.side === "invest") {
      const made = value === "new" ? await openInvestmentForBank(b) : { id: value === "none" ? null : value };
      if (made.message) { flagField(field, made.message); return toast(made.message, "error"); }
      if (value === "new") $(field).add(new Option("The account just added", made.id, true, true));
      let { error } = await sb.from("bank_accounts").update({ asset_id: made.id, left_out: value === "none" }).eq("id", b.id);
      if (!error && made.id) ({ error } = await sb.rpc("bank_apply_holdings", { p_bank_account: b.id }));
      if (error) {
        const said = error.code === "23505" ? "That account is already kept up to date by another one." : dbMessage(error);
        flagField(field, said);
        await Promise.all([loadAssets(), loadBanks()]);
        return toast(said, "error");
      }
      continue;
    }
    let account_id = null;
    if (value === "new" || value.startsWith("debt:")) {
      const made = await openAccountForBank(b, value === "new" ? null : value.slice(5));
      if (made.message) { flagField(field, made.message); return toast(made.message, "error"); }
      account_id = made.id;
      // So that saving again after a later one fails does not open it twice.
      $(field).add(new Option("The account just added", made.id, true, true));
    } else if (value !== "none") account_id = value;
    // Everything read so far is already inside the balance about to be set, so
    // it is marked as history BEFORE the account can be used.
    let { error } = await sb.from("bank_transactions").update({ history: true }).eq("bank_account_id", b.id).eq("status", "new");
    if (!error) {
      ({ error } = await sb.from("bank_accounts").update({
        account_id, left_out: value === "none", started_on: account_id ? localDateISO() : null,
      }).eq("id", b.id));
    }
    if (error) {
      const said = error.code === "23505" ? "That account already gets its purchases from another bank account." : dbMessage(error);
      flagField(field, said);
      await Promise.all([loadAccounts(), loadBanks()]);
      return toast(said, "error");
    }
    if (account_id) matched.push(b.id);
  }
  await loadAccounts(); await Promise.all([loadAssets(), loadDebts(), loadAccountActivity(), loadBanks()]);
  if (picks.some(({ b }) => b.side === "invest")) await loadBankHoldings(true);
  await settleBankMatches();
  const refusals = [];
  for (const id of matched) {
    const problem = await setToBankBalance(bankAccounts.find((b) => b.id === id));
    if (problem) refusals.push(problem);
  }
  await Promise.all([loadAssets(), loadDebts(), loadAccountActivity()]);
  renderRecentTransactions();
  renderBanks();
  closeModal("bankMatchModal");
  if (refusals.length) return toast(`Matched, but a balance could not be set. ${refusals[0]}`, "error");
  toast(matched.length || picks.some(({ b, value }) => b.side === "invest" && value !== "none") ? "Matched, and set to what your bank says" : "Saved");
  if (bankList().earlier.length) openBankReview();
};

// ---- Looking through what the bank reported
const bankPick = (item) => bankPicks.get(item.id) || { choice: defaultChoice(item), other: item.other || "" };

function openBankReview() {
  bankRefusals.clear();
  renderBankReview();
  openModal("bankReviewModal");
}
$("bankReviewClose").onclick = () => closeModal("bankReviewModal");
$("bankReviewBtn").onclick = () => openBankReview();

function bankItemHtml(item) {
  const { choice, other } = bankPick(item);
  const back = item.amount < 0;
  const notes = [];
  if (choice === "same" && item.match) notes.push(`You have it as ${item.match.label}, ${shortDay(item.match.date)}. Nothing will be added.`);
  if (item.maybe) notes.push(`You already have ${item.maybe.label} for ${fmt(item.maybe.amount)} on ${shortDay(item.maybe.date)}. Is this the same one?`);
  if (choice === "moved" && item.otherDone) notes.push(`The other side is already counted in ${acctName(item.otherDone)}.`);
  const refused = bankRefusals.get(item.id);
  const options = choicesFor(item).map((g) => {
    const opts = g.options.map((o) => `<option value="${esc(o.value)}"${o.value === choice ? " selected" : ""}>${esc(o.label)}</option>`).join("");
    return g.label ? `<optgroup label="${esc(g.label)}">${opts}</optgroup>` : opts;
  }).join("");
  const others = [`<option value="">${item.otherDone ? "Already counted" : "Somewhere not in this app"}</option>`,
    ...otherAccounts(item, accounts).map((a) => `<option value="${esc(a.id)}"${a.id === other ? " selected" : ""}>${esc(acctLabel(a))}</option>`),
    ...debtsOnTheirOwn(item, accounts, countableDebts()).map((d) => `<option value="${esc(debtOnItsOwn(d.id))}"${debtOnItsOwn(d.id) === other ? " selected" : ""}>${esc(d.name)}</option>`)].join("");
  return `<li class="bank-item">
    <div class="bank-line"><strong>${esc(item.name)}</strong><span class="amt">${back ? "+" : ""}${fmt(Math.abs(item.amount))}</span></div>
    <p class="muted caption">${shortDay(item.date)}, ${esc(acctLabel(item.account))}</p>
    <div class="bank-picks">
      <select data-bank-choice="${esc(item.id)}" aria-label="What ${esc(item.name)} was">${options}</select>
      ${choice === "moved" ? `<select data-bank-other="${esc(item.id)}" aria-label="${back ? "Where it came from" : "Where it went"}">${others}</select>` : ""}
    </div>
    ${notes.map((n) => `<p class="text-sm">${esc(n)}</p>`).join("")}
    ${refused ? `<p class="field-error" role="alert">${esc(refused)}</p>` : ""}
  </li>`;
}

function bankChangeHtml(ch) {
  const has = ch.expense ? fmt(ch.expense.amount) : fmt(Math.abs(ch.from));
  const says = ch.to == null ? `Your bank has taken this back. You have it down as ${has}.`
    : `Your bank now says ${fmt(Math.abs(ch.to))}. You have it down as ${has}.`;
  return `<li class="bank-item">
    <div class="bank-line"><strong>${esc(ch.name)}</strong><span class="amt">${has}</span></div>
    <p class="muted caption">${shortDay(ch.row.bought_on)}, ${esc(acctLabel(ch.account))}</p>
    <p class="text-sm">${esc(says)}${ch.expense ? "" : " If yours is wrong, undo it in Recent History."}</p>
    <div class="setup-actions">
      ${ch.expense ? `<button type="button" class="btn-sm" data-bank-change-use="${esc(ch.id)}">${ch.to == null ? "Remove it" : `Change to ${fmt(Math.abs(ch.to))}`}</button>` : ""}
      <button type="button" class="secondary btn-sm" data-bank-change-keep="${esc(ch.id)}">Keep mine</button>
    </div>
  </li>`;
}

function renderBankReview() {
  const { fresh, earlier, changes } = bankList();
  const part = (id, items, html) => {
    $(id).classList.toggle("hidden", !items.length);
    $(`${id}List`).innerHTML = items.map(html).join("");
  };
  part("bankChanges", changes, bankChangeHtml);
  part("bankFresh", fresh, bankItemHtml);
  part("bankEarlier", earlier, bankItemHtml);
  const ready = (items) => items.filter((i) => bankPick(i).choice).length;
  const label = (n, tail) => (n === 1 ? `Save it${tail}` : `Save all ${n}${tail}`);
  $("bankFreshAdd").textContent = label(ready(fresh), "");
  $("bankFreshAdd").disabled = !ready(fresh);
  $("bankFreshLeft").textContent = ready(fresh) < fresh.length ? `${fresh.length - ready(fresh)} still ${fresh.length - ready(fresh) === 1 ? "needs" : "need"} a choice from you first.` : "";
  $("bankEarlierAdd").textContent = label(ready(earlier), " to your history");
  $("bankEarlierAdd").disabled = !ready(earlier);
  $("bankReviewEmpty").classList.toggle("hidden", !!(fresh.length || earlier.length || changes.length));
}

$("bankReviewModal").addEventListener("change", (ev) => {
  const choiceBox = ev.target.closest("[data-bank-choice]");
  const otherBox = ev.target.closest("[data-bank-other]");
  const id = choiceBox?.dataset.bankChoice || otherBox?.dataset.bankOther;
  if (!id) return;
  const item = bankList().all.find((i) => i.id === id);
  if (!item) return;
  const now = bankPick(item);
  bankPicks.set(id, choiceBox ? { ...now, choice: choiceBox.value } : { ...now, other: otherBox.value });
  bankRefusals.delete(id);
  renderBankReview();
  // The box just used was drawn again; give it its focus back.
  document.querySelector(`[${choiceBox ? "data-bank-choice" : "data-bank-other"}="${CSS.escape(id)}"]`)?.focus();
});

// The bank says this happened, so a card's limit has no say in it.
const asReported = (steps) => steps.flat().filter(Boolean).map(({ ceiling, ...step }) => step);

// Everything one row does when it is saved, as steps of one transaction, the
// row's own status last. The row is only ever taken while it is still waiting,
// so saving it on two devices at once adds it once.
function bankItemSteps(item, { choice, other }) {
  const { account, amount, date, name, history } = item;
  if (choice === "skip") return [bankMark(item.row, { status: "skipped" })];
  if (choice === "same") return [bankMark(item.row, bankMatchSet(item.match || { type: "expense", id: item.maybe.id }))];
  const id = crypto.randomUUID();
  const size = Math.abs(amount);
  const source = history ? "import" : "bank";
  const move = (steps) => (history ? [] : asReported(steps));
  if (choice === "fix") {
    const e = allExpenses.find((x) => x.id === item.maybe.id);
    if (!e) return null;
    return [
      { op: "update", table: "expenses", id: e.id, set: { amount }, expect: { amount: e.amount, account_id: e.account_id } },
      ...(isImported(e) ? [] : asReported(editChargeSteps(e.account_id, Number(e.amount), e.account_id, amount))),
      bankMark(item.row, bankMatchSet({ type: "expense", id: e.id })),
    ];
  }
  if (choice.startsWith("cat:")) {
    return [
      { op: "insert", table: "expenses", row: { id, amount, description: name, merchant: item.row.merchant || null, category: choice.slice(4),
        payment_type: account.type, account_id: account.id, occurred_at: date, source } },
      ...move(chargeSteps(account.id, amount, +1)),
      bankMark(item.row, { status: "added", expense_id: id }),
    ];
  }
  const asset = assetOfAccount(account.id), debt = debtOfAccount(account.id);
  const log = (kind, text, value, from = account.id, to = null, debtId = null) => {
    const step = activityStep(kind, text, value, date, from, to, debtId, null, source);
    step.row.id = id;
    return step;
  };
  const added = { status: "added", activity_id: id };
  const done = (rows = [item.row]) => rows.map((row) => bankMark(row, added));
  if (choice === "income") return [log("income", name, size), ...move([assetMove(asset, size)]), ...done()];
  if (choice === "interest") {
    return debt
      ? [log("owed_adjust", `Interest on ${debt.name} (from your bank)`, amount, account.id, null, debt.id), ...asReported([debtMove(debt, amount)]), ...done()]
      : [log("income", `Interest from ${asset.name} (from your bank)`, size), ...asReported([assetMove(asset, size)]), ...done()];
  }
  // To a loan with no account of its own.
  const loan = asset && amount > 0 && debts.find((d) => debtOnItsOwn(d.id) === other);
  if (loan) {
    return [log("liability_payment", `Paid ${fmt(size)} to ${loan.name} from ${asset.name}`, size, account.id, null, loan.id),
      ...asReported([assetMove(asset, -size, { floor: spendFloor(asset) }), payDebtSteps(loan, size, date, source)]), ...done()];
  }
  if (String(other).startsWith("debt:")) return null; // deleted since the list was drawn
  // Moved. Both rows are settled when the other end came from a bank as well.
  const otherAccount = accounts.find((a) => a.id === other);
  if (!otherAccount) {
    return debt
      ? [log("owed_adjust", `Payment to ${debt.name}, from outside this app`, amount, account.id, null, debt.id), ...asReported([debtMove(debt, amount)]), ...done()]
      : [log("asset_adjust", `${name}, moved ${amount > 0 ? "out of" : "into"} ${asset.name}`, -amount), ...asReported([assetMove(asset, -amount, { floor: spendFloor(asset) })]), ...done()];
  }
  const [from, to] = amount > 0 ? [account, otherAccount] : [otherAccount, account];
  const fromAsset = assetOfAccount(from.id), toAsset = assetOfAccount(to.id), toDebt = debtOfAccount(to.id);
  if (!fromAsset || (!toAsset && !toDebt)) return null;
  const both = item.rows.length > 1 && item.other === other ? item.rows.map((r) => bankRows.find((x) => x.id === r)) : [item.row];
  return [
    toDebt ? log("liability_payment", `Paid ${fmt(size)} to ${toDebt.name} from ${fromAsset.name}`, size, from.id, to.id, toDebt.id)
      : log("transfer", `Transferred ${fmt(size)} from ${acctLabel(from)} to ${acctLabel(to)}`, size, from.id, to.id),
    ...asReported([assetMove(fromAsset, -size, { floor: spendFloor(fromAsset) }), toDebt ? payDebtSteps(toDebt, size, date, source) : assetMove(toAsset, size)]),
    ...done(both),
  ];
}

// Saves every row that has a choice. Oldest first with money in before money
// out, so an account is never short of what had already arrived. Many go in one
// transaction; if that is refused they are tried one at a time, so one row that
// cannot be saved never holds up the rest.
async function saveBankItems(items) {
  if (!loadsGood(["banks", ...BALANCE_LOADS, "expenses", "activity"])) return toast("Some of your records have not loaded, so nothing was saved. Try again in a moment.", "error");
  const todo = items.map((item) => ({ item, pick: bankPick(item) })).filter((t) => t.pick.choice)
    .sort((a, b) => (a.item.row.posted_on < b.item.row.posted_on ? -1 : a.item.row.posted_on > b.item.row.posted_on ? 1 : a.item.amount - b.item.amount));
  bankRefusals.clear();
  const saved = [];
  let lost = null;
  const run = async (group) => {
    const parts = group.map((t) => bankItemSteps(t.item, t.pick));
    if (parts.some((p) => !p)) return { code: "gone", message: "Something this needs is no longer there. Pick something else for it." };
    const { error, message } = await moneyTx(parts.flat(), { reloadActivity: false });
    if (error && !error.code) lost = message;
    return error ? { code: error.code, message } : null;
  };
  for (let i = 0; i < todo.length && !lost; i += BANK_ADD_AT_ONCE) {
    const group = todo.slice(i, i + BANK_ADD_AT_ONCE);
    if (!(await run(group))) { saved.push(...group); continue; }
    for (const t of group) {
      if (lost) break;
      const refused = await run([t]);
      if (refused) bankRefusals.set(t.item.id, refused.message); else saved.push(t);
    }
  }
  for (const { item, pick } of saved) {
    if (pick.choice.startsWith("cat:") && pick.choice.slice(4) !== item.category) await rememberCategory({ merchant: item.row.merchant, description: item.name }, pick.choice.slice(4));
    bankPicks.delete(item.id);
  }
  await Promise.all([loadAssets(), loadDebts(), loadExpenses(), loadAccountActivity(), loadBanks()]);
  await settleBankMatches();
  if (loadsGood(MONEY_LOADS)) await followBills();
  renderRecentTransactions();
  // One refused only because another device saved it first is not waiting any
  // more, and is no failure.
  const waiting = new Set([...bankList().fresh, ...bankList().earlier].map((i) => i.id));
  let elsewhere = 0;
  for (const id of [...bankRefusals.keys()]) if (!waiting.has(id)) { bankRefusals.delete(id); elsewhere++; }
  // The list just read back says what was really saved, when it could be read.
  if (lost && loadsGood(["banks"])) {
    if (!waiting.size) { closeModal("bankReviewModal"); return toast("The connection dropped, but everything was saved."); }
    lost = "The connection dropped part way. What is still listed was not saved, so save it again.";
  }
  if (lost) return toast(lost, "error");
  if (bankRefusals.size) return toast(`Saved ${saved.length}. ${bankRefusals.size} could not be saved, and each one says why.`, "error");
  const { fresh, earlier, changes } = bankList();
  if (!fresh.length && !earlier.length && !changes.length) closeModal("bankReviewModal");
  toast(elsewhere ? `Saved ${saved.length}. ${elsewhere} ${elsewhere === 1 ? "was" : "were"} already saved on another device.` : `Saved ${saved.length}`);
}
async function skipEarlierBankItems() {
  const { earlier } = bankList();
  const { message } = await moneyTx(earlier.map((i) => bankMark(i.row, { status: "skipped" })), { reloadActivity: false });
  if (message) toast(message, "error");
  await loadBanks();
  if (!message && !bankList().fresh.length && !bankList().changes.length) closeModal("bankReviewModal");
}
// Bound here rather than through onclick: these buttons say how many are left,
// and the busy spinner puts back the words it found, so the sheet is drawn
// again once it has let go of them.
for (const [id, work] of [
  ["bankFreshAdd", () => saveBankItems(bankList().fresh)],
  ["bankEarlierAdd", () => saveBankItems(bankList().earlier)],
  ["bankEarlierSkip", skipEarlierBankItems],
]) $(id).addEventListener("click", () => trackBusy(work(), $(id)).finally(renderBankReview));

// Something the bank changed after it was added: take its figure, or keep ours.
async function answerBankChange(id, use) {
  const ch = bankList().changes.find((x) => x.id === id);
  if (!ch) return;
  const e = ch.expense;
  const noted = (set) => ({ op: "update", table: "bank_transactions", id, set, expect: { changed_to: ch.row.changed_to, taken_back: ch.row.taken_back } });
  let steps;
  if (!use) steps = [noted({ changed_to: null, taken_back: false })];
  else if (ch.to == null) {
    const refusal = expenseRemovalRefusal([e]);
    if (refusal) return toast(refusal, "error");
    steps = [noted({ status: "skipped", taken_back: false, expense_id: null }),
      { op: "delete", table: "expenses", id: e.id, expect: { amount: e.amount, account_id: e.account_id } },
      ...(isImported(e) ? [] : chargeSteps(e.account_id, Number(e.amount), -1))];
  } else {
    steps = [{ op: "update", table: "expenses", id: e.id, set: { amount: ch.to }, expect: { amount: e.amount, account_id: e.account_id } },
      ...(isImported(e) ? [] : asReported(editChargeSteps(e.account_id, Number(e.amount), e.account_id, ch.to))),
      noted({ amount: ch.to, changed_to: null })];
  }
  const { message } = await moneyTx(steps);
  await Promise.all([loadAssets(), loadDebts(), loadExpenses(), loadBanks()]);
  renderBankReview();
  toast(message || (use ? "Changed to match your bank" : "Kept yours"), message ? "error" : "info");
}
$("bankReviewModal").addEventListener("click", (ev) => {
  const btn = ev.target.closest("[data-bank-change-use], [data-bank-change-keep]");
  if (btn) trackBusy(answerBankChange(btn.dataset.bankChangeUse || btn.dataset.bankChangeKeep, !!btn.dataset.bankChangeUse), btn);
});

$("bankList").addEventListener("click", (ev) => {
  const btn = ev.target.closest("button");
  if (!btn) return;
  const { bankAgain, bankAdd, bankRemove, bankChange, bankBalance, bankType } = btn.dataset;
  if (bankAgain) openBankConnect(bankAgain);
  else if (bankAdd) openBankConnect(bankAdd, true);
  else if (bankChange) openBankMatch(bankAccounts.filter((b) => b.id === bankChange));
  else if (bankBalance) trackBusy(useBankBalance(bankBalance), btn);
  else if (bankType) typeBankBalance(bankAccounts.find((b) => b.id === bankType));
  else if (bankRemove) trackBusy(disconnectBank(bankRemove), btn);
});

// The bank gives no balance for it, so it starts from the figure the person
// types in, in the same panel any other account's balance is corrected in.
function typeBankBalance(b) {
  const account = bankAccountOf(b), debt = account && debtOfAccount(account.id);
  if (debt) openDebtBalanceForm(debt.id, "owed");
  else if (account) openAssetAdjust(account.id);
}
// Matched, with no balance from the bank, and not typed in since. A payment the
// bank sent is not someone typing, and a figure from before it was matched says
// nothing about what the bank has sent since.
const bankTypedKey = (b) => `bankTyped:${b.id}:${b.started_on || ""}`;
const bankNeedsBalance = () => bankInUse().filter((b) => {
  const account = b.side !== "invest" && b.bank_balance == null && bankAccountOf(b);
  return account && !prefGet(bankTypedKey(b)) && !accountActivity.some((a) => (a.kind === "owed_adjust" || a.kind === "asset_adjust")
    && a.account_id === account.id && a.source !== "bank" && a.occurred_at >= (b.started_on || ""));
});
// Typing the figure already here (a card paid off, at $0) changes nothing and so
// writes nothing down. It still answers the question.
function sameBalanceTyped(accountId) {
  for (const b of bankInUse()) if (b.account_id === accountId && b.bank_balance == null) prefSet(bankTypedKey(b), "1");
  renderBanks();
}

async function useBankBalance(id) {
  const problem = await setToBankBalance(bankAccounts.find((b) => b.id === id));
  await Promise.all([loadAssets(), loadDebts()]);
  renderRecentTransactions();
  renderBanks();
  toast(problem || "Set to what your bank says", problem ? "error" : "info");
}

async function disconnectBank(id) {
  const c = bankConnections.find((x) => x.id === id);
  if (!c) return;
  const name = c.institution || "this bank";
  const kept = bankAccounts.some((b) => b.connection_id === id && b.asset_id);
  const ok = await confirmModal(
    `The app stops reading ${name}, and anything still waiting to be added goes. What is already in your records stays${kept ? ", and what you hold there is yours to update from then on" : ""}.${c.environment === "production" ? " This does not give back one of the 10 free connections." : ""}`,
    { title: `Disconnect ${name}?`, confirmLabel: "Disconnect" });
  if (!ok) return;
  const { data, problem } = await bankApi("remove", { id });
  if (problem) return toast(problem, "error");
  await loadBanks();
  await loadBankHoldings(kept);
  toast(data.told_bank ? "Disconnected" : `Disconnected here, but ${BANK_SERVICE.name} could not be told. Remove it at ${BANK_SERVICE.manage} as well.`, data.told_bank ? "info" : "error");
}

// ---- HELP MODAL --------------------------------------------------------
// One shared modal (index.html) for all 4 pages' documentation - openHelp
// swaps which #helpContent* block and pill is active rather than opening
// four separate modals, so browsing another page's help doesn't need a
// close/reopen. Static content, no data to load - unlike every other
// modal in this file, this one has no corresponding loadX()/renderX().
const HELP_PAGES = ["log", "plan", "reports", "invest"];
const HELP_TITLES = { log: "Log page help", plan: "Plan page help", reports: "Reports help", invest: "Investments help" };
// Help topics are collapsed by default and open one at a time on click.
// Markup-driven and wired once, the same shape wireInfoIcons() uses: a new
// topic is markup-only, no wiring call of its own.
//
// The page diagram doubles as a table of contents - clicking a row opens the
// matching topic below. The match is made at RUNTIME by comparing the row's
// label to each topic's heading rather than by hand-annotating every <rect>
// in four SVGs, so a diagram row and its topic cannot drift out of sync as
// long as they are still named the same thing. A row with no matching topic
// (several are captions like "only when any are detected") simply stays
// inert rather than erroring.
// A diagram label's parenthetical is a caption, not part of the name
// ("Upcoming renewals (30 days)", "Overview (recap in words, then the
// numbers)"), so it is stripped before matching - leaving it in stopped
// those rows matching a topic that plainly describes them.
const helpLabelKey = (s) => (s || "")
  .replace(/\([^)]*\)/g, " ")
  .toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

function setHelpTopicOpen(topic, open) {
  const head = topic.querySelector(".help-topic-head");
  const body = topic.querySelector(".help-topic-body");
  if (!head || !body) return;
  body.classList.toggle("hidden", !open);
  head.setAttribute("aria-expanded", open ? "true" : "false");
}

function openHelpTopic(topic) {
  setHelpTopicOpen(topic, true);
  // scrollIntoView on the topic scrolls the sheet, not the page behind it,
  // since .sheet is the scrolling container here.
  topic.scrollIntoView({ block: "start", behavior: "smooth" });
  document.querySelectorAll(".help-topic.flash").forEach((t) => t.classList.remove("flash"));
  topic.classList.add("flash");
}

function wireHelpTopics() {
  document.querySelectorAll(".help-topic").forEach((topic) => {
    const head = topic.querySelector(".help-topic-head");
    if (!head) return;
    const toggle = () => {
      const isOpen = head.getAttribute("aria-expanded") === "true";
      setHelpTopicOpen(topic, !isOpen);
      topic.classList.remove("flash");
    };
    head.onclick = toggle;
  });

  // Group each diagram row's <rect>+<text> so the whole row is one target.
  document.querySelectorAll(".help-diagram svg").forEach((svg) => {
    const texts = [...svg.querySelectorAll("text")];
    const rects = [...svg.querySelectorAll("rect")];
    texts.forEach((text) => {
      const label = helpLabelKey(text.textContent);
      // **Scoped to this diagram's own page**, not the whole document. A
      // document-wide search matched the first topic in DOM order, so the
      // Reports diagram's "Net worth trend" row resolved to the LOG page's
      // "Net worth" topic (prefix match, Log comes first) and clicking it
      // silently opened something on a hidden page. Caught by asserting
      // every row resolves to a topic on its own page.
      const scope = svg.closest('[id^="helpContent"]') || document;
      const candidates = [...scope.querySelectorAll(".help-topic")];
      const keyOf = (t) => {
        const h = t.querySelector(".help-topic-head");
        return h ? helpLabelKey(h.textContent) : "";
      };
      // Exact before prefix, so a row whose label is a strict prefix of a
      // longer heading (or vice versa) never beats its own exact match.
      const topic = candidates.find((t) => keyOf(t) === label)
        // A heading can cover several diagram rows at once ("By category /
        // By account / By payment type"), so a row matching any one of its
        // slash-separated parts counts - without this those rows were inert
        // even though a real topic described them.
        || candidates.find((t) => {
          const h = t.querySelector(".help-topic-head");
          if (!h) return false;
          // Prefix, not equality, so "All subscriptions/bills" still finds
          // the "All subscriptions" half of a combined heading.
          return h.textContent.split("/").map(helpLabelKey)
            .some((part) => part && (part === label || label.startsWith(part) || part.startsWith(label)));
        })
        || candidates.find((t) => {
          const key = keyOf(t);
          return key && (label.startsWith(key) || key.startsWith(label));
        });
      if (!topic) return;
      // The rect sharing this row is the one whose band contains the text.
      const y = parseFloat(text.getAttribute("y"));
      const rect = rects.find((r) => {
        const ry = parseFloat(r.getAttribute("y")), rh = parseFloat(r.getAttribute("height"));
        return Number.isFinite(ry) && Number.isFinite(rh) && y >= ry && y <= ry + rh;
      });
      // The rows are real controls (clicking one opens its topic), so they
      // need names and keyboard access, not just a pointer cursor. The <rect>
      // carries them and the <text> is marked presentational, so the row is
      // announced once rather than twice.
      if (rect) {
        rect.setAttribute("role", "button");
        rect.setAttribute("tabindex", "0");
        rect.setAttribute("aria-label", `${text.textContent.trim()}, open this topic`);
        rect.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" || ev.key === " ") { ev.preventDefault(); openHelpTopic(topic); }
        });
      }
      text.setAttribute("aria-hidden", "true");
      for (const el of [text, rect]) {
        if (!el) continue;
        el.classList.add("diagram-row");
        // Cursor comes from the .help-diagram .diagram-row CSS rule, NOT an
        // inline style: the tour clones this same SVG into .tour-diagram,
        // and cloneNode copies attributes but not handlers - an inline
        // cursor would have made the tour's copy look clickable while
        // doing nothing. Scoping it in CSS keeps the affordance where the
        // behaviour actually is.
        el.onclick = () => openHelpTopic(topic);
      }
    });
  });
}
wireHelpTopics();

function openHelp(page) {
  $("helpModalTitle").textContent = HELP_TITLES[page];
  for (const p of HELP_PAGES) {
    $(`helpContent${cap(p)}`).classList.toggle("hidden", p !== page);
  }
  document.querySelectorAll("[data-help-page]").forEach((el) => {
    el.classList.toggle("active", el.dataset.helpPage === page);
  });
  // Reset to the collapsed table-of-contents view on every open, rather
  // than restoring whatever was left expanded last time - the diagram plus
  // the heading list is the point of the redesign.
  document.querySelectorAll(".help-topic").forEach((t) => {
    setHelpTopicOpen(t, false);
    t.classList.remove("flash");
  });
  openModal("helpModal");
}
// ---- FIRST-RUN GUIDED TOUR -------------------------------------------------
// Step content and the visibility filter live in tour.js (pure); everything
// here is the DOM half - measuring targets, moving the spotlight, and
// remembering which pages have been toured.
//
// Per-device via localStorage, matching lastView/investTab rather than the
// profiles table: this is UI state, not account data, and seeing the tour
// once on a phone and once on a desktop is reasonable rather than a bug.
const tourSeenKey = (view) => `tourDone:${view}`;
const tourSeen = (view) => prefGet(tourSeenKey(view)) === "1";
const markTourSeen = (view) => prefSet(tourSeenKey(view), "1");

let tourView = null;
let tourSteps = [];
let tourIndex = -1;

// A target has to exist and actually be rendered.
//
// getClientRects().length is the test rather than a width/height check: a
// display:none element (which .hidden sets) generates no boxes and returns
// 0, while a rendered element returns at least one box even when it is
// currently zero-width. Measuring width instead dropped every full-width
// card the moment the viewport was narrow, which is a real failure mode on
// a small screen and not just a testing artifact. offsetParent is no good
// here either - it is null for a position:fixed element, and the nav this
// tour points at is fixed.
//
// A step carrying `subtab` is measured with that panel temporarily revealed.
// Without this, every card behind a Log sub-tab would be filtered out of the
// tour whenever it is not the active one - the Log tour would silently run 7
// steps instead of 12 depending on which tab you happened to leave it on.
// Such a step IS reachable, because renderTourStep switches to its panel
// before showing it. Both style writes are synchronous with no paint between
// them, so nothing flickers.
//
// A panel can sit inside ANOTHER tab panel: Holdings is a sub-tab of My
// portfolio, which is itself one of the two top-level Investments tabs. Only
// the innermost was revealed, so with Market showing (the default) the
// portfolio steps measured as nothing and were dropped from every tour, which
// is exactly the reader they were written for. Every hidden tab panel on the
// way up is revealed now, and showSubTabFor() switches each of them.
function tourTargetShowable(step) {
  const revealed = step.subtab
    ? subTabChain(step.subtab).map((id) => $(id)).filter((p) => p && p.classList.contains("hidden"))
    : [];
  for (const p of revealed) p.classList.remove("hidden");
  const el = $(step.target);
  const showable = !!el && el.getClientRects().length > 0;
  for (const p of revealed) p.classList.add("hidden");
  return showable;
}

// The tab panels from the outermost down to `panelId`: the panel itself and
// every ancestor that some [data-subtab] button controls.
function subTabChain(panelId) {
  const chain = [];
  for (let el = $(panelId); el; el = el.parentElement) {
    if (el.id && document.querySelector(`[data-subtab="${el.id}"]`)) chain.unshift(el.id);
  }
  return chain;
}

// Switch to whichever sub-tab group owns this panel, given only the panel id,
// and to every enclosing tab on the way, outermost first. The bar is found by
// the storage key wireSubTabs() writes onto it rather than by the
// .subtab-pills class: the top-level Investments bar is a plain row, so the
// class lookup never found it and asking for a portfolio panel did nothing.
function showSubTabFor(panelId) {
  for (const id of subTabChain(panelId)) {
    const btn = document.querySelector(`[data-subtab="${id}"]`);
    const bar = btn && btn.closest("[data-subtab-store]");
    if (bar) setSubTab(bar.id, bar.dataset.subtabStore, id);
  }
}

function endTour(markSeen = true) {
  if (markSeen && tourView) markTourSeen(tourView);
  tourView = null;
  tourSteps = [];
  tourIndex = -1;
  $("tour").classList.add("hidden");
  for (const bar of tourTabsBefore) {
    const el = $(bar.id);
    const now = el?.querySelector("[data-subtab].active")?.dataset.subtab || null;
    // Through the same scroll hold a tab click uses: going back to a shorter
    // tab shortens the page, and the browser would otherwise jump.
    if (bar.active && now !== bar.active) preserveScrollAcross(el, () => setSubTab(bar.id, bar.store, bar.active));
  }
  tourTabsBefore = [];
}

function renderTourStep() {
  const step = tourSteps[tourIndex];
  if (!step) return endTour();
  // Before measuring anything: a step behind a sub-tab has to have that tab
  // showing, or the spotlight would ring an element with no box.
  if (step.subtab) showSubTabFor(step.subtab);
  const target = $(step.target);
  if (!target) return tourGo(1);

  $("tourTitle").textContent = step.title;
  $("tourBody").textContent = step.body;
  $("tourCount").textContent = `${tourIndex + 1} of ${tourSteps.length}`;
  $("tourBack").classList.toggle("hidden", tourIndex === 0);
  $("tourNext").textContent = tourIndex === tourSteps.length - 1 ? "Done" : "Next";

  // The opening step of each page shows that page's help diagram. Cloned
  // from the help modal rather than restated here, so it cannot drift from
  // the diagram the help sheet shows - see tour.js's note on `diagram`.
  const diagramBox = $("tourDiagram");
  diagramBox.innerHTML = "";
  const source = step.diagram ? $(step.diagram) : null;
  if (source) {
    const copy = source.cloneNode(true);
    copy.removeAttribute("id"); // never two nodes sharing the source's id
    diagramBox.appendChild(copy);
  }
  diagramBox.classList.toggle("hidden", !source);

  // behavior:"auto" scrolls synchronously, so the rect read straight after
  // it already describes the post-scroll position - no frame to wait for,
  // and measuring here rather than in a rAF keeps this working in a tab
  // that is not currently visible (see maybeStartTour for why that matters).
  if (step.placement !== "center") {
    target.scrollIntoView({ block: "center", behavior: "auto" });
  }
  positionTourStep(step, target);
}

function positionTourStep(step, target) {
  const spot = $("tourSpot");
  const card = $("tourCard");
  const arrow = $("tourArrow");
  const r = target.getBoundingClientRect();
  const pad = 6;

  // "center" is the page-level opening step: dim everything, no ring around
  // a whole view, and put the card in the middle.
  if (step.placement === "center") {
    // Collapsed to nothing at the centre rather than display:none - the
    // dimming IS this element's box-shadow, so hiding it would leave the
    // opening step sitting on an undimmed page. Border goes transparent so
    // the collapsed ring is not a visible dot.
    spot.style.display = "";
    spot.style.borderColor = "transparent";
    spot.style.top = "50%";
    spot.style.left = "50%";
    spot.style.width = "0px";
    spot.style.height = "0px";
    card.style.top = "50%";
    card.style.left = "50%";
    card.style.transform = "translate(-50%, -50%)";
    arrow.classList.add("hidden");
    return;
  }

  spot.style.display = "";
  spot.style.borderColor = "";
  card.style.transform = "";
  arrow.classList.remove("hidden");
  spot.style.top = `${r.top - pad}px`;
  spot.style.left = `${r.left - pad}px`;
  spot.style.width = `${r.width + pad * 2}px`;
  spot.style.height = `${r.height + pad * 2}px`;

  const cardH = card.offsetHeight;
  const gap = 14;
  // Honour the step's preference only when it actually fits - otherwise a
  // step near the bottom of the viewport would render its card off-screen.
  const roomBelow = window.innerHeight - r.bottom;
  const below = step.placement === "bottom" ? roomBelow > cardH + gap : !(r.top > cardH + gap);
  const top = below ? r.bottom + gap : r.top - cardH - gap;

  card.style.top = `${Math.max(8, Math.min(top, window.innerHeight - cardH - 8))}px`;
  const cardW = card.offsetWidth;
  const left = r.left + r.width / 2 - cardW / 2;
  card.style.left = `${Math.max(8, Math.min(left, window.innerWidth - cardW - 8))}px`;

  arrow.classList.toggle("up", below);
  arrow.classList.toggle("down", !below);
  // Point at the target's centre, clamped so the arrow stays on the card.
  const arrowLeft = r.left + r.width / 2 - parseFloat(card.style.left) - 7;
  arrow.style.left = `${Math.max(14, Math.min(arrowLeft, cardW - 28))}px`;
}

function tourGo(delta) {
  const next = tourIndex + delta;
  if (next < 0) return;
  if (next >= tourSteps.length) return endTour();
  tourIndex = clampStep(next, tourSteps.length);
  renderTourStep();
}

// `force` is the Replay path from the help sheet - it ignores both the
// seen flag and the "already running" guard.
function startTour(view, force = false) {
  if (!force && tourSeen(view)) return;
  if (tourView && !force) return;
  const steps = visibleSteps(TOUR_STEPS[view] || [], tourTargetShowable);
  if (!steps.length) return;
  tourView = view;
  tourSteps = steps;
  tourIndex = 0;
  // Which tab each tab bar was on, so the tour can put them back. Steps
  // behind a tab switch to it, and setSubTab() remembers that choice, so the
  // Investments tour used to leave a brand-new account on an empty My
  // portfolio tab and reopen it there next time, when the market is the
  // reason that page is where a new account lands.
  tourTabsBefore = [...document.querySelectorAll("[data-subtab-store]")].map((bar) => ({
    id: bar.id, store: bar.dataset.subtabStore,
    active: bar.querySelector("[data-subtab].active")?.dataset.subtab || null,
  }));
  $("tour").classList.remove("hidden");
  renderTourStep();
}
let tourTabsBefore = [];

// A short timeout, deliberately NOT requestAnimationFrame. rAF does not fire
// at all while a tab is hidden, so a first load in a background tab (or any
// tab the browser considers not visible) left the tour silently never
// starting - it only appeared if and when the tab was focused. A timeout
// fires regardless of visibility. The delay exists because showView() only
// toggles .hidden and the freshly-shown view needs one style recalculation
// before its cards measure as anything other than zero-height.
function maybeStartTour(view) {
  if (tourSeen(view)) return;
  setTimeout(() => startTour(view), 60);
}

$("tourNext").onclick = () => tourGo(1);
$("tourBack").onclick = () => tourGo(-1);
$("tourSkip").onclick = () => endTour();
// Reposition rather than close: an orientation change, a keyboard
// dismissal, or the step's own scrollIntoView would otherwise leave the ring
// pointing at empty space.
//
// **Body scroll is deliberately NOT locked while the tour runs**, which was
// the first instinct and is wrong: the spotlight is positioned from a
// viewport rect, but each step reaches its target BY scrolling, so locking
// scroll stopped scrollIntoView from doing anything and left the ring stuck
// on the previous target with the card off-screen. Repositioning on scroll
// keeps the ring attached instead, and the full-screen overlay already stops
// the user scrolling the page out from under it by hand.
function repositionCurrentTourStep() {
  if (!tourView) return;
  const step = tourSteps[tourIndex];
  const target = step && $(step.target);
  if (target) positionTourStep(step, target);
}
window.addEventListener("resize", repositionCurrentTourStep);
window.addEventListener("scroll", repositionCurrentTourStep, { passive: true });

$("helpLogBtn").onclick = () => openHelp("log");
$("helpPlanBtn").onclick = () => openHelp("plan");
$("helpReportsBtn").onclick = () => openHelp("reports");
$("helpInvestBtn").onclick = () => openHelp("invest");
$("helpClose").onclick = () => closeModal("helpModal");
// Replays the tour for whichever page's help is currently open. Closes the
// sheet first so the spotlight is measuring the real page, not a modal.
$("helpReplayTour").onclick = () => {
  const page = document.querySelector("[data-help-page].active")?.dataset.helpPage || lastView();
  closeModal("helpModal");
  // Switch to the page first. The help sheet can show any page's help via its
  // pill row, so the page being read about is frequently NOT the one on
  // screen - and a tour whose targets are all hidden filters down to nothing
  // and silently does not appear.
  goToView(page);
  setTimeout(() => startTour(page, true), 60);
};
document.querySelectorAll("[data-help-page]").forEach((el) => {
  el.onclick = () => openHelp(el.dataset.helpPage);
});

// ---- FEEDBACK AND BUG REPORTS ----------------------------------------------
// The one route from someone using the app to whoever maintains it. Reached
// from the Help sheet rather than Profile because Help is on all four pages
// and Profile is only on Log: "this is broken" should not need navigating
// somewhere else first.
//
// NOTHING FINANCIAL IS SENT, and that is the rule the whole feature is built
// around rather than a property it happens to have. What leaves the app is the
// message the user typed, which page they were on, and the browser string -
// each of them stated in the form before the button is pressed. No balance, no
// account, no transaction is attached, because a ticket has to be safe for the
// maintainer to read and quote. If a figure matters to the report, the user
// types it in themselves.
//
// Status and any reply are the MAINTAINER's side and are read-only here: the
// table has no update policy and no update grant for authenticated, so the
// app could not write them even by mistake. See supabase/77_feedback_tickets.sql.
const FEEDBACK_MAX_CHARS = 2000;
const FEEDBACK_KIND_LABEL = {
  problem: "Something is broken",
  idea: "An idea for the app",
  question: "A question",
  other: "Something else",
};
// Plain words, the same bar every other visible string in this app holds.
// "new" says what it means to the reader - that nobody has got to it yet -
// rather than restating the database's own value.
const FEEDBACK_STATUS_LABEL = {
  new: "Not looked at yet",
  planned: "Planned",
  in_progress: "Being worked on",
  done: "Done",
  declined: "Not going ahead",
};
// The four view ids are internal; the reader sees the name on the nav button.
// Never leak an internal identifier into visible text.
const FEEDBACK_PAGE_LABEL = { log: "Log", plan: "Plan", reports: "Reports", invest: "Investments" };
const FEEDBACK_STATUS_TONE = {
  new: "is-open", planned: "is-open", in_progress: "is-open",
  done: "is-done", declined: "is-closed",
};

let feedbackTickets = [];

// Loaded when the sheet opens rather than at startup. Most sessions never
// send feedback, and a round trip on every app load for a card most people
// never see is the cost SheetJS is lazy-loaded to avoid. The trade is real and
// worth stating: a reply is seen the next time this sheet is opened, not
// announced when it arrives.
async function loadFeedbackTickets() {
  // supabase-js resolves on a query error rather than rejecting, so .error is
  // checked explicitly - without it a failed load renders as "you have not
  // sent anything", which tells the user their history is gone rather than
  // that the request broke.
  const { data, error } = await sb.from("feedback_tickets")
    .select("*").order("created_at", { ascending: false });
  if (error) { renderLoadError("feedbackList", error, loadFeedbackTickets); return; }
  feedbackTickets = data || [];
  renderFeedbackTickets();
}

function renderFeedbackTickets() {
  const el = $("feedbackList");
  if (!el) return;
  if (!feedbackTickets.length) {
    el.innerHTML = `<p class="muted">Nothing sent yet. Anything you send shows up here with how far it has got.</p>`;
    return;
  }
  el.innerHTML = feedbackTickets.map((t) => {
    const status = FEEDBACK_STATUS_LABEL[t.status] || t.status;
    const tone = FEEDBACK_STATUS_TONE[t.status] || "is-open";
    // Every one of these is the user's own free text or a maintainer-written
    // reply, so all of it is escaped. plainDashes() on the reply for the same
    // reason every other written-elsewhere string gets it: an em dash has no
    // business reaching this app's screen.
    return `
      <div class="exp" style="cursor:default;flex-direction:column;align-items:stretch;gap:4px">
        <div style="display:flex;justify-content:space-between;gap:12px">
          <strong class="text-sm">${esc(FEEDBACK_KIND_LABEL[t.kind] || t.kind)}</strong>
          <span class="text-xs ticket-status ${tone}">${esc(status)}</span>
        </div>
        <div class="meta">Sent ${esc(timeAgo(t.created_at))}${t.page ? " · from " + esc(FEEDBACK_PAGE_LABEL[t.page] || t.page) : ""}</div>
        <div class="text-sm ticket-message">${esc(t.message)}</div>
        ${t.response ? `<div class="ticket-reply"><strong class="text-xs">Reply</strong><div class="ticket-message">${esc(plainDashes(t.response))}</div></div>` : ""}
      </div>`;
  }).join("");
}


function updateFeedbackCharsLeft() {
  const el = $("feedbackCharsLeft");
  if (!el) return;
  el.textContent = String(Math.max(0, FEEDBACK_MAX_CHARS - $("feedbackMessage").value.length));
}

function openFeedback() {
  openModal("feedbackModal");
  updateFeedbackCharsLeft();
  $("feedbackList").innerHTML = `<p class="muted">Loading...</p>`;
  loadFeedbackTickets();
}

// Wired by CLASS, not four ids: the button is identical on every page and
// opens the same sheet, unlike Help and Export which each need to know which
// page they are on. Markup-driven the same way wireInfoIcons() is, so adding
// it to a fifth page is markup only.
for (const btn of document.querySelectorAll(".feedback-btn")) btn.onclick = () => openFeedback();
$("feedbackClose").onclick = () => closeModal("feedbackModal");
$("feedbackMessage").oninput = updateFeedbackCharsLeft;

$("feedbackSendBtn").onclick = async () => {
  const message = $("feedbackMessage").value.trim();
  if (!message) {
    flagField("feedbackMessage", "Write what happened or what you would like before sending.");
    return toast("Nothing to send yet", "error");
  }
  // maxlength on the input is a browser hint, not a guarantee - it is not
  // enforced on a pasted value and nothing here calls checkValidity(), so the
  // real bound is checked again. The table has the same check, and hitting it
  // there would surface as a raw Postgres constraint message.
  if (message.length > FEEDBACK_MAX_CHARS) {
    flagField("feedbackMessage", `That is ${message.length} characters. The limit is ${FEEDBACK_MAX_CHARS}.`);
    return toast("Message is too long", "error");
  }
  const kind = $("feedbackKind").value;
  if (!FEEDBACK_KIND_LABEL[kind]) {
    flagField("feedbackKind");
    return toast("Pick what this is about", "error");
  }
  // Once sent it cannot be edited or withdrawn - there is no update or delete
  // grant, deliberately, so a ticket cannot vanish halfway through being
  // fixed. That is a real consequence of pressing this button, so it is
  // confirmed rather than discovered, the same way every other path that puts
  // data outside the app already asks first.
  if (!(await confirmModal("This goes to whoever maintains the app, along with the page you were on and your browser version. Nothing about your money is attached. It cannot be edited or taken back afterwards.",
    { title: "Send this feedback?", confirmLabel: "Send it", danger: false }))) return;

  const { error } = await sb.from("feedback_tickets").insert({
    kind,
    message,
    page: lastView(),
    // The reporting browser, so a problem that only happens on one device is
    // traceable. Sliced because a UA string has no real length limit and this
    // is context, not content.
    user_agent: (navigator.userAgent || "").slice(0, 400),
  });
  if (error) {
    // The raw database text is for whoever maintains this, not for the person
    // who just typed a message: the failure this form had for its whole first
    // six weeks read "new row violates row-level security policy for table
    // feedback_tickets", which tells a user nothing and does not even say the
    // message was not sent. Their words stay in the box so nothing is lost.
    console.warn("feedback: could not send", error);
    flagField("feedbackMessage", "This was not sent. Your message is still here, so you can try again.");
    return toast("Could not send that. Nothing was lost, please try again in a moment.", "error");
  }
  $("feedbackMessage").value = "";
  updateFeedbackCharsLeft();
  await loadFeedbackTickets();
  toast("Sent, thank you");
};

// parseInt returns NaN on empty/invalid input - toNullableInt keeps that
// out of the row entirely (null) rather than writing NaN, same
// reasoning as the pre-existing graduation_year handling below.
function toNullableInt(value) {
  const n = parseInt(value, 10);
  return Number.isFinite(n) ? n : null;
}

$("profileSave").onclick = async () => {
  if (!loadedOnce.has("profile")) return toast(PROFILE_NOT_LOADED, "error");
  const row = {
    id: userId,
    display_name: $("pName").value.trim() || null,
    status: $("pStatus").value,
    is_military: $("pMilitary").checked,
    is_first_responder_healthcare: $("pFirstResponder").checked,
    birth_year: toNullableInt($("pBirthYear").value),
    occupation: $("pOccupation").value.trim() || null,
    employer: $("pEmployer").value.trim() || null,
    graduation_year: toNullableInt($("pGradYear").value),
    school: $("pSchool").value.trim() || null,
    housing_status: $("pHousing").value || null,
    employment_status: $("pEmployment").value || null,
    household_size: toNullableInt($("pHouseholdSize").value),
    dependents: toNullableInt($("pDependents").value),
    financial_goals: $("pGoals").value.trim() || null,
    notes: $("pNotes").value.trim() || null,
  };
  $("profileSave").disabled = true;
  const { error } = await sb.from("profiles").upsert(row, { onConflict: "id" });
  $("profileSave").disabled = false;
  if (error) { flagField("pName"); return toast(dbMessage(error)); }
  profile = row;
  closeModal("profileModal");
  renderDeals(); // eligibility may have changed (e.g. now a student, or military)
  toast("Profile saved");
};

// the project notes, Cross-cutting #2 - a plain JSON dump of every table this
// user's own data actually lives in, RLS-scoped automatically since this
// runs as the signed-in user (not service_role). Deliberately excludes
// the shared reference tables (subscription_catalog, deal_findings,
// asset_price_findings, service_domains) - not this user's data, and
// dumping deal_findings especially would mix in other users' unrelated
// candidate/rejected rows that happen to still be readable.
// Saves a blob to the device. The revoke MUST be deferred: a.click() only
// queues the download, so revoking the object URL on the very next line
// invalidates the blob before the browser has read it and the download
// silently never starts. Both download sites did exactly that. Verified by
// fetching an immediately-revoked blob URL, which throws, against a deferred
// one, which returns 200.
function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(() => {
    if (a.isConnected) a.remove();
    URL.revokeObjectURL(url);
  }, 60000);
}

// One export per page, built from the SAME already-computed values the page
// renders, so a figure in a file can never disagree with the figure on screen.
//
// The page produces SECTIONS once; the chosen format renders them. That is
// what keeps CSV, Excel and JSON from drifting apart as pages change.
const EXPORT_FORMATS = {
  csv:  { ext: "csv",  type: "text/csv;charset=utf-8", note: "Opens in Excel, Numbers or Google Sheets. Each part of the page is a titled block in one sheet." },
  xlsx: { ext: "xlsx", type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", note: "A real Excel workbook with each part of the page on its own tab. Best when a page has several tables." },
  json: { ext: "json", type: "application/json", note: "For feeding into another program. Not meant to be read by eye." },
};

// SheetJS is ~320KB over the wire, far too much to load on every visit for a
// format most people will never pick. Fetched the first time someone actually
// chooses Excel, then reused.
//
// 0.20.3, from SheetJS's own CDN, because the last version on npm (0.18.5)
// carries two published flaws in reading a file: CVE-2023-30533, where a
// crafted workbook can tamper with the page's JavaScript objects, and
// CVE-2024-22363, where one can freeze the page. Importing reads a file the
// person was sent, so that is exactly the input to worry about. Same API.
let xlsxLoader = null;
function loadSpreadsheetLib() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  if (!xlsxLoader) {
    xlsxLoader = new Promise((resolve, reject) => {
      const s = document.createElement("script");
      // Pinned with a hash for the same reason as the three libraries in
      // index.html: it runs with the session in reach.
      s.src = "https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js";
      s.integrity = "sha384-EnyY0/GSHQGSxSgMwaIPzSESbqoOLSexfnSMN2AP+39Ckmn92stwABZynq1JyzdT";
      s.crossOrigin = "anonymous";
      s.onload = () => (window.XLSX ? resolve(window.XLSX) : reject(new Error("loaded but were empty")));
      s.onerror = () => { xlsxLoader = null; reject(new Error("could not be downloaded")); };
      document.head.appendChild(s);
    });
  }
  return xlsxLoader;
}

let pendingExport = null;

function updateExportFormatNote() {
  $("exportFormatNote").textContent = EXPORT_FORMATS[$("exportFormat").value]?.note ?? "";
}
$("exportFormat").onchange = updateExportFormatNote;
$("exportModalClose").onclick = () => closeModal("exportModal");

$("exportConfirmBtn").onclick = async () => {
  if (!pendingExport) return;
  const { baseName, sections, meta } = pendingExport;
  const fmt = $("exportFormat").value;
  const spec = EXPORT_FORMATS[fmt];
  if (!spec) return;
  $("exportConfirmBtn").disabled = true;
  try {
    let blob;
    if (fmt === "csv") blob = new Blob([buildSectionedCsv(sections)], { type: spec.type });
    else if (fmt === "json") blob = new Blob([sectionsToJson(sections, meta)], { type: spec.type });
    else {
      const XLSX = await loadSpreadsheetLib();
      const wb = XLSX.utils.book_new();
      for (const sheet of sectionsToSheets(sections)) {
        XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(sheet.aoa), sheet.name);
      }
      blob = new Blob([XLSX.write(wb, { bookType: "xlsx", type: "array" })], { type: spec.type });
    }
    downloadBlob(blob, `${baseName}.${spec.ext}`);
  } catch (err) {
    $("exportConfirmBtn").disabled = false;
    // Only the Excel path can fail, and only by not reaching the CDN.
    return toast(`Excel tools ${err.message}. Try the .csv option, which needs no download.`, "error");
  }
  $("exportConfirmBtn").disabled = false;
  closeModal("exportModal");
  pendingExport = null;
  toast("Saved to your downloads");
};

function exportPage(what, baseName, buildSections, hasData, meta) {
  if (!hasData) return toast("Nothing to export on this page yet", "error");
  const sections = buildSections();
  if (!sections || !sections.length) return toast("Nothing to export on this page yet", "error");
  pendingExport = { baseName, sections, meta };
  $("exportModalTitle").textContent = "Export";
  $("exportModalWhat").textContent = `This saves ${what} to your device. Anyone who can open the file can read it.`;
  updateExportFormatNote();
  openModal("exportModal");
}

const today = () => localDateISO();

$("exportLogBtn").onclick = () => exportPage(
  "your spending, bills, income and balances",
  `log-${today()}`,
  () => logSections({
    expenses: [...allExpenses].sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at))),
    activity: accountActivity, subscriptions, accounts, assets, debts, income: incomeSources,
    // The same two calls renderNetWorth() makes, in the same order, so the
    // headline in the file is the one on the card rather than a second
    // total summed from the rows below it.
    netWorth: computeNetWorth(netWorthAssets(), countableDebts()),
    banks: bankInUse().map((b) => ({ bank: bankConnectionOf(b)?.institution, name: bankAccountName(b), account_id: b.account_id, keeps: bankAssetOf(b) && investLabel(bankAssetOf(b)), balance: b.bank_balance })),
  }, acctName),
  allExpenses.length || accountActivity.length || subscriptions.length || accounts.length
    || assets.length || debts.length || incomeSources.length,
  { page: "Log" });

$("exportPlanBtn").onclick = () => exportPage(
  "your budgets, saving goals and forecast",
  `plan-${today()}`,
  () => {
    const account = accounts.find((a) => a.id === $("forecastAccountSelect").value);
    // Computed exactly the way renderSafeToSpend() does, from the same three
    // inputs, so the file and the card can never disagree about the figure.
    const statuses = budgetStatus(budgets, sumBy(allExpenses, "category", monthKey()));
    const fundStatuses = sinkingFundStatus(sinkingFunds);
    return planSections({
      safeToSpend: safeToSpend(statuses, billsForecast(), sinkingFundMonthlyTotal(fundStatuses)),
      budgets: statuses,
      split: budgetSplit(statuses, sinkingFundMonthlyTotal(fundStatuses)),
      funds: fundStatuses,
      forecast: account ? forecastCashFlow(account, accountCurrentBalance(account), billsForecast(), incomeSources, 30) : [],
      forecastAccount: account ? acctLabel(account) : "",
    });
  },
  budgets.length || sinkingFunds.length || debts.length || accounts.length,
  { page: "Plan" });

// Async because portfolio_snapshots is the one thing this page draws that
// is not already in memory, and exportPage's builder is synchronous - so it
// is fetched first, the same shape the Reports export already uses for
// reportRows. A failed fetch aborts rather than writing an empty "Value
// over time" section: a file stating the history is empty when the load
// broke is the failure-looks-like-emptiness bug renderLoadError exists to
// prevent, and a saved file outlives the toast that would have explained it.
$("exportInvestBtn").onclick = async () => {
  const { data, error } = await sb.from("portfolio_snapshots").select("*").order("snapshot_date", { ascending: true });
  if (error) return toast(dbMessage(error), "error");
  const snapshots = data || [];
  exportPage(
    "your investments",
    `investments-${today()}`,
    () => {
      // Mirrors renderInvestments' own calls, including the countable-vs-display
      // split that stops holdings being counted twice.
      const countable = countableInvestmentAssets();
      // Each row is told which account it sits in. A holding's own name is
      // its ticker, so without this the file's Account column read "AAPL"
      // beside a Symbol column that also read "AAPL", and never said where
      // the position is held.
      // Cash, a bond or a whole plan read from a connected account has no
      // ticker, and the file has to add up to the total above it all the same.
      const mine = allInvestmentAssets();
      const noTicker = mine.filter((a) => a.bank_ref && !a.price_symbol).map((a) => {
        const costBasis = a.purchase_price == null ? null : Number(a.purchase_price), currentValue = Number(a.value);
        return { asset: a, symbol: a.name, quantity: a.quantity, latestPrice: null, currentValue, costBasis, gainLoss: costBasis == null ? null : Math.round((currentValue - costBasis) * 100) / 100 };
      });
      const holdings = exportOrderedHoldings([...investmentHoldings(mine, pricedAssetFindings()), ...noTicker])
        .map((h) => {
          const parent = h.asset?.parent_asset_id ? assets.find((a) => a.id === h.asset.parent_asset_id) : null;
          return { ...h, accountName: (parent || h.asset || {}).name || "" };
        });
      return investmentsSections({
        totals: portfolioTotals(investmentHoldings(countable, pricedAssetFindings()), countable),
        holdings,
        snapshots,
        realized: holdingSales,
        // allInvestmentAssets(), not the raw assets array - the same fix the
        // card's own call got on 2026-09-09 and this one was missed by. Raw
        // assets puts an archived account's whole limit group in the file,
        // stating a retirement account the card treats as gone.
        // One with an account whose payments in aren't read is left out: the
        // card says why its figure is short, and a cell in a file can't.
        limits: yearlyLimits().filter((g) => !g.unseen),
        targets: allocationVsTarget(countable, holdings, investmentTargets),
        dayRecaps: portfolioRecaps,
      });
    },
    allInvestmentAssets().length || holdingSales.length || investmentTargets.length || snapshots.length || portfolioRecaps.length,
    { page: "Investments" });
};

$("exportReportsBtn").onclick = async () => {
  const period = reportPeriod();
  const ym = period.key;
  const rows = await exportRowsOrExplain(period);
  if (!rows) return;
  const { expenses, income } = rows;
  // Fetched before exportPage, which takes a synchronous builder - the same
  // shape the Investments export uses for its snapshots. A year rolls up each
  // category over its OWN recorded months, matching the card exactly, so the
  // file and the page can never disagree about which months went in.
  let budgetVsActual = [];
  {
    try {
      const recorded = await loadBudgetPeriods(ym);
      if (recorded.length) {
        budgetVsActual = period.scope === "year"
          ? (budgetYearStatus(recorded, expenses)?.rows || [])
          : budgetStatus(recorded, sumBy(expenses, "category", ym));
      }
    } catch (error) {
      // A file that silently omits the comparison would read as "no budget",
      // which is a different claim from "we could not read it".
      flagField("exportReportsBtn");
      return toast("Could not read the budget for that month, so the export was not written", "error");
    }
  }
  return exportPage(
    `your spending analysis for ${period.label}`,
    `report-${ym}`,
    () => {
      const byCat = sumBy(expenses, "category", ym);
      const labeled = expenses.map((e) => ({ ...e, payment_type: accountTypeLabel(e.payment_type) }));
      const total = byCat.reduce((s, d) => s + d.value, 0);
      const subs = byCat.filter((d) => d.label === "Subscriptions").reduce((s, d) => s + d.value, 0);
      return reportsSections({
        monthLabel: period.label,
        totals: [["Spent in " + period.label, total.toFixed(2)], ["Of that, subscriptions", subs.toFixed(2)]],
        byCategory: byCat,
        byAccount: sumBy(expenses, "account", ym, acctName),
        byPaymentType: sumBy(labeled, "payment_type", ym),
        budgetVsActual,
        // The same months the card on screen draws, so the picture and the
        // saved file cannot disagree - the reason MONEY_IN_OUT_MONTHS was
        // named in the first place.
        incomeVsExpense: incomeVsExpense(income, expenses, reportTrendMonths(period)),
      });
    },
    // A recorded budget is real content even with nothing spent against it -
    // "you spent nothing against a $2,400 plan" is a finding worth saving.
    // Same reasoning that put snapshots.length into the Investments export.
    expenses.some((e) => String(e.occurred_at || "").startsWith(ym)) || budgetVsActual.length > 0,
    { page: "Reports", month: ym });
};

// EVERY table holding something this person entered or the app worked out for
// them, so the file is what its confirmation says it is: everything. It used to
// list ten and leave out income, sales, savings goals, the budget history, the
// target mix, snapshots, notes, feedback and the tracked list. Left out on
// purpose: expense_embeddings and qa_cache, which are rebuilt from the rest.
// record_history carries the earlier versions of anything changed or deleted
// (87_record_history.sql), so a mistake can still be traced from the file.
const USER_DATA_TABLES = [
  "profiles", "accounts", "assets", "liabilities", "expenses", "account_activity",
  "subscriptions", "income", "budgets", "budget_periods", "sinking_funds",
  "holding_sales", "investment_targets", "category_rules", "watchlist_symbols",
  "net_worth_snapshots", "portfolio_snapshots", "portfolio_recaps",
  "spending_insights", "feedback_tickets", "trips", "record_history",
  "bank_connections", "bank_accounts", "bank_transactions",
];
// Everything about a bank connection except the locked key that reads it.
const USER_DATA_COLUMNS = { bank_connections: BANK_CONNECTION_COLUMNS };
$("downloadDataBtn").onclick = async () => {
  // Confirm first. This writes a file containing every account balance,
  // every transaction and the profile to the device's downloads folder, in
  // plain readable JSON - on a shared or borrowed computer that is a real
  // consequence, and it is one tap away from the Profile screen. Same
  // confirm-before-a-consequential-action bar the delete flows already use.
  const ok = await confirmModal(
    "This saves a file to your device containing everything in your account: balances, every transaction, and your profile. Anyone who can open that file can read all of it. Only do this on a device you trust.",
    { title: "Download a copy of your data?", confirmLabel: "Download" }
  );
  if (!ok) return;
  $("downloadDataBtn").disabled = true;
  const dump = { exported_at: new Date().toISOString() };
  // Paged, on the primary key so a page boundary cannot repeat or skip a row.
  // One unpaged select was capped silently by the server at 1,000 rows, so a
  // long history would have been saved short with nothing saying so.
  for (const table of USER_DATA_TABLES) {
    try {
      dump[table] = await fetchAllPages(() => sb.from(table).select(USER_DATA_COLUMNS[table] || "*").order("id"),
        `There is more in ${table} than one download can hold. Nothing was saved.`);
    } catch (error) {
      $("downloadDataBtn").disabled = false;
      return toast(`Nothing was saved: the download failed on ${table}. ${error.message}`, "error");
    }
  }
  $("downloadDataBtn").disabled = false;
  const rowCount = USER_DATA_TABLES.reduce((n, t) => n + (dump[t]?.length || 0), 0);
  downloadBlob(
    new Blob([JSON.stringify(dump, null, 2)], { type: "application/json" }),
    `personal-finance-backup-${localDateISO()}.json`
  );
  toast(`Saved ${rowCount} record${rowCount === 1 ? "" : "s"} to your downloads`);
};

// Every expense the app holds, not one month. The Reports CSV button is
// scoped to its month picker, which means rebuilding a long history elsewhere
// would otherwise mean exporting month by month. This is also the format the
// app's own importer reads back: verified round-trip, Date/Description/
// Category/Amount all map on re-import.
$("downloadExpensesCsvBtn").onclick = async () => {
  if (!allExpenses.length) return toast("Nothing to save yet", "error");
  const ok = await confirmModal(
    `This saves all ${allExpenses.length} of your transactions to your device as a spreadsheet file. `
      + "Anyone who can open that file can read what you bought and how much.",
    { title: "Save all your spending to a file?", confirmLabel: "Save file" }
  );
  if (!ok) return;
  const rows = [...allExpenses].sort((a, b) => String(a.occurred_at).localeCompare(String(b.occurred_at)));
  downloadBlob(new Blob([buildExpensesCsv(rows, acctName)], { type: "text/csv;charset=utf-8" }),
    `expenses-all-${localDateISO()}.csv`);
  toast(`Saved ${rows.length} transactions`);
};

// Only reachable while already signed in (via password or magic link), so
// this is how the ~2 known users move onto password sign-in for the first
// time, or change it later - see index.html's authView/Account security
// comments for why a password is what actually keeps an installed
// home-screen icon signed in.
const MIN_PASSWORD_LENGTH = 12;
$("setPasswordBtn").onclick = async () => {
  const pw = $("pNewPassword").value;
  // Twelve, not the sign-in service's own minimum of six: this password is
  // all that stands between someone and their whole financial record.
  if (!pw || pw.length < MIN_PASSWORD_LENGTH) { flagField("pNewPassword"); return toast(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`); }
  // Manages its own label, so wireBusyButtons() leaves the button alone (it
  // sees the label change before the first await).
  $("setPasswordBtn").disabled = true;
  $("setPasswordBtn").textContent = "Saving...";
  // A throw (a lock timed out while another tab refreshed the session, say)
  // is caught and shown like a refusal, so the button always comes back.
  let error = null;
  try {
    ({ error } = await sb.auth.updateUser({ password: pw }));
  } catch (e) {
    error = e;
  }
  $("setPasswordBtn").disabled = false;
  $("setPasswordBtn").textContent = "Set / change password";
  if (error) {
    flagField("pNewPassword");
    $("passwordSetMsg").textContent = error.message || "Could not set the password. Try again.";
    toast("Couldn't set password", "error");
    return;
  }
  $("pNewPassword").value = "";
  $("passwordSetMsg").textContent = "Password updated ✓";
  toast("Password updated ✓");
};

// Every button is bound by this point, so one pass covers the whole app.
// Anything created later (a row rebuilt by a render function) is handled by
// its own delegated listener, which routes through trackBusy directly.
wireBusyButtons();
