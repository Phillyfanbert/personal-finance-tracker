// /api/bank/* (worker.js, server/bank.js, server/plaid.js) run for real against
// a made-up Plaid and a made-up database. Every key, token and purchase here is
// invented. What matters most: a bank's key is never stored or sent in the
// clear, only allowed accounts get in, and a connection already used up is
// never lost.

import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { seal, unseal } from "../server/bank.js";

const KEY = Buffer.alloc(32, 7).toString("base64");
const env = { PLAID_CLIENT_ID: "client", PLAID_SECRET: "shh", BANK_TOKEN_KEY: KEY, PLAID_ENV: "sandbox", ASSETS: { fetch: async () => new Response("page") } };
const ACCESS = "access-sandbox-made-up";

// Each test starts an hour after the last, so the per-account limit (its own
// test, at the end) never carries over from one to the next.
let hours = 0;
const realNow = Date.now;
Date.now = () => realNow() + hours * 3600_000;

let db, plaid, calls, failPatch;
function reset() {
  hours++;
  db = { bank_access: [{ user_id: "user-a" }], bank_connections: [] };
  calls = [];
  failPatch = 0;
  plaid = {
    "/link/token/create": () => ({ link_token: "link-1", hosted_link_url: "https://secure.plaid.com/hl/1" }),
    "/link/token/get": () => ({ link_sessions: [{ finished_at: "x", results: { item_add_results: [{ public_token: "public-1", institution: { name: "Made Up Bank" } }] } }] }),
    "/item/public_token/exchange": () => ({ access_token: ACCESS, item_id: "item-1" }),
    "/transactions/sync": () => ({ accounts: [], added: [], modified: [], removed: [], next_cursor: "c1", has_more: false, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE" }),
    "/accounts/get": () => ({ accounts: [] }),
    "/item/remove": () => ({}),
  };
}
const plaidError = (code, status = 400) => () => { throw { code, status }; };
const reply = (body, status = 200) => new Response(body == null ? "" : JSON.stringify(body), { status: status === 204 ? 200 : status });

globalThis.fetch = async (input, opts = {}) => {
  const url = new URL(String(input));
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ host: url.host, path: url.pathname, method: opts.method || "GET", body, query: url.search });
  if (url.pathname === "/auth/v1/user") {
    const t = (opts.headers?.Authorization || "").replace("Bearer ", "");
    return t.startsWith("ok-") ? reply({ id: `user-${t.slice(3)}` }) : reply({}, 401);
  }
  if (url.host.endsWith("plaid.com")) {
    try { return reply(plaid[url.pathname](body)); }
    catch (e) { if (!e.code) throw e; return reply({ error_code: e.code, request_id: "req" }, e.status); }
  }
  const table = url.pathname.replace("/rest/v1/", "");
  const user = `user-${(opts.headers.Authorization || "").replace("Bearer ok-", "")}`;
  if (table === "bank_access") return reply(db.bank_access.filter((r) => r.user_id === user));
  if (table === "rpc/bank_slots_used") return reply(db.slots ?? 0);
  if (table === "rpc/bank_sync_store") return db.stale ? reply({ message: "bank_stale" }, 400) : reply(3);
  if (table === "bank_accounts") return reply([], 204);
  const id = url.searchParams.get("id")?.slice(3), status = url.searchParams.get("status")?.slice(3);
  const hit = db.bank_connections.filter((r) => r.user_id === user && (!id || r.id === id) && (!status || r.status === status));
  if (opts.method === "POST") { db.bank_connections.push({ sync_cursor: null, ...body, user_id: user }); return reply(null, 201); }
  if (opts.method === "PATCH") {
    if (failPatch-- > 0) return reply({ message: "down" }, 500);
    hit.forEach((r) => Object.assign(r, body)); return reply(null, 204);
  }
  if (opts.method === "DELETE") { if (id) db.bank_connections = db.bank_connections.filter((r) => !hit.includes(r)); return reply(null, 204); }
  return reply(hit);
};

