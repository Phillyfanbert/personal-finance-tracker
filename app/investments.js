// ============================================================================
// Investments tab. Pure, unit-testable - same style as budgets.js/
// networth.js. asset_price_findings is insert-only (tools/price-agent.js
// never updates or deletes a row), so it's already a real historical price
// series per symbol once the agent runs regularly - no separate price-
// history table needed for the day-change/trend math below.
// ============================================================================
import { effectiveAssetValue } from "./depreciation.js";
import { localDateISO } from "./dates.js";

const r2 = (n) => Math.round(n * 100) / 100;
const pct = (num, denom) => (denom ? r2((num / denom) * 100) : null);

// found_at is a timestamptz, and which TRADING DAY it belongs to is what
// groups "a day's price" - the market's own calendar, never UTC. Slicing the
// ISO string took the UTC date, which rolls over at 20:00 ET, four hours
// before the trading day it describes has ended. The agent keeps writing the
// frozen last close after the bell, so every evening from 20:00 a fresh UTC
// bucket opened holding the SAME close as the bucket before it, and every
// day-change on this tab collapsed to exactly 0%. Measured against production
// for 2026-10-06: by UTC, AAPL read 333.63 against 333.63; by ET, 333.63
// against 332.89 (+0.22%), which is what the server-built recap already said.
// Same reasoning marketStatus() states for judging a holiday in ET.
const ET_DAY_FMT = new Intl.DateTimeFormat("en-CA", {
  timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
});
// Keyed on the UTC HOUR, which is exact rather than approximate: ET is a whole
// number of hours from UTC (-5/-4) and its DST switch lands on the hour, so the
// ET date cannot change inside one UTC hour. Two days of 15-minute findings is
// ~5,000 rows re-bucketed on every render, and this turns thousands of
// Intl.format calls into about fifty.
const etDayCache = new Map();
const dateKey = (iso) => {
  if (!iso) return "";
  const hourKey = iso.slice(0, 13);
  const hit = etDayCache.get(hourKey);
  if (hit !== undefined) return hit;
  const t = Date.parse(iso);
  const day = Number.isFinite(t) ? ET_DAY_FMT.format(t) : "";
  etDayCache.set(hourKey, day);
  return day;
};

