// /api/bank/* (worker.js, server/bank.js, server/plaid.js) run for real against
// a made-up Plaid and a made-up database. Every key, token and purchase here is
// invented. What matters most: a bank's key is never stored or sent in the
// clear, only allowed accounts get in, and a connection already used up is
// never lost.

import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../worker.js";
import { seal, unseal, fewEnough } from "../server/bank.js";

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
    "/transactions/get": plaidError("PRODUCT_NOT_READY"),
    "/accounts/get": () => ({ accounts: [] }),
    "/item/remove": () => ({}),
    "/investments/holdings/get": () => ({ accounts: [], holdings: [], securities: [] }),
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
  assert.deepEqual([sent.products, sent.optional_products], [["transactions"], ["investments"]], "anything but these could do more than read, or cost money");
  assert.equal(sent.account_filters, undefined, "naming some kinds of account leaves out the rest, so one company would need two connections");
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
      accounts: [{ account_id: "acc", type: "credit", subtype: "credit card", name: "Card", mask: "1234", balances: { current: 40, iso_currency_code: "USD" } }, { account_id: "odd", type: "other", balances: {} }] },
    { added: [tx("c")], modified: [tx("a", { amount: 14 })], removed: [{ transaction_id: "z" }, { transaction_id: "c" }], next_cursor: "c2", has_more: false, accounts: [], transactions_update_status: "HISTORICAL_UPDATE_COMPLETE" },
  ];
  let i = 0;
  plaid["/transactions/sync"] = () => pages[i++];
  plaid["/accounts/get"] = () => ({ accounts: [] });
  const r = await ask("sync", { id: row.id });
  assert.deepEqual(r.body, { state: "done", waiting: 3, shared: null });
  const stored = calls.find((c) => c.path.endsWith("bank_sync_store")).body;
  assert.equal(stored.p_from, null);
  assert.equal(stored.p_to, "c2");
  assert.equal(stored.p_pending, null, "a pending list that could not be read is left as it was, and stops nothing else");
  assert.deepEqual(stored.p_changed, [{ bank_ref: "a", account: "acc", posted_on: "2031-03-04", bought_on: "2031-03-02", name: "SHOP 1", merchant: "Shop", amount: 14, category: "FOOD_AND_DRINK_COFFEE" }]);
  assert.deepEqual(stored.p_removed, ["z", "c"]);
  assert.deepEqual(stored.p_accounts, [{ bank_ref: "acc", name: "Card", mask: "1234", side: "debt", subtype: "credit card", currency: "USD", balance: 40, unread: null }]);
  // The next check carries on from the place this one got to, and says so.
  row.sync_cursor = "c2";
  plaid["/transactions/sync"] = (asked) => { assert.equal(asked.cursor, "c2"); return { accounts: [], added: [], modified: [], removed: [], next_cursor: "c3", has_more: false }; };
  await ask("sync", { id: row.id });
  assert.equal(calls.filter((c) => c.path.endsWith("bank_sync_store")).at(-1).body.p_from, "c2");
});