let ip = 0;
async function ask(action, body, { token = "ok-a", method = "POST", e = env } = {}) {
  const res = await worker.fetch(new Request(`https://app.example/api/bank/${action}`, {
    method, headers: { Authorization: `Bearer ${token}`, "CF-Connecting-IP": `10.1.${++ip >> 8}.${ip & 255}` },
    body: method === "POST" ? JSON.stringify(body ?? {}) : undefined,
  }), e);
  return { status: res.status, body: await res.json() };
}
async function connect() {
  const { body } = await ask("start");
  await ask("finish", { id: body.id });
  return db.bank_connections.find((r) => r.id === body.id);
}
const quiet = (fn) => async () => { const was = console.error; console.error = () => {}; try { await fn(); } finally { console.error = was; } };

test("a sealed key opens only for the same person, the same connection and the same secret", async () => {
  const sealed = await seal(env, ACCESS, "user-a", "c1");
  assert.ok(!sealed.includes(ACCESS));
  assert.notEqual(sealed, await seal(env, ACCESS, "user-a", "c1"), "the same key must not seal to the same text twice");
  assert.equal(await unseal(env, sealed, "user-a", "c1"), ACCESS);
  await assert.rejects(unseal(env, sealed, "user-b", "c1"));
  await assert.rejects(unseal(env, sealed, "user-a", "c2"));
  await assert.rejects(unseal({ BANK_TOKEN_KEY: Buffer.alloc(32, 8).toString("base64") }, sealed, "user-a", "c1"));
  await assert.rejects(seal({ BANK_TOKEN_KEY: "short" }, ACCESS, "user-a", "c1"));
});

test("only a signed-in account on the list gets in, and only by POST", async () => {
  reset();
  assert.equal((await ask("start", {}, { token: "nope" })).status, 401);
  assert.equal((await ask("start", {}, { token: "ok-b" })).status, 403);
  assert.equal((await ask("start", null, { method: "GET" })).status, 405);
  assert.equal((await ask("constructor")).status, 404);
  assert.ok(!calls.some((c) => c.host.endsWith("plaid.com")), "a refused request still reached the bank service");
});

test("connecting stores the key sealed, and no answer ever carries it", async () => {
  reset();
  const start = await ask("start");
  assert.equal(start.body.url, "https://secure.plaid.com/hl/1");
  const sent = calls.find((c) => c.path === "/link/token/create").body;
  assert.deepEqual(sent.products, ["transactions"], "anything but transactions could do more than read");
  assert.equal(sent.hosted_link.completion_redirect_uri, "https://app.example/bank-done.html");
  assert.doesNotMatch(JSON.stringify(sent), /user-a|@/, "the bank service was told who this is");
  const done = await ask("finish", { id: start.body.id });
  assert.equal(done.body.state, "connected");
  const row = db.bank_connections[0];
  assert.equal(row.status, "active");
  assert.equal(row.institution, "Made Up Bank");
  assert.equal(await unseal(env, row.sealed, "user-a", row.id), ACCESS);
  const seen = JSON.stringify([start.body, done.body, db, calls.filter((c) => !c.host.endsWith("plaid.com"))]);
  assert.ok(!seen.includes(ACCESS) && !seen.includes("public-1"), "the key left the server in the clear");
});

test("a second finish, or one before the sign-in is over, connects nothing new", async () => {
  reset();
  const { body } = await ask("start");
  plaid["/link/token/get"] = () => ({ link_sessions: [] });
  assert.equal((await ask("finish", { id: body.id })).body.state, "waiting");
  plaid["/link/token/get"] = () => ({ link_sessions: [{ finished_at: "x", results: {} }] });
  assert.equal((await ask("finish", { id: body.id })).body.state, "not_connected");
  reset();
  const row = await connect();
  calls = [];
  assert.equal((await ask("finish", { id: row.id })).body.state, "connected");
  assert.ok(!calls.some((c) => c.path === "/item/public_token/exchange"));
});

test("a connection already used up is saved again when the database stumbles", quiet(async () => {
  reset();
  const { body } = await ask("start");
  failPatch = 2;
  assert.equal((await ask("finish", { id: body.id })).body.state, "connected");
  assert.equal(await unseal(env, db.bank_connections[0].sealed, "user-a", body.id), ACCESS);
}));

