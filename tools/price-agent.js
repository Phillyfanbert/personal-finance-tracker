#!/usr/bin/env node
// ============================================================================
// Live asset price agent (the project notes, Assets #4). Same architecture as
// tools/deal-agent.js (F6), reused rather than duplicated conceptually -
// runs on the SERVER MACHINE ONLY, needs the Supabase SERVICE_ROLE key -
// keep that out of the repo (env var only).
//
// Three providers, not local Ollama, deliberately and not as a fallback
// alongside it. This script only ever handles public market data (a
// ticker symbol's price, a market index level) - never a specific user's
// personal financial data - so it doesn't need to stay on the home-hosted
// model the way app/gemma.js's real expense/Q&A paths must. See the project notes'
// data model section for the durable version of this privacy boundary -
// which scripts may use a cloud service and which must never.
//
// Real stock-ticker quotes (a user's own asset watchlist,
// the movers watchlist) go straight to Finnhub - a plain GET returning
// the price directly as JSON, no search or LLM step needed at all
// (fetchFinnhubQuote()/fetchFinnhubFinding() below). The four market indexes
// go the same way now, through MARKET_INDEX_ETF_PROXIES: Finnhub does not
// serve the raw index tickers on a free key, so each index is followed
// through a widely-held fund built to track it. The Tavily+Gemini pipeline
// that chased the exact index point value was retired 2026-10-06 having
// never written a single row in its entire existence.
//
// **Gemini's free tier caps at 20 requests/DAY, confirmed live 2026-08-15
// via the account's own AI Studio rate-limit dashboard - the same 20 RPD
// ceiling across every viable free-tier text model (2.5 Flash, 3 Flash,
// 3.7 Flash all identical; 2.5 Flash Lite only raises the per-minute cap,
// not the daily one; 2.5 Pro shows 0/0, no free quota at all).** This is
// far tighter than the original design assumed - a single run wanted up to
// ~34 Gemini calls (one per symbol for "why did it move," plus 8 for
// per-index price extraction), 70% over the entire daily budget in one
// run alone, before deal-agent.js's own ~10 calls/run even touches the
// same shared key. No amount of retry/backoff fixes an exhausted DAILY
// quota - that's not a transient rate limit, so the fix had to cut call
// COUNT. Two things landed, in order, the second correcting a real
// shortcoming found live in the first:
//   1. Tried taking findExplanation() off Gemini entirely, using a Tavily
//      search result's own `content` field directly instead of asking
//      Gemini to synthesize it. This cut calls dramatically, but live
//      testing (three separate DRY_RUN passes, tuning the approach each
//      time) found the results unreliable: a generic "{symbol} stock price
//      today" search mostly surfaces a finance site's own quote-page
//      dashboard ("arrow_upward", "show_chartLine area_chartArea
//      candlestick_chartCandle") or a data comparison table, not
//      narrative - no amount of domain-narrowing or content-pattern
//      filtering reliably told those apart from genuine article content
//      the way Gemini's own judgment already did. Reverted.
//   2. Kept Gemini for findExplanation(), but stopped calling it
//      unconditionally for all 20 fixed movers-watchlist symbols every
//      run - MAX_GEMINI_EXPLANATIONS_PER_RUN caps it to the biggest
//      movers by day change (Finnhub's own `dp` field, already part of
//      the same quote call - no extra request needed to rank by it). A
//      stock that barely moved usually has no "why" story worth finding
//      anyway, so this targets Gemini's real judgment at the cases where
//      an explanation is actually likely to exist, rather than spending
//      calls uniformly across symbols regardless of whether they moved.
//      Index-level extraction used to spend a further Gemini call and 8
//      Tavily searches on top of this every run. It is gone; see the
//      note below. What remains of that budget line is just
//      consolidates the EXTRACTION step into one prompt with every
//      index's sources labeled.
// Net result: roughly 1 (batched index price) + up to 4 (index
// explanations) + 1 (the user's own watchlist, small/personal) +
// MAX_GEMINI_EXPLANATIONS_PER_RUN (movers) + 1 (news digest) Gemini
// calls/run - a real, bounded number instead of ~34, with margin left for
// deal-agent.js's own ~10/run sharing the same key. See main()'s own
// scheduling comment below for the actual worst-case total.
//
// Two providers, not one, and this is a deliberate reversal of an earlier
// version of this script that used Gemini's own Google Search grounding
// tool for both search and extraction in a single call. That was dropped
// after live testing (see the project notes) found grounding requires
// a billing account linked to the Google Cloud project to get ANY quota at
// all - even the portion Google's own docs describe as a free monthly
// allowance - which conflicts with this project's hard $0/no-card
// constraint. Splitting the two concerns instead: Tavily does real live
// search (confirmed free tier, no card required to sign up -
// docs.tavily.com), and Gemini's plain generateContent (confirmed live,
// this session, to work with no billing account at all) only ever reasons
// over the real search-result content Tavily already fetched - never its
// own general knowledge.
//
// WHO GETS WHAT (94, 2026-11-19). The public list (the 20 starter companies
// and the four index funds) is priced every run and stored once, shared.
// Every other symbol is priced only within each following account's own
// share of the budget (planShares) and stored as that account's own copy,
// so nothing one account sees depends on what another follows. The written
// explanation below is for the public list only.
//
// What it does, per symbol (the steps below predate 94; the explanation in
// step 2 is now the public list's biggest movers only):
//   1. Fetch the current price directly from Finnhub (fetchFinnhubFinding()).
//      No search, no LLM extraction, no domain-trust filtering needed - this
//      is a direct, authoritative numeric API response, not scraped text a
//      model has to read.
//   2. One more best-effort step, still Tavily+Gemini: ask for a short
//      neutral explanation of why the price moved today (findExplanation(),
//      TRUSTED_NEWS_DOMAINS). One attempt per symbol per run, not per
//      price-finding row. Failure here never blocks the price write itself;
//      explanation just stays null. Called unconditionally for a user's own
//      watchlist symbols (small, personal - see MAX_GEMINI_EXPLANATIONS_PER_RUN's
//      own comment), and only for the biggest movers among
//      the movers watchlist below.
//   2b. Real per-symbol news headlines (fetchFinnhubCompanyNews(), added
//      2026-08-16) - Finnhub's own /company-news product, zero LLM step,
//      gated to roughly once/hour per symbol (shouldFetchNewsThisRun())
//      rather than every FAST_ONLY run, since the findings tables are
//      insert-only and headlines don't meaningfully change inside 15
//      minutes. This is what makes the Investments tab's "why is this
//      moving" context genuinely live (real links, refreshed hourly)
//      instead of only the weekly Gemini explanation above.
//   3. Write validated findings to asset_price_findings via the REST API
//      using the service_role key (bypasses RLS by design).
//
// THE INDEX-LEVEL PIPELINE IS RETIRED (2026-10-06), and what follows
// describes what it used to do. It searched Tavily per index per query angle,
// filtered to quote-page hosts and asked Gemini to read a number out of them.
// Measured against production: across the whole life of market_index_findings
// not one row had ever been written by anything but Finnhub, so it spent that
// budget producing nothing while the card announced "index level not
// available yet" directly above a correct live figure. Each index is followed
// through its tracking fund instead, priced by the same free Finnhub call as
// any other ticker, and the Gemini request this took is handed back to the
// daily recap summary, which production shows absent on 13 of 22 days.
// The old shape, for the record:
//   1. For each index, for each of a few query angles, search Tavily for
//      real, current web results.
//   2. Filter those results down to ones on TRUSTED_PRICE_DOMAINS BEFORE
//      Gemini ever sees them - the same "never trust an unverified source"
//      posture the project notes's Option C established,
//      applied as a pre-filter here (Tavily returns real result URLs
//      directly, unlike a grounding tool's internal search).
//   3. ONE Gemini call, covering every index that found at least one
//      trusted source, extracts strict JSON price data for all of them at
//      once ONLY from the real, trusted-domain content just fetched -
//      explicitly instructed not to draw on anything else, and not to mix
//      sources between indexes.
//   4. Same explanation step as above, per index (all 4, unconditionally -
//      a small, fixed list).
//   5. Write validated findings to market_index_findings via the REST API.
//
// the movers watchlist (a curated large-cap stock list, Investments
// tab's "Today's top movers") follows the Finnhub pipeline above, same as
// a user's own asset watchlist - real tickers, not index names - just
// writing to market_index_findings alongside the indexes instead of
// asset_price_findings. Unlike the user's own watchlist, this one only
// gets a Gemini explanation for its biggest movers by day change - see
// MAX_GEMINI_EXPLANATIONS_PER_RUN's own comment.
//
// One more step, also genuinely NOT tied to any user or symbol: a single
// daily search+extract for general market news, producing up to 5
// headlines plus an overall sentiment read (bullish/neutral/bearish) with
// a one-line grounded reason - written to market_news_findings. This is a
// summary of what real news coverage says that day, never a prediction or
// a recommendation to buy/sell anything - enforced in the extraction
// prompt itself, not just the UI copy (see findNewsDigest() below).
//
// Setup (on the server machine):
//   Shares tools/.env.deal-agent (same env vars, see that file's header) -
//   no separate env file needed. Run directly:
//   node tools/price-agent.js            # writes findings
//   DRY_RUN=1 node tools/price-agent.js  # prints what it would write, no DB writes
//   Or via tools/run-price-agent.sh, a thin env-loading wrapper - no
//   SearXNG/Docker step, this script doesn't need either.
//
// Scheduling: TWO separate cadences, not one, since 2026-08-16 -
// tools/setup-server-machine.sh installs both. A plain, unattended
// unattended run of this script (via run-price-agent.sh) is still the
// weekly com.price-agent.weekly job, same cadence as deal-agent.js, and
// does everything described above. Separately, FAST_ONLY=1 (set by
// run-price-agent-fast.sh, installed as com.price-agent.fast on a much
// tighter interval - 15 minutes by default) skips every Tavily/Gemini-
// backed step entirely (every findExplanation() call and findNewsDigest()) and runs ONLY the two pure-Finnhub loops (a user's own
// watchlist and the movers watchlist). This split exists because the
// two halves of this script have wildly different budget headroom: the
// Finnhub legs cost nothing extra to run often (60 calls/min free, NO
// daily cap - a full FAST_ONLY run uses ~21 calls total, so even a
// 15-minute cadence is nowhere near the ceiling), while the Tavily/Gemini
// legs are genuinely constrained (Gemini's real 20 requests/DAY free
// limit, shared with deal-agent.js). There's no reason real ticker prices
// should wait a week to refresh just because market indexes and
// explanation text do. FAST_ONLY writes to agent_run_status under a
// SEPARATE agent name ("price-agent-fast", see writeRunStatus() below) so
// a fast run's own status never clobbers the full weekly run's - the
// weekly run's agent_run_status row needs to keep accurately reflecting
// Tavily/Gemini pipeline health specifically, which FAST_ONLY never
// touches at all.
//
// Tavily/Gemini call volume, weekly full run (unchanged by the split
// above - FAST_ONLY runs don't touch either budget at all): up to ~34
// Tavily calls worst case per run (4 indexes x 2 price angles + 1
// explanation call each for the 1 user-owned asset symbol, the 20 fixed
// movers, and the 4 indexes, plus 1 fixed call/run for the news digest).
// Combined monthly Tavily usage (this script + deal-agent.js's own
// ~10/run) on the weekly schedule comes out around 190/month even in the
// worst case - comfortably under Tavily's free 1,000/month, with real
// margin for the movers watchlist or a user's own asset list growing
// later. Gemini calls/run, worst case: 1 (batched index price) + 4 (index
// explanations) + 1 (user watchlist, today's size) + 5
// (MAX_GEMINI_EXPLANATIONS_PER_RUN movers) + 1 (news digest) = 12 -
// combined with deal-agent.js's own ~10/run, this is real, worst-case-both-
// maxed territory around 22, not comfortably clear of 20/day the way
// Tavily's monthly math is. That's an accepted tradeoff, not an oversight:
// both scripts already treat an individual Gemini failure as non-fatal
// (log a warning, skip that one explanation/price, keep going) - a run
// hitting the ceiling on a busy day degrades gracefully to fewer
// explanations, it doesn't break. MAX_TAVILY_CALLS_PER_RUN/
// MAX_FINNHUB_CALLS_PER_RUN/MAX_GEMINI_EXPLANATIONS_PER_RUN below are the
// levers if this ever needs tightening further - reduce
// MAX_GEMINI_EXPLANATIONS_PER_RUN first, it's the biggest single lever on
// the Gemini total. If the WEEKLY run's own interval ever needs to
// tighten (not the already-fast FAST_ONLY legs), redo this math first -
// don't just switch the plist.
//
// Finnhub call volume, FAST_ONLY run: 1 user asset + 20 movers + 4 ETF
// proxies = up to 25.
//
// MARKET-HOURS GATED as of 2026-09-22 (shouldRunFastThisTick). It was not,
// and the original reasoning here - "Finnhub returns the correct last-known
// price off-hours anyway, so an off-hours run isn't wasted, it just doesn't
// change" - was true about the PRICE and wrong about the cost. The market is
// open 32.5 hours of every 168, so ~81% of the 96 daily wake-ups re-fetched a
// price that could not have moved and INSERTED it again: measured in
// production at 4,750 rows / 2,304 kB in market_index_findings holding two
// days, against 655 rows / 192 kB in daily_prices holding five weeks. The
// durable archive was a twelfth the size of the churn in front of it.
//
// Gated: ~28 runs a weekday, none at weekends or on a holiday. Finnhub drops
// from ~2,400 calls/day to ~700 a weekday and the row churn falls by the same
// ~73%. Nothing about the data on screen changes - a closed market has no new
// price to show, and the client already short-circuits its own refresh on
// marketStatus().open.
//
// The 30-minute post-close grace window is NOT slack. writeDailyCandles()
// re-upserts the current day's row every run and Finnhub only settles `c` to
// the real close once the session ends, so stopping dead at 16:00 would leave
// every daily candle holding the last intraday tick. RECAP_ONLY makes no
// /quote calls, so nothing else would fix it.
// ============================================================================

const SUPABASE_URL = process.env.SUPABASE_URL;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const DRY_RUN = !!process.env.DRY_RUN;
// See the header comment's "Scheduling" section for the full rationale -
// top-level (not inside main()) since writeRunStatus() below also needs
// to branch on it for which agent_run_status row to write to.
const FAST_ONLY = !!process.env.FAST_ONLY;
// Sibling mode to FAST_ONLY, same reasoning for living at top level.
// RECAP_ONLY=1 is the DAILY job (weekdays after the close, own
// agent_run_status row). Three steps, in decreasing order of guarantee:
//   1. The stored daily recap (55_daily_recaps.sql) - still zero outbound
//      calls, built purely from what the other modes already wrote
//      (daily_prices + the headlines on the findings tables). This is the
//      part that can never be rate-limited, and that property is the whole
//      design; don't give it up.
//   2. The market news digest - free Finnhub headlines, plus one optional
//      Gemini sentiment call that degrades to headlines-only.
//   3. A fundamentals refresh - skipped entirely if the API tier turns out
//      not to cover it.
const RECAP_ONLY = !!process.env.RECAP_ONLY;
// MOVERS_ONLY=1 fetches the market-wide movers and nothing else. It runs after
// midnight New York time (run_movers_if_due in sync-server.sh), because Alpha
// Vantage publishes a day's list at about 22:20 that night. This used to be a
// step of the evening RECAP_ONLY job, which got the list from the day BEFORE
// and stored it under today's date. Exit code 3 means "not there yet, or not
// everything worked: try again later". It writes no agent_run_status row; the
// evening job reports a list that has fallen behind, see moversDaysBehind().
const MOVERS_ONLY = !!process.env.MOVERS_ONLY;

// Tavily - real web search, confirmed free tier (1,000 credits/month, no
// credit card to sign up) as of this writing. https://tavily.com
const TAVILY_API_KEY = process.env.TAVILY_API_KEY;
const TAVILY_URL = "https://api.tavily.com/search";

// Gemini - plain generateContent, no tools. Deliberately NOT the Google
// Search grounding tool (see header comment above for why) and
// deliberately NOT a hardcoded version number as the default - a
// hardcoded "gemini-2.5-flash" default here was live-broken within days of
// being written ("no longer available to new users"), so gemini-flash-
// latest (a stable rotating alias, not an experimental/-preview tag) is
// the more robust default for an unattended job going forward. Override
// via GEMINI_MODEL to pin a specific version if you want that instead. Key
// must still be created with NO billing account attached - confirmed live
// that plain generateContent works fine on a no-billing key.
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-flash-latest";
function geminiUrl(model) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
}

// The home model, as the SECOND writer for every sentence this script asks a
// model for. OPTIONAL: unset, Gemini is the only writer, exactly as before.
//
// It exists because of a measurement. From 2026-10-16 to 2026-11-11 the daily
// recap's written summary failed on 19 trading days out of 19, and so did the
// news sentiment and the mover summary beside it: Gemini's free tier answered
// "503 This model is currently experiencing high demand" or simply did not
// answer inside the timeout. That is not the 20-a-day quota this file plans
// around, it is the free tier being served last, and under this project's
// no-card rule there is no paying for a better place in the queue.
//
// The model that can always be reached is the one already running on this
// machine for the personal-data scripts (tools/monthly-report.js). Everything
// this script sends a model is PUBLIC market data, so it is free to go to
// either one; the privacy rule only ever ran the other way.
//
// Gemini is still asked first. It is the better writer when it answers, and
// a failed attempt costs seconds on a job that runs once a night.
const GEMMA_ENDPOINT = process.env.GEMMA_ENDPOINT;
const GEMMA_MODEL = process.env.GEMMA_MODEL || "gemma";
// Measured on this hardware: about 15 to 22 tokens a second, after a cold
// load of 4 to 11 seconds. A three-paragraph recap is roughly 400 tokens, so
// a real answer lands inside a minute and this is a ceiling, not a target.
const GEMMA_TIMEOUT_MS = 180000;
// A runaway backstop, well above what any prompt here asks for. This model
// cannot be prompted into brevity (app/gemma.js records three attempts), so
// length is enforced after the fact by the same validators Gemini's output
// goes through, never by cutting the answer off mid-sentence.
const GEMMA_MAX_TOKENS = 900;

// Finnhub - real-time US stock quotes, confirmed free tier (60 calls/min,
// no credit card) as of this writing. https://finnhub.io/register - a
// plain GET returning the price directly as JSON, no search step and no
// LLM extraction needed, so this replaces Tavily+Gemini for real stock-
// ticker lookups specifically (the user's own asset watchlist and
// the movers watchlist below). Deliberately NOT used for MARKET_INDEXES
// - Finnhub's index data has been reported moved behind a paid tier at
// some point, genuinely unconfirmed either way from public sources, so
// indexes stay on the already-verified Tavily+Gemini pipeline rather than
// risk the same "assumed free, actually needs billing" mistake that
// already happened once this session with Gemini's own grounding tool.
// Alpha Vantage - the ONLY provider here that answers "what moved most
// today" rather than "what is the price of X". Free key, no card
// (verified live against their own demo key). 25 requests/day on the free
// tier and this uses exactly ONE, so the limit is irrelevant.
//
// OPTIONAL: unset, the movers pipeline is skipped entirely and every other
// part of this script is unaffected - same dormant-until-configured shape
// as GEMMA_ENDPOINT. requireEnv() deliberately does not demand it.
const ALPHA_VANTAGE_API_KEY = process.env.ALPHA_VANTAGE_API_KEY;
const ALPHA_VANTAGE_URL = "https://www.alphavantage.co/query";
// Top 5 each way. The API returns 20, but this card is for a beginner
// glancing at the day, not a screener.
const MOVERS_PER_CATEGORY = 5;

// Quality floor, applied to all 20 BEFORE trimming to 5 - filtering after
// the slice would have left the card mostly empty instead of finding real
// candidates further down the list.
//
// The first live run made the need obvious: 6 of 10 movers were WARRANTS
// (RCKTW at $0.0017, RNWWW at $0.0005, ...), which are not stocks, have no
// company profile, carry no news, and trade in fractions of a cent where a
// single tick is a "+112%" move. Showing those to someone who has never
// invested is worse than showing nothing - it misrepresents what a big
// move even means.
// Raised from $1/50k on 2026-09-22. The warrant filter worked, and the card
// then filled up with the next tier of the same problem: measured across the
// stored summaries, the "biggest movers" were IM Cannabis, NUBURU, Delixy
// Holdings, Biodexa Pharmaceuticals, Future Fintech and Borealis Foods - all
// real common stock, all sub-$5 microcaps, and the Gemini summary kept having
// to open with some version of "today's biggest moves happened in smaller,
// lesser-known companies with no clear news". That sentence is the card
// admitting it has nothing to say. A stock under $5 moving 90% on 60k shares
// is not market news; it is the float being thin.
const MIN_MOVER_PRICE = 5;
const MIN_MOVER_VOLUME = 500000;

