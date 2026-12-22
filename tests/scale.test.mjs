// One set of text sizes and gaps for the whole app (docs/UI-UX-PRINCIPLES.md
// section 9). It drifted to 13 sizes and 15 gaps before this test existed.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const read = (f) => readFileSync(new URL(`../app/${f}`, import.meta.url), "utf8");
const FONT = new Set(["12", "14", "16", "18", "22", "30"]);
// 1 and 2 are hairline nudges between a line and its own caption.
const GAP = new Set(["0", "1", "2", "4", "8", "12", "16", "24", "32"]);

const html = read("index.html");
const app = read("app.js");
const report = app.slice(app.indexOf("win.document.write(`<!doctype"), app.indexOf("</html>`"));
const css = html.slice(html.indexOf("<style>"), html.indexOf("</style>")).replace(/\/\*[\s\S]*?\*\//g, "");
const inline = (s) => [...s.matchAll(/style="([^"]*)"/g)].map((m) => m[1]);
const styles = [...css.split(/[{};]/), ...inline(html), ...inline(app.replace(report, ""))];

const offScale = (prop, allowed) => styles.flatMap((d) =>
  [...d.matchAll(new RegExp(`(?<![\\w-])${prop} *: *([^;]+)`, "g"))]
    .filter((m) => !m[1].includes("calc("))
    .filter((m) => [...m[1].matchAll(/(?<![\w.-])-?([\d.]+)px/g)].some((v) => !allowed.has(v[1])))
    .map((m) => m[0].trim()));

test("every text size is on the scale", () => {
  assert.deepEqual(offScale("font-size", FONT).filter((d) => d !== "font-size: 24px"), []);
  // The tour's copy of a diagram is sized in the drawing's own units, not pixels.
  assert.equal([...css.matchAll(/font-size: 24px/g)].length, 1);
  assert.match(css, /\.tour-diagram svg text \{ font-size: 24px; \}/);
});

test("every margin and gap is on the scale", () => {
  for (const prop of ["margin(?:-top|-bottom|-left|-right)?", "(?:row-|column-)?gap"]) assert.deepEqual(offScale(prop, GAP), []);
});

test("grey explanations are one size on pages and pop-ups", () => {
  for (const [name, s] of [["index.html", html], ["app.js", app]]) {
    const own = [...s.matchAll(/<p\b[^>]*class="[^"]*\bmuted\b[^"]*"[^>]*>/g)].map((m) => m[0]).filter((t) => /font-size|text-xs|text-sm/.test(t));
    assert.deepEqual(own, [], `${name}: a grey paragraph sets its own size`);
  }
});