test("two banks signed in to at once are both kept", async () => {
  reset();
  let n = 0;
  plaid["/link/token/get"] = () => ({ link_sessions: [{ results: { item_add_results: [{ public_token: "p1" }, { public_token: "p2" }] } }] });
  plaid["/item/public_token/exchange"] = () => ({ access_token: `access-${++n}`, item_id: `item-${n}` });
  await connect();
  const keys = await Promise.all(db.bank_connections.map((r) => unseal(env, r.sealed, "user-a", r.id)));
  assert.deepEqual(keys, ["access-1", "access-2"]);
});

test("one person can't use another's connection", async () => {
  reset();
  db.bank_access.push({ user_id: "user-b" });
  const row = await connect();
  for (const action of ["sync", "remove", "start"]) {
    const r = await ask(action, { id: row.id }, { token: "ok-b" });
    if (action === "remove") assert.equal(row.status, "active"); else assert.equal(r.status, 404);
  }
  assert.ok(!calls.some((c) => c.path === "/item/remove"));
});

test("a check reads every page, keeps only finished US dollar purchases, and says where it started", async () => {
  reset();
  const row = await connect();
  const tx = (id, over = {}) => ({ transaction_id: id, account_id: "acc", amount: 12.5, date: "2031-03-04", authorized_date: "2031-03-02", name: "SHOP 1", merchant_name: "Shop", pending: false, iso_currency_code: "USD", personal_finance_category: { primary: "FOOD_AND_DRINK", detailed: "FOOD_AND_DRINK_COFFEE" }, ...over });
  const pages = [
    { added: [tx("a"), tx("b", { pending: true }), tx("eur", { iso_currency_code: "EUR" })], modified: [], removed: [], next_cursor: "c1", has_more: true,
      accounts: [{ account_id: "acc", type: "credit", subtype: "credit card", name: "Card", mask: "1234", balances: { current: 40, iso_currency_code: "USD" } }, { account_id: "inv", type: "investment", balances: {} }] },
    { added: [tx("c")], modified: [tx("a", { amount: 14 })], removed: [{ transaction_id: "z" }, { transaction_id: "c" }], next_cursor: "c2", has_more: false, accounts: [], transactions_update_status: "HISTORICAL_UPDATE_COMPLETE" },
  ];
  let i = 0;
  plaid["/transactions/sync"] = () => pages[i++];
  const r = await ask("sync", { id: row.id });
  assert.deepEqual(r.body, { state: "done", waiting: 3, shared: null });
  const stored = calls.find((c) => c.path.endsWith("bank_sync_store")).body;
  assert.equal(stored.p_from, null);
  assert.equal(stored.p_to, "c2");
  assert.equal(stored.p_pending, 1);
  assert.deepEqual(stored.p_changed, [{ bank_ref: "a", account: "acc", posted_on: "2031-03-04", bought_on: "2031-03-02", name: "SHOP 1", merchant: "Shop", amount: 14, category: "FOOD_AND_DRINK_COFFEE" }]);
  assert.deepEqual(stored.p_removed, ["z", "c"]);
  assert.deepEqual(stored.p_accounts, [{ bank_ref: "acc", name: "Card", mask: "1234", side: "debt", subtype: "credit card", currency: "USD", balance: 40 }]);
  // The next check carries on from the place this one got to, and says so.
  row.sync_cursor = "c2";
  plaid["/transactions/sync"] = (asked) => { assert.equal(asked.cursor, "c2"); return { accounts: [], added: [], modified: [], removed: [], next_cursor: "c3", has_more: false }; };
  await ask("sync", { id: row.id });
  assert.equal(calls.filter((c) => c.path.endsWith("bank_sync_store")).at(-1).body.p_from, "c2");
});

