// /api/bank/*: connecting a bank and reading what its accounts have.
//
// Runs in the Worker, as the signed-in person: every database request carries
// their own session, so row-level security decides what it can touch, exactly
// as for a request from the app. The Worker holds no key to the database.
//
// The provider's key never reaches the browser. It is kept in the person's
// bank_connections row, encrypted with BANK_TOKEN_KEY (a Worker secret) and
// tied to that person and that row, so a copied row opens nothing.
//
// server/plaid.js holds everything about the provider itself.

import * as plaid from "./plaid.js";

const { ProviderError } = plaid;

// ---- Keeping the provider's key ----------------------------------------------

const b64 = (bytes) => btoa(String.fromCharCode(...bytes));
const unb64 = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

async function sealingKey(env) {
  let raw;
  try { raw = unb64(String(env.BANK_TOKEN_KEY || "").trim()); } catch { raw = new Uint8Array(); }
  if (raw.length !== 32) throw new ProviderError("setup", "NO_SEALING_KEY");
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}
const owner = (account, connection) => new TextEncoder().encode(`${account}|${connection}`);

export async function seal(env, text, account, connection) {
  const key = await sealingKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const out = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: owner(account, connection) }, key, new TextEncoder().encode(text));
  return `v1.${b64(iv)}.${b64(new Uint8Array(out))}`;
}
export async function unseal(env, sealed, account, connection) {
  const key = await sealingKey(env);
  const [version, iv, body] = String(sealed || "").split(".");
  if (version !== "v1" || !iv || !body) throw new ProviderError("setup", "UNREADABLE_KEY");
  try {
    const out = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(iv), additionalData: owner(account, connection) }, key, unb64(body));
    return new TextDecoder().decode(out);
  } catch { throw new ProviderError("setup", "UNREADABLE_KEY"); }
}

// ---- The database, as the person asking ----------------------------------------