// A MARKET-CAP floor was built here and then REMOVED, measured rather than
// argued. Do not re-add it without re-running the numbers.
//
// The idea was sound - price and volume alone let a $6 stock on 600k shares
// through at a $40m valuation - but Alpha Vantage's TOP_GAINERS_LOSERS is
// structurally a microcap list, because the largest percentage moves in the
// whole market nearly always happen to small companies. Measured over the 192
// stored movers across 21 trading days:
//
//   floor                       kept    days with any mover
//   $1  / 50k   / no cap        192     21 of 21
//   $3  / 250k  / no cap         93     21 of 21
//   $5  / 500k  / no cap         65     21 of 21
//   $5  / 500k  / $300m cap      22     14 of 21
//
// Every cap floor tested cost a THIRD of all days while removing little the
// price and volume floors had not already removed. An empty card on a third
// of days is the failure this file already records for the payoff comparison;
// $5/500k keeps every day populated and still drops two thirds of the noise.

// A 5-character US ticker ending in W, U or R is a warrant, unit or rights
// issue rather than common stock - a real, standardised suffix convention,
// not a guess at what looks junky.
const isDerivativeTicker = (symbol) => symbol.length === 5 && /[WUR]$/.test(symbol);

// Excluded for a stated reason, or null if it belongs on the card.
// `volumeUnknown` is for a list that reports no volume for anything: from
// 2026-12-08 Alpha Vantage sent 0 for every stock on it, so nothing passed
// and the card sat on the same day for two weeks. A zero on every row is a
// missing figure, not a market in which nothing traded. What passes without
// it still has to be confirmed, see moveConfirmed().
function moverRejectReason(m, volumeUnknown = false) {
  if (isDerivativeTicker(m.symbol)) return "warrant/unit/rights, not common stock";
  if (m.price == null || m.price < MIN_MOVER_PRICE) return `price under $${MIN_MOVER_PRICE}`;
  if (!volumeUnknown && (m.volume == null || m.volume < MIN_MOVER_VOLUME)) return "too thinly traded";
  return null;
}

// How many of each category are looked up when the volumes are missing. The
// list holds 20 of each and five are kept.
const MAX_MOVER_CHECKS = 12;

const FINNHUB_API_KEY = process.env.FINNHUB_API_KEY;
const FINNHUB_URL = "https://finnhub.io/api/v1/quote";
// Real per-symbol headlines - confirmed live (2026-08-16) on Finnhub's free
// tier, real structured {headline, url, source, datetime, summary} JSON,
// zero LLM step needed. Strictly more grounded than the Gemini-authored
// explanation field below (real links, no synthesis) - see
// shouldFetchNewsThisRun()/fetchFinnhubCompanyNews() for how this feeds
// the new asset_price_findings/market_index_findings.headlines column.
const FINNHUB_NEWS_URL = "https://finnhub.io/api/v1/company-news";

// (TRUSTED_PRICE_DOMAINS and TRUSTED_NEWS_DOMAINS lived here and are gone.
// The first was read only by the retired index-level search; the second had
// already lost its last caller when findExplanation() was rebuilt to read
// stored Finnhub headlines rather than searching. Deleted rather than left
// behind, because an allowlist with no caller is exactly what a later change
// picks up and "reuses" for a search this script no longer makes. The one
// search that survives, the market wrap behind context_headlines, has its own
// MARKET_WRAP_DOMAINS, and that list exists precisely because these two were
// measured as the wrong hosts for it: they are quote pages, not coverage.)

const FETCH_TIMEOUT_MS = 8000;      // Supabase REST calls
const SEARCH_TIMEOUT_MS = 15000;    // Tavily search
const GEMINI_TIMEOUT_MS = 30000;    // extraction over already-fetched content
const REQUEST_DELAY_MS = 1200;      // spacing between calls - raised from 500ms after a live
                                     // test run hit a real Gemini 429 mid-run at that spacing
const RESULTS_PER_QUERY = 5;        // Tavily max_results per search
const MAX_429_RETRIES = 2;          // per call, exponential backoff (3s, 6s)

// Hard safety cap on Tavily calls in a single run - not because current
// watchlist sizes are actually close to the free tier's 1,000
// credits/month (they aren't: this script + deal-agent.js together run
// well under 400/month at current sizes on the weekly launchd schedule
// setup-server-machine.sh installs - see the real math in this file's
// header), but because nothing today stops the movers watchlist or a
// user's own asset watchlist from growing later. 100 calls/run x 2
// scripts x ~4.33 weekly runs/month = ~866/month worst case even if both
// scripts hit their cap every run - still under budget with margin. Once
// hit, the run stops starting new symbols and writes whatever findings it
// already has rather than continuing to burn quota.
const MAX_TAVILY_CALLS_PER_RUN = 100;
let tavilyCallCount = 0;

// Separate cap/counter from Tavily's above - two independent services
// with independent free-tier budgets, conflating their counters would
// make the cap meaningless for either one. The public list takes 24 of
// these every run; the rest is shared between accounts by planShares(),
// each at most 50 companies outside the public list (94). Calls are spaced
// FINNHUB_MIN_GAP_MS apart, so a full run is under three minutes and stays
// below Finnhub's 60 a minute with room left for the app's live quotes.
const MAX_FINNHUB_CALLS_PER_RUN = 150;
let finnhubCallCount = 0;
const FINNHUB_MIN_GAP_MS = 1100;
let lastFinnhubCallAt = 0;
async function finnhubPace() {
  const wait = lastFinnhubCallAt + FINNHUB_MIN_GAP_MS - Date.now();
  if (wait > 0) await sleep(wait);
  lastFinnhubCallAt = Date.now();
}

// Separate again from both counters above - company-news is a different
// Finnhub endpoint that may have its own rate limit, not independently
// confirmed beyond a single successful live call. Gated to roughly
// once/hour per symbol anyway (shouldFetchNewsThisRun) so this cap is
// unlikely to matter in practice, but keeping its own counter means a
// tighter real limit on this endpoint specifically degrades gracefully
// without touching the (already-verified) /quote budget.
const MAX_FINNHUB_NEWS_CALLS_PER_RUN = 40;
let finnhubNewsCallCount = 0;

// FAST_ONLY runs every 900s (15 min, tools/setup-server-machine.sh) - four
// times an hour. Headlines don't meaningfully change inside 15 minutes the
// way a price does, and asset_price_findings/market_index_findings are
// insert-only with nothing ever purging old rows (expires_at is a
// client-side filter only), so fetching+writing a headlines blob on every
// run would multiply storage growth for content that mostly doesn't
// change that often. This stateless minute-of-hour check fires on
// whichever of the four ~15-minute-apart runs happens to land in the
// first quarter of the clock hour - no persisted state needed, and it
// self-corrects run to run the same way a simple modulo would, without
// depending on the job's exact historical fire times.
function shouldFetchNewsThisRun(now = new Date()) {
  return now.getMinutes() < 15;
}

// US market holidays, COMPUTED rather than listed, and the market's own
// open/closed state. A HAND-KEPT COPY of marketHolidays()/marketStatus() in
// app/investments.js - there is no shared import between a Node script and a
// browser module in this repo, the same constraint MARKET_INDEXES already
// lives with. Change one, change the other.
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
const ymdUtc = (d) => d.toISOString().slice(0, 10);

function marketHolidays(year) {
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
  ].map(ymdUtc));
}

function marketStatus(now = new Date()) {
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

// Minutes after the 16:00 ET close that FAST_ONLY keeps running. This window
// is LOAD-BEARING, not slack: writeDailyCandles() re-upserts the current
// day's row on every run and Finnhub only settles `c` to the real closing
// price once the session has ended, so a gate that stopped dead at 16:00
// would leave every daily candle holding the last intraday tick instead of
// the close. RECAP_ONLY makes no /quote calls at all, so it cannot fill the
// gap - this is the only thing that does.
const POST_CLOSE_GRACE_MINUTES = 30;

// Whether a FAST_ONLY run has anything to do. The market is open 32.5 hours
// of every 168, so an ungated 15-minute job spent ~81% of its runs re-pricing
// a closed market and rewriting an unchanged close - measured at ~2,300 rows
// a day into market_index_findings against a 2-day TTL.
//
// Gated HERE rather than in launchd deliberately: StartInterval cannot
// express market hours, StartCalendarInterval would need ~28 dict entries per
// weekday, and neither can express a holiday at all.
function shouldRunFastThisTick(now = new Date()) {
  const status = marketStatus(now);
  if (status.open) return { run: true, reason: "market open" };
  if (status.weekday === "Sat" || status.weekday === "Sun") {
    return { run: false, reason: "weekend" };
  }
  if (status.holiday) return { run: false, reason: "market holiday" };
  const closeMin = 16 * 60;
  if (status.minutesEt >= closeMin && status.minutesEt < closeMin + POST_CLOSE_GRACE_MINUTES) {
    return { run: true, reason: "post-close settle window" };
  }
  return { run: false, reason: status.minutesEt < closeMin ? "before the open" : "after the close" };
}

function requireEnv() {
  const missing = ["SUPABASE_URL"].filter((k) => !process.env[k]);
  if (!DRY_RUN) missing.push(...(!SERVICE_ROLE_KEY ? ["SUPABASE_SERVICE_ROLE_KEY"] : []));
  if (!TAVILY_API_KEY) missing.push("TAVILY_API_KEY");
  if (!GEMINI_API_KEY) missing.push("GEMINI_API_KEY");
  if (!FINNHUB_API_KEY) missing.push("FINNHUB_API_KEY");
  if (missing.length) {
    console.error(`Missing required env var(s): ${missing.join(", ")}`);
    process.exit(1);
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchWithTimeout(url, opts = {}, timeoutMs = FETCH_TIMEOUT_MS) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...opts, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Retries specifically on 429 (rate-limited), not other error codes - a
// 4xx like a bad request or an auth failure retrying won't fix, only a
// transient rate limit will. Confirmed live this session that a burst of
// calls at the previous 500ms spacing was enough to trip Gemini's
// free-tier RPM ceiling mid-run - this is what actually recovers a run
// from that instead of just failing every remaining query.
async function fetchWithRetry(url, opts, timeoutMs, maxRetries = MAX_429_RETRIES) {
  let res;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    res = await fetchWithTimeout(url, opts, timeoutMs);
    if (res.status !== 429) return res;
    if (attempt < maxRetries) {
      const backoffMs = 3000 * 2 ** attempt;
      console.warn(`  429 rate-limited, retrying in ${backoffMs}ms (attempt ${attempt + 1}/${maxRetries})`);
      await sleep(backoffMs);
    }
  }
  return res;
}

// ---- Supabase REST helpers (PostgREST, no SDK dependency) ------------------
async function sbGet(path) {
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${path}`, {
    headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}` },
  });
  if (!res.ok) throw new Error(`Supabase GET ${path} -> HTTP ${res.status}`);
  return res.json();
}

// Every row, a page at a time. PostgREST stops at its row limit without
// saying so, which would quietly drop accounts from the price plan once
// there are enough of them. `order` must be unique so no row repeats or is
// skipped between pages.
async function sbGetAll(path, order, pageSize = 1000) {
  const rows = [];
  for (let offset = 0; ; offset += pageSize) {
    const page = await sbGet(`${path}${path.includes("?") ? "&" : "?"}order=${order}&limit=${pageSize}&offset=${offset}`);
    rows.push(...page);
    if (page.length < pageSize) return rows;
  }
}

async function sbInsert(table, rows) {
  if (DRY_RUN) {
    console.log(`[dry-run] would insert ${rows.length} row(s) into ${table}:`);
    console.log(JSON.stringify(rows, null, 2));
    return;
  }
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "return=minimal",
    },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Supabase INSERT ${table} -> HTTP ${res.status}: ${await res.text()}`);
}

async function sbUpsert(table, row, conflictColumn) {
  if (DRY_RUN) {
    console.log(`[dry-run] would upsert into ${table}:`);
    console.log(JSON.stringify(row, null, 2));
    return;
  }
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflictColumn}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(row),
  });
  if (!res.ok) throw new Error(`Supabase UPSERT ${table} -> HTTP ${res.status}: ${await res.text()}`);
}

// Array variant of sbUpsert above, for a composite conflict target
// ("symbol,trade_date"). Kept separate rather than overloading sbUpsert -
// that one takes a single row object and every existing caller passes one.
async function sbUpsertRows(table, rows, conflictColumns) {
  if (!rows.length) return;
  if (DRY_RUN) {
    console.log(`[dry-run] would upsert ${rows.length} row(s) into ${table} on (${conflictColumns}):`);
    console.log(JSON.stringify(rows.slice(0, 3), null, 2));
    if (rows.length > 3) console.log(`  ... and ${rows.length - 3} more`);
    return;
  }
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?on_conflict=${conflictColumns}`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      "Content-Type": "application/json",
      Prefer: "resolution=merge-duplicates,return=minimal",
    },
    body: JSON.stringify(rows),
  });
  if (!res.ok) throw new Error(`Supabase UPSERT ${table} -> HTTP ${res.status}: ${await res.text()}`);
}

// The durable daily rollup (54_daily_prices.sql). Re-upserting the current
// day's row every run is what makes this correct with no aggregation of
// our own: Finnhub maintains h/l as running day extremes and keeps `o`
// fixed, so `close` simply tracks the latest price and settles on the real
// close once the session ends. Deliberately NOT in PURGEABLE_TABLES - this
// table outliving the 2-day findings window is its entire purpose.
//
// Best-effort like the purge: a rollup failure must never crash a run or
// mask the real findings already written.
// One row per symbol, day and owner (94): the shared row for the public
// list, an account's own copy for anything else.
async function writeDailyCandles(candles) {
  candles = candles.filter(Boolean);
  if (!candles.length) return;
  // PostgREST rejects a payload holding two rows with the same conflict key
  // ("ON CONFLICT DO UPDATE command cannot affect row a second time").
  const byKey = new Map();
  for (const candle of candles) byKey.set(`${candle.symbol}|${candle.trade_date}|${candle.owner}`, candle);
  try {
    await sbUpsertRows("daily_prices", [...byKey.values()], "symbol,trade_date,owner");
    console.log(`${DRY_RUN ? "Would have rolled up" : "Rolled up"} ${byKey.size} daily candle(s) into daily_prices.`);
  } catch (err) {
    console.warn(`Daily candle rollup failed (non-fatal): ${err.message}`);
  }
}

// ---- Market-wide context headlines (one Tavily search, zero Gemini) --------
//
// The gap this closes: every other headline in this app comes from
// /company-news?symbol=X, so nothing in the pipeline could ever surface a
// macro story (a rate decision, an inflation print, a jobs report). The
// recap could say WHAT the market did and never WHY.
//
// Costs ONE Tavily search per weekday run - about 22/month against the free
// 1,000, on top of the ~200-370 this script and deal-agent already use
// together. Deliberately NO Gemini call of its own: the headlines are real,
// linked and useful with no model involved, and they are additionally
// folded into the recap's single existing synthesis call, so the daily
// Gemini count is unchanged at 1.
const MARKET_CONTEXT_QUERY = "stock market today what moved the market";
const MAX_CONTEXT_HEADLINES = 4;

// This feature produced NOTHING for its first 22 trading days - every stored
// daily_recaps row has context_headlines empty - and the cause was diagnosed
// on 2026-09-22 by elimination rather than guessed at.
//
// The GATE is not the problem: isMarketWideHeadline was measured against 8
// real market-wrap headlines and 7 pieces of the junk it exists to reject,
// and got all 15 right. What was left is the DOMAIN ALLOWLIST.
// TRUSTED_NEWS_DOMAINS is TRUSTED_PRICE_DOMAINS plus Reuters and CNBC, and
// TRUSTED_PRICE_DOMAINS is a list of QUOTE-PAGE hosts (Yahoo Finance,
// MarketWatch, Nasdaq, Morningstar, two crypto price sites and google.com).
// Those are dashboards, not market wraps - the exact mismatch this file
// already records for the reverted stock-price search experiment. So a
// general market-wrap query had to land a top-5 result on one of literally
// two suitable domains or come back with nothing, and mostly came back with
// nothing.
//
// The fix is a list of publishers that actually WRITE a daily market wrap,
// used for this one search only. TRUSTED_NEWS_DOMAINS is deliberately left
// alone: it is also what gates per-symbol explanation sources, and widening
// it there would change a different feature's behaviour for no reason.
//
// CONFIRMED LIVE 2026-10-15 on the server machine, and the diagnosis above
// was only half right. The allowlist WAS the blocker: the search now keeps
// 4 of 15 results where it used to keep none. But what it kept was four
// SECTION FRONTS - cnbc.com's own masthead at a bare domain, marketwatch's
// masthead, Markets Insider, and investors.com's "Stock Market Today" hub.
// Every one cleared the length and term tests below, because a masthead is
// long and is of course about markets. See isMarketWideHeadline for the two
// structural checks that separate a day's coverage from a landing page.
const MARKET_WRAP_DOMAINS = [
  "reuters.com", "cnbc.com", "apnews.com", "bloomberg.com",
  "wsj.com", "ft.com", "barrons.com", "fortune.com",
  "businessinsider.com", "investopedia.com", "axios.com",
  "forbes.com", "cnn.com", "npr.org", "investors.com",
  "marketwatch.com", "finance.yahoo.com",
];
// A market wrap has to be found among the top results or not at all, and a
// wider allowlist is only useful if there are enough results for it to match
// against. Still exactly ONE Tavily search - max_results is free.
const MARKET_CONTEXT_RESULTS = 15;

// The two previous attempts at market-wide news both failed on RELEVANCE
// (Finnhub's general feed returned Gaza funding and a cocktail-bar feature;
// its `related` tagging matched nothing) - see fetchTrackedStockNews's own
// comment. The difference here is that we choose the query and the domains,
// but a trusted finance domain still publishes plenty that is not a market
// wrap, so results are gated rather than trusted. Whole-word matching, same
// lookaround idiom as categorize.js and pickRelevantHeadline, because "sp"
// must not match inside "spending".
const MARKET_WRAP_TERMS = [
  "stock", "stocks", "market", "markets", "wall street",
  "dow", "s&p", "sp 500", "nasdaq", "investors", "shares",
];
function mentionsWholeTerm(text, term) {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, "i").test(text);
}
// A landing page's URL is short and generic ("/markets", "/business", or a
// bare domain); an article's carries a date, a .html, or a real slug. This
// does most of the separating, and it is the check to extend first, because
// it reasons about STRUCTURE rather than about words - the title vocabulary
// below is whack-a-mole by comparison ("bond" and "currencies" were both
// missing from it on the first attempt).
function isSectionFrontUrl(urlStr) {
  try {
    const segments = new URL(urlStr).pathname.split("/").filter(Boolean);
    if (!segments.length) return true;
    const last = segments[segments.length - 1];
    // A real article page, whatever its slug looks like.
    if (/\.html?$/i.test(last)) return false;
    // A date anywhere in the path. Covers "/2026/10/15/..." and
    // "/news/articles/2026-10-15/...", which is how most wraps are filed.
    if (segments.some((s) => /^(19|20)\d{2}$/.test(s) || /(19|20)\d{2}-\d{2}-\d{2}/.test(s))) return false;
    // A real headline slug, or an opaque id. A section NAME is a short
    // dictionary word with no digits in it ("/markets", "/business",
    // "/market-data"), so a digit anywhere is enough to say this is not one
    // - which is what keeps AP's and Reuters' id-only article URLs.
    if (last.split("-").filter(Boolean).length >= 3) return false;
    if (/\d/.test(last)) return false;
    // Residual risk, accepted: a 2-word slug carrying no date, no id and no
    // .html would be read as a section. None of the 17 allowlisted
    // publishers files articles that way, and the cost if one did is this
    // one optional line being absent for a day.
    return true;
  } catch {
    return true;
  }
}

// What is left after the URL check is a masthead sitting on a real path
// (investors.com's "Stock Market Today: Stock Market News And Analysis").
// The property that separates it from a wrap is that it names only the
// CATEGORY: a headline about a day always introduces at least one word the
// newsroom furniture does not already supply - a verb, a company, a figure,
// a date. So a title built entirely from this vocabulary plus the
// publisher's own name is a landing page.
//
// Tuned against a corpus, never by eye - the rule RECAP_ADVICE_PHRASES
// already has to follow, and for the same reason: this gates a feature that
// runs once a day, so a false positive is invisible until someone counts
// rows. Deliberately a vocabulary of filler rather than a blocklist of
// phrases: "stock market news" as a phrase would have rejected a real WSJ
// wrap titled "Stock Market News, April 3, 2025", which the date saves here.
const NEWSROOM_FILLER = new Set([
  "stock", "stocks", "market", "markets", "news", "analysis", "analyses",
  "financial", "finance", "business", "world", "global", "international",
  "today", "todays", "latest", "breaking", "live", "updates", "update",
  "quotes", "quote", "data", "insider", "watch", "wall", "street",
  "investing", "investors", "investor", "money", "economy", "economic",
  "headlines", "coverage", "index", "indexes", "indices", "overview",
  "center", "centre", "hub", "home", "page", "report", "reports",
  // asset-class section nouns: a landing page is often just one of these
  "bond", "bonds", "currency", "currencies", "commodity", "commodities",
  "forex", "futures", "etf", "etfs", "fund", "funds", "crypto", "equity",
  "equities", "screener", "screeners", "sectors", "sector",
  // the allowlisted publishers' own names, for the ones the domain label
  // does not spell: ft.com prints "Financial Times", apnews "Associated
  // Press". Without these a masthead reads as specific on the strength of
  // its own byline.
  "times", "journal", "press", "associated", "barron", "barrons",
  "bloomberg", "reuters", "cnbc", "cnn", "npr", "axios", "forbes",
  "fortune", "yahoo", "investopedia", "ibd", "marketwatch", "wsj",
  // stopwords, so a connective can never read as the specific thing
  "a", "an", "and", "the", "of", "in", "on", "for", "with", "your", "from",
  "to", "at", "by", "more", "all", "plus", "us", "usa", "u", "s", "com",
]);