test("every account the person shared is stored, used lately or not", async () => {
  const acct = (id, type, current) => ({ account_id: id, type, name: id, balances: { current, iso_currency_code: "USD" } });
  const tx = (id, account_id) => ({ transaction_id: id, account_id, amount: 5, date: "2031-03-04", name: "SHOP", pending: false, iso_currency_code: "USD" });
  const page = (over) => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [], transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", ...over });
  const read = async (pages, everything) => {
    reset();
    const row = await connect();
    let i = 0;
    plaid["/transactions/sync"] = () => pages[i++];
    plaid["/accounts/get"] = everything;
    const { body } = await ask("sync", { id: row.id });
    const stored = calls.find((c) => c.path.endsWith("bank_sync_store"))?.body;
    return { state: body.state, asked: calls.filter((c) => c.path === "/accounts/get").length,
      accounts: stored?.p_accounts.map((a) => [a.bank_ref, a.balance]), changed: stored?.p_changed.map((c) => c.account) };
  };
  // Plaid names only the accounts with something on that page.
  const pages = [page({ added: [tx("1", "chk")], accounts: [acct("chk", "depository", 10)], has_more: true }), page({ added: [tx("2", "sav")], accounts: [acct("sav", "depository", 20)] })];
  assert.deepEqual(await read(pages, () => ({ accounts: [acct("chk", "depository", 11), acct("sav", "depository", 20), acct("card", "credit", 0)] })),
    { state: "done", asked: 1, accounts: [["chk", 11], ["sav", 20], ["card", 0]], changed: ["chk", "sav"] }, "the unused card too, and today's balance");
  // Failing to get the full list still keeps every purchase and its account.
  assert.deepEqual(await read(pages, plaidError("INTERNAL_SERVER_ERROR", 500)),
    { state: "done", asked: 1, accounts: [["chk", 10], ["sav", 20]], changed: ["chk", "sav"] });
  assert.equal((await read([page({ transactions_update_status: "NOT_READY" })], () => ({ accounts: [] }))).asked, 0);
});

test("adding an account uses the connection already there, and asks to choose accounts only then", async () => {
  reset();
  const row = await connect();
  const sent = async (body) => { calls = []; await ask("start", body); return calls.find((c) => c.path === "/link/token/create").body; };
  const add = await sent({ id: row.id, pick: true });
  assert.equal(add.access_token, ACCESS);
  assert.deepEqual(add.update, { account_selection_enabled: true });
  assert.deepEqual(add.account_filters.credit, { account_subtypes: ["credit card"] });
  assert.equal(add.products, undefined, "Plaid refuses products on a connection already made");
  const again = await sent({ id: row.id });
  assert.equal(again.update, undefined);
  assert.equal(again.account_filters, undefined, "Plaid refuses it without the choice of accounts");
  assert.equal(db.bank_connections.length, 1, "no second connection");
  // What is shared today comes back, so an account unticked by mistake is seen.
  plaid["/accounts/get"] = () => ({ accounts: [{ account_id: "card", type: "credit", balances: { current: 1 } }] });
  assert.deepEqual((await ask("sync", { id: row.id })).body.shared, ["card"]);
  plaid["/accounts/get"] = plaidError("INTERNAL_SERVER_ERROR", 500);
  assert.equal((await ask("sync", { id: row.id })).body.shared, null, "not known is not nothing");
});