// Findings for one symbol, grouped by day, each day represented by its
// latest (most recently found) finding that day - a stand-in for "that
// day's price" since the agent isn't guaranteed to run at a fixed time.
function dailyFindingsForSymbol(findings, symbol) {
  const bySymbol = findings.filter((f) => (f.symbol || "").trim().toUpperCase() === symbol);
  const byDay = new Map();
  for (const f of bySymbol) {
    const day = dateKey(f.found_at);
    const existing = byDay.get(day);
    if (!existing || new Date(f.found_at) > new Date(existing.found_at)) byDay.set(day, f);
  }
  return [...byDay.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

// A day with no price, filled from that day's close.
//
// The 15-minute price feed keeps a row for two days, and only runs while the
// market is open (plus half an hour). So from Sunday afternoon until Monday's
// open no symbol had any price at all, and every holding fell back to its own
// stored value, which is what was PAID for it: production recorded exactly
// the cost basis as the portfolio's value on two Sunday evenings running.
// And all of Monday there was no Friday left to compare against, so every
// day change read "no change yet". daily_prices keeps every close for good,
// so the last two trading days with no price of their own get one from it.
//
// Stamped 21:00 UTC, which is 16:00 or 17:00 in New York, so dateKey() files
// it under the trading day itself. extracted_by "daily_close" marks it as a
// close; it is Finnhub's own figure, written by the same agent. Only the
// symbols passed in are filled: daily_prices holds everyone's tracked
// symbols, and a caller must not end up listing someone else's.
const CLOSE_STAMP = "T21:00:00.000Z";
export function withDailyCloses(findings, dailyPrices, symbols, days = 2) {
  const want = new Set([...(symbols || [])].map((s) => String(s).trim().toUpperCase()).filter(Boolean));
  if (!want.size || !dailyPrices || !dailyPrices.length) return findings;
  const priced = new Set(findings.map((f) => `${(f.symbol || "").trim().toUpperCase()}|${dateKey(f.found_at)}`));
  const closes = new Map();
  for (const r of dailyPrices) {
    const symbol = (r.symbol || "").trim().toUpperCase();
    if (!want.has(symbol) || !r.trade_date || !(Number(r.close) > 0)) continue;
    if (!closes.has(symbol)) closes.set(symbol, []);
    closes.get(symbol).push(r);
  }
  const extra = [];
  for (const [symbol, rows] of closes) {
    rows.sort((a, b) => (a.trade_date < b.trade_date ? 1 : a.trade_date > b.trade_date ? -1 : 0));
    for (const r of rows.slice(0, days)) {
      const day = String(r.trade_date).slice(0, 10);
      if (priced.has(`${symbol}|${day}`)) continue;
      extra.push({ symbol, price: Number(r.close), found_at: `${day}${CLOSE_STAMP}`, extracted_by: "daily_close", explanation: null });
    }
  }
  return extra.length ? [...findings, ...extra] : findings;
}

/**
 * One row per asset with a price_symbol set - the ticker-tracked holdings.
 * Symbol-less investment assets (a blended 401(k), say) are handled
 * separately in portfolioTotals(), since there's no per-share price to
 * compute gain/loss or a day-change against.
 * @param {object[]} assets
 * @param {object[]} priceFindings rows from asset_price_findings
 */
export function investmentHoldings(assets, priceFindings) {
  return assets
    .filter((a) => a.price_symbol)
    .map((a) => {
      const symbol = a.price_symbol.trim().toUpperCase();
      const quantity = a.quantity != null ? Number(a.quantity) : null;
      const days = dailyFindingsForSymbol(priceFindings, symbol);
      const found = days.length ? days[days.length - 1][1] : null;
      // A connected account also says what it is worth there. A market price
      // half as much again, or a third less, is not the same share: either the
      // ticker means something else on the market, or the share has split and
      // only one of the two knows yet. The institution's own figure stands.
      const stated = a.bank_ref && quantity > 0 ? Number(a.value) / quantity : null;
      const sameShare = !(stated > 0) || !found || (Number(found.price) < stated * 1.5 && Number(found.price) > stated / 1.5);
      const latest = sameShare ? found : null;
      const prior = sameShare && days.length > 1 ? days[days.length - 2][1] : null;

      const latestPrice = latest ? Number(latest.price) : null;
      // Falls back to the asset's own stored value with no live finding yet
      // (e.g. before the price pipeline is running), so the tab is useful
      // from day one, not just once live pricing is live.
      const currentValue = latestPrice != null && quantity != null
        ? r2(latestPrice * quantity)
        : Number(a.value || 0);
      const costBasis = a.purchase_price != null ? Number(a.purchase_price) : null;
      const gainLoss = costBasis != null ? r2(currentValue - costBasis) : null;
      const gainLossPct = costBasis ? pct(gainLoss, costBasis) : null;

      const priorPrice = prior ? Number(prior.price) : null;
      const dayChange = latestPrice != null && priorPrice != null && quantity != null
        ? r2((latestPrice - priorPrice) * quantity)
        : null;
      const priorValue = priorPrice != null && quantity != null ? priorPrice * quantity : null;
      const dayChangePct = dayChange != null ? pct(dayChange, priorValue) : null;

      return {
        asset: a, symbol, quantity, latestPrice, currentValue, costBasis,
        gainLoss, gainLossPct, priorPrice, dayChange, dayChangePct,
        explanation: latestExplanationForSymbol(priceFindings, symbol),
        headlines: latestHeadlinesForSymbol(priceFindings, symbol),
      };
    });
}

/**
 * Portfolio-wide totals. `investmentAssets` is every investment-flavored
 * asset (app.js's INVESTMENT_ASSET_TYPES), a superset of `holdings`' own
 * ticker-tracked assets - a symbol-less one still contributes its value to
 * totalValue, just with no gain/loss or day-change math (nothing to
 * compare it against). Cost-basis and day-change totals are scoped only to
 * holdings that actually have that data, rather than mixing in undated/
 * uncosted assets and silently understating the real gain/loss.
 * @param {object[]} holdings from investmentHoldings()
 * @param {object[]} investmentAssets every investment-flavored asset
 */
export function portfolioTotals(holdings, investmentAssets) {
  const bySymbolAssetId = new Set(holdings.map((h) => h.asset.id));
  const symbolLessValue = investmentAssets
    .filter((a) => !bySymbolAssetId.has(a.id))
    .reduce((s, a) => s + effectiveAssetValue(a), 0);
  const holdingsValue = holdings.reduce((s, h) => s + h.currentValue, 0);
  const totalValue = r2(holdingsValue + symbolLessValue);

  // A connected account gives the cost of things with no ticker too (a bond, a
  // fund only a workplace plan sells), so those count here as well.
  const withCostBasis = [...holdings, ...investmentAssets
    .filter((a) => a.bank_ref && a.purchase_price != null && !bySymbolAssetId.has(a.id))
    .map((a) => ({ currentValue: effectiveAssetValue(a), costBasis: Number(a.purchase_price) }))].filter((h) => h.costBasis != null);
  const totalCostBasis = r2(withCostBasis.reduce((s, h) => s + h.costBasis, 0));
  const totalGainLoss = withCostBasis.length
    ? r2(withCostBasis.reduce((s, h) => s + h.currentValue, 0) - totalCostBasis)
    : null;

  const withDayChange = holdings.filter((h) => h.dayChange != null);
  const todayChange = withDayChange.length
    ? r2(withDayChange.reduce((s, h) => s + h.dayChange, 0))
    : null;
  const todayPriorValue = withDayChange.length
    ? withDayChange.reduce((s, h) => s + h.currentValue, 0) - todayChange
    : null;

  return {
    totalValue,
    totalCostBasis,
    totalGainLoss,
    totalGainLossPct: totalGainLoss != null ? pct(totalGainLoss, totalCostBasis) : null,
    todayChange,
    todayChangePct: todayChange != null ? pct(todayChange, todayPriorValue) : null,
  };
}

/**
 * Current allocation (grouped by investment_bucket) measured against each
 * of the user's own targets - a calculator, not a recommendation. Only
 * buckets with a target set are returned; gapDollars is signed (positive =
 * under target, negative = over) so the number informs the user's own
 * decision rather than telling them what to do.
 * @param {object[]} assets investment-flavored assets with investment_bucket set
 * @param {object[]} holdings from investmentHoldings() - used for a
 *   ticker-tracked asset's live-priced value, so a bucket's current value
 *   matches the same number the holdings list itself shows, not a stale
 *   `assets.value` that hasn't had a finding "Applied" to it yet.
 * @param {object[]} targets rows from investment_targets (bucket, target_percent)
 */
export function allocationVsTarget(assets, holdings, targets) {
  const valueById = new Map(holdings.map((h) => [h.asset.id, h.currentValue]));
  const bucketed = assets.filter((a) => a.investment_bucket);
  const valueOf = (a) => valueById.get(a.id) ?? effectiveAssetValue(a);
  const totalValue = bucketed.reduce((s, a) => s + valueOf(a), 0);
  const byBucket = new Map();
  for (const a of bucketed) {
    const key = a.investment_bucket;
    byBucket.set(key, (byBucket.get(key) || 0) + valueOf(a));
  }
  return targets.map((t) => {
    const currentValue = r2(byBucket.get(t.bucket) || 0);
    const currentPct = totalValue ? pct(currentValue, totalValue) : 0;
    const targetPercent = Number(t.target_percent);
    const targetValue = totalValue * (targetPercent / 100);
    const gapDollars = r2(targetValue - currentValue);
    return { bucket: t.bucket, currentValue, currentPct, targetPercent, gapDollars };
  });
}

/**
 * Annual contribution-limit usage per group, for the groups the user
 * actually has a qualifying account in (a group with zero matching assets
 * is omitted entirely, not shown as "$0 of $X" - see
 * docs/bank-account-types-research.md §9b.6 for why only some types are
 * tracked at all, and which types share one limit vs. have their own).
 *
 * limitGroups' shape (keyed by group id, defined in app.js as
 * CONTRIBUTION_LIMIT_GROUPS - kept out of this pure module, same as
 * INVESTMENT_ASSET_TYPES/ACCOUNT_TYPES already are, since the groups are
 * app-level configuration, not a calculation this module owns):
 *   { [groupId]: { types: string[], limit: number, label: string } }
 *
 * A contribution counts toward a group if its account_activity row has
 * kind 'contribution', its asset_id resolves to an asset whose type is in
 * that group, and its occurred_at falls in the given year - deliberately
 * NOT "any balance increase," which would double-count ordinary market
 * gains as if they were new money (the entire reason 'contribution' exists
 * as its own account_activity kind rather than reusing asset_adjust).
 *
 * @param {object[]} assets every asset (used to map an asset id -> its type)
 * @param {object[]} contributionActivity account_activity rows with kind 'contribution'
 * @param {Object} limitGroups CONTRIBUTION_LIMIT_GROUPS from app.js
 * @param {Date} [today]
 */
/**
 * The limit that applies in a year. A group's limit is either one number (a
 * flat cap that never changes) or { year: amount }. A year with no figure of
 * its own gets the newest one before it, or the earliest there is, with
 * `known: false` so nobody states it as that year's.
 */
export function limitForYear(limit, year) {
  if (typeof limit === "number") return { amount: limit, year: Number(year), known: true };
  if (limit[year] != null) return { amount: limit[year], year: Number(year), known: true };
  const years = Object.keys(limit).map(Number).sort((a, b) => a - b);
  const nearest = years.filter((y) => y < Number(year)).pop() ?? years[0];
  return { amount: limit[nearest], year: nearest, known: false };
}

export function contributionLimitUsage(assets, contributionActivity, limitGroups, today = new Date()) {
  const year = String(today.getFullYear());
  const typeById = new Map(assets.map((a) => [a.id, a.type]));
  const results = [];
  for (const [groupId, group] of Object.entries(limitGroups)) {
    const hasQualifyingAsset = assets.some((a) => group.types.includes(a.type));
    if (!hasQualifyingAsset) continue;
    const contributed = r2(
      contributionActivity
        .filter((row) => group.types.includes(typeById.get(row.asset_id)))
        .filter((row) => (row.occurred_at || "").startsWith(year))
        .reduce((sum, row) => sum + Number(row.amount || 0), 0)
    );
    const limit = limitForYear(group.limit, year);
    results.push({
      groupId,
      label: group.label,
      limit: limit.amount,
      limitYear: limit.year,
      limitKnown: limit.known,
      contributed,
      remaining: r2(limit.amount - contributed),
      overLimit: contributed > limit.amount,
    });
  }
  return results;
}

// A bucket counts as "off target" once it drifts this many percentage
// points from its own target - same "flag it before it's actually over,
// not just after" shape as budgets.js's WARN_THRESHOLD_PCT, applied to
// allocation drift instead of budget overspend.
export const ALLOCATION_DRIFT_WARN_PCT = 5;

// Exactly zero is neither a gain nor a loss. app.js's gainColor() has said so
// since a flat 0.00% mover rendered green, but the tone producer kept `>= 0`,
// so on a flat day the health dot showed green directly above a stat tile
// reading a neutral $0.00 (0%). Same rule, one definition.
const zeroSafeTone = (n) => (n > 0 ? "ok" : n < 0 ? "warn" : "neutral");

// A contribution group counts as "approaching" its limit at 90% used, not
// just once actually over - same threshold and reasoning as budgets.js's
// WARN_THRESHOLD_PCT.
const CONTRIBUTION_APPROACHING_PCT = 90;

/**
 * Compiles the numbers already computed elsewhere on the Investments tab
 * (portfolioTotals, allocationVsTarget, contributionLimitUsage, and the
 * per-holding price data from investmentHoldings) into a short list of
 * status lines for the "Daily health check" card at the top of the tab.
 * Deliberately a compilation of real, already-computed facts - never a
 * fabricated composite score. Same boundary the project notes already draw for
 * the Liabilities card's credit-utilization line: real math shown back to
 * the user, not an invented number presented as authoritative.
 *
 * Returns raw structured data, not formatted strings - app.js does the
 * fmt()/esc()/text-assembly, same separation portfolioTotals/
 * allocationVsTarget/contributionLimitUsage already keep between
 * calculation and presentation. Each line has a `tone` of 'ok' (green),
 * 'warn' (needs attention), or 'neutral' (no data yet / nothing to flag) -
 * a UI hint only, callers pick the actual color.
 *
 * A line is omitted entirely (not shown with a "no data" placeholder) when
 * its underlying section has nothing to compile from at all (no allocation
 * targets set, no contribution tracking, no ticker holdings) - same
 * "omit rather than fake a zero" rule contributionLimitUsage itself
 * already follows for a group with no qualifying account.
 *
 * @param {object} totals from portfolioTotals()
 * @param {object[]} allocation from allocationVsTarget()
 * @param {object[]} limitUsage from contributionLimitUsage()
 * @param {object[]} holdings from investmentHoldings()
 */
export function portfolioHealthSummary(totals, allocation, limitUsage, holdings) {
  const lines = [];

  lines.push(totals.todayChange != null
    ? { kind: "today", tone: zeroSafeTone(totals.todayChange), value: totals.totalValue, change: totals.todayChange, changePct: totals.todayChangePct }
    : { kind: "today", tone: "neutral", value: totals.totalValue, change: null, changePct: null });

  lines.push(totals.totalGainLoss != null
    ? { kind: "gainLoss", tone: zeroSafeTone(totals.totalGainLoss), gainLoss: totals.totalGainLoss, gainLossPct: totals.totalGainLossPct }
    : { kind: "gainLoss", tone: "neutral", gainLoss: null, gainLossPct: null });

  // Only the single furthest-off-target bucket, not the whole table - the
  // full breakdown already has its own card/chart further down the page.
  if (allocation.length) {
    const worst = allocation.reduce((a, b) =>
      Math.abs(b.currentPct - b.targetPercent) > Math.abs(a.currentPct - a.targetPercent) ? b : a
    );
    const drift = r2(worst.currentPct - worst.targetPercent);
    lines.push({
      kind: "allocation",
      tone: Math.abs(drift) >= ALLOCATION_DRIFT_WARN_PCT ? "warn" : "ok",
      bucket: worst.bucket,
      drift,
    });
  }

  if (limitUsage.length) {
    const overCount = limitUsage.filter((u) => u.overLimit).length;
    const approachingCount = limitUsage.filter(
      (u) => !u.overLimit && u.limit > 0 && (u.contributed / u.limit) * 100 >= CONTRIBUTION_APPROACHING_PCT
    ).length;
    lines.push({
      kind: "contributions",
      tone: overCount || approachingCount ? "warn" : "ok",
      overCount,
      approachingCount,
      groupCount: limitUsage.length,
    });
  }

  // Only meaningful once at least one ticker holding exists - a portfolio
  // of purely blended/symbol-less accounts (a plain 401(k) with no
  // per-ticker detail) has no live-pricing concept to report on at all.
  if (holdings.length) {
    const priced = holdings.filter((h) => h.latestPrice != null).length;
    lines.push({
      kind: "pricing",
      tone: priced === holdings.length ? "ok" : "neutral",
      priced,
      total: holdings.length,
    });
  }

  return lines;
}

/**
 * Daily overview of a fixed set of major market indexes (S&P 500, NASDAQ,
 * ...) - genuinely NOT tied to anything the user owns, unlike every other
 * function in this module. Same day-over-day shape as investmentHoldings
 * (reuses dailyFindingsForSymbol), just against market_index_findings and
 * a fixed label list (app.js's MARKET_INDEXES) instead of each user's own
 * assets.price_symbol. An index with no finding yet (the price-agent
 * hasn't run, or hasn't found this particular one yet) still gets a row
 * back with price/change left null, rather than being dropped - callers
 * show a per-row "not available yet" state, same graceful-degradation
 * posture the rest of this dormant pipeline already has.
 * @param {string[]} indexes MARKET_INDEXES from app.js
 * @param {object[]} findings rows from market_index_findings
 */
export function marketIndexSummary(indexes, findings) {
  return indexes.map((label) => {
    const days = dailyFindingsForSymbol(findings, label.toUpperCase());
    const latest = days.length ? days[days.length - 1][1] : null;
    const prior = days.length > 1 ? days[days.length - 2][1] : null;

    const price = latest ? Number(latest.price) : null;
    const priorPrice = prior ? Number(prior.price) : null;
    const change = price != null && priorPrice != null ? r2(price - priorPrice) : null;
    const changePct = change != null ? pct(change, priorPrice) : null;

    return {
      label, price, change, changePct,
      explanation: latestExplanationForSymbol(findings, label.toUpperCase()),
      headlines: latestHeadlinesForSymbol(findings, label.toUpperCase()),
    };
  });
}

/**
 * Today's biggest movers from a fixed stock watchlist (app.js's
 * MARKET_MOVERS_WATCHLIST) - same "public market data, not tied to any
 * user" category as marketIndexSummary above, and literally reuses it
 * (the watchlist is just another label list against the same findings)
 * rather than re-deriving price/change math a second time. Ranked by the
 * size of the move regardless of direction, so a big drop shows up here
 * just as readily as a big gain. A symbol with no day-over-day change yet
 * (price-agent has only found it once so far, or not at all) has nothing
 * to rank it by, so it's excluded rather than sorted in as a false 0%.
 * @param {string[]} watchlist MARKET_MOVERS_WATCHLIST from app.js
 * @param {object[]} findings rows from market_index_findings
 * @param {number} n how many movers to return
 */
export function topMarketMovers(watchlist, findings, n = 3) {
  return marketIndexSummary(watchlist, findings)
    .filter((m) => m.changePct != null)
    .sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct))
    .slice(0, n);
}