function namesSomethingSpecific(title, urlStr) {
  // The publisher's own name is furniture too, and it is the reason a
  // vocabulary alone is not enough: "MarketWatch" is not a market term and
  // not filler, so without this the marketwatch.com masthead reads as
  // specific and survives.
  const brand = new Set((hostOf(urlStr) || "").split(".").filter((part) => part && part !== "com"));
  return (title.toLowerCase().match(/[a-z0-9&]+/g) || []).some((word) => {
    if (/\d/.test(word)) return true;
    return !NEWSROOM_FILLER.has(word) && !brand.has(word);
  });
}

function isMarketWideHeadline(title, urlStr) {
  if (!title || typeof title !== "string") return false;
  const t = title.trim();
  // A bare section front ("Markets") carries no information; a real wrap
  // headline is a sentence.
  if (t.length < 25) return false;
  if (!MARKET_WRAP_TERMS.some((term) => mentionsWholeTerm(t, term))) return false;
  return namesSomethingSpecific(t, urlStr);
}

// Best-effort by construction. Returns [] on anything going wrong, and the
// caller treats [] exactly like today's behaviour. Deliberately does NOT
// touch queryAttempts/queryFailures: this is an optional extra layered onto
// a card that is complete without it, so it must never flip the daily-recap
// status to degraded - the same treatment findRecapSummary already gets.
async function findMarketContext() {
  try {
    // topic "news" is what stops a general web search handing back the big
    // publishers' market LANDING PAGES, which is what it did on 2026-10-15:
    // 5 of 15 results were section fronts and not one was an article.
    const results = await tavilySearch(MARKET_CONTEXT_QUERY, MARKET_CONTEXT_RESULTS, { topic: "news", days: 1 });
    const seen = new Set();
    const picked = [];
    let blockedByDomain = 0;
    let blockedByGate = 0;
    let blockedAsSectionFront = 0;
    for (const r of results) {
      if (!hostAllowed(r.url, MARKET_WRAP_DOMAINS)) { blockedByDomain++; continue; }
      const title = (r.title || "").trim();
      if (seen.has(r.url)) continue;
      if (isSectionFrontUrl(r.url)) { blockedAsSectionFront++; continue; }
      if (!isMarketWideHeadline(title, r.url)) { blockedByGate++; continue; }
      seen.add(r.url);
      picked.push({ title, url: r.url, source: hostOf(r.url) });
      if (picked.length >= MAX_CONTEXT_HEADLINES) break;
    }
    // Say WHICH filter did the rejecting. The previous version logged one
    // undifferentiated "nothing passed the gate", which is how a domain-list
    // problem went 22 days looking like a relevance problem.
    if (!picked.length) {
      console.warn(`No market-wide headline survived this run - ${results.length} result(s), ${blockedByDomain} off-allowlist, ${blockedAsSectionFront} a section front, ${blockedByGate} rejected by the relevance gate. Recap keeps its existing shape.`);
    } else {
      console.log(`Market context: kept ${picked.length} of ${results.length} result(s) (${blockedByDomain} off-allowlist, ${blockedAsSectionFront} a section front, ${blockedByGate} not a market wrap).`);
    }
    return picked;
  } catch (err) {
    console.warn(`Market context lookup failed (non-fatal, recap unaffected): ${err.message}`);
    return [];
  }
}

const RECAP_MOVER_COUNT = 5;
// The synthesis reads far more coverage than the five movers' own
// headlines, which is what lets it write about the day's actual themes
// (a chip partnership, a data-centre buildout) rather than only listing
// which five tickers moved most. Capped so one batched prompt stays a
// sane size against a 20-request DAILY Gemini quota.
const RECAP_NEWS_POOL_MAX = 40;
const RECAP_NEWS_PER_SYMBOL_MAX = 3;
// Headlines land on roughly one run in four, and since 94 an account's own
// copies carry them too, so this covers the last two days of every owner's
// batches. PostgREST's own row limit is the same 1,000; the newest come
// first, so anything cut is the oldest.
const RECAP_HEADLINE_SCAN_LIMIT = 1000;
const r2 = (n) => (Number.isFinite(Number(n)) ? Math.round(Number(n) * 100) / 100 : null);

// Newest headlines per symbol across both findings tables. Deliberately
// scans for the newest row that actually CARRIES headlines rather than
// taking each symbol's most recent row - the same distinction
// app/investments.js's latestHeadlinesForSymbol() makes, and for the same
// reason: a price-only row from five minutes ago would otherwise hide a
// perfectly good set from an hour ago.
// Keyed by owner and symbol (headlineKey), because an account's copy only
// carries headlines fetched within its own share (94): a headline on one
// account's copy must never be read as another account's.
async function latestHeadlines() {
  const latest = new Map();
  const since = new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString();
  for (const table of ["market_index_findings", "asset_price_findings"]) {
    const rows = await sbGet(
      `${table}?select=symbol,owner,headlines,found_at&headlines=not.is.null&found_at=gte.${since}&order=found_at.desc&limit=${RECAP_HEADLINE_SCAN_LIMIT}`
    );
    for (const row of rows) {
      if (!Array.isArray(row.headlines) || !row.headlines.length) continue;
      const key = headlineKey(row.owner || PUBLIC_OWNER, row.symbol);
      const existing = latest.get(key);
      if (!existing || row.found_at > existing.found_at) latest.set(key, row);
    }
  }
  return latest;
}
const headlineKey = (owner, symbol) => `${owner}|${String(symbol || "").trim().toUpperCase()}`;
// The shared rows' headlines only, by symbol: what the recap and the digest,
// which every account reads, are allowed to draw on.
function sharedHeadlines(latest) {
  const bySymbol = new Map();
  for (const [key, row] of latest) {
    const [owner, symbol] = key.split("|");
    if (owner === PUBLIC_OWNER) bySymbol.set(symbol, row);
  }
  return bySymbol;
}

// ---- Fundamentals (Finnhub company profile + basic financials) -------------
// P/E, market cap, dividend yield, industry, and a real company name.
//
// **Whether the free tier covers these two endpoints is UNCONFIRMED.**
// Sources conflict, and this project has already been burned once assuming
// a tier was free (Gemini's grounding tool, which turned out to need a
// billing account). So this is built to answer the question by running:
// a 401/403 is treated as "not on this tier", logged plainly, and latches
// OFF for the rest of the run so the remaining symbols don't each repeat a
// call that cannot work. Nothing else is affected - symbol_fundamentals
// simply stays empty and the UI card stays hidden.
const FINNHUB_PROFILE_URL = "https://finnhub.io/api/v1/stock/profile2";
const FINNHUB_METRIC_URL = "https://finnhub.io/api/v1/stock/metric";
// Refreshed at most daily: fundamentals move on quarterly filings, not by
// the minute, so re-fetching every 15 minutes would spend real request
// budget for data that is almost never different.
const FUNDAMENTALS_MAX_AGE_MS = 24 * 60 * 60 * 1000;
let fundamentalsUnavailable = false;

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);

async function fetchFinnhubJson(url, label) {
  if (finnhubCallCount >= MAX_FINNHUB_CALLS_PER_RUN) return null;
  finnhubCallCount++;
  await finnhubPace();
  const res = await fetchWithRetry(url, {}, SEARCH_TIMEOUT_MS);
  if (res.status === 401 || res.status === 403) {
    // The whole point of the latch: one definitive "not on your tier"
    // answer settles it for every remaining symbol this run.
    fundamentalsUnavailable = true;
    console.warn(`Finnhub ${label} returned HTTP ${res.status} - not available on this API tier. Skipping fundamentals for the rest of this run.`);
    return null;
  }
  if (!res.ok) throw new Error(`Finnhub ${label} HTTP ${res.status}`);
  return res.json();
}

// Returns a symbol_fundamentals row, or null if anything was missing or the
// tier does not cover it. Every field is independently nullable - a real
// company with no P/E (unprofitable) or no dividend is normal, not an
// error, and must never be written as a fake 0.
async function fetchFundamentals(symbol) {
  if (fundamentalsUnavailable) return null;
  try {
    const profile = await fetchFinnhubJson(
      `${FINNHUB_PROFILE_URL}?symbol=${encodeURIComponent(symbol)}&token=${FINNHUB_API_KEY}`,
      "stock/profile2"
    );
    if (fundamentalsUnavailable || !profile) return null;
    await sleep(REQUEST_DELAY_MS);

    const metrics = await fetchFinnhubJson(
      `${FINNHUB_METRIC_URL}?symbol=${encodeURIComponent(symbol)}&metric=all&token=${FINNHUB_API_KEY}`,
      "stock/metric"
    );
    if (fundamentalsUnavailable) return null;
    const m = (metrics && metrics.metric) || {};

    const row = {
      symbol,
      company_name: typeof profile.name === "string" && profile.name.trim() ? profile.name.trim() : null,
      // Finnhub reports marketCapitalization in MILLIONS.
      market_cap: num(profile.marketCapitalization) != null ? num(profile.marketCapitalization) * 1e6 : null,
      pe_ratio: num(m.peTTM) ?? num(m.peBasicExclExtraTTM),
      dividend_yield: num(m.dividendYieldIndicatedAnnual) ?? num(m.currentDividendYieldTTM),
      industry: typeof profile.finnhubIndustry === "string" && profile.finnhubIndustry.trim()
        ? profile.finnhubIndustry.trim() : null,
      fetched_at: new Date().toISOString(),
    };
    // A row with nothing but a symbol is not worth storing.
    if (!row.company_name && row.market_cap == null && row.pe_ratio == null) return null;
    return row;
  } catch (err) {
    console.warn(`[${symbol}] fundamentals lookup failed (non-fatal): ${err.message}`);
    return null;
  }
}

// Only for symbols whose stored row is missing or a day old. Best-effort
// throughout: this must never crash a run or delay the real price writes,
// which are the job that actually matters.
// The SHARED rows: the public list and the whole-market movers, which
// belong to nobody. An account's own companies get their own copies from
// refreshOwnFundamentals() below.
async function refreshFundamentals(symbols) {
  if (!symbols.length) return;
  let existing = [];
  try {
    existing = await sbGet(`symbol_fundamentals?select=symbol,fetched_at&owner=eq.${PUBLIC_OWNER}`);
  } catch (err) {
    console.warn(`Could not read symbol_fundamentals (${err.message}) - skipping fundamentals this run.`);
    return;
  }
  const freshUntil = Date.now() - FUNDAMENTALS_MAX_AGE_MS;
  const fresh = new Set(
    existing.filter((r) => r.fetched_at && Date.parse(r.fetched_at) > freshUntil).map((r) => r.symbol)
  );
  const stale = symbols.filter((s) => !fresh.has(s));
  if (!stale.length) {
    console.log("Fundamentals are all fresh (under a day old) - nothing to fetch.");
    return;
  }

  console.log(`Refreshing fundamentals for ${stale.length} symbol(s).`);
  const rows = [];
  for (const symbol of stale) {
    if (fundamentalsUnavailable) break;
    const row = await fundamentalsOnce(symbol);
    if (row) rows.push({ ...row, owner: PUBLIC_OWNER });
  }
  if (!rows.length) {
    console.log("No fundamentals rows written this run.");
    return;
  }
  try {
    await sbUpsertRows("symbol_fundamentals", rows, "symbol,owner");
    console.log(`${DRY_RUN ? "Would have written" : "Wrote"} ${rows.length} fundamentals row(s).`);
    await backfillWatchlistCompanyNames(rows.map((r) => ({ symbol: r.symbol, company_name: r.company_name })));
  } catch (err) {
    console.warn(`Fundamentals write failed (non-fatal): ${err.message}`);
  }
}

// A real company name from the profile lets pickRelevantHeadline() judge
// relevance for a user-added symbol that was never in the seeded defaults.
// Only fills a NULL - never overwrites a name the user set themselves.
// `user_id` limits it to one account, for a company only that account's own
// share fetched; without it every account's row for that symbol is filled,
// which is only done for the public list and the whole-market movers.
async function backfillWatchlistCompanyNames(rows) {
  if (DRY_RUN) return;
  for (const row of rows) {
    if (!row.company_name) continue;
    const who = row.user_id ? `user_id=eq.${encodeURIComponent(row.user_id)}&` : "";
    try {
      await fetchWithTimeout(
        `${SUPABASE_URL}/rest/v1/watchlist_symbols?${who}symbol=eq.${encodeURIComponent(row.symbol)}&company_name=is.null`,
        {
          method: "PATCH",
          headers: {
            apikey: SERVICE_ROLE_KEY,
            Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
            "Content-Type": "application/json",
            Prefer: "return=minimal",
          },
          body: JSON.stringify({ company_name: row.company_name.toLowerCase() }),
        }
      );
    } catch (err) {
      console.warn(`Could not backfill company_name for ${row.symbol}: ${err.message}`);
    }
  }
}

const MAX_RECAP_SUMMARY_CHARS = 1600;

// Checked at the VALIDATION layer, not just forbidden in the prompt below.
// Asking a model not to give advice is not the same as it obeying, and
// "never picks tickers or amounts to buy or sell" is a hard product
// boundary here, not a preference - so a summary that slips into
// recommending or forecasting is discarded and the card falls back to its
// complete zero-LLM form. Rejecting an occasional good summary is the
// cheap direction to err in.
const RECAP_ADVICE_PHRASES = [
  "should buy", "should sell", "should consider", "recommend", "we advise",
  "buy the dip", "worth buying", "worth selling", "price target",
  "will likely", "poised to", "set to climb",
  "investors should", "you should", "expect further",
  // "expect the", "will rise" and "will fall" used to be here and were
  // REMOVED 2026-09-02: they are the advisory sense of common reporting
  // verbs, and as bare substrings they rejected exactly the attributed
  // sentences the prompt asks for - "analysts expect the Fed to hold rates"
  // and "the company said it will fall short of its own forecast". Measured
  // against a corpus of ten prompt-conformant summaries and eight genuinely
  // advisory ones: the old list rejected 2 of 10 good ones, this list
  // rejects 0 while still catching all 8 bad ones. That mattered because the
  // recap summary was null on 8 of 9 production days, and it matters more
  // now that macro market wraps feed this prompt - "investors expect the Fed
  // to..." is the single most ordinary sentence in a market wrap.
  // The advisory sense is kept below; a market-level forecast stays blocked
  // even when attributed, which is the deliberately stricter half.
  "we expect", "i expect", "expect the market", "expect prices",
  "will rise to", "will fall to",
  // Added alongside the beginner-friendly rewrite, and deliberately in that
  // direction: a plain-spoken summary aimed at someone with no investing
  // background is read more trustingly than a jargon-heavy one, so the
  // boundary gets STRICTER as the tone gets simpler, never looser. These are
  // valuation judgments that function as a buy/sell signal even though they
  // never use the words buy or sell. Multi-word where possible, to keep an
  // ordinary sentence from tripping them.
  "good time to", "buying opportunity", "opportunity to buy", "bargain",
  "undervalued", "overvalued", "safe bet", "can't go wrong", "cannot go wrong",
  "no-brainer", "too cheap", "looks cheap", "looks expensive",
  // Added 2026-09-22 with the three-paragraph rewrite, and measured rather
  // than guessed: the corpus showed this list letting 3 of 8 advisory
  // summaries through. That gap existed before, but the new paragraph 3
  // asks the model to describe a multi-day RUN, which is precisely the
  // territory where "the run will continue" becomes the natural next
  // sentence - so the prompt change raises the odds of the exact phrasing
  // the gate was missing.
  //
  // DIRECTIONAL forms only, following the 2026-09-02 reasoning above. A bare
  // "will continue" would reject "the company said the buyback will continue
  // into next year", which is attributed reporting the prompt explicitly
  // asks for. "will reach $" rather than "will reach" for the same reason.
  "will continue to rise", "will continue to fall", "will continue to climb",
  "will reach $", "consider adding", "consider buying", "consider selling",
];

// One batched call covering the whole day, not one per mover - that
// distinction is the entire reason stage 2 fits at all. Per-symbol
// explanations wanted 20+ calls against a 20-request DAILY quota shared
// with deal-agent; this asks for 1, on weekdays only, which even on
// Wednesday (price-agent's own weekly ~12) leaves real headroom.
// Plain-English gloss for the four index ETFs, so the summary can say what
// an index actually IS rather than leaving a bare ticker on the page. Fixed,
// stable, factual reference data - not a market judgment - and small enough
// to hand-maintain alongside MARKET_INDEX_ETF_PROXIES above it.
const INDEX_PLAIN_NAMES = {
  SPY: "the S&P 500, which tracks 500 of the biggest US companies",
  DIA: "the Dow Jones Industrial Average, which tracks 30 large US companies",
  QQQ: "the Nasdaq-100, which tracks 100 large US companies, mostly technology",
  IWM: "the Russell 2000, which tracks around 2,000 smaller US companies",
};

// `extra` carries the optional context added 2026-09-22 - the recent run from
// daily_prices and each company's industry from symbol_fundamentals. Bundled
// rather than added as two more positional parameters: this signature was
// already seven long, and every one of these is optional context the prompt
// degrades gracefully without.
function buildRecapSummaryPrompt(tradeDate, movers, breadth, indexMoves, companyNames = {}, newsPool = [], contextHeadlines = [], extra = {}) {
  const { trends = {}, industries = {} } = extra;
  // The recent run for the index proxies only. A per-company trend would be
  // twenty more lines for a model asked to write three paragraphs, and the
  // question a beginner actually has is whether the MARKET has been heading
  // one way, not whether each holding has.
  const trendLines = indexMoves
    .map((i) => {
      const t = trends[i.symbol];
      if (!t) return null;
      const gloss = INDEX_PLAIN_NAMES[i.symbol] || i.symbol;
      const dir = t.change_pct > 0 ? "up" : t.change_pct < 0 ? "down" : "flat";
      return `- ${gloss}: ${dir} ${Math.abs(t.change_pct)}% over the last ${t.days} trading days (${t.up_days} up, ${t.down_days} down)`;
    })
    .filter(Boolean);
  // Group the day's movers by industry, so the model has the grouping
  // already made rather than having to infer it from company names (which
  // the rules above forbid it using its own knowledge for).
  const bySector = {};
  for (const m of movers) {
    const industry = industries[m.symbol];
    if (!industry) continue;
    (bySector[industry] ||= []).push(companyNames[m.symbol] || m.symbol);
  }
  const sectorLines = Object.entries(bySector)
    .filter(([, names]) => names.length > 1)
    .map(([industry, names]) => `- ${industry}: ${names.join(", ")}`);
  // Company names are passed IN rather than left to the model. The rule
  // below forbids using its own knowledge of these companies, so without
  // this it could only ever write bare tickers - and "WMT fell 9%" is
  // meaningless to someone who has never invested. This makes naming the
  // company both possible and rule-abiding.
  const moverLines = movers.map((m) => {
    const name = companyNames[m.symbol];
    const who = name ? `${name} (${m.symbol})` : m.symbol;
    const headline = m.headline
      ? `headline: "${m.headline.title}" (${m.headline.source || "unknown source"})`
      : "no headline found";
    return `- ${who}: closed ${m.close}, ${m.change_pct > 0 ? "+" : ""}${m.change_pct}% on the day; ${headline}`;
  });
  const indexLines = indexMoves.map((i) => {
    const gloss = INDEX_PLAIN_NAMES[i.symbol];
    return `- ${gloss || i.symbol}: ${i.change_pct > 0 ? "+" : ""}${i.change_pct}%`;
  });
  return [
    "You write a short, factual recap of one US trading day, based ONLY on",
    "the real data listed below. Do not use your own knowledge of these",
    "companies or of what happened on any date - if it is not listed here,",
    "you do not know it.",
    "",
    "Your reader is a COMPLETE BEGINNER who has never invested and does not",
    "follow financial news. Write for them and nobody else.",
    'Respond with ONLY a JSON object, no prose, no code fences, in this',
    'exact shape: { "summary": string|null }',
    "",
    `Trading day: ${tradeDate}`,
    breadth
      ? `Of ${breadth.total} large US companies, ${breadth.up} finished the day higher and ${breadth.down} finished lower.`
      : "",
    indexLines.length ? "How the wider market did:" : "",
    ...indexLines,
    trendLines.length ? "" : "",
    trendLines.length ? "How that compares with the last few days:" : "",
    ...trendLines,
    sectorLines.length ? "" : "",
    sectorLines.length ? "Which of today's movers are in the same line of business:" : "",
    ...sectorLines,
    contextHeadlines.length ? "" : "",
    contextHeadlines.length
      ? "What the financial press reported about the market as a whole today:"
      : "",
    ...contextHeadlines.map((h) => `- "${h.title}" (${h.source || "unknown source"})`),
    "",
    "Biggest movers among the companies they track:",
    ...moverLines,
    "",
    newsPool.length ? "" : "",
    newsPool.length ? "Other things reported today about companies they track:" : "",
    ...newsPool.map((h) => `- ${h.who}: "${h.title}" (${h.source || "unknown source"})`),
    "",
    "Rules for summary:",
    trendLines.length
      ? "- Write THREE short paragraphs, separated by one blank line."
      : "- Write TWO short paragraphs, separated by one blank line.",
    contextHeadlines.length
      ? "  Paragraph 1: how the market did overall today, using the numbers"
      : "  Paragraph 1: how the market did overall today, using the numbers above.",
    contextHeadlines.length
      ? "  above, AND what the press said was going on in the market as a"
      : "",
    contextHeadlines.length
      ? "  whole, from the market-wide headlines listed above. This is the"
      : "",
    contextHeadlines.length
      ? "  part a beginner actually wants: not just that the market fell, but"
      : "",
    contextHeadlines.length
      ? "  what was being reported around it. Attribute it ('coverage pointed"
      : "",
    contextHeadlines.length
      ? "  to...'), never state it as the proven cause."
      : "",
    "  Paragraph 2: what was actually being REPORTED - the two or three",
    "  biggest themes running through the coverage listed above (for example a",
    "  partnership, a big investment in new facilities, a company planning to",
    "  sell shares to the public). Group related stories into a theme instead",
    "  of listing headlines one by one.",
    sectorLines.length
      ? "  Where several of today's movers are in the same line of business, say"
      : "",
    sectorLines.length
      ? "  so in plain words ('several of the chip makers moved together'),"
      : "",
    sectorLines.length
      ? "  using ONLY the groupings listed above."
      : "",
    trendLines.length
      ? "  Paragraph 3: put today in the context of the last few days, using the"
      : "",
    trendLines.length
      ? "  run listed above - whether today continued the recent direction or"
      : "",
    trendLines.length
      ? "  broke from it. Describe only what the numbers show. Do NOT say what"
      : "",
    trendLines.length
      ? "  happens next, and do NOT suggest the run will continue or reverse."
      : "",
    "- Everyday words only.",
    "- Never use an em dash or en dash. Use a plain hyphen instead.",
    "- Write like you are explaining the day to a friend who knows nothing",
    "  about investing. No finance-desk phrasing.",
    "- Say 'fell' or 'rose', never 'declined', 'advanced', 'posted losses',",
    "  'led the downside', 'closed in the red' or similar.",
    "- Name the company in plain words, with the ticker in brackets after it",
    "  the first time, e.g. 'Walmart (WMT) fell about 9%'.",
    "- NEVER use a term a beginner would not know without explaining it in",
    "  the same sentence. That includes: ETF, index, large-cap, small-cap,",
    "  breadth, valuation, P/E, equities, session, benchmark.",
    "- Round percentages to something readable, e.g. 'about 9%' not 9.71%.",
    "- Describe what happened and what was being REPORTED. Never assert that",
    "  a headline caused a price move - say coverage focused on it, or that",
    "  the move came alongside that reporting.",
    "- Never give advice, never recommend buying or selling, never predict",
    "  what any price will do next, never give a price target, and never",
    "  call anything cheap, expensive, undervalued or a good opportunity.",
    "- Only mention a company that appears somewhere above, in either list.",
    "  Never invent a reason for a mover listed as having no headline - it is",
    "  fine to say the move came without much news coverage.",
    "- Describe only what the headlines above actually say. If a headline",
    "  reports what a company itself expects or plans, say who said it",
    "  ('the company said it plans to...'). Never turn that into your own",
    "  prediction, and never predict anything yourself.",
    "- If the data above is too thin to say anything meaningful, set summary",
    "  to null rather than padding it out.",
  ].filter(Boolean).join("\n");
}

