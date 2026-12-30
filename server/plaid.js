// Everything the app knows about Plaid is in this file. server/bank.js, the
// database and the app deal only in the plain shapes returned here, so another
// provider means writing this file again and nothing else:
//
//   startLink(env, { returnTo, key, pick, investOnly }) -> { url, session }
//   finishLink(env, session)        -> { done: [{ key, ref, institution }], tried }
//   fetchChanges(env, key, cursor)  -> { cursor, accounts, changed, removed, pending, ready, shared }
//     (pending is how many, or null when that could not be read; the purchases
//     themselves are on each account)
//   forget(env, key)
//
// One sign-in covers every kind of account a company has: what is read from
// each (purchases, holdings, or only what is owed on a loan) follows from the
// account itself, never from what the person said they were connecting.
//
// Read only: the products asked for are transactions and investments, neither
// of which can move money. The person signs in on Plaid's own page ("Hosted Link") or the
// bank's, never in this app. That also keeps Plaid's browser code out of the
// page that holds the sign-in session: it cannot be pinned to a version and
// would need the page's script policy loosened.

// The one switch between real banks and Plaid's made-up ones ("sandbox"). Each
// has its own secret, so PLAID_SECRET on Cloudflare has to change with it: with
// the other one's, Plaid refuses everything (INVALID_API_KEYS).
const LIVE_ENVIRONMENT = "production";
export const environment = (env) => (env.PLAID_ENV === "production" || env.PLAID_ENV === "sandbox" ? env.PLAID_ENV : LIVE_ENVIRONMENT);

// The free Trial plan's limit, over every account in the app and for good:
// removing a connection does not give one back.
export const MAX_CONNECTIONS = 10;

// kind: sign_in_needed | gone | setup | busy | other
export class ProviderError extends Error {
  constructor(kind, code, ref) {
    super(`plaid ${code || kind}`);
    this.kind = kind;
    this.code = code || null;
    this.ref = ref || null;
  }
}

const SIGN_IN_AGAIN = new Set(["ITEM_LOGIN_REQUIRED", "ACCESS_NOT_GRANTED", "ITEM_LOCKED", "USER_PERMISSION_REVOKED", "INSUFFICIENT_CREDENTIALS"]);
const GONE = new Set(["ITEM_NOT_FOUND", "INVALID_ACCESS_TOKEN"]);
const SETUP = new Set(["INVALID_API_KEYS", "MISSING_FIELDS", "UNAUTHORIZED_ENVIRONMENT", "INVALID_PRODUCT", "PRODUCTS_NOT_SUPPORTED"]);
const NOT_OFFERED = new Set(["PRODUCTS_NOT_SUPPORTED", "INVALID_PRODUCT", "ADDITIONAL_CONSENT_REQUIRED"]);
function kindOf(code, status) {
  if (SIGN_IN_AGAIN.has(code)) return "sign_in_needed";
  if (GONE.has(code)) return "gone";
  if (SETUP.has(code)) return "setup";
  if (status === 429 || status >= 500 || code === "INSTITUTION_DOWN" || code === "INSTITUTION_NOT_RESPONDING" || code === "PRODUCT_NOT_READY") return "busy";
  return "other";
}