test("what is still pending is sent by name, apart from the finished ones", async () => {
  reset();
  const row = await connect();
  const acct = (id, type) => ({ account_id: id, type, name: id, balances: { current: 1, iso_currency_code: "USD" } });
  const tx = (id, over = {}) => ({ transaction_id: id, account_id: "chk", amount: 5, date: "2031-03-04", name: "SHOP", merchant_name: "Shop", pending: true, iso_currency_code: "USD", personal_finance_category: { detailed: "FOOD_AND_DRINK_COFFEE" }, ...over });
  const all = [tx("p1"), tx("done", { pending: false }), tx("p2", { account_id: "card", date: "2031-03-06", name: "x".repeat(300), merchant_name: null, amount: -9 }),
    tx("p3", { date: "2031-03-05" }), tx("eur", { iso_currency_code: "EUR" }), tx("zero", { amount: 0 }), tx("loan", { account_id: "car" })];
  const asks = [];
  plaid["/accounts/get"] = () => ({ accounts: [acct("chk", "depository"), acct("card", "credit"), acct("car", "loan"), acct("brk", "investment")] });
  plaid["/transactions/sync"] = () => ({ accounts: [], added: [tx("p1"), tx("done", { pending: false })], modified: [], removed: [], next_cursor: "c", has_more: false });
  // Two answers at a time, however many are asked for: every one has to be fetched.
  plaid["/transactions/get"] = (b) => { asks.push(b); return { transactions: all.slice(b.options.offset, b.options.offset + 2), total_transactions: all.length }; };
  await ask("sync", { id: row.id });
  const { p_accounts, p_changed, p_pending } = stored();
  const of = Object.fromEntries(p_accounts.map((a) => [a.bank_ref, a.pending]));
  assert.deepEqual(of.chk, [{ ref: "p3", date: "2031-03-05", name: "SHOP", merchant: "Shop", amount: 5, category: "FOOD_AND_DRINK_COFFEE" }, { ref: "p1", date: "2031-03-04", name: "SHOP", merchant: "Shop", amount: 5, category: "FOOD_AND_DRINK_COFFEE" }]);
  assert.deepEqual([of.card.length, of.card[0].name.length, of.card[0].amount], [1, 200, -9]);
  assert.deepEqual([of.car, of.brk], [undefined, undefined], "a loan and an investment account have none");
  assert.deepEqual(p_changed.map((c) => c.bank_ref), ["done"], "only a finished one can be saved");
  assert.equal(p_pending, 4);
  assert.deepEqual(asks.map((a) => a.options.offset), [0, 2, 4, 6]);
  const days = (Date.parse(asks[0].end_date) - Date.parse(asks[0].start_date)) / 86400000;
  assert.equal(days, 21);
  // Nothing pending any more is an answer; a failure is not one.
  plaid["/transactions/get"] = () => ({ transactions: [], total_transactions: 0 });
  await ask("sync", { id: row.id });
  assert.deepEqual([stored().p_accounts.find((a) => a.bank_ref === "chk").pending, stored().p_pending], [[], 0]);
  plaid["/transactions/get"] = plaidError("INTERNAL_SERVER_ERROR", 500);
  assert.equal((await ask("sync", { id: row.id })).body.state, "done");
  assert.ok(!("pending" in stored().p_accounts.find((a) => a.bank_ref === "chk")));
});

test("every account the person shared is stored, used lately or not", async () => {
  const acct = (id, type, current) => ({ account_id: id, type, name: id, balances: { current, iso_currency_code: "USD" } });
  const tx = (id, account_id) => ({ transaction_id: id, account_id, amount: 5, date: "2031-03-04", name: "SHOP", pending: false, iso_currency_code: "USD" });
  const page = (over) => ({ added: [], modified: [], removed: [], next_cursor: "c", has_more: false, accounts: [], transactions_update_status: "HISTORICAL_UPDATE_COMPLETE", ...over });
  const read = async (pages, everything, cursor = null) => {
    reset();
    const row = await connect();
    row.sync_cursor = cursor;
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
    { state: "done", asked: 1, accounts: [["chk", 10], ["sav", 20], ["card", 0]], changed: ["chk", "sav"] }, "the unused card too, and the balance read last");
  // Failing to get the full list still keeps every purchase and its account,
  // except the first time, when what is left out would never be noticed.
  assert.deepEqual(await read(pages, plaidError("INTERNAL_SERVER_ERROR", 500)), { state: undefined, asked: 1, accounts: undefined, changed: undefined });
  assert.deepEqual(await read(pages, plaidError("INTERNAL_SERVER_ERROR", 500), "c0"),
    { state: "done", asked: 1, accounts: [["chk", 10], ["sav", 20]], changed: ["chk", "sav"] });
  // An empty answer is not "no accounts": the purchases are still asked for.
  assert.deepEqual((await read(pages, () => ({ accounts: [] }))).changed, ["chk", "sav"]);
});