// Own copy of app/gemma.js's plainDashes() - a Node script and a browser
// module share no imports here, the same reason MARKET_INDEXES is duplicated
// in this file. Model output must never carry an em or en dash: the repo's
// no-em-dash rule governs what we write, and this extends it to what a model
// writes back, enforced at the boundary rather than trusting the prompt.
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

// Returns { summary } on success or { reason } on rejection, so the caller
// can record WHY rather than storing an indistinguishable null. The
// rejection rules themselves are unchanged.
function validateRecapSummary(raw) {
  if (!raw || typeof raw !== "object") return { reason: "invalid_json" };
  let summary = typeof raw.summary === "string" ? raw.summary.trim() : "";
  if (!summary) return { reason: "empty" };
  // The advice check runs on EVERYTHING the model wrote, before any trimming
  // below. A model that slipped a forecast into its last paragraph has shown
  // it is not following the rules, and quietly cutting that paragraph off
  // would keep the rest of an answer there is now less reason to trust. The
  // gate only ever gets stricter, never looser.
  const lower = summary.toLowerCase();
  const violation = RECAP_ADVICE_PHRASES.find((phrase) => lower.includes(phrase));
  if (violation) {
    console.warn(`Discarding recap summary - contains advice/forecast language ("${violation}").`);
    return { reason: `rejected:${violation}` };
  }
  if (summary.length > MAX_RECAP_SUMMARY_CHARS) {
    // Two real summaries were thrown away whole for running a paragraph long
    // (2026-10-16 and 10-19), on days that then showed no summary at all.
    // Each paragraph of a recap stands on its own, so keep the leading ones
    // that fit. Never cut inside a paragraph: half a sentence about a market
    // is worse than no sentence.
    const kept = trimToWholeParagraphs(summary, MAX_RECAP_SUMMARY_CHARS);
    if (!kept) {
      console.warn(`Discarding recap summary - ${summary.length} chars, over the ${MAX_RECAP_SUMMARY_CHARS} cap, and its first paragraph alone does not fit.`);
      return { reason: "too_long" };
    }
    console.warn(`Recap summary was ${summary.length} chars, over the ${MAX_RECAP_SUMMARY_CHARS} cap - kept its leading paragraphs (${kept.length} chars).`);
    summary = kept;
  }
  return { summary: plainDashes(summary) };
}

// The longest run of leading paragraphs that fits, or null when even the
// first one does not.
function trimToWholeParagraphs(text, maxChars) {
  const paragraphs = text.split(/\n\s*\n/).map((p) => p.trim()).filter(Boolean);
  let kept = "";
  for (const paragraph of paragraphs) {
    const next = kept ? `${kept}\n\n${paragraph}` : paragraph;
    if (next.length > maxChars) break;
    kept = next;
  }
  return kept || null;
}

// The shared acceptance test for a written summary: the existing validator,
// then the figure check. One function so the recap and the mover summary
// cannot come to hold a model's prose to different standards.
function acceptSummary(prompt) {
  return (text) => {
    const result = validateRecapSummary(parseJsonLoose(text));
    if (!result.summary) return { reason: result.reason };
    const stray = untracedFigure(result.summary, prompt);
    if (stray) {
      console.warn(`Discarding summary - "${stray}" is not a figure it was given.`);
      return { reason: "untraced_figure" };
    }
    return { value: result.summary };
  };
}

// Best-effort by contract: any failure here (quota exhausted, timeout,
// malformed JSON, a summary that broke the advice rule) returns null and
// the recap is still written in full. A missing summary is the design
// working as intended, NOT a degraded run - the same reasoning that keeps
// "no trusted-domain result" out of queryFailures, so this deliberately
// does not touch those counters and won't turn the card's status amber.
// Proper-cased company names for PROSE ("Walmart Inc"), distinct from the
// lowercase ones watchlist_symbols stores - those are lowercased on
// purpose for case-insensitive headline matching and would read wrong in a
// sentence. Falls back to the watchlist's own name so a symbol with no
// fundamentals row still gets named rather than showing a bare ticker.
async function loadDisplayCompanyNames(fallbackNames) {
  const names = {};
  for (const [symbol, name] of Object.entries(fallbackNames || {})) {
    // Title-case the fallback so it is at least presentable.
    names[symbol] = String(name).replace(/\b[a-z]/g, (ch) => ch.toUpperCase());
  }
  try {
    const rows = await sbGet(`symbol_fundamentals?select=symbol,company_name&owner=eq.${PUBLIC_OWNER}`);
    for (const row of rows) {
      const symbol = (row.symbol || "").trim().toUpperCase();
      if (symbol && row.company_name) names[symbol] = String(row.company_name).trim();
    }
  } catch (err) {
    console.warn(`Could not read company names for the summary (${err.message}) - using watchlist names.`);
  }
  return names;
}

// Each tracked company's industry, so the summary can say "several of the
// chip makers" instead of naming four tickers in a row. refreshFundamentals()
// has been storing this daily since 56_watchlist_and_fundamentals.sql and
// nothing had ever read it. Costs no API call.
async function loadIndustries() {
  try {
    const rows = await sbGet(`symbol_fundamentals?select=symbol,industry&industry=not.is.null&owner=eq.${PUBLIC_OWNER}`);
    return Object.fromEntries(
      rows.map((r) => [(r.symbol || "").trim().toUpperCase(), String(r.industry).trim()])
        .filter(([symbol, industry]) => symbol && industry)
    );
  } catch (err) {
    console.warn(`Could not read industries for the summary (non-fatal): ${err.message}`);
    return {};
  }
}

// Returns { summary, writer } or { reason }. `writer` is who actually wrote
// it, so generated_by can stay the honest record it is meant to be.
async function findRecapSummary(tradeDate, movers, breadth, indexMoves, companyNames, newsPool = [], contextHeadlines = [], extra = {}) {
  // The outer guard the header promises: whatever goes wrong in here, the
  // zero-LLM recap is still written. Building the prompt reads a lot of
  // stored data, and none of it is allowed to cost the day its recap.
  try {
    const prompt = buildRecapSummaryPrompt(tradeDate, movers, breadth, indexMoves, companyNames, newsPool, contextHeadlines, extra);
    const result = await writeWithFallback(prompt, acceptSummary(prompt), "Recap summary");
    if (result.value == null) {
      console.warn(`No usable recap summary this run (${result.reason}) - keeping the zero-LLM recap.`);
      return { reason: result.reason };
    }
    return { summary: result.value, writer: result.writer };
  } catch (err) {
    console.warn(`Recap summary failed (non-fatal, keeping the zero-LLM recap): ${err.message}`);
    return { reason: "error" };
  }
}

// The first stored headline that actually names the symbol or its company
// and hasn't already been used by another mover in this recap. Returns null
// rather than falling back to an unrelated article - showing "Trump Could
// Cut Canadian Auto Tariffs" under a Tesla move would imply a connection
// that isn't there, which is worse than showing no headline at all.
// Whole-word match, NOT a substring. A plain `includes()` here was a real
// bug caught against production data: "DIS" matched "**Dis**cover which dow
// jones stocks are making waves" and "V" matched "mo**v**ing on Thursday",
// so short tickers pulled in exactly the aggregator filler this gate exists
// to reject.
//
// Uses the same lookaround idiom as categorize.js's keyword matcher rather
// than \b, and for the same documented reason: \b needs a word/non-word
// transition on each side, which silently fails for a term that itself
// starts or ends with a non-word character (a ticker like "BRK.B").
const escapeRegex = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const mentionsWholeWord = (text, term) =>
  new RegExp(`(?<![a-z0-9])${escapeRegex(term.toLowerCase())}(?![a-z0-9])`, "i").test(text);

// Same relevance rule as pickRelevantHeadline below, minus the used-URL
// bookkeeping: an explanation may draw on several headlines, and the same
// story legitimately informs more than one symbol's explanation.
function headlineNamesCompany(title, symbol, companyName) {
  return mentionsWholeWord(title, symbol) || (!!companyName && mentionsWholeWord(title, companyName));
}

function pickRelevantHeadline(symbol, candidates, usedUrls, companyNames) {
  if (!Array.isArray(candidates)) return null;
  // Null for a user-added symbol nobody has a company name for yet, in
  // which case this degrades to ticker-only matching rather than rejecting
  // every headline outright.
  const company = companyNames[symbol];
  return candidates.find((h) => {
    if (!h || !h.title || !h.url || usedUrls.has(h.url)) return false;
    return mentionsWholeWord(h.title, symbol) || (company && mentionsWholeWord(h.title, company));
  }) || null;
}

// ---- Market-wide movers (Alpha Vantage -> Finnhub -> Gemini) ---------------
// Three providers, each doing only what it can actually do:
//   1. Alpha Vantage says WHAT moved (ticker/price/change/volume, no
//      explanation of any kind - confirmed against a live response).
//   2. Finnhub supplies the company name and a real headline for each of
//      those tickers, reusing the exact relevance gate the recap uses.
//   3. Gemini writes one optional beginner-friendly paragraph on top.
// Every stage degrades on its own: no Alpha Vantage key skips the whole
// thing, a missing headline just leaves that mover without one, and a
// failed Gemini call still leaves real numbers and real links on the card.
function parseChangePct(raw) {
  // Alpha Vantage returns change_percentage as a string with a trailing
  // percent sign, e.g. "113.1547%".
  const text = String(raw ?? "").replace("%", "").trim();
  // The empty check is load-bearing, not defensive noise: Number("") is 0,
  // so without it a mover with a missing percentage would be stored as a
  // real-looking 0% move instead of being dropped. Same fake-zero trap
  // validateFinnhubQuote() already avoids by mapping 0 to null.
  if (!text) return null;
  const num = Number(text);
  return Number.isFinite(num) ? Math.round(num * 10000) / 10000 : null;
}

const avNum = (raw) => {
  const text = String(raw ?? "").trim();
  if (!text) return null; // Number("") is 0 - see parseChangePct above.
  const num = Number(text);
  return Number.isFinite(num) ? num : null;
};

// ---- Which trading day a list or a moment belongs to -----------------------
const dayBefore = (ymd) => ymdUtc(new Date(Date.parse(`${ymd}T00:00:00Z`) - 86400000));
function isTradingDay(ymd) {
  const d = new Date(`${ymd}T00:00:00Z`);
  return d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !marketHolidays(d.getUTCFullYear()).has(ymd);
}
function tradingDayOnOrBefore(ymd) {
  let day = ymd;
  while (!isTradingDay(day)) day = dayBefore(day);
  return day;
}
// The day a list is about, from its own stamp ("2026-12-21 22:20:39
// US/Eastern"), never from when it was fetched. Stamped before the close it is
// still the session before. Null when there is no readable stamp: a list with
// no date is not stored under a guessed one.
function listTradeDate(lastUpdated) {
  const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):\d{2}/.exec(String(lastUpdated ?? "").trim());
  if (!m || Number.isNaN(Date.parse(`${m[1]}T00:00:00Z`))) return null;
  return tradingDayOnOrBefore(Number(m[2]) >= 16 ? m[1] : dayBefore(m[1]));
}
// The latest session that has finished.
function lastClosedSession(now = new Date()) {
  const etDate = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(now);
  return tradingDayOnOrBefore(marketStatus(now).minutesEt >= 16 * 60 ? etDate : dayBefore(etDate));
}

// With no volume to go on, a second source has to show the same move on the
// same day. The Alpha Vantage list holds stale and mistaken prices too, and
// volume was the only thing keeping them out.
async function moveConfirmed(m, tradeDate) {
  queryAttempts++;
  let raw;
  try {
    raw = await fetchFinnhubQuote(m.symbol);
  } catch (err) {
    queryFailures++;
    outcomes.finnhubFail++;
    console.warn(`[${m.symbol}] could not confirm the move: ${err.message}`);
    return false;
  }
  if (tradeDateFromQuote(raw) !== tradeDate) return false;
  const pct = Number(raw.dp);
  // A move the other way is always further off than this allows.
  return Number.isFinite(pct) && Math.abs(pct - m.change_pct) <= Math.max(2, Math.abs(m.change_pct) * 0.2);
}

// Returns { tradeDate, movers }. `movers` is empty when nothing qualified.
async function fetchTopMovers() {
  const res = await fetchWithRetry(
    `${ALPHA_VANTAGE_URL}?function=TOP_GAINERS_LOSERS&apikey=${ALPHA_VANTAGE_API_KEY}`,
    {},
    SEARCH_TIMEOUT_MS
  );
  if (!res.ok) throw new Error(`Alpha Vantage HTTP ${res.status}`);
  const data = await res.json();
  // Alpha Vantage answers a bad/exhausted key with HTTP 200 and an
  // "Information"/"Note" field rather than an error status, so a plain
  // res.ok check would happily treat a rate-limit notice as success.
  if (data && (data.Information || data.Note || data["Error Message"])) {
    throw new Error(String(data.Information || data.Note || data["Error Message"]).slice(0, 200));
  }
  const tradeDate = listTradeDate(data?.last_updated);
  if (!tradeDate) throw new Error("the list does not say which day it is for");
  const parse = (list, category) => (Array.isArray(list) ? list : [])
      .map((row) => ({
        category,
        symbol: String(row.ticker || "").trim().toUpperCase(),
        price: avNum(row.price),
        change_amount: avNum(row.change_amount),
        change_pct: parseChangePct(row.change_percentage),
        volume: avNum(row.volume),
      }))
      .filter((m) => m.symbol && m.change_pct != null);
  const gainers = parse(data.top_gainers, "gainer");
  const losers = parse(data.top_losers, "loser");
  const volumeUnknown = [...gainers, ...losers].every((m) => !m.volume);
  if (volumeUnknown) console.warn("  The list reports no volume for anything, so each move is checked against Finnhub instead.");

  const pick = async (parsed, category) => {
    const kept = [];
    const dropped = [];
    let checks = 0;
    for (const m of parsed) {
      if (kept.length === MOVERS_PER_CATEGORY) break;
      const reason = moverRejectReason(m, volumeUnknown);
      if (reason) { dropped.push(`${m.symbol} (${reason})`); continue; }
      if (volumeUnknown) {
        if (checks === MAX_MOVER_CHECKS) break;
        checks++;
        if (!(await moveConfirmed(m, tradeDate))) { dropped.push(`${m.symbol} (move not confirmed)`); continue; }
        m.volume = null; // unknown is not zero
      }
      kept.push(m);
    }
    if (dropped.length) {
      console.log(`  ${category}s: skipped ${dropped.length} of ${parsed.length} - ${dropped.slice(0, 5).join(", ")}${dropped.length > 5 ? ", ..." : ""}`);
    }
    // Rank is assigned AFTER filtering, so the card's "1" is the biggest
    // move actually shown rather than a gap-riddled original position.
    return kept.map((m, i) => ({ ...m, rank: i + 1 }));
  };
  return { tradeDate, movers: [...await pick(gainers, "gainer"), ...await pick(losers, "loser")] };
}

// A discovered mover is usually a small company nobody has heard of, so
// its name matters more here than for a household-name watchlist stock.
// Reuses refreshFundamentals()' own profile lookup by way of
// symbol_fundamentals, then the SAME pickRelevantHeadline() gate the recap
// uses - without it these fill with the identical aggregator listicles.
async function attachMoverContext(movers) {
  const symbols = [...new Set(movers.map((m) => m.symbol))];
  await refreshFundamentals(symbols);

  let names = {};
  try {
    const rows = await sbGet(`symbol_fundamentals?select=symbol,company_name&owner=eq.${PUBLIC_OWNER}&symbol=in.(${symbols.map(encodeURIComponent).join(",")})`);
    for (const row of rows) {
      const symbol = (row.symbol || "").trim().toUpperCase();
      if (symbol && row.company_name) names[symbol] = String(row.company_name).trim();
    }
  } catch (err) {
    console.warn(`Could not read mover company names (${err.message}) - headlines will match on ticker alone.`);
  }

  const usedUrls = new Set();
  for (const mover of movers) {
    mover.company_name = names[mover.symbol] || null;
    if (fundamentalsUnavailable) continue;
    try {
      const raw = await fetchFinnhubCompanyNews(mover.symbol);
      const headlines = validateFinnhubNews(raw);
      // Lowercased for the matcher, which is case-insensitive but expects
      // the same shape watchlist_symbols.company_name uses.
      const matchNames = mover.company_name
        ? { [mover.symbol]: mover.company_name.toLowerCase() } : {};
      const picked = pickRelevantHeadline(mover.symbol, headlines, usedUrls, matchNames);
      if (picked) {
        usedUrls.add(picked.url);
        mover.headline = { title: picked.title, url: picked.url, source: picked.source || null };
      }
    } catch (err) {
      console.warn(`[${mover.symbol}] mover news lookup failed (non-fatal): ${err.message}`);
    }
    await sleep(REQUEST_DELAY_MS);
  }
  return movers;
}