/**
 * A purely computed market-breadth signal - how many of the tracked
 * large-cap movers are up/down/flat today, and the average change across
 * the four index ETF proxies (app.js's MARKET_INDEX_ETF_PROXIES) -
 * deliberately NOT the same thing as market_news_findings.sentiment,
 * which is a real AI read of actual news coverage and requires a Gemini
 * call that's constrained by its real daily quota. This needs no
 * external call at all: every number here is already loaded client-side
 * (the same Finnhub-only data topMarketMovers/marketIndexSummary already
 * read), so it's available exactly as often as real prices are - every
 * 15 minutes, with zero rate-limit exposure. A plain count of real,
 * already-displayed numbers, not an interpretation of them - stays
 * strictly on the "show real math" side of this app's established
 * never-fabricate-a-score line, the same restraint portfolioHealthSummary
 * and the credit-utilization line already hold. Returns null only when
 * there's truly nothing to compute from yet (no day-change data at all),
 * matching this app's "omit rather than fake a number" convention.
 * @param {string[]} watchlist MARKET_MOVERS_WATCHLIST from app.js
 * @param {string[]} etfTickers Object.values(MARKET_INDEX_ETF_PROXIES) from app.js
 * @param {object[]} findings rows from market_index_findings
 */
export function marketBreadth(watchlist, etfTickers, findings) {
  const movers = marketIndexSummary(watchlist, findings).filter((m) => m.changePct != null);
  const up = movers.filter((m) => m.changePct > 0).length;
  const down = movers.filter((m) => m.changePct < 0).length;
  const flat = movers.length - up - down;

  const etfRows = marketIndexSummary(etfTickers, findings).filter((e) => e.changePct != null);
  const avgEtfChangePct = etfRows.length
    ? r2(etfRows.reduce((sum, e) => sum + e.changePct, 0) / etfRows.length)
    : null;

  if (!movers.length && avgEtfChangePct == null) return null;
  return { up, down, flat, total: movers.length, avgEtfChangePct };
}