test("adding an account of any kind uses the connection already there, and asks to choose accounts only then", quiet(async () => {
  reset();
  const row = await connect();
  const sent = async (body) => { calls = []; await ask("start", body); return calls.filter((c) => c.path === "/link/token/create").at(-1).body; };
  const add = await sent({ id: row.id, pick: true });
  assert.equal(add.access_token, ACCESS);
  assert.deepEqual(add.update, { account_selection_enabled: true });
  assert.equal(add.account_filters, undefined, "it would hide every other kind of account");
  assert.equal(add.products, undefined, "Plaid refuses products on a connection already made");
  const again = await sent({ id: row.id });
  assert.equal(again.update, undefined);
  // One connected for its card alone never agreed to share investments, so that
  // is asked for as well, but only what is missing.
  const more = async (products, over = {}) => {
    plaid["/accounts/get"] = () => ({ accounts: [], item: { products, ...over } });
    return (await sent({ id: row.id, pick: true })).additional_consented_products;
  };
  assert.deepEqual(await more(["transactions"]), ["investments"]);
  assert.deepEqual(await more(["investments"]), ["transactions"]);
  assert.equal(await more(["transactions"], { consented_products: ["investments"] }), undefined);
  assert.deepEqual(await more([]), ["transactions", "investments"], "not known is never nothing missing");
  // Nor is a check that failed: one that passes is for trying again, and one
  // that needs a new sign-in is asked for both, since that is what comes next.
  plaid["/accounts/get"] = plaidError("INTERNAL_SERVER_ERROR", 500);
  assert.equal((await ask("start", { id: row.id, pick: true })).status, 503);
  plaid["/accounts/get"] = plaidError("ITEM_LOGIN_REQUIRED");
  assert.deepEqual((await sent({ id: row.id, pick: true })).additional_consented_products, ["transactions", "investments"]);
  // A company that offers no investments refuses the extra: asked without it.
  plaid["/link/token/create"] = (b) => { if (b.additional_consented_products) throw { code: "INVALID_PRODUCT", status: 400 }; return { link_token: "l", hosted_link_url: "https://secure.plaid.com/hl/2" }; };
  assert.equal(await more(["transactions"]), undefined);
  assert.equal((await ask("start", { id: row.id, pick: true })).body.url, "https://secure.plaid.com/hl/2");
  assert.equal(db.bank_connections.length, 1, "no second connection");
  // What is shared today comes back, so an account unticked by mistake is seen.
  plaid["/accounts/get"] = () => ({ accounts: [{ account_id: "card", type: "credit", balances: { current: 1 } }] });
  assert.deepEqual((await ask("sync", { id: row.id })).body.shared, ["card"]);
  plaid["/accounts/get"] = plaidError("INTERNAL_SERVER_ERROR", 500);
  // Nothing has been read from this one before, so what there is to read is not
  // known. Going on said the settings were wrong, or left accounts out.
  assert.deepEqual([(await ask("sync", { id: row.id })).status, (await ask("sync", { id: row.id })).body.error], [503, "busy"]);
  row.sync_cursor = "c0";
  assert.equal((await ask("sync", { id: row.id })).body.shared, null, "not known is not nothing");
}));

const INV = (id, over = {}) => ({ account_id: id, type: "investment", subtype: "brokerage", name: "Individual", mask: "77", balances: { current: 900, iso_currency_code: "USD" }, ...over });
const stored = () => calls.filter((c) => c.path.endsWith("bank_sync_store")).at(-1).body;
// The way round for a company where all the person has is investments.
async function connectInvestments() {
  const { body } = await ask("start", { kind: "investments" });
  const asked = calls.find((c) => c.path === "/link/token/create").body;
  await ask("finish", { id: body.id });
  calls = [];
  return { row: db.bank_connections[0], asked };
}

