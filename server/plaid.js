// Everything the app knows about Plaid is in this file. server/bank.js, the
// database and the app deal only in the plain shapes returned here, so another
// provider means writing this file again and nothing else:
//
//   startLink(env, { returnTo, key, pick, kind }) -> { url, session }
//   finishLink(env, session)              -> { done: [{ key, ref, institution }], tried }
//   fetchChanges(env, key, cursor, kind)  -> { cursor, accounts, changed, removed, pending, ready, shared }
//   forget(env, key)
//
// kind is what the person said they are connecting: "bank" reads purchases and
// balances, "investments" reads what an investment account holds, and purchases
// as well if the same sign-in has a card or a cash account.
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

const USABLE_ACCOUNTS = {
  credit: { account_subtypes: ["credit card"] },
  depository: { account_subtypes: ["checking", "savings", "money market", "cash management"] },
};

// `key` given means signing in again at a bank already connected, which uses
// the same connection rather than another of the ten. `pick` as well lets the
// person change which accounts it shares, which is how a card is added.
export async function startLink(env, { returnTo, key, pick, kind }) {
  // What an investment company calls its accounts varies too much to list, and
  // naming some leaves the rest out, so there it is Plaid's own choice.
  const only = kind === "investments" ? undefined : USABLE_ACCOUNTS;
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
    if (pick) { body.update = { account_selection_enabled: true }; body.account_filters = only; }
  } else {
    // The first list decides which companies and accounts are offered, and
    // each needs an account that fits it. Asking for purchases there would shut
    // out someone whose only account is a 401(k), so they are optional: read
    // when there is a card or a cash account, no obstacle when there isn't.
    body.products = [kind === "investments" ? "investments" : "transactions"];
    if (kind === "investments") body.optional_products = ["transactions"];
    body.transactions = { days_requested: 30 };
    body.account_filters = only;
  }
  const data = await call(env, "/link/token/create", body);
  if (!data.hosted_link_url || !data.link_token) throw new ProviderError("other", "NO_LINK_URL", data.request_id);
  return { url: data.hosted_link_url, session: data.link_token };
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

// Everything since `cursor`. Pages have to be read as one set: when the bank's
// data moves in the middle Plaid says so, and the reading starts again from
// where it began.
export async function fetchChanges(env, key, cursor, kind) {
  if (kind === "investments") return fetchInvestments(env, key, cursor);
  return fetchPurchases(env, key, cursor);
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
  const pending = new Set();
  for (let page = 0; page < MAX_PAGES; page++) {
    const body = { access_token: key, count: 500 };
    if (cursor) body.cursor = cursor;
    const data = await call(env, "/transactions/sync", body);
    // Each page lists only the accounts with something on THAT page, so they
    // are gathered. Keeping the last page's alone left out the others, and a
    // purchase whose account is not known here is not stored.
    for (const a of data.accounts || []) accounts.set(a.account_id, a);
    status = data.transactions_update_status || status;
    for (const t of [...(data.added || []), ...(data.modified || [])]) {
      // Still being processed by the bank: the amount can change (a tip, a
      // petrol hold) and it comes back under a new id once it is final.
      if (t.pending) { pending.add(t.transaction_id); continue; }
      const row = transaction(t);
      if (row) changed.set(row.bank_ref, row);
    }
    for (const t of data.removed || []) { removed.add(t.transaction_id); changed.delete(t.transaction_id); pending.delete(t.transaction_id); }
    cursor = data.next_cursor || cursor;
    if (!data.has_more) {
      const ready = status !== "NOT_READY";
      const every = ready ? await everyAccount(env, key) : null;
      for (const a of every || []) accounts.set(a.account_id, a);
      return {
        cursor, pending: pending.size, removed: [...removed], changed: [...changed.values()],
        // An investment account seen in a bank's sign-in came without its
        // holdings, so there is nothing here to keep it up to date with.
        accounts: [...accounts.values()].map(account).filter((a) => a && a.side !== "invest"),
        ready,
        // What the bank shares today, or null when that could not be read.
        shared: every?.length ? every.map((a) => a.account_id) : null,
      };
    }
  }
  throw new ProviderError("other", "TOO_MANY_PAGES");
}

// Every account the person shared, with its balance now. The purchases above
// name only accounts that have some, so a card not used in the last 30 days
// was missing until it was next used, and a balance stood still between
// purchases. A failure here must not lose the purchases already read.
async function everyAccount(env, key) {
  try { return (await call(env, "/accounts/get", { access_token: key })).accounts || []; }
  catch (err) { console.error(`bank accounts: ${err.code || "error"}`); return null; }
}

// Which accounts there are comes first here, because it says what else can be
// asked for: a sign-in with no card or cash account has no purchases to read.
async function fetchInvestments(env, key, cursor) {
  const got = await call(env, "/accounts/get", { access_token: key });
  const accounts = got.accounts || [];
  const lists = new Map();
  if (accounts.some((a) => sideOf(a) === "invest")) {
    try {
      const data = await call(env, "/investments/holdings/get", { access_token: key });
      const securities = new Map((data.securities || []).map((s) => [s.security_id, s]));
      // Every account it answered about has a list, empty or not. One it did
      // not mention has none, which is not the same as holding nothing.
      for (const a of data.accounts || []) lists.set(a.account_id, []);
      for (const h of data.holdings || []) lists.get(h.account_id)?.push(holding(h, securities.get(h.security_id)));
    } catch (err) {
      if (err.code === "PRODUCT_NOT_READY") return { ready: false };
      if (err.code !== "NO_INVESTMENT_ACCOUNTS") throw err;
    }
  }
  const spends = (got.item?.products || []).includes("transactions") && accounts.some((a) => ["asset", "debt"].includes(sideOf(a)));
  const bought = spends ? await fetchPurchases(env, key, cursor) : { cursor, changed: [], removed: [], pending: 0, ready: true };
  return {
    ...bought,
    accounts: accounts.map(account).filter(Boolean).map((a) => (a.side === "invest" ? { ...a, holdings: onePerSecurity(lists.get(a.bank_ref)) } : a)),
    shared: accounts.length ? accounts.map((a) => a.account_id) : null,
  };
}

const KIND = { equity: "stock", etf: "fund", "mutual fund": "fund", "fixed income": "bond", cash: "cash", cryptocurrency: "crypto", derivative: "option" };
const number = (v) => (v == null || !Number.isFinite(Number(v)) ? null : Number(v));

// One position. Shares not vested yet are not the person's, so only the vested
// part counts, with the same share of what was paid.
function holding(h, s = {}) {
  let quantity = number(h.quantity), value = number(h.institution_value), cost = number(h.cost_basis);
  if (value == null && quantity != null && number(h.institution_price) != null) value = quantity * Number(h.institution_price);
  const vested = number(h.vested_quantity);
  if (vested != null && quantity > 0 && vested < quantity) {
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
  // A position closed out can stay listed as nothing worth nothing.
  return [...by.values()].filter((h) => h.value != null && (h.value !== 0 || h.quantity > 0));
}

const sideOf = (a) => ({ credit: "debt", depository: "asset", investment: "invest", brokerage: "invest" }[a.type] || null);

function account(a) {
  const side = sideOf(a);
  if (!side) return null;
  const balance = Number(a.balances?.current);
  return {
    bank_ref: a.account_id, name: a.name || a.official_name || null, mask: a.mask || null, side,
    subtype: a.subtype || null, currency: a.balances?.iso_currency_code || null,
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