async function call(env, path, body) {
  if (!env.PLAID_CLIENT_ID || !env.PLAID_SECRET) throw new ProviderError("setup", "NO_KEYS");
  let res;
  try {
    res = await fetch(`https://${environment(env)}.plaid.com${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "PLAID-CLIENT-ID": env.PLAID_CLIENT_ID, "PLAID-SECRET": env.PLAID_SECRET },
      body: JSON.stringify(body),
    });
  } catch { throw new ProviderError("busy", "NO_ANSWER"); }
  const data = await res.json().catch(() => null);
  if (!res.ok || !data) throw new ProviderError(kindOf(data?.error_code, res.status), data?.error_code || `HTTP_${res.status}`, data?.request_id);
  return data;
}

// `key` given means signing in again at a bank already connected, which uses
// the same connection rather than another of the ten. `pick` as well lets the
// person change which accounts it shares, which is how one is added.
//
// NO account_filters, ever: any kind of account not named there is left off the
// sign-in page, which is how one company came to need two connections.
export async function startLink(env, { returnTo, key, pick, investOnly }) {
  const body = {
    client_name: "Personal Finance Tracker",
    language: "en",
    country_codes: ["US"],
    // A random id: Plaid only uses it for its own logs, and nothing about the
    // person needs to be sent.
    user: { client_user_id: crypto.randomUUID() },
    hosted_link: { completion_redirect_uri: returnTo },
  };
  if (key) {
    body.access_token = key;
    if (pick) {
      body.update = { account_selection_enabled: true };
      // One connected for its card alone never agreed to share investments, and
      // the other way round, so what is missing is asked for here. A company
      // that refuses the question is asked without it.
      const missing = await notAgreedTo(env, key);
      if (missing.length) {
        try { return linkFrom(await call(env, "/link/token/create", { ...body, additional_consented_products: missing })); }
        catch (err) { if (!["other", "setup"].includes(err.kind)) throw err; console.error(`bank consent: ${err.code}`); }
      }
    }
  } else {
    // The first list decides which companies are offered, and at least one
    // account ticked has to fit it. Every company with investments is on the
    // purchases list too, so that covers all of them, except for someone whose
    // only account there is a 401(k): no purchases, so the sign-in is refused.
    // For them it is asked the other way round.
    body.products = [investOnly ? "investments" : "transactions"];
    body.optional_products = [investOnly ? "transactions" : "investments"];
    body.transactions = { days_requested: 30 };
  }
  return linkFrom(await call(env, "/link/token/create", body));
}

function linkFrom(data) {
  if (!data.hosted_link_url || !data.link_token) throw new ProviderError("other", "NO_LINK_URL", data.request_id);
  return { url: data.hosted_link_url, session: data.link_token };
}

const agreed = (item) => new Set([...(item?.products || []), ...(item?.consented_products || [])]);
// Not being able to tell is never "nothing is missing": the account would be
// added without its purchases or holdings and nobody told. A passing failure is
// passed on, to try again; anything else, like needing a new sign-in, asks for both.
async function notAgreedTo(env, key) {
  let has;
  try { has = agreed((await call(env, "/accounts/get", { access_token: key })).item); }
  catch (err) { if (err.kind === "busy") throw err; has = new Set(); }
  return ["transactions", "investments"].filter((p) => !has.has(p));
}

// Asked when the person comes back. `tried` says a sign-in was started and
// ended without connecting anything, as opposed to still being open.
export async function finishLink(env, session) {
  const data = await call(env, "/link/token/get", { link_token: session });
  const sessions = Array.isArray(data.link_sessions) ? data.link_sessions : [];
  const found = sessions.flatMap((s) => s?.results?.item_add_results || []).filter((r) => r?.public_token);
  const done = [];
  for (const r of found) {
    const got = await call(env, "/item/public_token/exchange", { public_token: r.public_token });
    done.push({ key: got.access_token, ref: got.item_id, institution: r.institution?.name || null });
  }
  return { done, tried: !done.length && sessions.some((s) => s?.finished_at) };
}

const MAX_PAGES = 20; // 10,000 changes, far past 30 days at one bank

// Everything since `cursor`. Which accounts there are comes first, because it
// says what else can be asked for: purchases for one that is spent from, and
// holdings for an investment account. A loan has neither, only what is owed.
export async function fetchChanges(env, key, cursor, justConnected = true) {
  const got = await everyAccount(env, key, !cursor);
  const listed = got?.accounts?.length ? got.accounts : null;
  const has = (...sides) => !listed || listed.some((a) => sides.includes(sideOf(a)) && !isLoan(a));
  const said = agreed(got?.item);
  const spends = has("asset", "debt") && (!said.size || said.has("transactions"));
  // Why part of an account can't be read, said beside it: never agreed to, or
  // not something this company gives.
  const why = (code) => (code === "ADDITIONAL_CONSENT_REQUIRED" ? "ask" : "none");
  let noPurchases = has("asset", "debt") && !spends ? "ask" : null;
  const { lists, refused } = listed && has("invest") ? await fetchHoldings(env, key, spends || listed.some(isLoan)) : { lists: new Map() };
  // A first read waits a few minutes for all of it to be there. After that a
  // slow investment answer must not hold up the rest.
  if (!lists && !cursor && justConnected) return { ready: false };
  let bought = { cursor, changed: [], removed: [], ready: true, accounts: [] };
  // Agreed to when an account was added, and only now asked for the first time:
  // a company can turn out not to offer it, which must not stop the rest.
  if (spends) {
    try { bought = await fetchPurchases(env, key, cursor); }
    catch (err) { if (!said.size || got.item.products?.includes("transactions") || !NOT_OFFERED.has(err.code)) throw err; console.error(`bank purchases: ${err.code}`); noPurchases = why(err.code); }
  }
  const accounts = new Map((listed || []).map((a) => [a.account_id, a]));
  // Read last, so theirs is the newer balance.
  for (const a of bought.accounts) accounts.set(a.account_id, a);
  // Asked for after the finished ones, so a purchase that goes through in between
  // is missing from both for one check instead of being in both.
  const pending = spends && !noPurchases && bought.ready ? await fetchPending(env, key) : null;
  const loans = new Set([...accounts.values()].filter(isLoan).map((a) => a.account_id));
  return {
    cursor: bought.cursor, pending: pending && pending.length, removed: bought.removed, ready: bought.ready,
    changed: bought.changed.filter((t) => !loans.has(t.account)),
    accounts: [...accounts.values()].map(account).filter(Boolean)
      .map((a) => (a.side === "invest" ? { ...a, holdings: onePerSecurity(lists?.get(a.bank_ref)), unread: refused ? why(refused) : null }
        : { ...a, unread: loans.has(a.bank_ref) ? null : noPurchases,
          ...(pending && !loans.has(a.bank_ref) && { pending: pending.filter((p) => p.account === a.bank_ref).slice(0, MOST_PENDING).map(({ account: _, ...p }) => p) }) })),
    // What the bank shares today, or null when that could not be read.
    shared: listed && listed.map((a) => a.account_id),
  };
}

async function fetchPurchases(env, key, cursor) {
  for (let attempt = 0; ; attempt++) {
    try { return await readAll(env, key, cursor); }
    catch (err) {
      if (err.code !== "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION" || attempt >= 2) throw err;
    }
  }
}

async function readAll(env, key, start) {
  let cursor = start || null;
  const accounts = new Map();
  let status = null;
  const changed = new Map();
  const removed = new Set();
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = { access_token: key, count: 500 };
    if (cursor) body.cursor = cursor;
    const data = await call(env, "/transactions/sync", body);
    // Each page lists only the accounts with something on THAT page, so they
    // are gathered. A purchase whose account is not known here is not stored.
    for (const a of data.accounts || []) accounts.set(a.account_id, a);
    status = data.transactions_update_status || status;
    for (const t of [...(data.added || []), ...(data.modified || [])]) {
      if (t.pending) continue; // not final yet, see fetchPending()
      const row = transaction(t);
      if (row) changed.set(row.bank_ref, row);
    }
    for (const t of data.removed || []) { removed.add(t.transaction_id); changed.delete(t.transaction_id); }
    cursor = data.next_cursor || cursor;
    if (!data.has_more) {
      return { cursor, removed: [...removed], changed: [...changed.values()], accounts: [...accounts.values()], ready: status !== "NOT_READY" };
    }
  }
  throw new ProviderError("other", "TOO_MANY_PAGES");
}

// What the bank has not finished with, newest first, or null when that could not
// be read, which must never hold up the finished ones. The amount can still change
// (a tip, a petrol hold), it comes back under a new id once it is final, and some
// never go through. Asked for whole each time rather than kept up from what
// changed: the first is right by itself, and shows ones from before this existed.
const PENDING_DAYS = 21; // Plaid says up to 14
const MOST_PENDING = 100;
async function fetchPending(env, key) {
  const day = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
  const found = [];
  try {
    for (let read = 0, page = 0; page < 10; page++) {
      const data = await call(env, "/transactions/get", { access_token: key, start_date: day(PENDING_DAYS), end_date: day(0), options: { count: 500, offset: read } });
      const got = data.transactions || [];
      for (const t of got) if (t.pending) found.push(transaction(t));
      read += got.length;
      if (!got.length || read >= data.total_transactions) break;
    }
  } catch (err) {
    console.error(`bank pending: ${err.code || "error"}`);
    return null;
  }
  return found.filter((p) => p && p.amount).sort((a, b) => (a.bought_on < b.bought_on ? 1 : a.bought_on > b.bought_on ? -1 : 0))
    .map((p) => ({ ref: p.bank_ref, account: p.account, date: p.bought_on, name: p.name?.slice(0, 200) ?? null, merchant: p.merchant?.slice(0, 200) ?? null, amount: p.amount, category: p.category }));
}

// Every account the person shared, with its balance now. The purchases name only
// accounts that have some, so a card not used in the last 30 days was missing
// until it was next used. A failure here must not lose the purchases, once some
// have been read before. Until then it is not known what there is to read, and
// going on would look like wrong settings, or leave accounts out without a word.
async function everyAccount(env, key, needed) {
  try { return await call(env, "/accounts/get", { access_token: key }); }
  catch (err) {
    if (needed || err.code === "ITEM_LOGIN_REQUIRED" || err.kind === "gone" || err.kind === "setup") throw err;
    console.error(`bank accounts: ${err.code || "error"}`);
    return null;
  }
}

// What each investment account holds: `lists` is null when it is not ready yet,
// and an account with no entry was not answered about, which is not the same as
// one that holds nothing. `refused` is the code when it never will be answered
// as things are. `others` says the same sign-in has more to read, which a
// problem with this part must not stop.
async function fetchHoldings(env, key, others) {
  const lists = new Map();
  let refused = null;
  try {
    const data = await call(env, "/investments/holdings/get", { access_token: key });
    const securities = new Map((data.securities || []).map((s) => [s.security_id, s]));
    const plans = new Set();
    for (const a of data.accounts || []) if (sideOf(a) === "invest") { lists.set(a.account_id, []); if (VESTS.test(a.subtype || "")) plans.add(a.account_id); }
    for (const h of data.holdings || []) lists.get(h.account_id)?.push(holding(h, securities.get(h.security_id), plans.has(h.account_id)));
  } catch (err) {
    if (err.code === "PRODUCT_NOT_READY") return { lists: null };
    if (err.code === "NO_INVESTMENT_ACCOUNTS") return { lists };
    if (NOT_OFFERED.has(err.code)) refused = err.code;
    else if (!others || err.code === "ITEM_LOGIN_REQUIRED") throw err;
    console.error(`bank holdings: ${err.code || "error"}`);
  }
  return { lists, refused };
}

const KIND = { equity: "stock", etf: "fund", "mutual fund": "fund", "fixed income": "bond", cash: "cash", cryptocurrency: "crypto", derivative: "option" };
const number = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// Accounts an employer puts shares in, where "none vested" can be true. In any
// other a company saying 0 has no such thing as vesting, and believing it would
// throw away everything in the account.
const VESTS = /401|403|457|stock plan|profit sharing|pension|thrift|retirement|keogh/i;

// One position. Shares not vested yet are not the person's, so only the vested
// part counts, with the same share of what was paid.
function holding(h, s = {}, vests = false) {
  let quantity = number(h.quantity), value = number(h.institution_value), cost = number(h.cost_basis);
  if (value == null && quantity != null && number(h.institution_price) != null) value = quantity * Number(h.institution_price);
  const vested = number(h.vested_quantity);
  if (vested != null && quantity > 0 && vested < quantity && (vested > 0 || vests)) {
    if (cost != null) cost *= vested / quantity;
    if (value != null) value = number(h.vested_value) ?? value * (vested / quantity);
    quantity = vested;
  }
  const kind = s.is_cash_equivalent || s.type === "cash" ? "cash" : KIND[s.type] || "other";
  return {
    ref: h.security_id, symbol: kind === "stock" || kind === "fund" ? ticker(s.ticker_symbol) : null,
    name: s.name || s.ticker_symbol || null, kind, quantity: kind === "cash" ? null : quantity,
    // A dollar costs a dollar, so cash has no gain to show.
    cost: kind === "cash" ? null : cost, value, currency: h.iso_currency_code || (h.unofficial_currency_code ? "other" : "USD"),
  };
}

// Only what the app's price feed would read as the same thing: a plain US
// ticker, with a share class written BRK.B. Anything else has no symbol and
// counts at the institution's own price.
function ticker(text) {
  const t = String(text || "").trim().toUpperCase().replace(/^([A-Z]{1,5})[ /-]([A-Z])$/, "$1.$2");
  return /^[A-Z]{1,5}(\.[A-Z])?$/.test(t) ? t : null;
}

// The same security can be listed more than once in an account (bought in
// parts, or held as cash and on margin); Plaid says to add those up. A cost
// missing from one part makes the whole unknown, not smaller.
function onePerSecurity(list) {
  if (!list) return null;
  const by = new Map();
  for (const h of list) {
    const had = by.get(h.ref);
    if (!had) { by.set(h.ref, h); continue; }
    const sum = (k) => (had[k] == null || h[k] == null ? null : had[k] + h[k]);
    by.set(h.ref, { ...had, quantity: sum("quantity"), cost: sum("cost"), value: sum("value") });
  }
  // A position closed out can stay listed as nothing worth nothing. One with no
  // value given is kept, so the app can say it is there.
  return [...by.values()].filter((h) => h.quantity > 0 || (h.value == null ? h.quantity !== 0 : h.value !== 0));
}

const isLoan = (a) => a.type === "loan";
const sideOf = (a) => ({ credit: "debt", loan: "debt", depository: "asset", investment: "invest", brokerage: "invest" }[a.type] || null);

function account(a) {
  const side = sideOf(a);
  if (!side) return null;
  const balance = Number(a.balances?.current);
  return {
    bank_ref: a.account_id, name: a.name || a.official_name || null, mask: a.mask || null, side,
    subtype: a.subtype || (isLoan(a) ? "loan" : null), currency: a.balances?.iso_currency_code || null,
    balance: a.balances?.current == null || !Number.isFinite(balance) ? null : balance,
  };
}

// Plaid's sign is already the one the database uses: positive is money out of
// an account or charged to a card. Another currency is left out rather than
// written down as dollars.
function transaction(t) {
  const amount = Number(t.amount);
  if (!Number.isFinite(amount) || !t.date || (t.iso_currency_code && t.iso_currency_code !== "USD") || (!t.iso_currency_code && t.unofficial_currency_code)) return null;
  return {
    bank_ref: t.transaction_id, account: t.account_id, posted_on: t.date, bought_on: t.authorized_date || t.date,
    name: t.name || t.merchant_name || null, merchant: t.merchant_name || null, amount,
    category: t.personal_finance_category?.detailed || t.personal_finance_category?.primary || null,
  };
}

export async function forget(env, key) {
  await call(env, "/item/remove", { access_token: key });
}