test("where all there is is investments, they are asked for first, and purchases only if there are any", async () => {
  reset();
  const { row, asked } = await connectInvestments();
  assert.deepEqual([asked.products, asked.optional_products], [["investments"], ["transactions"]]);
  assert.equal(asked.account_filters, undefined, "naming some kinds of account would leave out the rest");
  // Only a retirement plan behind it: asking for purchases would be refused.
  plaid["/accounts/get"] = () => ({ accounts: [INV("k", { subtype: "401k" })], item: { products: ["investments"] } });
  plaid["/transactions/sync"] = plaidError("PRODUCTS_NOT_SUPPORTED");
  assert.equal((await ask("sync", { id: row.id })).body.state, "done");
  assert.ok(!calls.some((c) => c.path === "/transactions/sync"));
  assert.deepEqual(stored().p_accounts.map((a) => [a.bank_ref, a.side, a.holdings]), [["k", "invest", null]], "no answer about it is not an empty account");
  // A cash account the company won't give purchases for: still no reason to ask.
  plaid["/accounts/get"] = () => ({ accounts: [INV("k"), { account_id: "cma", type: "depository", subtype: "cash management", balances: { current: 5 } }], item: { products: ["investments"] } });
  assert.equal((await ask("sync", { id: row.id })).body.state, "done");
  // With a card in the same sign-in, both are read.
  plaid["/accounts/get"] = () => ({ accounts: [INV("k"), { account_id: "card", type: "credit", subtype: "credit card", balances: { current: 40 } }], item: { products: ["investments", "transactions"] } });
  plaid["/transactions/sync"] = () => ({ accounts: [], added: [{ transaction_id: "t", account_id: "card", amount: 9, date: "2031-03-04", iso_currency_code: "USD" }], modified: [], removed: [], next_cursor: "c1", has_more: false });
  const r = await ask("sync", { id: row.id });
  assert.deepEqual(r.body.shared, ["k", "card"]);
  assert.deepEqual([stored().p_changed.length, stored().p_to, stored().p_accounts.map((a) => a.side)], [1, "c1", ["invest", "debt"]]);
});

test("a holding comes through as what it is, and nothing is guessed", async () => {
  reset();
  const { row } = await connectInvestments();
  const h = (security_id, over = {}) => ({ account_id: "i", security_id, quantity: 10, institution_price: 20, institution_value: 200, cost_basis: 150, iso_currency_code: "USD", ...over });
  const sec = (security_id, type, ticker_symbol, over = {}) => ({ security_id, type, ticker_symbol, name: `${security_id} name`, is_cash_equivalent: false, ...over });
  plaid["/accounts/get"] = () => ({ accounts: [INV("i"), INV("empty")], item: { products: ["investments"] } });
  plaid["/investments/holdings/get"] = () => ({
    accounts: [INV("i"), INV("empty")],
    holdings: [h("st"), h("st", { quantity: 5, institution_value: 100, cost_basis: 90 }), h("cls"), h("fund", { cost_basis: null }), h("usd"), h("mm"), h("btc"), h("opt"), h("nyse"), h("rsu", { quantity: 100, vested_quantity: 25, institution_value: 2000, vested_value: 500, cost_basis: 400 }),
      h("eur", { iso_currency_code: "EUR" }), h("coin", { iso_currency_code: null, unofficial_currency_code: "ZZC" }), h("novalue", { institution_value: null, institution_price: null }), h("priced", { institution_value: null }), h("closed", { quantity: 0, institution_value: 0 })],
    securities: [sec("st", "equity", "ZZA"), sec("cls", "equity", "ZZB/B"), sec("fund", "mutual fund", "ZZIDX"), sec("usd", "cash", "CUR:USD"), sec("mm", "mutual fund", "ZZMMF", { is_cash_equivalent: true }), sec("btc", "cryptocurrency", "BTC"),
      sec("opt", "derivative", "ZZA310117C00200000"), sec("nyse", null, "ZZQ"), sec("rsu", "equity", "ZZR"), sec("eur", "equity", "ZZE"), sec("coin", "cryptocurrency", "ZZC"), sec("novalue", "equity", "ZZN"), sec("priced", "etf", "ZZP"), sec("closed", "equity", "ZZX")],
  });
  await ask("sync", { id: row.id });
  const [i, empty] = stored().p_accounts;
  assert.deepEqual(empty.holdings, [], "an account it answered about with nothing in it");
  const got = Object.fromEntries(i.holdings.map((x) => [x.ref, x]));
  assert.deepEqual(got.st, { ref: "st", symbol: "ZZA", name: "st name", kind: "stock", quantity: 15, cost: 240, value: 300, currency: "USD" }, "two lots of one share are one holding");
  assert.equal(got.cls.symbol, "ZZB.B");
  assert.deepEqual([got.fund.symbol, got.fund.cost], ["ZZIDX", null]);
  for (const cash of ["usd", "mm"]) assert.deepEqual([got[cash].kind, got[cash].symbol, got[cash].quantity, got[cash].cost, got[cash].value], ["cash", null, null, null, 200]);
  for (const odd of ["btc", "opt", "nyse"]) assert.equal(got[odd].symbol, null, `${odd}: the price feed would read that ticker as something else, or nothing says what it is`);
  assert.deepEqual([got.rsu.quantity, got.rsu.value, got.rsu.cost], [25, 500, 100], "shares not vested yet are not theirs");
  assert.deepEqual([got.eur.currency, got.coin.currency], ["EUR", "other"]);
  assert.equal(got.priced.value, 200);
  assert.equal(got.novalue.value, null, "kept so the app can say it is there");
  assert.ok(!("closed" in got));
});

