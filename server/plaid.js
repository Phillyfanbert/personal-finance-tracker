// Everything the app knows about Plaid is in this file. server/bank.js, the
// database and the app deal only in the plain shapes returned here, so another
// provider means writing this file again and nothing else:
//
//   startLink(env, { returnTo, key, pick }) -> { url, session }
//   finishLink(env, session)              -> { done: [{ key, ref, institution }], tried }
//   fetchChanges(env, key, cursor)        -> { cursor, accounts, changed, removed, pending, ready, shared }
//   forget(env, key)
//
// Read only: the one product asked for is transactions, which cannot move
// money. The person signs in on Plaid's own page ("Hosted Link") or the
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
export async function startLink(env, { returnTo, key, pick }) {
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
    if (pick) { body.update = { account_selection_enabled: true }; body.account_filters = USABLE_ACCOUNTS; }
  } else {
    body.products = ["transactions"];
    body.transactions = { days_requested: 30 };
    body.account_filters = USABLE_ACCOUNTS;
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
export async function fetchChanges(env, key, cursor) {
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
        accounts: [...accounts.values()].map(account).filter(Boolean),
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

function account(a) {
  const side = a.type === "credit" ? "debt" : a.type === "depository" ? "asset" : null;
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