/**
 * WHICH tracked companies finished the recap's trading day up, and which
 * finished down - the detail behind the two counts on the Daily recap card.
 *
 * Read from daily_prices rather than the findings stream, and deliberately
 * from the same trade_date, the same previous_close-then-prior-day fallback
 * and the same round-before-classifying order that
 * tools/price-agent.js's buildDailyRecap() counts from. That is the whole
 * point: a list and a count of the same thing must not be free to disagree,
 * and the only way to guarantee that across the Node/browser split this repo
 * has no shared import for is to read the same rows the same way. Verified
 * against production for 2026-10-06, where this reproduces the stored
 * breadth exactly (18 up, 6 down, 0 flat, 24 total).
 *
 * marketBreadth() above answers a different question and stays as it is: it
 * is the LIVE pulse, recomputed every 15 minutes from the findings stream
 * while the market is open. This one is fixed at a past close.
 *
 * Returns null when daily_prices holds nothing usable for that date, so the
 * caller can fall back to the stored counts rather than render an empty list.
 * @param {object[]} dailyPrices rows from daily_prices (needs previous_close)
 * @param {string[]} symbols the tracked companies, app.js's moverSymbols()
 * @param {string} tradeDate the recap's own trade_date, YYYY-MM-DD
 */
export function recapBreadthDetail(dailyPrices, symbols, tradeDate) {
  if (!tradeDate || !symbols.length) return null;
  const want = new Set(symbols.map((s) => (s || "").trim().toUpperCase()));
  const onDate = new Map();
  const priorDate = new Map();
  const priorClose = new Map();
  for (const row of dailyPrices) {
    const symbol = (row.symbol || "").trim().toUpperCase();
    const date = row.trade_date;
    if (!date || !want.has(symbol)) continue;
    if (date === tradeDate) { onDate.set(symbol, row); continue; }
    if (date > tradeDate) continue;
    const seen = priorDate.get(symbol);
    if (!seen || date > seen) { priorDate.set(symbol, date); priorClose.set(symbol, Number(row.close)); }
  }

  const up = [], down = [], flat = [];
  for (const [symbol, row] of onDate) {
    const close = Number(row.close);
    const prev = row.previous_close != null ? Number(row.previous_close) : priorClose.get(symbol);
    if (!Number.isFinite(close) || !Number.isFinite(prev) || prev <= 0) continue;
    // Rounded BEFORE it is classified, because the recap's own counts are: a
    // move of 0.004% is stored as 0.00 and belongs in the same bucket on both
    // sides of the split, or one list comes back a company short of its count.
    const changePct = r2(((close - prev) / prev) * 100);
    (changePct > 0 ? up : changePct < 0 ? down : flat).push({ symbol, close: r2(close), changePct });
  }
  const total = up.length + down.length + flat.length;
  if (!total) return null;

  const bySize = (a, b) => Math.abs(b.changePct) - Math.abs(a.changePct);
  up.sort(bySize);
  down.sort(bySize);
  // Nothing to rank a flat row by, so it reads alphabetically instead of in
  // whatever order the rows happened to arrive.
  flat.sort((a, b) => (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0));
  return { up, down, flat, total };
}