test("pages that shift while being read are read again from the start", async () => {
  reset();
  const row = await connect();
  const cursors = [];
  let n = 0;
  plaid["/transactions/sync"] = (body) => {
    cursors.push(body.cursor ?? null);
    if (++n === 2) throw { code: "TRANSACTIONS_SYNC_MUTATION_DURING_PAGINATION", status: 400 };
    return { added: [], modified: [], removed: [], next_cursor: "p", has_more: n === 1, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE" };
  };
  assert.equal((await ask("sync", { id: row.id })).body.state, "done");
  assert.deepEqual(cursors, [null, "p", null]);
});

test("nothing is stored until the bank's first purchases have arrived", async () => {
  reset();
  const row = await connect();
  plaid["/transactions/sync"] = () => ({ accounts: [{ account_id: "a", type: "depository", balances: { current: 5 } }], added: [], modified: [], removed: [], next_cursor: "", has_more: false, transactions_update_status: "NOT_READY" });
  assert.equal((await ask("sync", { id: row.id })).body.state, "getting_ready");
  assert.ok(!calls.some((c) => c.path.endsWith("bank_sync_store")));
});

test("a bank that wants a new sign-in is marked so, and signing in again reuses the connection", async () => {
  reset();
  const row = await connect();
  plaid["/transactions/sync"] = plaidError("ITEM_LOGIN_REQUIRED");
  assert.equal((await ask("sync", { id: row.id })).body.state, "needs_sign_in");
  assert.equal(row.status, "needs_sign_in");
  await ask("start", { id: row.id });
  const again = calls.filter((c) => c.path === "/link/token/create").at(-1).body;
  assert.equal(again.access_token, ACCESS);
  assert.equal(again.products, undefined);
  assert.equal(db.bank_connections.length, 1);
});

test("another device finishing first is not an error", async () => {
  reset();
  const row = await connect();
  db.stale = true;
  assert.deepEqual((await ask("sync", { id: row.id })).body, { state: "done" });
});

test("disconnecting tells the provider first, and a failure there changes nothing here", quiet(async () => {
  reset();
  const row = await connect();
  plaid["/item/remove"] = plaidError("INTERNAL_SERVER_ERROR", 500);
  assert.equal((await ask("remove", { id: row.id })).body.error, "busy");
  assert.equal(row.status, "active");
  plaid["/item/remove"] = () => ({});
  assert.deepEqual((await ask("remove", { id: row.id })).body, { state: "removed", told_bank: true });
  assert.equal(row.status, "removed");
  assert.equal(row.sealed, "");
}));

test("the tenth real connection is the last one, and practice ones do not count", async () => {
  reset();
  db.slots = 10;
  assert.equal((await ask("start")).status, 200);
  calls = [];
  const r = await ask("start", {}, { e: { ...env, PLAID_ENV: "production" } });
  assert.equal(r.body.error, "no_slots");
  assert.ok(!calls.some((c) => c.host.endsWith("plaid.com")));
});

test("a practice connection is never read as a real one", async () => {
  reset();
  const row = await connect();
  calls = [];
  assert.equal((await ask("sync", { id: row.id }, { e: { ...env, PLAID_ENV: "production" } })).body.error, "other_environment");
  assert.ok(!calls.some((c) => c.host.endsWith("plaid.com")));
});

test("the app connects real banks unless told otherwise", async () => {
  reset();
  const r = await ask("start", {}, { e: { ...env, PLAID_ENV: undefined } });
  assert.equal(r.body.environment, "production");
  assert.equal(db.bank_connections[0].environment, "production");
  assert.deepEqual(calls.filter((c) => c.host.endsWith("plaid.com")).map((c) => c.host), ["production.plaid.com"]);
});

test("a practice connection can still be removed once the app is on real banks", async () => {
  reset();
  const row = await connect();
  calls = [];
  assert.deepEqual((await ask("remove", { id: row.id }, { e: { ...env, PLAID_ENV: undefined } })).body, { state: "removed", told_bank: true });
  assert.equal(row.status, "removed");
  assert.ok(!calls.some((c) => c.host.endsWith("plaid.com")), "the real service is never asked about a made-up bank");
});

test("a refused key comes back with the provider's own reason, and nothing else from it", quiet(async () => {
  reset();
  plaid["/link/token/create"] = plaidError("INVALID_API_KEYS");
  assert.deepEqual((await ask("start")).body, { error: "setup", reason: "INVALID_API_KEYS" });
  plaid["/link/token/create"] = plaidError("Account 1234 of <someone>");
  assert.deepEqual((await ask("start")).body, { error: "other" });
}));

test("without its secrets it says so before anyone signs in to anything", quiet(async () => {
  reset();
  assert.equal((await ask("start", {}, { e: { ...env, BANK_TOKEN_KEY: undefined } })).body.error, "setup");
  assert.ok(!calls.some((c) => c.host.endsWith("plaid.com")));
  assert.equal((await ask("start", {}, { e: { ...env, PLAID_SECRET: undefined } })).body.error, "setup");
  assert.equal(db.bank_connections.length, 0);
}));

test("what goes to the log names no key, account or purchase", async () => {
  reset();
  const row = await connect();
  plaid["/transactions/sync"] = plaidError("SOMETHING_NEW");
  const was = console.error, lines = [];
  console.error = (...a) => lines.push(a.join(" "));
  try { await ask("sync", { id: row.id }); } finally { console.error = was; }
  assert.deepEqual(lines, ["bank sync: SOMETHING_NEW (req)"]);
});

test("one account can't use up the bank service", async () => {
  reset();
  const statuses = [];
  db.bank_access.push({ user_id: "user-flood" });
  for (let i = 0; i < 45; i++) statuses.push((await ask("sync", { id: "x" }, { token: "ok-flood" })).status);
  assert.equal(statuses.filter((s) => s === 429).length, 5);
});