test("an ordinary account said to have nothing vested still has its shares", async () => {
  reset();
  const { row } = await connectInvestments();
  const accounts = [INV("roth", { subtype: "roth" }), INV("brk", { subtype: "brokerage" }), INV("plan", { subtype: "stock plan" })];
  plaid["/accounts/get"] = () => ({ accounts, item: { products: ["investments"] } });
  plaid["/investments/holdings/get"] = () => ({
    accounts, holdings: accounts.map((a) => ({ account_id: a.account_id, security_id: "s", quantity: 10, vested_quantity: 0, vested_value: 0, institution_price: 20, institution_value: 200, cost_basis: 150, iso_currency_code: "USD" })),
    securities: [{ security_id: "s", type: "equity", ticker_symbol: "ZZA", name: "s name", is_cash_equivalent: false }],
  });
  await ask("sync", { id: row.id });
  assert.deepEqual(stored().p_accounts.map((a) => [a.bank_ref, a.holdings.map((h) => [h.quantity, h.value, h.cost])]), [["roth", [[10, 200, 150]]], ["brk", [[10, 200, 150]]], ["plan", []]]);
});

test("holdings that can't be read are not an empty account", quiet(async () => {
  reset();
  const { row } = await connectInvestments();
  plaid["/accounts/get"] = () => ({ accounts: [INV("i")], item: { products: ["investments"] } });
  plaid["/investments/holdings/get"] = plaidError("PRODUCT_NOT_READY");
  assert.deepEqual((await ask("sync", { id: row.id })).body, { state: "getting_ready" });
  plaid["/investments/holdings/get"] = plaidError("INTERNAL_SERVER_ERROR", 500);
  assert.equal((await ask("sync", { id: row.id })).status, 503);
  assert.ok(!calls.some((c) => c.path.endsWith("bank_sync_store")));
  // Not for ever: ten minutes on, the account is kept without its list.
  plaid["/investments/holdings/get"] = plaidError("PRODUCT_NOT_READY");
  row.created_at = new Date(Date.now() - 11 * 60_000).toISOString();
  assert.equal((await ask("sync", { id: row.id })).body.state, "done");
  assert.equal(stored().p_accounts[0].holdings, null);
  plaid["/investments/holdings/get"] = plaidError("ITEM_LOGIN_REQUIRED");
  assert.equal((await ask("sync", { id: row.id })).body.state, "needs_sign_in");
}));