// The day's biggest moves among THIS person's own companies, for the recap
// card. The shared recap row is built over a public list of 20 large
// companies so that it never names a company only one person follows (93),
// so each person's own movers are worked out here instead, from their own
// prices (recapBreadthDetail(), the same comparison the recap counts with).
//
// `headlineFor(symbol)` returns the headline the server chose for that stock
// on that day, which it stores on the stock's own daily_prices row with the
// same names-the-company check it always used. A story already shown against
// a bigger mover is not repeated: one article mentioning two companies would
// otherwise appear twice. A flat stock is left out, as it always was; a stock
// with no headline still appears, because it is one of the day's biggest
// moves either way.
export function recapMovers(detail, headlineFor = () => null, n = 5) {
  if (!detail) return [];
  const used = new Set();
  return [...detail.up, ...detail.down]
    .sort((a, b) => Math.abs(b.changePct) - Math.abs(a.changePct) || (a.symbol < b.symbol ? -1 : a.symbol > b.symbol ? 1 : 0))
    .slice(0, n)
    .map((m) => {
      const h = headlineFor(m.symbol);
      const headline = h && h.title && h.url && !used.has(h.url) ? h : null;
      if (headline) used.add(headline.url);
      return { symbol: m.symbol, change_pct: m.changePct, close: m.close, headline };
    });
}

/**
 * Freshest found_at among Finnhub-sourced findings (real ticker prices,
 * refreshed on a much tighter cadence - see tools/price-agent.js's
 * FAST_ONLY mode) - deliberately separate from a row's Gemini-sourced
 * siblings (market indexes, "why did it move" explanations), which stay
 * on the slower weekly cadence. Mixing the two into one freshness read
 * would be misleading once they diverge: a card could say "12 minutes
 * ago" while its index data is actually a week stale. Works against
 * either assetPriceFindings (a user's own watchlist) or
 * marketIndexFindings (movers), both share the same extracted_by/found_at
 * shape. Returns null when there's nothing Finnhub-sourced yet.
 * @param {object[]} findings rows from asset_price_findings or market_index_findings
 */
export function latestFinnhubRefresh(findings) {
  // A filled-in close (withDailyCloses) is Finnhub's figure too, and on a
  // weekend it is the price on screen, so the line must date it.
  const finnhub = findings.filter((f) => (f.extracted_by === "finnhub" || f.extracted_by === "daily_close") && f.found_at);
  if (!finnhub.length) return null;
  return finnhub.reduce((latest, f) => (new Date(f.found_at) > new Date(latest) ? f.found_at : latest), finnhub[0].found_at);
}

/**
 * Most recent real headlines for one symbol, or null if none exist yet.
 * Deliberately does NOT reuse dailyFindingsForSymbol() above - that picks
 * each day's single LATEST finding, but tools/price-agent.js only fetches
 * headlines on roughly 1 of every 4 FAST_ONLY runs
 * (shouldFetchNewsThisRun()), so the single most-recent row usually has
 * headlines: null even when a real, still-current set exists from up to
 * an hour ago. This scans every finding for the symbol instead, so a
 * fresher price-only row never hides an older row's still-good headlines.
 * @param {object[]} findings rows from asset_price_findings or market_index_findings
 * @param {string} symbol already-uppercased ticker
 */
