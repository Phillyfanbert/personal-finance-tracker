// The service worker caches its whole list in one go and ignores a failure, so
// one wrong path would leave a first install with nothing saved offline.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../app/${f}`, import.meta.url), "utf8");
const there = (f) => existsSync(new URL(`../app/${f}`, import.meta.url));

test("every file the service worker saves exists", () => {
  const list = read("sw.js").match(/const SHELL = \[([\s\S]*?)\];/)[1];
  const files = [...list.matchAll(/"\.\/([^"]+)"/g)].map((m) => m[1]);
  assert.ok(files.length > 30);
  // config.js is made at deploy time and never committed.
  assert.deepEqual(files.filter((f) => f !== "config.js" && !there(f)), []);
});

test("the font comes from the app's own files, licence included", () => {
  const urls = [...read("index.html").matchAll(/url\(([^)]+\.woff2)\)/g)].map((m) => m[1]);
  assert.equal(urls.length, 2);
  for (const u of urls) assert.ok(!u.includes("//") && there(u), u);
  assert.ok(there("fonts/LICENSE.txt"));
  assert.ok(read("sw.js").includes("./fonts/inter-latin.woff2"));
  assert.match(read("index.html"), /--font: Inter,/);
});

test("the update notice is its own button, worded as asked", () => {
  const html = read("index.html");
  assert.match(html, /<button[^>]*id="updateBtn"[^>]*>Update Available: Tap to Refresh<\/button>/);
  // Sharing the toast let the next "Saved" replace it.
  const body = html.slice(html.indexOf("function showUpdateButton()"));
  assert.ok(body.includes('getElementById("updateBtn")') && !body.includes('"toast"'));
});