function buildMoverSummaryPrompt(tradeDate, movers) {
  const line = (m) => {
    const who = m.company_name ? `${m.company_name} (${m.symbol})` : m.symbol;
    const dir = m.change_pct > 0 ? "up" : "down";
    const news = m.headline ? `headline: "${m.headline.title}"` : "no news coverage found";
    return `- ${who}: ${dir} ${Math.abs(m.change_pct)}% to ${m.price}; ${news}`;
  };
  const gainers = movers.filter((m) => m.category === "gainer").map(line);
  const losers = movers.filter((m) => m.category === "loser").map(line);
  return [
    "You summarise the biggest single-day stock moves in the whole US",
    "market, based ONLY on the data listed below. Do not use your own",
    "knowledge of these companies - if it is not listed here, you do not",
    "know it.",
    "",
    "Your reader is a COMPLETE BEGINNER who has never invested and does not",
    "follow financial news. Write for them and nobody else.",
    'Respond with ONLY a JSON object, no prose, no code fences, in this',
    'exact shape: { "summary": string|null }',
    "",
    `Trading day: ${tradeDate}`,
    gainers.length ? "Biggest risers:" : "",
    ...gainers,
    losers.length ? "Biggest fallers:" : "",
    ...losers,
    "",
    "Rules for summary:",
    "- 2 to 3 short sentences. Everyday words only.",
    "- These are usually small, obscure companies, and big daily swings in",
    "  them are normal and often reverse. Say so plainly if it fits.",
    "- Say 'rose' or 'fell', never 'rallied', 'surged', 'plunged',",
    "  'cratered' or similar dramatic wording.",
    "- Round percentages, e.g. 'more than doubled' or 'about 40%'.",
    "- NEVER use a term a beginner would not know without explaining it in",
    "  the same sentence.",
    "- Never give advice, never recommend buying or selling, never predict",
    "  what any price will do next, and never call anything cheap,",
    "  expensive, undervalued or a good opportunity.",
    "- Never claim a headline CAUSED a move - say coverage focused on it.",
    "- If the data is too thin to say anything useful, set summary to null.",
  ].filter(Boolean).join("\n");
}

// One optional Gemini call. Same validation gate as every other generated
// sentence in this app, so an advice-phrased summary is discarded rather
// than shown.
// Returns { summary, writer } or null. An object rather than a bare string so
// the row can be stamped with who really wrote it.
async function findMoverSummary(tradeDate, movers) {
  // Same outer guard as findRecapSummary: the movers row is written either way.
  try {
    const prompt = buildMoverSummaryPrompt(tradeDate, movers);
    const result = await writeWithFallback(prompt, acceptSummary(prompt), "Mover summary");
    if (result.value == null) {
      console.warn(`No usable mover summary this run (${result.reason}) - keeping the numbers and headlines.`);
      return null;
    }
    return { summary: result.value, writer: result.writer };
  } catch (err) {
    console.warn(`Mover summary failed (non-fatal, keeping the numbers): ${err.message}`);
    return null;
  }
}

// How many finished sessions the newest stored list is behind, for the evening
// job's status. On an ordinary evening it is one behind, because tonight's list
// is not out yet. A list that has stopped coming in used to look exactly like a
// quiet day: ten sessions went by with every run reported as fine.
const MOVERS_LATE_SESSIONS = 4;
async function moversDaysBehind(now = new Date()) {
  if (!ALPHA_VANTAGE_API_KEY) return 0; // switched off, not broken
  const [newest] = await sbGet("market_movers?select=trade_date&order=trade_date.desc&limit=1");
  let behind = 0;
  for (let day = lastClosedSession(now); behind < 30 && day > (newest?.trade_date ?? ""); day = tradingDayOnOrBefore(dayBefore(day))) behind++;
  return behind;
}

// The whole of MOVERS_ONLY. Returns the exit code: 0 when the last finished
// session is dealt with, 3 to be tried again.
async function runMoversOnly() {
  if (!ALPHA_VANTAGE_API_KEY) {
    console.log("ALPHA_VANTAGE_API_KEY not set - skipping market-wide movers (everything else is unaffected).");
    return 0;
  }
  const stored = async (day) => (await sbGet(`market_movers?select=symbol&trade_date=eq.${day}&limit=1`)).length > 0;
  const due = lastClosedSession();
  if (await stored(due)) {
    console.log(`Market movers for ${due} are already stored.`);
    return 0;
  }
  let list;
  try {
    list = await fetchTopMovers();
  } catch (err) {
    console.warn(`Alpha Vantage movers lookup failed: ${err.message}`);
    return 3;
  }
  const { tradeDate, movers } = list;
  const current = tradeDate >= due;
  if (!current) console.log(`The newest list is for ${tradeDate}, and ${due} is not out yet.`);
  if (!movers.length) {
    console.warn(`Nothing on the list for ${tradeDate} qualified.`);
    return current && !queryFailures ? 0 : 3;
  }
  if (!current && await stored(tradeDate)) return 3;
  return (await buildMarketMovers(tradeDate, movers)) && current ? 0 : 3;
}

// Returns whether the movers were stored. The written paragraph is optional.
async function buildMarketMovers(tradeDate, movers) {
  await attachMoverContext(movers);

  const rows = movers.map((m) => ({
    trade_date: tradeDate, category: m.category, symbol: m.symbol, rank: m.rank,
    price: m.price, change_amount: m.change_amount, change_pct: m.change_pct,
    volume: m.volume, company_name: m.company_name ?? null,
    headline: m.headline ?? null, fetched_at: new Date().toISOString(),
  }));
  try {
    await sbUpsertRows("market_movers", rows, "trade_date,category,symbol");
    const withNews = rows.filter((r) => r.headline).length;
    console.log(`${DRY_RUN ? "Would have written" : "Wrote"} ${rows.length} market mover(s) for ${tradeDate}, ${withNews} with a headline.`);
  } catch (err) {
    console.warn(`Market movers write failed: ${err.message}`);
    return false;
  }

  // Same reuse guard as the recap summary: a re-run must not spend a
  // second Gemini call, and must not blank a summary already generated.
  let summary = null;
  let existingGeneratedBy = null;
  try {
    const existing = await sbGet(`market_mover_summaries?select=summary,generated_by&trade_date=eq.${tradeDate}`);
    summary = existing.length ? existing[0].summary : null;
    existingGeneratedBy = existing.length ? existing[0].generated_by : null;
  } catch { /* best-effort - treat as absent and try to generate */ }

  // Who wrote it. Read back from the stored row on a reuse, so a re-run does
  // not restamp a summary the home model wrote as Gemini's.
  let generatedBy = "rollup";
  if (summary) {
    console.log("Mover summary already exists for today - reusing it, no model call.");
    generatedBy = existingGeneratedBy || "rollup+gemini";
  } else if (DRY_RUN) {
    console.log("[dry-run] skipping the mover summary so no daily quota is spent.");
  } else {
    const written = await findMoverSummary(tradeDate, movers);
    if (written) { summary = written.summary; generatedBy = `rollup+${written.writer}`; }
  }

  try {
    await sbUpsertRows("market_mover_summaries", [{
      trade_date: tradeDate, summary,
      generated_by: generatedBy,
      updated_at: new Date().toISOString(),
    }], "trade_date");
  } catch (err) {
    console.warn(`Mover summary write failed (non-fatal): ${err.message}`);
  }
  return true;
}

// Stage 1 of the daily recap: the day's biggest movers, each with a real
// linked headline, plus breadth and the index proxies' moves. Makes ZERO
// outbound calls - every input was already fetched and stored by the
// FAST_ONLY runs. That's the whole design: nothing here can be rate
// limited, so unlike market_news_findings (0 rows, ever, because its one
// Gemini call always lost the race for a 20/day quota) this always
// produces something real.
//
// Keys off the latest trade_date actually present in daily_prices rather
// than off the calendar, so market holidays need no special-casing and no
// holiday list - the same call marketStatus() already makes. A weekend run
// simply rebuilds Friday's recap, which is idempotent.
// How many trading days of context the recap gets beyond today. daily_prices
// is retained indefinitely and the recap was reading exactly two days of it,
// so "the market fell today" could never be placed against "and it has now
// fallen four days running" - which is the difference between a number and
// something a beginner can actually use. Costs no API call: these rows are
// already stored, and one extra Supabase read covers every symbol at once.
const RECAP_TREND_DAYS = 5;

// Direction over the recent run, per symbol, from rows already in hand.
// Returns null for a symbol without enough history rather than inventing a
// trend from two points - the same omit-rather-than-assert rule the rest of
// this file holds.
function trendForSymbols(rowsByDate, dates, symbols) {
  const out = {};
  for (const symbol of symbols) {
    const series = [];
    // dates arrives newest-first; walk oldest-first so the maths reads
    // forwards.
    for (const d of [...dates].reverse()) {
      const close = rowsByDate.get(d)?.get(symbol);
      if (Number.isFinite(close)) series.push({ date: d, close });
    }
    if (series.length < 3) continue;
    const first = series[0].close;
    const last = series[series.length - 1].close;
    if (!(first > 0)) continue;
    let up = 0, down = 0;
    for (let i = 1; i < series.length; i++) {
      const diff = series[i].close - series[i - 1].close;
      if (diff > 0) up++; else if (diff < 0) down++;
    }
    out[symbol] = {
      days: series.length,
      change_pct: r2(((last - first) / first) * 100),
      up_days: up,
      down_days: down,
    };
  }
  return out;
}

// The day's coverage for EVERY stock someone owns or tracks, stored on that
// stock's own daily_prices row: the first stored headline that names the
// company (pickRelevantHeadline, the recap's own check). The app builds each
// person's "biggest moves" from their own prices with this attached, so it
// reads exactly as the shared recap used to, without that recap ever naming a
// company only one person follows.
//
// Per row, and so per owner (94): an account's copy takes its headline from
// that account's own copies and its own name for the company, never from
// another account's, so the headline it reads would be the same if nobody
// else followed the stock. A shared row is only ever a public-list symbol.
//
// Upserted on the row's own key with its own close, so the merge changes only
// the headline. A stock with nothing relevant is left as it is rather than
// given a headline about something else.
async function storeSymbolHeadlines(tradeDate, headlines, etfTickers, follows) {
  const publicSet = new Set(publicSymbolList());
  const namesByOwner = new Map(follows.map((a) => [a.id, a.names]));
  const dayRows = await sbGetAll(`daily_prices?select=symbol,owner,close&trade_date=eq.${tradeDate}`, "symbol,owner");
  const rows = [];
  for (const row of dayRows) {
    const symbol = (row.symbol || "").trim().toUpperCase();
    const owner = row.owner || PUBLIC_OWNER;
    if (!symbol || etfTickers.has(symbol)) continue;
    if (owner === PUBLIC_OWNER && !publicSet.has(symbol)) continue;
    const names = owner === PUBLIC_OWNER
      ? DEFAULT_MOVER_COMPANY_NAMES
      : { ...DEFAULT_MOVER_COMPANY_NAMES, ...(namesByOwner.get(owner) || {}) };
    const found = headlines.get(headlineKey(owner, symbol));
    const top = pickRelevantHeadline(symbol, found && found.headlines, new Set(), names);
    if (!top) continue;
    rows.push({
      symbol: row.symbol,
      trade_date: tradeDate,
      owner,
      close: row.close,
      headline: { title: top.title, url: top.url, source: top.source || null, summary: top.summary || null },
    });
  }
  await sbUpsertRows("daily_prices", rows, "symbol,trade_date,owner");
  console.log(`${DRY_RUN ? "Would have stored" : "Stored"} the day's headline for ${rows.length} stock(s) on ${tradeDate}.`);
}

// Built from the SHARED rows only (owner = PUBLIC_OWNER): the public list,
// which the price job prices every run whoever follows what. `follows` is
// passed through to storeSymbolHeadlines() for each account's own copies.
async function buildDailyRecap(contextHeadlines = [], follows = []) {
  queryAttempts++;
  const shared = `owner=eq.${PUBLIC_OWNER}`;
  const dateRows = await sbGet(`daily_prices?select=trade_date&${shared}&order=trade_date.desc&limit=200`);
  const days = [...new Set(dateRows.map((r) => r.trade_date))];
  if (!days.length) {
    queryFailures++;
    console.warn("No daily_prices rows yet - nothing to recap. Run the FAST_ONLY agent first.");
    return;
  }
  const [tradeDate, priorDate] = days;

  const todayRows = await sbGet(`daily_prices?select=symbol,close,previous_close&trade_date=eq.${tradeDate}&${shared}`);
  const priorRows = priorDate
    ? await sbGet(`daily_prices?select=symbol,close&trade_date=eq.${priorDate}&${shared}`)
    : [];
  const priorClose = new Map(priorRows.map((r) => [(r.symbol || "").toUpperCase(), Number(r.close)]));

  // previous_close is null on rows backfilled from the findings stream by
  // 54_daily_prices.sql, so fall back to the prior trading day's own close.
  // Returns null rather than a fake 0% when neither is available.
  const moveFor = (row) => {
    const close = Number(row.close);
    const prev = row.previous_close != null
      ? Number(row.previous_close)
      : priorClose.get((row.symbol || "").toUpperCase());
    if (!Number.isFinite(close) || !Number.isFinite(prev) || prev <= 0) return null;
    return { close: r2(close), change: r2(close - prev), change_pct: r2(((close - prev) / prev) * 100) };
  };

  // The recent run, for the index proxies and the tracked names alike. One
  // extra read of rows that are already stored; nothing is fetched.
  const trendDates = days.slice(0, RECAP_TREND_DAYS);
  let trends = {};
  try {
    const trendRows = trendDates.length > 1
      ? await sbGet(`daily_prices?select=symbol,close,trade_date&trade_date=in.(${trendDates.join(",")})&${shared}`)
      : [];
    const byDate = new Map();
    for (const r of trendRows) {
      const d = r.trade_date;
      if (!byDate.has(d)) byDate.set(d, new Map());
      byDate.get(d).set((r.symbol || "").toUpperCase(), Number(r.close));
    }
    const allSymbols = [...new Set(trendRows.map((r) => (r.symbol || "").toUpperCase()))];
    trends = trendForSymbols(byDate, trendDates, allSymbols);
  } catch (err) {
    // Optional context on a card that is complete without it, so this must
    // never fail the recap or flip the run to degraded.
    console.warn(`Could not build the multi-day trend (non-fatal): ${err.message}`);
  }

  const allHeadlines = await latestHeadlines();
  const headlines = sharedHeadlines(allHeadlines);
  const etfTickers = new Set(Object.values(MARKET_INDEX_ETF_PROXIES));
  // The public list, never the union of everyone's (see publicMoversList()).
  const { symbols: moverSymbols, names: companyNames } = publicMoversList();
  const watchlist = new Set(moverSymbols);

  // Every owned or tracked stock's own headline for the day, on its own row.
  // Separate from the shared recap below and never fatal to it.
  try {
    await storeSymbolHeadlines(tradeDate, allHeadlines, etfTickers, follows);
  } catch (err) {
    console.warn(`Could not store each stock's headline for ${tradeDate} (non-fatal): ${err.message}`);
  }

  const scored = [];
  for (const row of todayRows) {
    const symbol = (row.symbol || "").trim().toUpperCase();
    if (!watchlist.has(symbol)) continue;
    const move = moveFor(row);
    if (!move) continue;
    scored.push({ symbol, ...move });
  }

  if (!scored.length) {
    queryFailures++;
    console.warn(`No usable price moves for ${tradeDate} - not writing an empty recap.`);
    return;
  }

  // One generic aggregator article routinely mentions several symbols, so
  // without this the same URL gets filed under two different movers - which
  // is both wrong and obviously wrong to a reader.
  const usedHeadlineUrls = new Set();
  const movers = [...scored]
    .sort((a, b) => Math.abs(b.change_pct) - Math.abs(a.change_pct))
    .slice(0, RECAP_MOVER_COUNT)
    .map((m) => {
      const found = headlines.get(m.symbol);
      const top = pickRelevantHeadline(m.symbol, found && found.headlines, usedHeadlineUrls, companyNames);
      if (top) usedHeadlineUrls.add(top.url);
      return {
        ...m,
        // A headline is a SOURCE, not a causal claim - the UI states it as
        // "the day's coverage," never as the reason the price moved.
        headline: top ? { title: top.title, url: top.url, source: top.source || null, summary: top.summary || null } : null,
      };
    });

  const up = scored.filter((m) => m.change_pct > 0).length;
  const down = scored.filter((m) => m.change_pct < 0).length;
  const breadth = { up, down, flat: scored.length - up - down, total: scored.length };

  const index_moves = todayRows
    .filter((r) => etfTickers.has((r.symbol || "").trim().toUpperCase()))
    .map((r) => ({ symbol: (r.symbol || "").trim().toUpperCase(), move: moveFor(r) }))
    .filter((r) => r.move)
    .map((r) => ({ symbol: r.symbol, change_pct: r.move.change_pct }));

  // Stage 2: one batched Gemini synthesis, layered on top of a recap that
  // is already complete without it. Read the existing row first for two
  // reasons - a re-run the same day must not spend a second call against a
  // 20/day quota, and the upsert below always sends `summary`, so without
  // carrying the existing value forward a re-run would blank one that had
  // already been generated.
  const existing = await sbGet(`daily_recaps?select=summary,generated_by,movers&trade_date=eq.${tradeDate}`);
  const storedSummary = existing.length ? existing[0].summary : null;
  // A stored summary describes a SPECIFIC set of movers and quotes their
  // percentages in prose. If a later run recomputes different numbers
  // (prices move until the close, and a re-run mid-session will see them),
  // carrying the old text forward would put "WMT fell 9.15%" next to a card
  // reading -9.71%. Reuse only while the numbers it describes are unchanged;
  // on the normal once-daily post-close schedule this never regenerates.
  const moverSignature = (list) =>
    (Array.isArray(list) ? list : []).map((m) => `${m.symbol}:${m.change_pct}`).join(",");
  const summaryStillMatches = !!storedSummary &&
    moverSignature(existing[0].movers) === moverSignature(movers);

  let summary = summaryStillMatches ? storedSummary : null;
  let generatedBy = summary ? (existing[0].generated_by || "rollup+gemini") : "rollup";
  // Why a summary is absent (61_recap_summary_skip_reason.sql). Diagnostic
  // only - it never reaches the card and never changes the run status.
  let skippedReason = summary ? null : "not_attempted";

  if (summary) {
    console.log(`Recap for ${tradeDate} already has a matching summary - reusing it, no Gemini call this run.`);
  } else if (storedSummary) {
    console.log("Movers changed since the stored summary was written - regenerating so the prose can't contradict the numbers.");
  }

  if (summary) {
    // nothing to do - reused above
  } else if (DRY_RUN) {
    // A dry run is for checking the zero-LLM half without side effects;
    // spending a scarce daily quota unit would be a real side effect. Do a
    // real run to exercise this path.
    console.log("[dry-run] skipping the written summary so no daily quota is spent.");
    skippedReason = "dry_run";
  } else {
    const displayNames = await loadDisplayCompanyNames(companyNames);
    const industries = await loadIndustries();
    // The wider coverage pool, so the synthesis can write about what the day
    // was ABOUT rather than only which five tickers moved most. Reuses the
    // headlines already fetched above - no extra call. Skips the ETF proxies
    // (Finnhub's company-news product doesn't cover a fund meaningfully) and
    // any URL already shown against a mover, so the same story can't appear
    // as both a source link and a "meanwhile" item.
    const pooledUrls = new Set(movers.filter((m) => m.headline).map((m) => m.headline.url));
    const newsPool = [];
    for (const [symbol, found] of headlines) {
      if (etfTickers.has(symbol) || !watchlist.has(symbol)) continue;
      const name = displayNames[symbol];
      let taken = 0;
      for (const h of found.headlines || []) {
        if (newsPool.length >= RECAP_NEWS_POOL_MAX) break;
        if (taken >= RECAP_NEWS_PER_SYMBOL_MAX) break;
        if (!h || !h.title || pooledUrls.has(h.url)) continue;
        pooledUrls.add(h.url);
        newsPool.push({ who: name ? `${name} (${symbol})` : symbol, title: h.title, source: h.source || null });
        taken++;
      }
      if (newsPool.length >= RECAP_NEWS_POOL_MAX) break;
    }
    const result = await findRecapSummary(tradeDate, movers, breadth, index_moves, displayNames, newsPool, contextHeadlines, { trends, industries });
    summary = result.summary || null;
    skippedReason = summary ? null : (result.reason || "error");
    // Only claim a model touched this row if one actually produced something
    // usable, and name the one that did - generated_by has to stay an honest
    // record of how the row was made, since the whole card is built on not
    // overstating itself.
    if (summary) generatedBy = `rollup+${result.writer}`;
  }

  await sbUpsertRows("daily_recaps", [{
    trade_date: tradeDate,
    movers,
    breadth,
    index_moves,
    summary,
    // Null rather than [] when nothing passed the gate: the client treats
    // "no macro coverage found" as absent, not as an empty list to render.
    context_headlines: contextHeadlines.length ? contextHeadlines : null,
    generated_by: generatedBy,
    summary_skipped_reason: skippedReason,
    updated_at: new Date().toISOString(),
  }], "trade_date");

  const withHeadlines = movers.filter((m) => m.headline).length;
  console.log(
    `${DRY_RUN ? "Would have written" : "Wrote"} recap for ${tradeDate}: ` +
    `${movers.length} mover(s), ${withHeadlines} with a headline, breadth ${up} up / ${down} down, ` +
    `summary ${summary ? "included" : `omitted (${skippedReason})`}.`
  );
}

async function sbDeleteExpired(table) {
  const now = new Date().toISOString();
  if (DRY_RUN) {
    console.log(`[dry-run] would delete rows from ${table} where expires_at < ${now}`);
    return null;
  }
  const res = await fetchWithTimeout(`${SUPABASE_URL}/rest/v1/${table}?expires_at=lt.${now}`, {
    method: "DELETE",
    headers: {
      apikey: SERVICE_ROLE_KEY,
      Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
      Prefer: "return=minimal,count=exact",
    },
  });
  if (!res.ok) throw new Error(`Supabase DELETE ${table} -> HTTP ${res.status}: ${await res.text()}`);
  // PostgREST reports the affected count in Content-Range ("*/12") when
  // asked for count=exact - purely for the log line, so a missing or
  // unparseable header is not an error.
  const total = (res.headers.get("content-range") || "").split("/")[1];
  return Number.isFinite(Number(total)) ? Number(total) : null;
}