/**
 * Most recent non-null explanation for one symbol, or null if there isn't
 * one. Same reason latestHeadlinesForSymbol below doesn't reuse
 * dailyFindingsForSymbol's "that day's latest row" pick: an explanation is
 * written only by the slow weekly Gemini pass, while price rows land every
 * 15 minutes (and every minute once app.js's live-quote overlay is
 * running), so the single most recent row for a symbol essentially never
 * carries one. Reading `latest.explanation` directly meant a perfectly
 * good explanation was blanked by the next price-only row - verified
 * against production, where 0 of 24 symbols had an explanation on their
 * latest row while one genuinely had a current explanation in the window.
 * @param {object[]} findings rows from asset_price_findings or market_index_findings
 * @param {string} symbol already-uppercased ticker
 */
export function latestExplanationForSymbol(findings, symbol) {
  const withExplanation = findings.filter(
    (f) => (f.symbol || "").trim().toUpperCase() === symbol && f.explanation && f.found_at
  );
  if (!withExplanation.length) return null;
  return withExplanation.reduce((latest, f) => (new Date(f.found_at) > new Date(latest.found_at) ? f : latest)).explanation;
}

export function latestHeadlinesForSymbol(findings, symbol) {
  const withHeadlines = findings.filter(
    (f) => (f.symbol || "").trim().toUpperCase() === symbol && Array.isArray(f.headlines) && f.headlines.length && f.found_at
  );
  if (!withHeadlines.length) return null;
  return withHeadlines.reduce((latest, f) => (new Date(f.found_at) > new Date(latest.found_at) ? f : latest)).headlines;
}

/**
 * Most recent valid daily market news digest (headlines + overall
 * sentiment), or null if there's nothing usable yet. Defensive even
 * though tools/price-agent.js already validates before writing - matches
 * this module's existing "no DOM/fetch, tolerate partial data" style.
 * @param {object[]} findings rows from market_news_findings
 */
export function latestNewsDigest(findings) {
  if (!findings.length) return null;
  const latest = [...findings].sort((a, b) => new Date(b.found_at) - new Date(a.found_at))[0];
  const headlines = Array.isArray(latest.headlines)
    ? latest.headlines.filter((h) => h && h.title && h.url).slice(0, 5)
    : [];
  // Headlines alone are enough. Requiring `sentiment` here is precisely why
  // this card never rendered once: sentiment needs a Gemini call, that call
  // kept losing the race for a 20-request daily quota shared with
  // deal-agent, and one missing optional field discarded a digest full of
  // real, free, already-fetched headlines. Same layering the daily recap
  // uses - the free part stands alone, the AI part is an enhancement.
  if (!headlines.length) return null;
  return {
    headlines,
    sentiment: latest.sentiment || null,
    sentimentReason: latest.sentiment_reason || null,
    foundAt: latest.found_at,
  };
}

/**
 * Whether the US equity market is in its regular session right now
 * (Mon-Fri, 9:30-16:00 America/New_York). Uses Intl with an explicit
 * timeZone rather than a fixed UTC offset so the DST shift is handled
 * without a lookup table of its own.
 *
 * Deliberately carries NO market-holiday list. One hardcoded here would
 * go stale and then state something false on a day it got wrong - the
 * same honesty caveat tickers.js/BANK_NAMES already carry, and the
 * reason this app won't fabricate a credit score or a sentiment label
 * it can't ground. A holiday instead surfaces the truthful way: this
 * reports open, no new price ever arrives, and app.js's existing
 * PRICE_REFRESH_WARN_MINUTES coloring flags the data as stale on its
 * own. That's why the caller only ever states the CLOSED case out loud
 * ("Market closed, prices as of X") and says nothing while open - a
 * wrong "closed" would be a false claim, a missing one is just silence.
 * @param {Date} now
 */
// US market holidays, COMPUTED rather than listed. Every one of the ten is a
// fixed rule that has not changed in decades - the nth weekday of a month, a
// fixed date, or Good Friday - so there is no annual list to update and no
// chance of this quietly going stale the way a hardcoded table of dates
// would. CONTRIBUTION_LIMIT_GROUPS is in this repo precisely because a
// hardcoded set of yearly figures ran a whole tax year out of date.
//
// Weekend observation follows the NYSE rule: a holiday falling on Saturday
// is observed the Friday before, one falling on Sunday the Monday after.
//
// HAND-KEPT PAIR: tools/price-agent.js carries an identical copy of these
// helpers plus marketStatus(), used to gate its FAST_ONLY tick to market
// hours. There is no shared import between a Node script and a browser
// module in this repo (the same constraint MARKET_INDEXES lives with), so
// change one and change the other.
const nthWeekday = (y, m, weekday, n) => {
  const first = new Date(Date.UTC(y, m, 1));
  const offset = (weekday - first.getUTCDay() + 7) % 7;
  return new Date(Date.UTC(y, m, 1 + offset + (n - 1) * 7));
};
const lastWeekday = (y, m, weekday) => {
  const last = new Date(Date.UTC(y, m + 1, 0));
  return new Date(Date.UTC(y, m + 1, 0 - ((last.getUTCDay() - weekday + 7) % 7)));
};
// Anonymous Gregorian computus. Good Friday is the Friday before Easter.
const easter = (y) => {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100;
  const d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25);
  const g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4;
  const l = (32 + 2 * e + 2 * i - h - k) % 7;
  const m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31);
  const day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, month - 1, day));
};
// Saturday -> the Friday before, Sunday -> the Monday after.
const observed = (d) => {
  const wd = d.getUTCDay();
  if (wd === 6) return new Date(d.getTime() - 86400000);
  if (wd === 0) return new Date(d.getTime() + 86400000);
  return d;
};
const ymd = (d) => d.toISOString().slice(0, 10);

export function marketHolidays(year) {
  const gf = easter(year);
  return new Set([
    observed(new Date(Date.UTC(year, 0, 1))),          // New Year's Day
    nthWeekday(year, 0, 1, 3),                          // MLK, 3rd Monday Jan
    nthWeekday(year, 1, 1, 3),                          // Presidents, 3rd Monday Feb
    new Date(gf.getTime() - 2 * 86400000),              // Good Friday
    lastWeekday(year, 4, 1),                            // Memorial, last Monday May
    observed(new Date(Date.UTC(year, 5, 19))),          // Juneteenth
    observed(new Date(Date.UTC(year, 6, 4))),           // Independence Day
    nthWeekday(year, 8, 1, 1),                          // Labor, 1st Monday Sep
    nthWeekday(year, 10, 4, 4),                         // Thanksgiving, 4th Thursday Nov
    observed(new Date(Date.UTC(year, 11, 25))),         // Christmas
  ].map(ymd));
}