const CARD = { account_id: "card", type: "credit", subtype: "credit card", name: "Card", balances: { current: 40, iso_currency_code: "USD" } };
const LOAN = { account_id: "car", type: "loan", subtype: "auto", name: "Auto Loan", balances: { current: 8000, iso_currency_code: "USD" } };
const buys = (...accounts) => ({ accounts: [CARD], modified: [], removed: [], next_cursor: "c1", has_more: false, transactions_update_status: "HISTORICAL_UPDATE_COMPLETE",
  added: accounts.map((account_id, i) => ({ transaction_id: `t${i}`, account_id, amount: 9, date: "2031-03-04", iso_currency_code: "USD" })) });

test("one connection reads a card, investments and a loan together", async () => {
  reset();
  const row = await connect();
  plaid["/accounts/get"] = () => ({ accounts: [CARD, INV("i"), LOAN], item: { products: ["transactions", "investments"] } });
  plaid["/investments/holdings/get"] = () => ({ accounts: [INV("i")], holdings: [{ account_id: "i", security_id: "s", quantity: 2, institution_value: 90, iso_currency_code: "USD" }], securities: [{ security_id: "s", type: "equity", ticker_symbol: "ZZA" }] });
  // A loan's own lines are left out: its balance is what the app follows, and a
  // payment made from a connected account is read there.
  plaid["/transactions/sync"] = () => buys("card", "car");
  const r = await ask("sync", { id: row.id });
  assert.deepEqual(r.body.shared, ["card", "i", "car"]);
  assert.deepEqual(stored().p_accounts.map((a) => [a.bank_ref, a.side, a.subtype, a.holdings?.length ?? null]), [["card", "debt", "credit card", null], ["i", "invest", "brokerage", 1], ["car", "debt", "auto", null]]);
  assert.deepEqual(stored().p_changed.map((c) => c.account), ["card"]);
  assert.equal(db.bank_connections.length, 1);
});

test("one part that can't be read never holds up the rest for good", quiet(async () => {
  reset();
  const row = await connect();
  const read = async () => { calls = []; const r = await ask("sync", { id: row.id }); return [r.status, r.body.state, calls.some((c) => c.path.endsWith("bank_sync_store")) ? stored().p_changed.length : null]; };
  plaid["/accounts/get"] = () => ({ accounts: [CARD, INV("i")], item: { products: ["transactions", "investments"] } });
  plaid["/transactions/sync"] = () => buys("card");
  plaid["/investments/holdings/get"] = plaidError("PRODUCT_NOT_READY");
  assert.deepEqual(await read(), [200, "getting_ready", null], "a first read waits for both");
  row.sync_cursor = "c0";
  assert.deepEqual(await read(), [200, "done", 1], "later, the purchases come without the holdings");
  assert.equal(stored().p_accounts.find((a) => a.bank_ref === "i").holdings, null, "and the list is not known, not empty");
  for (const code of ["INTERNAL_SERVER_ERROR", "ADDITIONAL_CONSENT_REQUIRED"]) {
    plaid["/investments/holdings/get"] = plaidError(code);
    assert.deepEqual(await read(), [200, "done", 1], code);
  }
  plaid["/investments/holdings/get"] = plaidError("ITEM_LOGIN_REQUIRED");
  assert.deepEqual(await read(), [200, "needs_sign_in", null], "except a sign-in, which only the person can do");
  row.status = "active";
  // The other way round: purchases it never agreed to give don't stop holdings,
  // and purchases it did agree to give are never quietly skipped.
  plaid["/investments/holdings/get"] = () => ({ accounts: [INV("i")], holdings: [], securities: [] });
  plaid["/transactions/sync"] = plaidError("PRODUCTS_NOT_SUPPORTED");
  assert.equal((await read())[1], undefined);
  plaid["/accounts/get"] = () => ({ accounts: [CARD, INV("i")] });
  assert.equal((await read())[1], undefined, "what it agreed to is not known, so nothing is skipped");
  plaid["/accounts/get"] = () => ({ accounts: [CARD, INV("i")], item: { products: ["investments"], consented_products: ["transactions"] } });
  assert.deepEqual(await read(), [200, "done", 0]);
}));