// These three tables are insert-only by design (a real historical price
// series is what the Investments tab's day-change and trend math read), but
// nothing ever removed a row once its expires_at passed - so they grew
// without bound while every reader already filters on expires_at, meaning
// the extra rows were pure dead weight. At the FAST_ONLY cadence that's
// roughly 2,300 rows/day into market_index_findings alone, against a free
// tier that has a real ceiling.
//
// Best-effort and deliberately last: a purge failure must never crash the
// run or mask findings that were already written successfully. Runs on
// every run rather than on its own schedule - a DELETE bounded by
// expires_at is cheap, and only ever touches rows no client would fetch.
const PURGEABLE_TABLES = ["asset_price_findings", "market_index_findings", "market_news_findings"];
async function purgeExpiredFindings() {
  for (const table of PURGEABLE_TABLES) {
    try {
      const deleted = await sbDeleteExpired(table);
      if (deleted === null) continue;
      console.log(`Purged ${deleted} expired row(s) from ${table}.`);
    } catch (err) {
      console.warn(`Purge of ${table} failed (non-fatal): ${err.message}`);
    }
  }
}

// Best-effort - a failure to write run status must never crash the run or
// mask whatever real findings were already written. See queryAttempts/
// queryFailures above (tracked inside searchAndExtract()) for what this
// is based on; "no trusted-domain result" doesn't count as a failure
// here, only a real thrown API/network error does.
// Names the service that actually failed. "rate limits or timeouts" was a
// guess printed for every cause alike, including a Finnhub 500 and a Gemini
// quota exhaustion, which want completely different fixes.
function failureBreakdown() {
  const parts = [];
  if (outcomes.tavilyFail) parts.push(`${outcomes.tavilyFail} search`);
  if (outcomes.aiFail) parts.push(`${outcomes.aiFail} AI extraction`);
  if (outcomes.finnhubFail) parts.push(`${outcomes.finnhubFail} price lookup`);
  return parts.length ? parts.join(", ") : "cause not attributed";
}

// agent_run_status is readable by every signed-in account, so a crash is put
// there by KIND only, never as err.message. A refused write echoes the row it
// refused ("Failing row contains (AAPL, ..., <account id>)"), a read names its
// filters in the path, and a file error names a folder on this machine. The
// whole error still goes to this job's own log. The same function is in all
// four jobs that write that table; tests/security.test.mjs runs each copy.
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

// `problem` is something wrong that no failed call accounts for. Like `detail`
// it is readable by every account, so it holds counts only.
async function writeRunStatus(crashError, problem = null) {
  let status, detail;
  if (crashError) {
    status = "failed";
    detail = `Run crashed: ${crashKind(crashError)}. The full error is in the server log.`;
  } else if (queryAttempts === 0 || queryFailures === 0) {
    status = "ok";
    detail = null;
  } else if (queryFailures < queryAttempts) {
    status = "degraded";
    detail = `${queryFailures} of ${queryAttempts} calls failed this run (${failureBreakdown()}) - some data may be stale or incomplete.`;
  } else {
    status = "failed";
    detail = `All ${queryAttempts} calls failed this run (${failureBreakdown()}) - data may be significantly stale.`;
  }
  if (problem) {
    if (status === "ok") status = "degraded";
    detail = [detail, problem].filter(Boolean).join(" ");
    console.warn(problem);
  }
  // Always logged, even on an "ok" run: the silent outcomes are exactly the
  // ones that never show up in a status and are the reason a completely
  // unproductive run can report itself healthy.
  console.log(
    `Run outcomes: ${queryFailures}/${queryAttempts} failed ` +
    `(tavily ${outcomes.tavilyFail}, gemini ${outcomes.geminiFail}, finnhub ${outcomes.finnhubFail}); ` +
    `written by the home model instead ${outcomes.gemmaWrote}; ` +
    `no trusted-domain result ${outcomes.noTrustedResult}; ` +
    `no stored headline for the company ${outcomes.noStoredHeadlines}; ` +
    `extraction found nothing usable ${outcomes.emptyExtraction}; ` +
    // Printed on EVERY run, healthy ones included, for the same reason the
    // counters above are: an outcome nobody prints is an outcome nobody
    // knows happened, which is how this agent once reported "ok" while
    // storing nothing at all.
    `mutual funds skipped as unpriceable ${outcomes.unpriceable}.`
  );
  try {
    await sbUpsert("agent_run_status", {
      agent: RECAP_ONLY ? "daily-recap" : FAST_ONLY ? "price-agent-fast" : "price-agent",
      status,
      detail,
      queries_attempted: queryAttempts,
      queries_failed: queryFailures,
      ran_at: new Date().toISOString(),
    }, "agent");
  } catch (err) {
    console.warn(`Failed to write run status: ${err.message}`);
  }
}

// ---- Who follows what, per account (94) ------------------------------------

// The all-zero id marks a SHARED row: the public list, priced every run
// whoever follows what. Every other symbol is stored only as an account's
// own copy (owner = that account), so its existence says nothing about who
// else follows it. Must match the column default in 94.
const PUBLIC_OWNER = "00000000-0000-0000-0000-000000000000";

// The 20 starter companies and the four index funds, the only symbols stored
// as shared rows. Must match public_symbols() in 94, app/app.js and
// worker.js; tests/security.test.mjs compares them.
function publicSymbolList() {
  return [...DEFAULT_MOVERS_WATCHLIST, ...Object.values(MARKET_INDEX_ETF_PROXIES)];
}

// What the SHARED recap and news digest are built from: the 20 large
// companies every new account starts with, which are in this public
// repository. Anyone can sign up, and those two rows are readable by every
// account, so they must never be built from the union of everyone's tracked
// list: that named other people's companies (93). Each person's own movers
// are worked out in the app from their own prices, with the headline this
// job stores on each stock's own daily_prices row (storeSymbolHeadlines).
function publicMoversList() {
  return { symbols: [...DEFAULT_MOVERS_WATCHLIST], names: { ...DEFAULT_MOVER_COMPANY_NAMES } };
}

// The same shape the database checks (94), uppercased.
const SYMBOL_SHAPE = /^[A-Z0-9][A-Z0-9.\-]{0,14}$/;
function normSymbol(raw) {
  const s = String(raw || "").trim().toUpperCase();
  return SYMBOL_SHAPE.test(s) ? s : null;
}

// Each account's own companies outside the public list: what it owns (a
// holding's price symbol) and what it tracks, plus its own names for them,
// which decide whether a headline is about the company. Kept apart per
// account on purpose: nothing priced or stored for one may depend on what
// another follows.
async function loadFollows() {
  const [held, tracked] = await Promise.all([
    sbGetAll("assets?select=id,user_id,price_symbol&price_symbol=not.is.null", "id"),
    sbGetAll("watchlist_symbols?select=id,user_id,symbol,company_name", "id"),
  ]);
  const publicSet = new Set(publicSymbolList());
  const byAccount = new Map();
  const entry = (id) => {
    if (!byAccount.has(id)) byAccount.set(id, { id, owned: new Set(), tracked: new Set(), names: {} });
    return byAccount.get(id);
  };
  for (const row of held) {
    const s = normSymbol(row.price_symbol);
    if (s && row.user_id && !publicSet.has(s)) entry(row.user_id).owned.add(s);
  }
  for (const row of tracked) {
    const s = normSymbol(row.symbol);
    if (!s || !row.user_id) continue;
    if (row.company_name) entry(row.user_id).names[s] = String(row.company_name).toLowerCase();
    if (!publicSet.has(s)) entry(row.user_id).tracked.add(s);
  }
  return [...byAccount.values()].map((a) => ({ ...a, symbols: [...new Set([...a.owned, ...a.tracked])].sort() }));
}

// How many of `budget` calls each account gets this run, and which of its
// own symbols they go to. Every account gets the same share where it can
// (an account with fewer symbols takes only what it has); what cannot be
// split evenly goes one call each in a turn that moves every run, and an
// account with more symbols than its share is served a window of its own
// list that moves every run too. So each account's result depends on its
// own list, how many symbols each account has, and the clock, and never
// on WHICH symbols another account follows: overlap between two accounts
// saves a call but changes nothing either one sees.
//
// accounts: [{ id, symbols }]. Returns Map(id -> Set of symbols).
function planShares(accounts, budget, runIndex) {
  const served = new Map();
  const live = accounts.filter((a) => a.symbols.length).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  if (!live.length) return served;
  const cap = Math.max(0, Math.floor(budget));
  const used = (level) => live.reduce((n, a) => n + Math.min(a.symbols.length, level), 0);
  const longest = Math.max(...live.map((a) => a.symbols.length));
  let level = 0;
  while (level < longest && used(level + 1) <= cap) level++;
  const quota = new Map(live.map((a) => [a.id, Math.min(a.symbols.length, level)]));
  let spare = cap - used(level);
  const start = ((runIndex % live.length) + live.length) % live.length;
  for (let i = 0; i < live.length && spare > 0; i++) {
    const a = live[(start + i) % live.length];
    if (a.symbols.length > quota.get(a.id)) { quota.set(a.id, quota.get(a.id) + 1); spare--; }
  }
  for (const a of live) served.set(a.id, new Set(rotatingWindow(a.symbols, runIndex, quota.get(a.id))));
  return served;
}

function rotatingWindow(list, runIndex, count) {
  const sorted = [...list].sort();
  if (count >= sorted.length) return sorted;
  if (count <= 0) return [];
  const offset = (((runIndex * count) % sorted.length) + sorted.length) % sorted.length;
  return Array.from({ length: count }, (_, i) => sorted[(offset + i) % sorted.length]);
}

// Changes every 15 minutes, the fast run's cadence, so a window moves on
// each run.
const runIndexNow = () => Math.floor(Date.now() / (15 * 60 * 1000));

// One Finnhub call per symbol per run however many accounts it was planned
// for. The result is copied to each of them; the call is shared, the stored
// row never is.
const quoteMemo = new Map();
async function quoteOnce(symbol) {
  if (!quoteMemo.has(symbol)) quoteMemo.set(symbol, await fetchFinnhubFinding(symbol, false));
  return quoteMemo.get(symbol);
}
const newsMemo = new Map();
async function newsOnce(symbol) {
  if (!newsMemo.has(symbol)) {
    let headlines = null;
    try {
      headlines = validateFinnhubNews(await fetchFinnhubCompanyNews(symbol));
    } catch (err) {
      console.warn(`[${symbol}] Finnhub company-news failed: ${err.message}`);
    }
    newsMemo.set(symbol, headlines);
  }
  return newsMemo.get(symbol);
}
const fundamentalsMemo = new Map();
async function fundamentalsOnce(symbol) {
  if (!fundamentalsMemo.has(symbol)) fundamentalsMemo.set(symbol, await fetchFundamentals(symbol));
  return fundamentalsMemo.get(symbol);
}

// A stored finding and candle for one owner, from one quote.
function storedFor(result, owner, headlines, explanation) {
  return {
    finding: { ...result.finding, owner, headlines: headlines || null, explanation: explanation || null },
    candle: result.dailyCandle ? { ...result.dailyCandle, owner } : null,
  };
}

// Each account's own fundamentals copies, missing or a day old, within its
// share of what the run's budget has left (two calls a company).
async function refreshOwnFundamentals(follows) {
  let existing = [];
  try {
    existing = await sbGetAll(`symbol_fundamentals?select=symbol,owner,fetched_at&owner=neq.${PUBLIC_OWNER}`, "symbol,owner");
  } catch (err) {
    console.warn(`Could not read account fundamentals (${err.message}) - skipping them this run.`);
    return;
  }
  const freshUntil = Date.now() - FUNDAMENTALS_MAX_AGE_MS;
  const fresh = new Set(existing
    .filter((r) => r.fetched_at && Date.parse(r.fetched_at) > freshUntil)
    .map((r) => `${r.owner}|${r.symbol}`));
  const accounts = follows.map((a) => ({
    id: a.id,
    symbols: a.symbols.filter((s) => !MUTUAL_FUND_SYMBOL.test(s) && !fresh.has(`${a.id}|${s}`)),
  }));
  const budget = Math.floor((MAX_FINNHUB_CALLS_PER_RUN - finnhubCallCount) / 2);
  const plan = planShares(accounts, budget, runIndexNow());
  const rows = [];
  const names = [];
  for (const [owner, symbols] of plan) {
    for (const symbol of symbols) {
      if (fundamentalsUnavailable) break;
      const row = await fundamentalsOnce(symbol);
      if (!row) continue;
      rows.push({ ...row, owner });
      names.push({ symbol, company_name: row.company_name, user_id: owner });
    }
  }
  if (!rows.length) return;
  try {
    await sbUpsertRows("symbol_fundamentals", rows, "symbol,owner");
    console.log(`${DRY_RUN ? "Would have written" : "Wrote"} ${rows.length} account fundamentals copy(ies).`);
    await backfillWatchlistCompanyNames(names);
  } catch (err) {
    console.warn(`Account fundamentals write failed (non-fatal): ${err.message}`);
  }
}