export function marketStatus(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(now);
  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekday = get("weekday");
  const minutesEt = Number(get("hour")) * 60 + Number(get("minute"));
  const isWeekday = weekday !== "Sat" && weekday !== "Sun";
  // The ET calendar date, not the local or UTC one - a holiday has to be
  // judged in the market's own timezone or the answer is wrong for anyone
  // west of it in the evening.
  const etDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  const holiday = marketHolidays(Number(etDate.slice(0, 4))).has(etDate);
  return {
    open: isWeekday && !holiday && minutesEt >= 9 * 60 + 30 && minutesEt < 16 * 60,
    holiday,
    weekday,
    minutesEt,
  };
}

/**
 * The most recent stored daily recap (daily_recaps, 55_daily_recaps.sql),
 * or null if there's nothing usable yet. Defensive about the jsonb shape
 * the same way latestNewsDigest() above is - these columns are written by
 * a server-side script, so a partial or malformed row should render
 * nothing rather than throw inside a render path.
 *
 * `summary` is stage 2's batched Gemini synthesis and is null on every
 * stage-1 row; a recap is complete and worth showing without it, which is
 * the entire point of building the zero-LLM half first.
 * @param {object[]} recaps rows from daily_recaps
 */
export function latestRecap(recaps) {
  if (!recaps.length) return null;
  const latest = [...recaps].sort((a, b) =>
    (a.trade_date || "") < (b.trade_date || "") ? 1 : -1
  )[0];
  const movers = Array.isArray(latest.movers)
    ? latest.movers.filter((m) => m && m.symbol && m.change_pct != null)
    : [];
  // A recap with no rankable mover has nothing to say - omit it rather
  // than render an empty card, same convention marketBreadth() and
  // contributionLimitUsage() already follow.
  if (!movers.length) return null;
  return {
    tradeDate: latest.trade_date,
    movers,
    breadth: latest.breadth && Number.isFinite(Number(latest.breadth.total)) ? latest.breadth : null,
    indexMoves: Array.isArray(latest.index_moves)
      ? latest.index_moves.filter((i) => i && i.symbol && i.change_pct != null)
      : [],
    summary: latest.summary || null,
    // Market-wide coverage for the day (60_market_context_headlines.sql).
    // Real, linked headlines that need no model, so they stand on their own
    // whenever the AI summary is absent - which production shows is the
    // common case, not the exception.
    contextHeadlines: Array.isArray(latest.context_headlines)
      ? latest.context_headlines.filter((h) => h && h.title && h.url)
      : [],
    generatedBy: latest.generated_by || "rollup",
  };
}

// Ordinary trading days in a year, used only to decide whether the range
// below has earned the name "52-week".
export const FULL_YEAR_DAYS = 365;

/**
 * High/low for one symbol across whatever daily_prices history exists, plus
 * how much history that actually is.
 *
 * Deliberately reports its own span rather than claiming a 52-week range.
 * daily_prices only started accumulating on 2026-08-20, so calling five
 * days of data a "52-week high" would be simply false - the caller labels
 * it by `spanDays`/`isFullYear` and only says "52-week" once a real year
 * exists. Same never-overstate-what-we-know line the recap's
 * coverage-not-cause wording holds.
 *
 * Uses each day's intraday `high`/`low` where present and falls back to the
 * close, since rows backfilled from the findings stream carry a close and
 * nothing else.
 * @param {object[]} dailyPrices rows from daily_prices
 * @param {string} symbol already-uppercased ticker
 */
export function priceRangeStats(dailyPrices, symbol) {
  const rows = dailyPrices.filter(
    (r) => (r.symbol || "").trim().toUpperCase() === symbol && r.close != null
  );
  if (!rows.length) return null;

  let high = -Infinity;
  let low = Infinity;
  for (const row of rows) {
    const close = Number(row.close);
    const rowHigh = row.high != null ? Number(row.high) : close;
    const rowLow = row.low != null ? Number(row.low) : close;
    if (Number.isFinite(rowHigh)) high = Math.max(high, rowHigh);
    if (Number.isFinite(rowLow)) low = Math.min(low, rowLow);
  }
  if (!Number.isFinite(high) || !Number.isFinite(low)) return null;

  const dates = rows.map((r) => r.trade_date).sort();
  const firstDate = dates[0];
  const lastDate = dates[dates.length - 1];
  const spanDays = Math.round((Date.parse(lastDate) - Date.parse(firstDate)) / 86400000) + 1;

  return {
    high: r2(high),
    low: r2(low),
    tradingDays: rows.length,
    spanDays,
    firstDate,
    lastDate,
    isFullYear: spanDays >= FULL_YEAR_DAYS,
  };
}

/**
 * A date-ordered close series for one symbol, optionally limited to the
 * last `windowDays` CALENDAR days (not the last N rows - a 1-month view
 * should mean a month of wall-clock time, however many sessions fell in
 * it). Returns [] rather than null so a caller can render an empty chart
 * state without a null check.
 * @param {object[]} dailyPrices rows from daily_prices
 * @param {string} symbol already-uppercased ticker
 * @param {number|null} windowDays null for all available history
 * @param {Date} today
 */
export function priceSeries(dailyPrices, symbol, windowDays = null, today = new Date()) {
  let rows = dailyPrices.filter(
    (r) => (r.symbol || "").trim().toUpperCase() === symbol && r.close != null && r.trade_date
  );
  if (windowDays) {
    // windowDays - 1, so the window is INCLUSIVE of today: "last 30 days"
    // means today plus the 29 before it, not 31 dates. Using windowDays
    // directly reaches back one day too far.
    const cutoff = localDateISO(new Date(today.getTime() - (windowDays - 1) * 86400000));
    rows = rows.filter((r) => r.trade_date >= cutoff);
  }
  return rows
    .sort((a, b) => (a.trade_date < b.trade_date ? -1 : a.trade_date > b.trade_date ? 1 : 0))
    .map((r) => ({ date: r.trade_date, close: Number(r.close) }));
}