class DbError extends Error {
  constructor(status, body) {
    super(body?.message || `database answered ${status}`);
    this.said = body?.message || null;
  }
}
function database(request, { supabaseUrl, anonKey }) {
  const headers = { apikey: anonKey, Authorization: request.headers.get("Authorization") || "", "Content-Type": "application/json" };
  return async (method, path, body, prefer) => {
    const res = await fetch(`${supabaseUrl}/rest/v1/${path}`, {
      method, headers: prefer ? { ...headers, Prefer: prefer } : headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }
    if (!res.ok) throw new DbError(res.status, data);
    return data;
  };
}
const RETURN = "return=representation";

// ---- The four things the app can ask for ----------------------------------------

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const answer = (body, status = 200) => ({ body, status });
const refuse = (error, status) => answer({ error }, status);

async function connection(db, id) {
  if (!UUID.test(id || "")) return null;
  const rows = await db("GET", `bank_connections?id=eq.${id}&select=*`);
  return rows?.[0] || null;
}

async function start({ db, env, account, body, returnTo }) {
  if (body.id) {
    const row = await connection(db, body.id);
    if (!row || !["active", "needs_sign_in"].includes(row.status)) return refuse("not_found", 404);
    if (row.environment !== plaid.environment(env)) return refuse("other_environment", 409);
    const { url } = await plaid.startLink(env, { returnTo, key: await unseal(env, row.sealed, account, row.id), pick: body.pick === true });
    return answer({ id: row.id, url });
  }
  const environment = plaid.environment(env);
  if (environment === "production" && (await db("POST", "rpc/bank_slots_used", {})) >= plaid.MAX_CONNECTIONS) return refuse("no_slots", 409);
  // A sign-in page left open is only good for half an hour, so one from
  // yesterday can never finish.
  await db("DELETE", `bank_connections?status=eq.linking&created_at=lt.${new Date(Date.now() - 24 * 3600_000).toISOString()}`);
  const id = crypto.randomUUID();
  // Sealed before the provider is asked, so a missing secret stops here
  // rather than after the person has signed in to their bank.
  await sealingKey(env);
  const link = await plaid.startLink(env, { returnTo, investOnly: body.kind === "investments" });
  await db("POST", "bank_connections", { id, environment, status: "linking", sealed: await seal(env, link.session, account, id) });
  return answer({ id, url: link.url, environment });
}

async function finish({ db, env, account, body }) {
  const row = await connection(db, body.id);
  if (!row) return refuse("not_found", 404);
  if (row.status !== "linking") return answer({ state: "connected", id: row.id });
  if (row.environment !== plaid.environment(env)) return refuse("other_environment", 409);
  const { done, tried } = await plaid.finishLink(env, await unseal(env, row.sealed, account, row.id));
  if (!done.length) return answer({ state: tried ? "not_connected" : "waiting" });

  // Each of these has already used up one of the ten, so losing its key here
  // would waste it for good. Saving is tried again before giving up, and only
  // while the row is still waiting, so a second device finishing the same
  // sign-in changes nothing.
  const [first, ...rest] = done;
  const save = async (fn) => {
    for (let i = 0; ; i++) {
      try { return await fn(); }
      catch (err) { if (i >= 3) throw err; await new Promise((r) => setTimeout(r, 200 * (i + 1))); }
    }
  };
  const sealed = await seal(env, first.key, account, row.id);
  await save(() => db("PATCH", `bank_connections?id=eq.${row.id}&status=eq.linking`,
    { status: "active", sealed, institution: first.institution, bank_ref: first.ref }));
  for (const extra of rest) {
    const id = crypto.randomUUID();
    const kept = await seal(env, extra.key, account, id);
    await save(() => db("POST", "bank_connections",
      { id, environment: row.environment, status: "active", sealed: kept, institution: extra.institution, bank_ref: extra.ref }));
  }
  return answer({ state: "connected", id: row.id });
}

const FIRST_READ_MS = 10 * 60 * 1000;
async function sync({ db, env, account, body }) {
  const row = await connection(db, body.id);
  if (!row || !["active", "needs_sign_in"].includes(row.status)) return refuse("not_found", 404);
  if (row.environment !== plaid.environment(env)) return refuse("other_environment", 409);
  let got;
  try {
    got = await plaid.fetchChanges(env, await unseal(env, row.sealed, account, row.id), row.sync_cursor, !(Date.now() - Date.parse(row.created_at) > FIRST_READ_MS));
  } catch (err) {
    if (err instanceof ProviderError && (err.kind === "sign_in_needed" || err.kind === "gone")) {
      if (row.status !== "needs_sign_in") await db("PATCH", `bank_connections?id=eq.${row.id}`, { status: "needs_sign_in" });
      return answer({ state: "needs_sign_in" });
    }
    throw err;
  }
  // Just connected, and the provider has not fetched anything yet. Nothing is
  // kept until it has: an account matched up before its first purchases arrive
  // would count them a second time on top of a balance that includes them.
  if (!got.ready) return answer({ state: "getting_ready" });
  try {
    const waiting = await db("POST", "rpc/bank_sync_store", {
      p_connection: row.id, p_from: row.sync_cursor, p_to: got.cursor, p_pending: got.pending,
      p_accounts: got.accounts.map((a) => (a.holdings ? { ...a, holdings: fewEnough(a.holdings) } : a)), p_changed: got.changed, p_removed: got.removed,
    });
    return answer({ state: "done", waiting, shared: got.shared });
  } catch (err) {
    // Another device finished a check while this one was reading.
    if (err instanceof DbError && err.said === "bank_stale") return answer({ state: "done" });
    throw err;
  }
}

// An account can hold more things than are worth a line each (one that buys a
// whole index share by share has hundreds). Past this many, the smallest become
// one line, so the total is still right.
const MOST_HOLDINGS = 200;
export function fewEnough(holdings) {
  if (holdings.length <= MOST_HOLDINGS) return holdings;
  const plain = (h) => h.value != null && h.value >= 0 && h.currency === "USD";
  const odd = holdings.filter((h) => !plain(h)).slice(0, 50);
  const sorted = holdings.filter(plain).sort((a, b) => b.value - a.value);
  const rest = sorted.slice(MOST_HOLDINGS - 1);
  if (rest.length < 2) return [...sorted, ...odd];
  const total = (k) => (rest.some((h) => h[k] == null) ? null : rest.reduce((s, h) => s + h[k], 0));
  return [...sorted.slice(0, MOST_HOLDINGS - 1), ...odd,
    { ref: "rest", symbol: null, name: `${rest.length} smaller holdings`, kind: "other", quantity: null, cost: total("cost"), value: total("value"), currency: "USD" }];
}

async function remove({ db, env, account, body }) {
  const row = await connection(db, body.id);
  if (!row || row.status === "removed") return answer({ state: "removed", told_bank: true });
  if (row.status === "linking") {
    await db("DELETE", `bank_connections?id=eq.${row.id}&status=eq.linking`);
    return answer({ state: "removed", told_bank: true });
  }
  // The provider first, so a failure leaves the connection here to try again
  // rather than forgotten here and still live there. The one exception is a key
  // that can no longer be used from here at all, where waiting would mean the
  // person could never remove it; they are told to finish it at the provider.
  // A made-up bank left over from practising has nothing to be told: it is not
  // a real connection, and the real environment's keys can't reach it.
  let toldBank = true;
  const practice = row.environment === "sandbox" && plaid.environment(env) === "production";
  try { if (!practice) await plaid.forget(env, await unseal(env, row.sealed, account, row.id)); }
  catch (err) {
    if (!(err instanceof ProviderError)) throw err;
    if (err.kind === "gone") toldBank = true;
    else if (err.code === "UNREADABLE_KEY" || row.environment !== plaid.environment(env)) toldBank = false;
    else throw err;
  }
  // The row stays, emptied, because the provider still counts it. What it
  // brought in goes; purchases already added are ordinary records and stay.
  await db("PATCH", `bank_connections?id=eq.${row.id}`, { status: "removed", sealed: "", sync_cursor: null, pending_count: 0 });
  await db("DELETE", `bank_accounts?connection_id=eq.${row.id}`);
  return answer({ state: "removed", told_bank: toldBank });
}

const ROUTES = { start, finish, sync, remove };

export async function handleBankRequest(action, request, env, { account, supabaseUrl, anonKey }) {
  const run = Object.hasOwn(ROUTES, action) ? ROUTES[action] : null;
  if (!run) return refuse("not_found", 404);
  if (request.method !== "POST") return refuse("use_post", 405);
  const body = await request.json().catch(() => null);
  if (!body || typeof body !== "object") return refuse("bad_request", 400);
  const db = database(request, { supabaseUrl, anonKey });
  try {
    const allowed = await db("GET", "bank_access?select=user_id&limit=1");
    if (!allowed?.length) return refuse("not_allowed", 403);
    return await run({ db, env, account, body, returnTo: `${new URL(request.url).origin}/bank-done.html` });
  } catch (err) {
    // The log gets the provider's code and its reference for asking them about
    // it. Never a key, a name or an amount.
    if (err instanceof ProviderError) {
      console.error(`bank ${action}: ${err.code}${err.ref ? ` (${err.ref})` : ""}`);
      const status = { setup: 503, busy: 503 }[err.kind] || 502;
      // Its code goes back too, so a problem can be fixed from what the screen
      // says. It is one of the provider's fixed words, never anything of theirs
      // or the person's.
      const reason = /^[A-Z0-9_]{1,60}$/.test(err.code || "") ? err.code : undefined;
      return answer({ error: err.kind, reason }, status);
    }
    console.error(`bank ${action}: ${err instanceof DbError ? "the database refused a request" : err?.name || "error"}`);
    return refuse("other", 502);
  }
}