test("a connection that shares only a loan is asked for nothing but what is owed", async () => {
  reset();
  const row = await connect();
  plaid["/accounts/get"] = () => ({ accounts: [LOAN], item: { products: ["transactions"] } });
  assert.equal((await ask("sync", { id: row.id })).body.state, "done");
  assert.ok(!calls.some((c) => ["/transactions/sync", "/investments/holdings/get"].includes(c.path)));
  assert.deepEqual(stored().p_accounts.map((a) => [a.bank_ref, a.balance]), [["car", 8000]]);
});

test("a loan is read when the investments beside it can't be", quiet(async () => {
  reset();
  const row = await connect();
  plaid["/accounts/get"] = () => ({ accounts: [LOAN, INV("i")], item: { products: ["investments"] } });
  plaid["/investments/holdings/get"] = plaidError("INSTITUTION_DOWN");
  assert.equal((await ask("sync", { id: row.id })).body.state, "done");
  assert.deepEqual(stored().p_accounts.map((a) => [a.bank_ref, a.balance, a.holdings]), [["car", 8000, undefined], ["i", 900, null]]);
}));

test("what an account can't share is said: never asked for, or not offered", quiet(async () => {
  reset();
  const row = await connect();
  const unread = async () => { calls = []; const r = await ask("sync", { id: row.id }); assert.equal(r.body.state, "done"); return Object.fromEntries(stored().p_accounts.map((a) => [a.bank_ref, a.unread])); };
  const share = (item) => { plaid["/accounts/get"] = () => ({ accounts: [CARD, LOAN, INV("i")], item }); };
  plaid["/investments/holdings/get"] = () => ({ accounts: [INV("i")], holdings: [], securities: [] });
  plaid["/transactions/sync"] = () => buys("card");
  share({ products: ["transactions", "investments"] });
  assert.deepEqual(await unread(), { card: null, car: null, i: null });
  share({ products: ["investments"] });
  assert.deepEqual(await unread(), { card: "ask", car: null, i: null }, "a loan has nothing more to share");
  share({ products: ["investments"], consented_products: ["transactions"] });
  for (const [code, why] of [["ADDITIONAL_CONSENT_REQUIRED", "ask"], ["PRODUCTS_NOT_SUPPORTED", "none"]]) {
    plaid["/transactions/sync"] = plaidError(code);
    plaid["/investments/holdings/get"] = plaidError(code);
    assert.deepEqual(await unread(), { card: why, car: null, i: why }, code);
  }
  // Also where the investments are all there is.
  plaid["/accounts/get"] = () => ({ accounts: [INV("i")], item: { products: ["investments"] } });
  assert.deepEqual(await unread(), { i: "none" });
  // A failure that passes says nothing about what is shared.
  share({ products: ["transactions", "investments"] });
  plaid["/transactions/sync"] = () => buys("card");
  plaid["/investments/holdings/get"] = plaidError("INTERNAL_SERVER_ERROR", 500);
  assert.deepEqual(await unread(), { card: null, car: null, i: null });
}));

test("an account with hundreds of holdings keeps its total", () => {
  const many = Array.from({ length: 500 }, (_, i) => ({ ref: `r${i}`, value: i + 1, cost: 1, quantity: 1, currency: "USD" }));
  const few = fewEnough([...many, { ref: "owed", value: -50, currency: "USD" }]);
  assert.ok(few.length <= 400);
  const total = (l) => l.filter((h) => h.value > 0).reduce((s, h) => s + h.value, 0);
  assert.equal(total(few), total(many));
  assert.equal(few.find((h) => h.ref === "rest").cost, 301);
  assert.ok(few.some((h) => h.ref === "owed"));
  assert.equal(fewEnough(many.slice(0, 200)).length, 200);
  // One that came with no value must not take the small ones down with it.
  const odd = fewEnough([...many, { ref: "none", value: null, cost: 1, quantity: 1, currency: "USD" }]);
  assert.equal(total(odd), total(many));
  assert.ok(odd.some((h) => h.ref === "none"), "and is still there to be named");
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