/**
 * Realized gain/loss from actual sales (holding_sales), year-to-date and
 * all-time. Genuinely different from the unrealized gain portfolioTotals()
 * reports: that one is "what my positions are worth versus what I paid",
 * this one is "what I actually banked when I sold".
 *
 * Every figure here is average-cost based, because assets.purchase_price
 * holds one blended total for the position with no per-lot history - the
 * UI must say so rather than let this read as a broker's tax basis.
 * Returns null when nothing has been sold, matching this module's
 * omit-rather-than-show-a-zero convention.
 * @param {object[]} sales rows from holding_sales
 * @param {number} year
 */
export function realizedGainSummary(sales, year = new Date().getFullYear()) {
  if (!sales.length) return null;
  const sum = (rows, key) => r2(rows.reduce((total, row) => total + Number(row[key] || 0), 0));
  const inYear = sales.filter((s) => String(s.sold_on || "").startsWith(String(year)));

  const ytdBasis = sum(inYear, "cost_basis_removed");
  const ytdGain = sum(inYear, "realized_gain");
  return {
    year,
    ytdCount: inYear.length,
    ytdProceeds: sum(inYear, "proceeds"),
    ytdCostBasis: ytdBasis,
    ytdRealized: ytdGain,
    // Null rather than a fake 0% when nothing was sold this year, or when
    // the basis was zero (a fully gifted position, say) and a percentage
    // would divide by nothing.
    ytdRealizedPct: inYear.length && ytdBasis ? pct(ytdGain, ytdBasis) : null,
    allTimeCount: sales.length,
    allTimeRealized: sum(sales, "realized_gain"),
  };
}

/**
 * Everything the end-of-day portfolio recap states, computed in code.
 *
 * THE ACCURACY INVARIANT applies here exactly as it does to the Reports Q&A:
 * every number the recap shows is computed HERE, and the model is handed the
 * finished figures to write prose around. It never does arithmetic, so it
 * cannot get a figure wrong - the same reason wiki.js computes before
 * answering rather than handing over raw transactions.
 *
 * COMPOSED, never recalculated. Each figure comes from the function the
 * Investments tab itself renders from (portfolioTotals, investmentHoldings,
 * allocationVsTarget, contributionLimitUsage, realizedGainSummary,
 * priceRangeStats), so the recap and the tab cannot disagree. A second
 * definition of "what the portfolio is worth" is the failure that forced
 * averageMonth() and netWorthAssets() to be unified; do not reimplement any
 * of this inline.
 *
 * A section with nothing behind it is OMITTED rather than reported as zero,
 * the same rule portfolioHealthSummary() follows. With two holdings this
 * comes back short, and short is correct.
 *
 * Returns null when there is no position to describe at all.
 */
export function portfolioRecapFigures({
  tradeDate,
  holdings = [],
  totals = null,
  allocation = [],
  limitUsage = [],
  realized = null,
  dailyPrices = [],
  driftWarnPct = ALLOCATION_DRIFT_WARN_PCT,
} = {}) {
  const priced = holdings.filter((h) => h.currentValue != null);
  if (!priced.length || !totals) return null;

  // Per position. `dayChange` is null rather than 0 when there is no prior
  // price to compare against, so an unpriced holding never reads as flat.
  const positions = priced
    .map((h) => {
      const range = priceRangeStats(dailyPrices, h.symbol);
      return {
        symbol: h.symbol,
        name: h.asset?.name || h.symbol,
        quantity: h.quantity,
        price: h.latestPrice,
        value: h.currentValue,
        dayChange: h.dayChange,
        dayChangePct: h.dayChangePct,
        gainLoss: h.gainLoss,
        gainLossPct: h.gainLossPct,
        // Share of the day's total move, so the prose can say which position
        // actually drove it rather than listing all of them evenly.
        shareOfDayMove: h.dayChange != null && totals.todayChange
          ? r2((h.dayChange / totals.todayChange) * 100)
          : null,
        range: range && range.tradingDays > 1
          ? {
            high: range.high,
            low: range.low,
            tradingDays: range.tradingDays,
            spanDays: range.spanDays,
            isFullYear: range.isFullYear,
          }
          : null,
      };
    })
    .sort((a, b) => Math.abs(b.dayChange ?? 0) - Math.abs(a.dayChange ?? 0));

  const unpriced = holdings
    .filter((h) => h.latestPrice == null)
    .map((h) => h.asset?.name || h.symbol);

  // Only the bucket furthest off target, and only once it is genuinely off -
  // the full per-bucket breakdown has its own card, and repeating it here
  // would be the same numbers twice.
  const drifted = allocation
    .filter((b) => b.targetPercent != null && Math.abs(b.currentPct - b.targetPercent) >= driftWarnPct)
    .sort((a, b) => Math.abs(b.currentPct - b.targetPercent) - Math.abs(a.currentPct - a.targetPercent))[0] || null;

  const limits = limitUsage
    .filter((g) => g.contributed > 0 || g.overLimit)
    .map((g) => ({
      label: g.label, contributed: g.contributed, remaining: g.remaining, overLimit: g.overLimit,
    }));

  return {
    tradeDate: tradeDate || null,
    totals: {
      value: totals.totalValue,
      costBasis: totals.totalCostBasis,
      gainLoss: totals.totalGainLoss,
      gainLossPct: totals.totalGainLossPct,
      dayChange: totals.todayChange,
      dayChangePct: totals.todayChangePct,
    },
    positions,
    // Stated so the prose can be honest about coverage instead of implying
    // the figures cover everything.
    unpriced: unpriced.length ? unpriced : undefined,
    drift: drifted
      ? {
        bucket: drifted.bucket,
        currentPct: drifted.currentPct,
        targetPercent: drifted.targetPercent,
        gapDollars: drifted.gapDollars,
      }
      : undefined,
    limits: limits.length ? limits : undefined,
    realized: realized && realized.ytdCount
      ? { count: realized.ytdCount, gain: realized.ytdRealized, year: realized.year }
      : undefined,
  };
}
