// Signing in: a wrong password leaves the screen ready for another try, and
// the home-screen app says a magic link cannot sign it in. The real code is
// sliced out of app/app.js and run against stand-in buttons and windows.

import { test } from "node:test";
import assert from "node:assert/strict";
import { APP, slice, evaluate } from "./source.mjs";

// A stand-in for a <button>: just what the busy wrapper and trackBusy touch.
function fakeButton(label) {
  const attrs = {};
  return {
    innerHTML: label, disabled: false, dataset: {},
    get textContent() { return this.innerHTML; },
    set textContent(v) { this.innerHTML = v; },
    setAttribute(k, v) { attrs[k] = v; }, removeAttribute(k) { delete attrs[k]; }, attrs,
  };
}

function wire(buttons) {
  const code = slice(APP, "async function trackBusy(promise, btn = null) {", "/** For work with no button behind it")
    + slice(APP, "function wireBusyButtons() {", "// ---- Toggle-pill groups");
  const document = { querySelectorAll: () => buttons };
  let busy = 0;
  const { wireBusyButtons } = evaluate(code, { document, busyStart: () => busy++, busyEnd: () => busy-- }, ["wireBusyButtons"]);
  wireBusyButtons();
  return () => busy;
}

test("a button that relabels itself gets its own label back when the work ends", async () => {
  const btn = fakeButton("Sign in");
  let finish;
  // The same shape as the password sign-in: relabel, wait, put it back.
  btn.onclick = async () => {
    btn.disabled = true; btn.textContent = "Signing in...";
    await new Promise((r) => { finish = r; });
    btn.disabled = false; btn.textContent = "Sign in";
  };
  const busy = wire([btn]);
  const running = btn.onclick({});
  assert.equal(btn.innerHTML, "Signing in...", "the handler's own label shows while it works");
  assert.equal(busy(), 1, "the busy bar still runs");
  finish();
  await running;
  assert.equal(btn.innerHTML, "Sign in", "the button stayed on Signing in... after the work ended");
  assert.equal(btn.disabled, false);
  assert.equal(busy(), 0);
});

test("a button that leaves its label alone still gets the spinner and is disabled while it works", async () => {
  const btn = fakeButton("Save");
  let finish;
  btn.onclick = async () => { await new Promise((r) => { finish = r; }); };
  wire([btn]);
  const running = btn.onclick({});
  assert.match(btn.innerHTML, /spinner/);
  assert.equal(btn.disabled, true);
  finish();
  await running;
  assert.equal(btn.innerHTML, "Save");
  assert.equal(btn.disabled, false);
});

test("a wrong password says so in plain words, empties the password and lets you try again", () => {
  const handler = slice(APP, '$("passwordSignInBtn").onclick = async () => {', "// Return (or Go on a phone keyboard)");
  assert.match(handler, /error\.code === "invalid_credentials"/);
  assert.match(handler, /That email and password do not match/);
  assert.match(handler, /\$\("password"\)\.value = "";/);
  assert.match(handler, /\$\("passwordSignInBtn"\)\.disabled = false;/);
  assert.match(APP, /if \(ev\.key !== "Enter" \|\| ev\.isComposing\) return;/, "Return no longer signs in");
});

test("the home-screen app says a magic link cannot sign it in, and the browser shows the install tip", () => {
  const code = slice(APP, "function runningInstalled() {", "renderInstalledSignIn();\n");
  const els = { installedLinkNote: { hidden: true }, installNote: { hidden: false } };
  const $ = (id) => ({ classList: { toggle: (_c, on) => { els[id].hidden = on; } } });
  const run = (window) => {
    const { renderInstalledSignIn } = evaluate(code, { $, window }, ["renderInstalledSignIn"]);
    renderInstalledSignIn();
    return { linkNote: !els.installedLinkNote.hidden, installTip: !els.installNote.hidden };
  };
  const browser = { matchMedia: () => ({ matches: false }), navigator: {} };
  const android = { matchMedia: () => ({ matches: true }), navigator: {} };
  const iphone = { matchMedia: () => ({ matches: false }), navigator: { standalone: true } };
  assert.deepEqual(run(browser), { linkNote: false, installTip: true });
  assert.deepEqual(run(android), { linkNote: true, installTip: false });
  assert.deepEqual(run(iphone), { linkNote: true, installTip: false });
});

test("a sent code is remembered for its hour, so a reloaded app still shows the code box", () => {
  const code = slice(APP, 'const CODE_PENDING_KEY = "signInCodePending";', "function showCodeBox(");
  const store = {};
  const { pendingSignInCode, CODE_PENDING_KEY } = evaluate(code, { prefGet: (k) => store[k] ?? null }, ["pendingSignInCode", "CODE_PENDING_KEY"]);
  const sent = 1_000_000_000;
  store[CODE_PENDING_KEY] = JSON.stringify({ email: "someone@example.invalid", at: sent });
  assert.equal(pendingSignInCode(sent + 59 * 60 * 1000)?.email, "someone@example.invalid");
  assert.equal(pendingSignInCode(sent + 61 * 60 * 1000), null, "a code past its hour no longer brings the box back");
  store[CODE_PENDING_KEY] = "";
  assert.equal(pendingSignInCode(sent), null, "cleared after signing in");
  store[CODE_PENDING_KEY] = "{not json";
  assert.equal(pendingSignInCode(sent), null);
});

test("the code is checked by this page as an email code, and a wrong one can be tried again", () => {
  const verify = slice(APP, '$("otpVerifyBtn").onclick = async () => {', '$("otpCode").addEventListener("keydown"');
  assert.match(verify, /sb\.auth\.verifyOtp\(\{ email, token: code, type: "email" \}\)/);
  assert.match(verify, /\/\^\\d\{6,10\}\$\/\.test\(code\)/, "codes of 6 to 10 digits are accepted");
  assert.match(verify, /error\.code === "otp_expired"/);
  assert.match(verify, /\$\("otpCode"\)\.value = ""; \$\("otpCode"\)\.focus\(\);/);
  assert.match(verify, /prefSet\(CODE_PENDING_KEY, ""\)/);
  const send = slice(APP, '$("signInBtn").onclick = async () => {', '$("otpVerifyBtn").onclick');
  assert.match(send, /prefSet\(CODE_PENDING_KEY, JSON\.stringify\(\{ email, at: Date\.now\(\) \}\)\)/);
  assert.match(send, /\$\("signInBtn"\)\.textContent = label;/, "the send button gets its label back");
  const auth = slice(APP, "function renderAuth(session) {", "  if (authed) {");
  assert.match(auth, /if \(authed && prefGet\(CODE_PENDING_KEY\)\) prefSet\(CODE_PENDING_KEY, ""\);/);
});