// The publisher name shown under a headline. Bare hostname on purpose - it
// is what the URL actually says, with no mapping table to drift.
function hostOf(urlStr) {
  try {
    return new URL(urlStr).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

// A link shown to every user, so only a web address may be stored. A
// "javascript:" address can carry an allowed host ("javascript://cnbc.com/...")
// and would run in the browser of whoever tapped it. The app refuses one
// at display too (safeHref); this keeps it out of the database at all.
function isWebUrl(urlStr) {
  try {
    const u = new URL(String(urlStr));
    return u.protocol === "https:" || u.protocol === "http:";
  } catch {
    return false;
  }
}

function hostAllowed(urlStr, domains) {
  if (!isWebUrl(urlStr)) return false;
  try {
    const host = new URL(urlStr).hostname.replace(/^www\./, "");
    return domains.some((d) => host === d || host.endsWith(`.${d}`));
  } catch {
    return false;
  }
}

// ---- Tavily: real live web search -----------------------------------------
// `extra` exists for the market-wrap search alone: it is the one query here
// looking for NEWS rather than for a page that happens to mention a thing.
// deal-agent's pricing searches must stay on the default general topic, so
// this is opt-in per call site rather than a change to the default - the same
// reason MARKET_WRAP_DOMAINS is its own list instead of a widened
// TRUSTED_NEWS_DOMAINS.
async function tavilySearch(query, maxResults = RESULTS_PER_QUERY, extra = {}) {
  if (tavilyCallCount >= MAX_TAVILY_CALLS_PER_RUN) {
    throw new Error(`Tavily call budget (${MAX_TAVILY_CALLS_PER_RUN}/run) exceeded - skipping`);
  }
  tavilyCallCount++;
  const res = await fetchWithRetry(TAVILY_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${TAVILY_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, max_results: maxResults, search_depth: "basic", ...extra }),
  }, SEARCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Tavily HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  return (data.results || [])
    .map((r) => ({
      url: typeof r.url === "string" ? r.url : "",
      title: typeof r.title === "string" ? r.title : "",
      content: typeof r.content === "string" ? r.content : "",
    }))
    .filter((r) => r.url);
}

// ---- Gemini: extraction only, no search tool -------------------------------
async function extractWithGemini(prompt) {
  const res = await fetchWithRetry(geminiUrl(GEMINI_MODEL), {
    method: "POST",
    headers: { "x-goog-api-key": GEMINI_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
  }, GEMINI_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const candidate = (data.candidates || [])[0];
  const textPart = (candidate?.content?.parts || []).find((p) => typeof p.text === "string");
  if (!textPart) throw new Error("Gemini response had no text content");
  return textPart.text;
}

// The home model. format:"json" is real constrained decoding on Ollama, which
// is why this path needs none of parseJsonLoose's recovery (it is still run
// through it, since one parser for both writers is one fewer thing to drift).
// think:false and temperature 0 mirror app/gemma.js and monthly-report.js,
// both measured: gemma4:e4b is a reasoning model that can spend the entire
// timeout thinking, and a recap of real figures has one correct set of them.
async function extractWithGemma(prompt) {
  const res = await fetchWithTimeout(GEMMA_ENDPOINT, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model: GEMMA_MODEL,
      prompt,
      stream: false,
      think: false,
      format: "json",
      keep_alive: "10m",
      options: { temperature: 0, num_predict: GEMMA_MAX_TOKENS },
    }),
  }, GEMMA_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Gemma HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const data = await res.json();
  const text = typeof data.response === "string" ? data.response.trim() : "";
  if (!text) throw new Error("Gemma returned nothing");
  // Hitting the token ceiling means the JSON was cut off part-way. Said
  // plainly rather than left to surface as a confusing parse failure.
  if (data.done_reason === "length") throw new Error("Gemma ran out of room before finishing");
  return text;
}

// Tried in this order. A writer with no configuration is skipped, so a
// machine with only a Gemini key behaves exactly as it always has.
const WRITERS = [
  { name: "gemini", configured: () => !!GEMINI_API_KEY, run: extractWithGemini },
  { name: "gemma", configured: () => !!GEMMA_ENDPOINT, run: extractWithGemma },
];

// One word for why a call failed, so a quota day is tellable apart from an
// overloaded service or a dead connection. They want three different fixes.
function classifyWriterError(err) {
  const m = (err && err.message) || "";
  return /\b429\b|quota|RESOURCE_EXHAUSTED/i.test(m) ? "quota"
    : /abort|timeout/i.test(m) ? "timeout"
    : /HTTP \d/.test(m) ? "http_error"
    : "error";
}

// Asks each writer in turn until one produces something `accept` will take.
//
// `accept(text)` is the caller's own validation and returns one of:
//   { value }               usable, stop here
//   { reason }              not usable, ask the next writer
//   { reason, final: true } not usable AND asking again cannot help, stop
// `final` is for an honest "there is nothing to say": a model reporting that
// the headlines contain no reason for a move has answered correctly, and
// asking a second model for a second opinion is how an invented reason gets
// in. A rejection for length or for advice wording is different, another
// writer may well phrase it acceptably.
//
// Returns { value, writer } or { reason, attempted }. The reason names every
// writer and what each one did ("gemini:http_error,gemma:too_long"), because
// "it failed" was exactly as much as a null used to say.
async function writeWithFallback(prompt, accept, what) {
  const reasons = [];
  let produced = false;
  for (const writer of WRITERS) {
    if (!writer.configured()) continue;
    let text;
    try {
      text = await writer.run(prompt);
    } catch (err) {
      const why = classifyWriterError(err);
      reasons.push(`${writer.name}:${why}`);
      if (writer.name === "gemini") outcomes.geminiFail++;
      console.warn(`  ${what}: ${writer.name} failed (${why}) - ${String(err.message || err).split("\n")[0].slice(0, 160)}`);
      continue;
    }
    // The caller's own checks run here, and a throw from them must not escape:
    // every caller is best-effort by contract, and an exception at this point
    // would skip the row the recap or digest was about to write. It counts as
    // this writer's answer being unusable, and the next writer is asked.
    let result;
    try {
      result = accept(text) || { reason: "unusable" };
    } catch (err) {
      console.warn(`  ${what}: checking ${writer.name}'s answer failed - ${String(err.message || err).split("\n")[0].slice(0, 160)}`);
      result = { reason: "check_error", unreadable: true };
    }
    // `produced` means a writer gave an answer that could be READ. A reply
    // nobody could parse is a failed call that happened to return text, and
    // counting it as "answered, found nothing" made a run where every reply
    // was broken look like a quiet news day.
    if (!result.unreadable) produced = true;
    if (result.value != null) {
      if (writer.name === "gemma") outcomes.gemmaWrote++;
      if (reasons.length) console.log(`  ${what}: written by ${writer.name} after ${reasons.join(", ")}.`);
      return { value: result.value, writer: writer.name };
    }
    reasons.push(`${writer.name}:${result.reason || "unusable"}`);
    if (result.final) break;
  }
  return { reason: reasons.join(",") || "no_writer", produced };
}

// ---- Do the figures in a model's sentence come from what it was given? ----
// The home model is known to get numbers wrong in a confident, specific way:
// handed 150 transactions it reported a category total of $807.11 when the
// real one was $3,362.37, and it has been caught dividing an amount by three.
// Letting it write market prose is only acceptable with the same guard the
// app's own Q&A puts on it (verifyAnswerFigures, app/wiki.js): every figure
// in the answer has to trace back to one it was handed.
//
// Applied to BOTH writers. A wrong figure is wrong whoever wrote it, and one
// rule is one thing to reason about.
//
// What this is and is not. It checks that a figure EXISTS in the data, not
// that it is attached to the right company, so it catches an invented or
// miscalculated number and cannot catch two real ones swapped. That is the
// honest size of it. Scoped to percentages and dollar amounts on purpose:
// years, counts and "the S&P 500" are everywhere in ordinary prose, and
// policing them would reject correct summaries without stopping a wrong one.
function knownFigures(prompt) {
  // Only the DATA half. The rules half quotes example figures of its own
  // ("write 'about 9%', not '9.15%'"), and a number the model was shown as an
  // illustration is not a number about today.
  const rulesAt = prompt.search(/^Rules\b[^\n]*:\s*$/m);
  const data = (rulesAt === -1 ? prompt : prompt.slice(0, rulesAt))
    // A date is not a figure. Left in, "2026-11-11" would vouch for 11%.
    .replace(/\b\d{4}-\d{2}-\d{2}\b/g, " ");
  const percents = [];
  const all = [];
  for (const m of data.matchAll(/(\d[\d,]*(?:\.\d+)?)(\s?(?:%|percent\b|per cent\b|pct\b))?/gi)) {
    const n = Number(m[1].replace(/,/g, ""));
    if (!Number.isFinite(n)) continue;
    all.push(n);
    if (m[2]) percents.push(n);
  }
  return { percents, all };
}

// Returns the first figure in `text` that cannot be traced, or null.
//
// The tolerance is "within one unit of the last digit shown", because the
// prompts actively ask for rounding: "about 6%" for 5.92, "nearly 3%" for
// 2.57 and "over 4%" for 4.31 are all the model doing as told, and all were
// written by a real model on a real day. "1.4%" has to be within 0.1 of a
// real figure; "6%" within 1. Signs are ignored, since prose says "fell 9%"
// where the data says "-9.15%".
function untracedFigure(text, prompt) {
  const known = knownFigures(prompt);
  const traced = (raw, pool) => {
    const x = Number(raw.replace(/,/g, ""));
    const decimals = (raw.split(".")[1] || "").length;
    const unit = 10 ** -decimals;
    return pool.some((n) => Math.abs(n - x) < unit - 1e-9 || Math.abs(n - x) < 1e-9);
  };
  // A percentage has to match something that was a percentage in the data.
  // Matching any number would let "3 up, 2 down" vouch for an invented 3%.
  for (const m of text.matchAll(/(\d[\d,]*(?:\.\d+)?)\s?(?:%|percent\b|per cent\b)/gi)) {
    if (!traced(m[1], known.percents)) return m[0];
  }
  // A dollar amount may match any number: a closing price is printed bare
  // ("closed 236.35") and a model writing "$236.35" has invented nothing.
  for (const m of text.matchAll(/\$\s?(\d[\d,]*(?:\.\d+)?)/g)) {
    if (!traced(m[1], known.all)) return m[0];
  }
  return null;
}

function buildSourcesBlock(results) {
  return results.map((r, i) => `[Source ${i + 1}: ${r.url}]\n${r.content}`).join("\n\n");
}

// Search via Tavily, filter to an allowed domain list, then ask Gemini to
// extract structured JSON purely from the real fetched content of those
// trusted results - never from Gemini's own general knowledge (the prompt
// says so explicitly). Returns citations already filtered to the allowed
// list, so callers don't need a second trust check.
// queryAttempts/queryFailures track every real call through this function
// for the run's agent_run_status row (see main()) - only a thrown error
// (a real API/network failure) counts as a failure. "No trusted-domain
// result" is a normal, working-as-intended outcome (the domain allowlist
// doing its job), not a limit/API problem, so it's deliberately NOT
// counted here - counting it would make the freshness indicator warn
// users every time a search legitimately finds nothing trustworthy,
// which isn't what "results may be stale" should mean.
let queryAttempts = 0;
let queryFailures = 0;
// Failures broken down by which SERVICE actually failed, plus the two
// silent non-failure outcomes. queries_failed alone said "7 of 40 live
// searches failed (rate limits or timeouts)" for what could equally be a
// Finnhub 500, a Gemini quota exhaustion or a Tavily timeout - three
// problems with three different fixes - and said nothing at all about the
// far more common case of a search returning nothing usable, which is why
// this script wrote 0 explanations across 192 findings without ever
// reporting a problem.
const outcomes = {
  tavilyFail: 0,
  geminiFail: 0,        // Gemini alone - still worth seeing when the home model covers for it
  aiFail: 0,            // NO writer could be reached, which is the real failure
  finnhubFail: 0,
  noTrustedResult: 0,   // search worked, nothing on an allowlisted domain
  emptyExtraction: 0,   // a model answered, but found no usable value
  gemmaWrote: 0,        // times the home model wrote what Gemini could not
  noStoredHeadlines: 0, // no stored headline names the company, so no explanation
  unpriceable: 0,       // mutual fund symbol, skipped before spending a call
};



// Gemini has no confirmed equivalent to Ollama's format:"json" constrained
// decoding - ask clearly for pure JSON in the prompt, but parse
// defensively: strip a possible code fence, and treat a parse failure as
// "no finding" rather than crashing the run, same failure-tolerance every
// extraction call here already has.
function parseJsonLoose(text) {
  const stripped = text.trim().replace(/^```json\s*/i, "").replace(/^```\s*/, "").replace(/```\s*$/, "");
  try {
    return JSON.parse(stripped);
  } catch {
    // Occasionally adds stray prose around the JSON despite being asked
    // for pure JSON - recover by pulling out the first balanced {...}
    // substring instead of discarding the finding.
    const start = stripped.indexOf("{");
    if (start === -1) return null;
    let depth = 0;
    for (let i = start; i < stripped.length; i++) {
      if (stripped[i] === "{") depth++;
      else if (stripped[i] === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(stripped.slice(start, i + 1));
          } catch {
            return null;
          }
        }
      }
    }
    return null;
  }
}

function validateFinding(raw) {
  if (!raw || typeof raw !== "object") return null;
  const price = Number(raw.price);
  if (!Number.isFinite(price) || price <= 0) return null;
  const currency = typeof raw.currency === "string" && raw.currency.trim() ? raw.currency.trim().toUpperCase() : "USD";
  const confidence = Number.isFinite(Number(raw.confidence))
    ? Math.max(0, Math.min(1, Number(raw.confidence)))
    : 0.5;
  return { price: Math.round(price * 10000) / 10000, currency, confidence };
}

// ---- "Why did this move" explanation (Investments tab, best-effort) -------
// A real Gemini call, not a raw search-result snippet - tried the
// Gemini-free route first (2026-08-15) after discovering Gemini's free
// tier caps at just 20 requests/DAY (confirmed via the account's own AI
// Studio rate-limit dashboard, same across every viable free-tier text
// model - switching models doesn't raise it) and this step alone wanted a
// Gemini call per symbol. A raw Tavily snippet without Gemini's judgment
// turned out unreliable in practice, though - live testing found most
// results for a generic "{symbol} stock price today" search are a
// finance site's own quote-page dashboard chrome ("arrow_upward",
// "show_chartLine area_chartArea candlestick_chartCandle") or a data
// comparison table, not narrative, regardless of domain filtering - no
// amount of pattern-matching reliably told those apart from real article
// content the way Gemini's own prompt already did ("only if the results
// give an actual reason... set explanation to null rather than
// guessing"). Kept the Gemini call, but stopped calling it for every
// symbol - see MAX_GEMINI_EXPLANATIONS_PER_RUN below for how call volume
// actually gets kept under budget instead.
// Built from the REAL company-news headlines already stored against this
// symbol, not from a web search. See findExplanation() below for why.
function buildExplanationPrompt(symbol, headlines, companyName) {
  const who = companyName ? `${companyName} (${symbol})` : symbol;
  return [
    "You explain why a company's share price moved, based ONLY on the real",
    "news headlines listed below. They were published about this company on",
    "or around the day in question.",
    'Respond with ONLY a JSON object, no prose, no code fences. Use this',
    'exact shape: { "explanation": string|null, "confidence": number }',
    "",
    `The company is ${who}.`,
    "Headlines published about it:",
    ...headlines.map((h) => `- "${h.title}"${h.source ? ` (${h.source})` : ""}`),
    "",
    "explanation is a short, neutral, 1-2 sentence summary of what was being",
    "reported, only if these headlines give an actual substantive reason",
    "(earnings, a deal, a product, a regulatory decision, guidance).",
    "Say what was REPORTED. Never assert the reporting caused the price move,",
    "and never predict what the price will do next.",
    "Do not use any knowledge of this company beyond the headlines above.",
    "confidence is 0..1, how sure you are the reason is real and specific to",
    "this exact company. If the headlines are generic market roundups, a",
    "listicle, or say nothing substantive, set explanation to null rather",
    "than padding it out.",
  ].join("\n");
}

function validateExplanation(raw) {
  if (!raw || typeof raw !== "object") return null;
  const explanation = typeof raw.explanation === "string" && raw.explanation.trim() ? raw.explanation.trim() : null;
  if (!explanation) return null;
  const confidence = Number.isFinite(Number(raw.confidence))
    ? Math.max(0, Math.min(1, Number(raw.confidence)))
    : 0.5;
  return { explanation: plainDashes(explanation), confidence };
}

// One attempt per symbol per call (see callers for which symbols actually
// get one - not every symbol anymore). Every failure mode here is caught
// and logged, never thrown - this must never take down a run that
// otherwise found a valid price.
// Why a price moved, written from the real Finnhub /company-news headlines
// this script already stores against the symbol - NOT from a web search.
//
// It used to run a Tavily search for "{symbol} stock price today news"
// restricted to TRUSTED_NEWS_DOMAINS, which is mostly quote-page hosts
// (Yahoo Finance, MarketWatch, Nasdaq, Morningstar). Those pages are price
// dashboards, not narrative, so Gemini was handed chrome and honestly
// answered "no reason here" essentially every time: **0 of 192 findings in
// production ever carried an explanation.** The identical failure is already
// recorded in this file for the reverted stock-PRICE search experiment,
// against the same domain list.
//
// The headlines are strictly better input and cost nothing extra: they are
// already fetched, already stored, and inherently about the company rather
// than merely mentioning it. This also removes one Tavily search per
// explained symbol (5-7 per weekly run) and leaves the Gemini call as the
// only spend, which matters because that 20/day quota is shared with the
// daily recap summary.
//
// Headlines are passed IN rather than read here, so one latestHeadlines()
// round trip serves every symbol in a run instead of one query each.
async function findExplanation(symbol, headlines, companyName) {
  // Only headlines that actually name this company. /company-news guarantees
  // a story MENTIONS the ticker, never that it is about it - the same reason
  // pickRelevantHeadline() exists for the recap, and skipping that gate here
  // is how generic "which stocks are moving today" listicles used to become
  // the basis of an explanation.
  const relevant = (headlines || []).filter(
    (h) => h && h.title && headlineNamesCompany(h.title, symbol, companyName)
  );
  if (!relevant.length) {
    outcomes.noStoredHeadlines++;
    console.warn(`[${symbol}] no stored headline names this company - no explanation this run`);
    return null;
  }

  queryAttempts++;
  const prompt = buildExplanationPrompt(symbol, relevant.slice(0, MAX_EXPLANATION_HEADLINES), companyName);
  const result = await writeWithFallback(prompt, (text) => {
    const parsed = parseJsonLoose(text);
    // An answer that cannot be read, or that never filled in the field, has
    // not said anything yet, so the next writer is asked. That is different
    // from the model reading the headlines and reporting there is no reason.
    if (!parsed || typeof parsed !== "object" || !("explanation" in parsed)) return { reason: "invalid_json", unreadable: true };
    const extracted = validateExplanation(parsed);
    // final: a model saying the headlines hold no reason has ANSWERED. Asking
    // a second one is how a reason nobody reported gets written down.
    if (!extracted) return { reason: "empty", final: true };
    if (untracedFigure(extracted.explanation, prompt)) return { reason: "untraced_figure" };
    return { value: extracted.explanation };
  }, `[${symbol}] explanation`);
  await sleep(REQUEST_DELAY_MS);

  if (result.value != null) return result.value;
  // A failure is every writer being unreachable. A model that answered and
  // found nothing is the feature working, and is counted as that instead.
  if (result.produced) outcomes.emptyExtraction++;
  else { queryFailures++; outcomes.aiFail++; }
  return null;
}


const NEWS_SENTIMENTS = new Set(["bullish", "neutral", "bearish"]);
const MAX_NEWS_HEADLINES = 5;


// The market news digest is built from the per-symbol company-news
// headlines this agent ALREADY stores every hour, not from Finnhub's
// general news feed.
//
// Two attempts at filtering that general feed both failed against real
// data, and the failures are worth recording so nobody tries a third:
//   1. Filtering by OUTLET (Reuters/CNBC/Bloomberg/...) returned Gaza
//      funding, an Iran/Siemens security warning and a cocktail-bar
//      feature. Those outlets publish everything; the masthead says
//      nothing about the topic.
//   2. Filtering on Finnhub's own `related` ticker tagging returned
//      literally ZERO articles - that field is simply not populated on
//      the general feed - and the adaptive fallback then produced Harry
//      and Meghan and the sale of the LA Lakers.
// A keyword heuristic on headline text is the obvious third idea and is
// deliberately NOT being tried: it was already attempted for stock-price
// pages earlier in this project and reverted as unreliable.
//
// /company-news?symbol=X is inherently about a tracked company, which is
// the property the general feed could never establish. So the digest is
// now "recent news across the stocks you track" and is labeled as exactly
// that in the UI - a narrower, honest claim rather than a broad one the
// data cannot support. Costs zero additional API calls: every headline
// here was already fetched and stored.
const MARKET_NEWS_SOURCES = new Set([
  "reuters", "cnbc", "bloomberg", "marketwatch", "seekingalpha", "benzinga",
  "yahoo", "barrons", "the wall street journal", "financial times",
]);

async function fetchTrackedStockNews() {
  // The public list only, for the same reason as the recap: every account
  // can read this digest (see publicMoversList()).
  const { symbols: publicSymbols, names: companyNames } = publicMoversList();
  const allowed = new Set(publicSymbols);
  const bySymbol = new Map([...sharedHeadlines(await latestHeadlines()).entries()].filter(([symbol]) => allowed.has(symbol)));
  const seen = new Set();
  const items = [];
  // Newest symbol-batch first, so the digest leads with the freshest news.
  const entries = [...bySymbol.entries()].sort((a, b) =>
    String(b[1].found_at || "").localeCompare(String(a[1].found_at || ""))
  );
  for (const [symbol, row] of entries) {
    // The SAME relevance gate the recap uses, and for the same reason.
    // Taking headlines[0] here produced three generic aggregator listicles
    // out of five ("Which dow jones stocks are moving on Thursday?") -
    // /company-news guarantees a story MENTIONS the ticker, never that it
    // is about that company. A symbol with nothing genuinely about it is
    // skipped so the next one can fill the slot, rather than padding the
    // digest with filler.
    const picked = pickRelevantHeadline(symbol, row.headlines, seen, companyNames);
    if (!picked) continue;
    seen.add(picked.url);
    items.push({
      title: String(picked.title).trim(),
      url: String(picked.url).trim(),
      source: picked.source ? String(picked.source).trim() : null,
      symbol,
    });
    if (items.length >= MAX_NEWS_HEADLINES) break;
  }
  return items;
}

// Stage 1 (headlines) is free and LLM-free; stage 2 (sentiment) is one
// optional Gemini call layered on top. This is the same fix that took the
// daily recap from never-rendering to working every day, applied to the
// card that is STILL at zero rows for the identical reason: its single
// Gemini call kept losing the race for a 20-request daily quota shared
// with deal-agent, and validateNewsDigest() then threw away a digest full
// of real headlines because one optional field was missing.
async function findNewsDigest() {
  let headlines = [];
  try {
    headlines = await fetchTrackedStockNews();
  } catch (err) {
    console.warn(`Tracked-stock news lookup failed: ${err.message}`);
    return null;
  }
  if (!headlines.length) {
    console.warn("No stored company-news headlines yet - the hourly news fetch has not run.");
    return null;
  }

  let sentiment = null;
  let sentiment_reason = null;
  let sentimentWriter = null;
  if (!DRY_RUN) {
    const prompt = buildNewsSentimentPrompt(headlines);
    const result = await writeWithFallback(prompt, (text) => {
      const parsed = parseJsonLoose(text);
      if (!parsed || !NEWS_SENTIMENTS.has(parsed.sentiment)) return { reason: "invalid_json" };
      // sentiment_reason is model free text shown to the user, exactly like
      // the recap summary, so it gets the exact same advice/forecast gate,
      // and now the same figure check. Reusing validateRecapSummary keeps one
      // definition of that boundary rather than a second copy that could
      // drift. It returns {summary} OR {reason} and is always truthy, so the
      // FIELD is read: taking the object once wrote "[object Object]" into
      // this column.
      const checked = typeof parsed.sentiment_reason === "string"
        ? validateRecapSummary({ summary: parsed.sentiment_reason })
        : { reason: "missing" };
      if (!checked.summary) return { reason: checked.reason };
      if (untracedFigure(checked.summary, prompt)) return { reason: "untraced_figure" };
      return { value: { sentiment: parsed.sentiment, sentiment_reason: checked.summary } };
    }, "News sentiment");
    if (result.value) {
      sentiment = result.value.sentiment;
      sentiment_reason = result.value.sentiment_reason;
      sentimentWriter = result.writer;
    } else {
      console.warn(`No usable news sentiment this run (${result.reason}) - keeping the headlines without it.`);
    }
  }

  console.log(`News digest: ${headlines.length} headline(s), sentiment ${sentiment ? "included" : "omitted"}.`);
  return {
    headlines,
    sentiment,
    sentiment_reason,
    source_query: "finnhub:company-news (tracked stocks)",
    extracted_by: sentiment ? `finnhub+${sentimentWriter}` : "finnhub",
  };
}

// Reads ONLY the headlines just fetched - never the model's own knowledge
// of the market, the same restraint every other extraction prompt here
// carries.
function buildNewsSentimentPrompt(headlines) {
  return [
    "You read recent news headlines about a handful of specific companies",
    "someone tracks, and characterise the tone of THAT coverage. Use ONLY",
    "the headlines listed below - do not use your own knowledge of what",
    "these companies or the wider market did.",
    "",
    "Your reader is a COMPLETE BEGINNER who has never invested and does not",
    "follow financial news. Write for them and nobody else.",
    'Respond with ONLY a JSON object, no prose, no code fences:',
    '{ "sentiment": "bullish"|"neutral"|"bearish", "sentiment_reason": string }',
    "",
    "Headlines:",
    ...headlines.map((h) => `- ${h.title} (${h.source || "unknown source"})`),
    "",
    "sentiment_reason must be one sentence grounded in these headlines.",
    "Never use an em dash or en dash. Use a comma instead.",
    "Rules:",
    "- These are a few companies' stories, NOT the market. Never say",
    "  anything about 'the market' or overall market sentiment - you are",
    "  describing the tone of this specific coverage only.",
    "- Describe what the coverage says. Never claim a headline CAUSED a",
    "  price move, and never say a stock rose or fell - you were not given",
    "  any prices.",
    "- Never recommend buying or selling and never predict what any price",
    "  will do next, even if a headline itself is phrased that way. Never",
    "  call anything cheap, expensive, undervalued or a good opportunity.",
    "- One short sentence in everyday words. No jargon a beginner would not",
    "  know - no 'equities', 'valuation', 'bullish momentum', 'the street'.",
    "  If you must use a term like that, explain it in the same breath.",
  ].join("\n");
}

// ---- Finnhub: direct stock-ticker quotes, no search/LLM needed --------
async function fetchFinnhubQuote(symbol) {
  if (finnhubCallCount >= MAX_FINNHUB_CALLS_PER_RUN) {
    throw new Error(`Finnhub call budget (${MAX_FINNHUB_CALLS_PER_RUN}/run) exceeded - skipping`);
  }
  finnhubCallCount++;
  await finnhubPace();
  const url = `${FINNHUB_URL}?symbol=${encodeURIComponent(symbol)}&token=${FINNHUB_API_KEY}`;
  const res = await fetchWithRetry(url, {}, SEARCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Finnhub HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json(); // { c, d, dp, h, l, o, pc, t }
}

// Finnhub returns c: 0 (not an error status) for an invalid/unknown
// symbol - a real, documented behavior, not a hypothetical edge case.
const r4 = (n) => {
  const num = Number(n);
  return Number.isFinite(num) && num > 0 ? Math.round(num * 10000) / 10000 : null;
};

// The TRADING day for a quote, in America/New_York, derived from Finnhub's
// own `t` (last-trade epoch seconds) rather than the server's clock. This
// is what keeps a weekend or after-hours run from inventing a candle: a
// Saturday run gets Friday's still-current quote back, and keying that to
// "today" would create a Saturday row for a day that never traded. Returns
// null rather than guessing when `t` is missing, so the caller can skip the
// rollup for that symbol instead of writing a row against a wrong date.
// en-CA formats as YYYY-MM-DD, which is already the shape Postgres wants.
function tradeDateFromQuote(raw) {
  const epochSeconds = Number(raw && raw.t);
  if (!Number.isFinite(epochSeconds) || epochSeconds <= 0) return null;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date(epochSeconds * 1000));
}

function validateFinnhubQuote(raw) {
  const price = r4(raw && raw.c);
  if (price === null) return null;
  // o/h/l/pc ride along on the same response at no extra cost and are what
  // daily_prices (54_daily_prices.sql) is built from - this used to keep
  // only `c` and throw a complete daily candle away on every call. Each is
  // independently nullable: a thinly traded symbol can legitimately return
  // 0 for some of them, which r4() maps to null rather than a fake zero.
  return {
    price,
    open: r4(raw.o),
    high: r4(raw.h),
    low: r4(raw.l),
    previousClose: r4(raw.pc),
    tradeDate: tradeDateFromQuote(raw),
  };
}

// ---- Finnhub: real per-symbol news headlines, no LLM step needed ------
// This is Finnhub's own curated news product, not an open-web search -
// same authoritative-source tier as /quote (extracted_by: "finnhub",
// confidence: 1 already established for the price half of the same row),
// so no TRUSTED_NEWS_DOMAINS filter is needed here the way findExplanation()
// needs one for a raw Tavily search.
const MAX_COMPANY_NEWS_HEADLINES = 3; // distinct from MAX_NEWS_HEADLINES below (unrelated market-wide digest)
// The publisher's own one-or-two-line description of its article, which
// Finnhub already returns on every company-news call and this script used to
// throw away. It is the only "why did this move" the daily recap can carry
// EVERY day: a real, attributable, already-paid-for sentence, where a written
// one needs a Gemini call against a 20-a-day quota that production shows is
// absent on most days. Capped because an article lede runs to any length and
// these are stored per symbol on a table that grows every 15 minutes.
const MAX_NEWS_SUMMARY_CHARS = 400;
async function fetchFinnhubCompanyNews(symbol) {
  if (finnhubNewsCallCount >= MAX_FINNHUB_NEWS_CALLS_PER_RUN) {
    throw new Error(`Finnhub company-news call budget (${MAX_FINNHUB_NEWS_CALLS_PER_RUN}/run) exceeded - skipping`);
  }
  finnhubNewsCallCount++;
  await finnhubPace();
  const to = new Date();
  const from = new Date(to.getTime() - 2 * 24 * 60 * 60 * 1000); // last 2 days
  const fmt = (d) => d.toISOString().slice(0, 10);
  const url = `${FINNHUB_NEWS_URL}?symbol=${encodeURIComponent(symbol)}&from=${fmt(from)}&to=${fmt(to)}&token=${FINNHUB_API_KEY}`;
  const res = await fetchWithRetry(url, {}, SEARCH_TIMEOUT_MS);
  if (!res.ok) throw new Error(`Finnhub company-news HTTP ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return res.json(); // [{ headline, url, source, datetime, summary, category, id }, ...]
}

// Null rather than a string that says nothing new: a lede that merely repeats
// the headline would render a second, identical line under it, and one too
// short to be a sentence is a stub. Stated as what was reported, never as the
// cause of the move - the same line the headline itself is held to.
function newsSummary(raw, title) {
  if (typeof raw !== "string") return null;
  const text = raw.replace(/\s+/g, " ").trim();
  if (text.length < 40) return null;
  const head = (title || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (head && text.toLowerCase().startsWith(head)) return null;
  return text.length > MAX_NEWS_SUMMARY_CHARS
    ? text.slice(0, MAX_NEWS_SUMMARY_CHARS).replace(/\s+\S*$/, "") + "..."
    : text;
}

function validateFinnhubNews(raw) {
  if (!Array.isArray(raw)) return null;
  const headlines = raw
    .filter((a) => a && typeof a.headline === "string" && a.headline.trim() && typeof a.url === "string" && isWebUrl(a.url.trim()))
    .sort((a, b) => Number(b.datetime || 0) - Number(a.datetime || 0))
    .slice(0, MAX_COMPANY_NEWS_HEADLINES)
    .map((a) => ({
      title: a.headline.trim(),
      url: a.url.trim(),
      source: typeof a.source === "string" && a.source.trim() ? a.source.trim() : null,
      summary: newsSummary(a.summary, a.headline),
    }));
  return headlines.length ? headlines : null;
}

// Real stock tickers only (the user's own asset watchlist and
// the movers watchlist) - see the header comment for why
// MARKET_INDEXES stays on processSymbol()/Tavily+Gemini below instead.
// Price only, no explanation - split out from the original combined
// function so main() can fetch every symbol's price first, THEN decide
// which ones are worth a Gemini explanation call (see
// MAX_GEMINI_EXPLANATIONS_PER_RUN below). Returns null on any failure,
// same graceful-skip behavior as before, just without an explanation
// attached yet. absDayChangePercent (from Finnhub's own `dp` field,
// already part of the same quote response - no extra call) is what the
// ranking is based on; it's never written to the DB, only used to sort.
// Finnhub's /quote covers exchange-traded instruments. A mutual fund has an
// end-of-day NAV instead and is not served at all - measured live, and the
// failure is loud rather than quiet: adding VFIAX and FXAIX to the watchlist
// took the agent from "ok, 27 attempts, 0 failures" to "degraded, 29
// attempts, 2 failures", reporting them as "rate limits or timeouts" when
// they were neither. Left alone, one mutual fund holding degrades every run
// forever, and a permanently amber status is one nobody reads.
//
// Detected by SHAPE, not by a list. Nasdaq issues five-character symbols
// ending in X to mutual funds, so this needs no copy of MUTUAL_FUND_TICKERS
// kept in sync across the Node/browser boundary (the same split that keeps
// MARKET_INDEXES hand-synced in two places). Checked against the real lists:
// it matches 62 of 63 entries there and NONE of the 284 stocks, ETFs and
// crypto symbols. The single non-match, FDVV, turned out to be an ETF
// miscategorised as a fund - its own name says "Fidelity High Dividend ETF" -
// so the shape rule was right and the list was wrong. A list-based guard
// would have skipped a symbol that prices perfectly well.
const MUTUAL_FUND_SYMBOL = /^[A-Z]{4}X$/;

async function fetchFinnhubFinding(symbol, fetchNews) {
  if (MUTUAL_FUND_SYMBOL.test((symbol || "").trim().toUpperCase())) {
    // Deliberately BEFORE queryAttempts++: no call is spent, so counting an
    // attempt would overstate what the agent did. Counted as an outcome the
    // same way noTrustedResult and emptyExtraction are - a real thing that
    // happened and produced no row, which is not the same as a failure.
    outcomes.unpriceable++;
    console.log(`[${symbol}] mutual fund - Finnhub serves no quote for these, skipping`);
    return null;
  }
  queryAttempts++;
  let raw;
  try {
    raw = await fetchFinnhubQuote(symbol);
  } catch (err) {
    queryFailures++;
    outcomes.finnhubFail++;
    console.warn(`[${symbol}] Finnhub quote failed: ${err.message}`);
    return null;
  }
  const extracted = validateFinnhubQuote(raw);
  if (!extracted) {
    console.warn(`[${symbol}] Finnhub returned no valid price - discarding`);
    return null;
  }
  // Best-effort, same graceful-degrade posture findExplanation() already
  // has - a failed/empty news call must never block the price write.
  let headlines = null;
  if (fetchNews) {
    try {
      headlines = validateFinnhubNews(await fetchFinnhubCompanyNews(symbol));
    } catch (err) {
      console.warn(`[${symbol}] Finnhub company-news failed: ${err.message}`);
    }
  }
  return {
    finding: {
      symbol,
      price: extracted.price,
      currency: "USD",
      url: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}`,
      source_query: "finnhub:quote",
      raw_snippet: null,
      confidence: 1,
      extracted_by: "finnhub",
      explanation: null,
      headlines,
    },
    absDayChangePercent: Number.isFinite(Number(raw.dp)) ? Math.abs(Number(raw.dp)) : 0,
    // Skipped entirely when the quote carried no usable timestamp - a
    // candle filed against a guessed date is worse than no candle.
    dailyCandle: extracted.tradeDate
      ? {
          symbol,
          trade_date: extracted.tradeDate,
          open: extracted.open,
          high: extracted.high,
          low: extracted.low,
          close: extracted.price,
          previous_close: extracted.previousClose,
          updated_at: new Date().toISOString(),
        }
      : null,
  };
}


// Only the biggest movers get a real Gemini explanation call - a stock
// that barely moved usually has no "why" story worth finding anyway, so
// this isn't just a call-volume cut, it's spending the tiny Gemini budget
// where an explanation is actually likely to exist. Added 2026-08-15
// after the Gemini-free raw-snippet approach (see findExplanation's own
// comment) turned out unreliable in practice - restores real Gemini
// judgment, just no longer unconditionally for all 20 fixed watchlist
// symbols every run.
// Enough context for a real reason without inflating a prompt that runs
// once per explained symbol against a 20/day quota.
const MAX_EXPLANATION_HEADLINES = 6;

const MAX_GEMINI_EXPLANATIONS_PER_RUN = 5;

// The public list's biggest movers only (94). An account's own companies get
// no written explanation: choosing which of them to explain would depend on
// how everyone else's companies moved, and the Gemini allowance is 20 a day
// shared with deal-agent. Their own headlines, with the publisher's lede,
// still say what the coverage was.
async function explainTopPublicMovers(results) {
  const explained = new Map();
  const ranked = [...results].sort((a, b) => b.absDayChangePercent - a.absDayChangePercent);
  const slice = ranked.slice(0, MAX_GEMINI_EXPLANATIONS_PER_RUN);
  if (!slice.length) return explained;
  const bySymbol = sharedHeadlines(await latestHeadlines());
  for (const { finding } of slice) {
    const sym = (finding.symbol || "").toUpperCase();
    const stored = bySymbol.get(sym);
    const explanation = await findExplanation(finding.symbol, stored && stored.headlines, DEFAULT_MOVER_COMPANY_NAMES[sym]);
    if (explanation) explained.set(sym, explanation);
  }
  return explained;
}



// ---- Market movers watchlist (Investments tab, "Today's top movers") -----
// A fixed, curated list of well-known large-cap stocks - NOT each user's
// own holdings (that's the per-user watchlist above) - so the UI can rank
// "today's biggest movers" even for a user who holds nothing. Same category
// as MARKET_INDEXES immediately above (public market data, tied to no
// user), so it's searched the same way and written to the SAME
// market_index_findings table rather than a new one. Must match app.js's
// own default watchlist constant. Both are now only a FALLBACK and a
// seed - the live list lives in watchlist_symbols and is user-editable.
const DEFAULT_MOVERS_WATCHLIST = [
  "AAPL", "MSFT", "GOOGL", "AMZN", "NVDA", "META", "TSLA", "JPM", "V", "UNH",
  "XOM", "JNJ", "WMT", "PG", "MA", "HD", "DIS", "NFLX", "AMD", "KO",
];

// ---- Market index ETF proxies (Investments tab, Market overview, live) ---
// Added 2026-08-16: MARKET_INDEXES above only ever gets a real price via
// the constrained weekly Tavily+Gemini pipeline, which can go stale for
// a while if that pipeline's own Gemini call gets crowded out by
// deal-agent.js sharing the same daily quota. Confirmed live that raw
// index tickers (^GSPC/^DJI/^IXIC/^RUT) require a paid Finnhub
// subscription ("Market data subscription required for CFD indices" - a
// real API response, not assumed) - but these four highly liquid ETFs
// that closely track the same four indexes work on the free tier, no
// search/LLM step needed, same as any real stock ticker. Written to
// market_index_findings under the ETF's OWN ticker as `symbol` -
// deliberately never under the index's own plain-English label (see
// app.js's MARKET_INDEX_ETF_PROXIES comment for why mixing the two would
// corrupt day-change math). Must match app.js's own copy, kept in sync
// by hand for the same reason MARKET_INDEXES already is.
// Seeds watchlist_symbols.company_name, and needed for exactly
// one job: deciding whether a stored headline is actually ABOUT the symbol
// it was filed under. Finnhub's /company-news returns articles that merely
// MENTION a ticker, which in practice is dominated by aggregator filler
// ("Discover which dow jones stocks are making waves on Thursday"). Checked
// against real production data: taking the first headline for the day's top
// 5 movers gave 0 of 5 that actually named the company, including a TSLA
// row whose headline was about Canadian aluminum tariffs and two different
// movers sharing one generic listicle. Matching on the company name as well
// as the ticker took that to 3 of 5 genuinely relevant, with the other 2
// correctly showing nothing.
// Lowercase; matched as a substring against a lowercased headline title.
const DEFAULT_MOVER_COMPANY_NAMES = {
  AAPL: "apple", MSFT: "microsoft", GOOGL: "alphabet", AMZN: "amazon", NVDA: "nvidia",
  META: "meta", TSLA: "tesla", JPM: "jpmorgan", V: "visa", UNH: "unitedhealth",
  XOM: "exxon", JNJ: "johnson", WMT: "walmart", PG: "procter", MA: "mastercard",
  HD: "home depot", DIS: "disney", NFLX: "netflix", AMD: "amd", KO: "coca-cola",
};

const MARKET_INDEX_ETF_PROXIES = { "S&P 500": "SPY", "Dow Jones Industrial Average": "DIA", "NASDAQ 100": "QQQ", "Russell 2000": "IWM" };

// ---- Main ----------------------------------------------------------------
async function main() {
  requireEnv();
  if (MOVERS_ONLY) {
    process.exitCode = await runMoversOnly();
    return;
  }
  // Returns before any watchlist loading or outbound call - the recap is
  // built purely from what previous runs already stored.
  if (RECAP_ONLY) {
    console.log("RECAP_ONLY=1: daily job - stored recap, market news digest, fundamentals refresh.");
    // The recap itself still makes ZERO outbound calls and is built purely
    // from what earlier runs stored - that property is what makes it
    // un-rate-limitable and must not be given up. The two steps after it
    // are separate cards with their own graceful degradation, not part of
    // the recap.
    // Fetched OUTSIDE buildDailyRecap on purpose. That function's zero-
    // outbound-call property is what makes the recap un-rate-limitable, and
    // it is load-bearing - so the one network call lives here and the result
    // is handed in. An empty array means buildDailyRecap behaves exactly as
    // it did before this feature existed.
    const contextHeadlines = await findMarketContext();
    let follows = [];
    try {
      follows = await loadFollows();
    } catch (err) {
      queryAttempts++;
      queryFailures++;
      console.warn(`Could not read who follows what (${err.message}) - only shared rows get headlines today.`);
    }
    await buildDailyRecap(contextHeadlines, follows);

    // Moved here from the weekly run: a DAILY news digest on a weekly
    // cadence was never the right shape, and it only sat in the weekly job
    // because it used to need Tavily. Now that headlines come free from
    // Finnhub it belongs on the daily schedule.
    try {
      const digest = await findNewsDigest();
      if (digest) {
        await sbInsert("market_news_findings", [digest]);
        console.log(`${DRY_RUN ? "Would have written" : "Wrote"} market news digest.`);
      }
    } catch (err) {
      console.warn(`News digest failed (non-fatal): ${err.message}`);
    }

    // The market-wide movers are fetched overnight, once their list is out
    // (MOVERS_ONLY). All this job does is notice when they have stopped.
    let moversBehind = 0;
    try {
      moversBehind = await moversDaysBehind();
    } catch (err) {
      console.warn(`Could not check the market movers (non-fatal): ${err.message}`);
    }

    // Daily matches FUNDAMENTALS_MAX_AGE_MS - quarterly-filing data has no
    // business being re-fetched every 15 minutes.
    try {
      // The 20 companies, not the four index funds: a fund has no company
      // profile, so asking would spend two calls a day on nothing.
      await refreshFundamentals([...DEFAULT_MOVERS_WATCHLIST]);
      await refreshOwnFundamentals(follows);
    } catch (err) {
      console.warn(`Fundamentals refresh failed (non-fatal): ${err.message}`);
    }

    await writeRunStatus(null, moversBehind >= MOVERS_LATE_SESSIONS
      ? `The market-wide movers list is ${moversBehind} trading days behind.` : null);
    return;
  }
  if (FAST_ONLY) {
    // Gated only for the 15-minute tick. The full weekly run is deliberately
    // NOT gated: it is scheduled at 05:00 Wednesday, before the open, and its
    // Tavily/Gemini legs are about narrative rather than a live price.
    const tick = shouldRunFastThisTick();
    if (!tick.run) {
      console.log(`FAST_ONLY: market is closed (${tick.reason}) - nothing to price, exiting without an API call.`);
      return;
    }
    console.log(`FAST_ONLY=1: Finnhub-only run (${tick.reason}), skipping every Tavily/Gemini step.`);
  }
  const fetchNewsThisRun = shouldFetchNewsThisRun();
  if (fetchNewsThisRun) console.log("Also fetching real per-symbol news headlines this run (Finnhub company-news, roughly hourly).");

  let follows = [];
  try {
    follows = await loadFollows();
  } catch (err) {
    queryAttempts++;
    queryFailures++;
    console.warn(`Could not read who follows what (${err.message}) - pricing the public list only this run.`);
  }
  const publicList = publicSymbolList();
  const etfTickers = new Set(Object.values(MARKET_INDEX_ETF_PROXIES));
  console.log(`Public list (${publicList.length}), always priced. ${follows.length} account(s) follow ${new Set(follows.flatMap((a) => a.symbols)).size} other company(ies).`);

  // 1. The public list, every run, whoever follows what. Shared rows: one in
  // market_index_findings and one in asset_price_findings for each, so the
  // existence of a holding-price row never says that somebody owns it.
  const publicPriced = [];
  for (const symbol of publicList) {
    if (finnhubCallCount >= MAX_FINNHUB_CALLS_PER_RUN) break;
    const result = await quoteOnce(symbol);
    if (result) publicPriced.push(result);
  }
  const publicStocks = publicPriced.filter((r) => !etfTickers.has(r.finding.symbol));
  const explained = FAST_ONLY ? new Map() : await explainTopPublicMovers(publicStocks);
  if (FAST_ONLY) console.log("FAST_ONLY: skipping explanations (Gemini) this run.");
  const sharedMarket = [];
  const sharedAsset = [];
  const candles = [];
  for (const result of publicPriced) {
    const sym = result.finding.symbol;
    const heads = fetchNewsThisRun && !etfTickers.has(sym) ? await newsOnce(sym) : null;
    const stored = storedFor(result, PUBLIC_OWNER, heads, explained.get(sym));
    sharedMarket.push(stored.finding);
    sharedAsset.push({ ...stored.finding });
    candles.push(stored.candle);
  }

  // 2. Each account's own companies, within its share of what is left. A
  // mutual fund costs no call (Finnhub has no quote for one), so it is left
  // out of the plan and counted the way fetchFinnhubFinding() counts it.
  const runIndex = runIndexNow();
  const accounts = follows.map((a) => ({ id: a.id, symbols: a.symbols.filter((s) => !MUTUAL_FUND_SYMBOL.test(s)) }));
  outcomes.unpriceable += new Set(follows.flatMap((a) => a.symbols).filter((s) => MUTUAL_FUND_SYMBOL.test(s))).size;
  const quotePlan = planShares(accounts, MAX_FINNHUB_CALLS_PER_RUN - finnhubCallCount, runIndex);
  const priced = new Map();
  for (const [, symbols] of quotePlan) {
    for (const symbol of symbols) {
      if (!priced.has(symbol)) priced.set(symbol, await quoteOnce(symbol));
    }
  }
  const newsPlan = fetchNewsThisRun
    ? planShares(
        [...quotePlan].map(([id, symbols]) => ({ id, symbols: [...symbols].filter((s) => priced.get(s)) })),
        MAX_FINNHUB_NEWS_CALLS_PER_RUN - finnhubNewsCallCount,
        runIndex)
    : new Map();
  const ownMarket = [];
  const ownAsset = [];
  const byId = new Map(follows.map((a) => [a.id, a]));
  for (const [owner, symbols] of quotePlan) {
    const account = byId.get(owner);
    const newsFor = newsPlan.get(owner) || new Set();
    for (const symbol of symbols) {
      const result = priced.get(symbol);
      if (!result) continue;
      const heads = newsFor.has(symbol) ? await newsOnce(symbol) : null;
      const stored = storedFor(result, owner, heads, null);
      if (account.owned.has(symbol)) ownAsset.push(stored.finding);
      if (account.tracked.has(symbol)) ownMarket.push({ ...stored.finding });
      candles.push(stored.candle);
    }
  }
  const served = [...quotePlan.values()].reduce((n, set) => n + set.size, 0);
  const wanted = accounts.reduce((n, a) => n + a.symbols.length, 0);
  console.log(`Accounts' own companies: ${served} of ${wanted} served this run, ${priced.size} quote(s).`);

  const assetRows = [...sharedAsset, ...ownAsset];
  if (assetRows.length) {
    await sbInsert("asset_price_findings", assetRows);
    console.log(`${DRY_RUN ? "Would have written" : "Wrote"} ${assetRows.length} finding(s) to asset_price_findings.`);
  }
  const marketRows = [...sharedMarket, ...ownMarket];
  if (marketRows.length) {
    await sbInsert("market_index_findings", marketRows);
    console.log(`${DRY_RUN ? "Would have written" : "Wrote"} ${marketRows.length} finding(s) to market_index_findings.`);
  } else {
    console.log("No market findings this run.");
  }

  // The market news digest deliberately does NOT run here any more - it
  // moved to the daily RECAP_ONLY job above, where a daily digest belongs.

  // Every quote above, shared and copied, rolled into the durable daily
  // series. Runs before the purge, which only ever touches the short-lived
  // findings tables - this is the data that has to outlive them.
  await writeDailyCandles(candles);

  await purgeExpiredFindings();
  await writeRunStatus();
}

main().catch(async (err) => {
  console.error("Agent run failed:", err);
  if (!MOVERS_ONLY) await writeRunStatus(err); // it has no row of its own to write
  process.exit(1);
});
