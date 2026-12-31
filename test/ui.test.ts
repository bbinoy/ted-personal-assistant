import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The design system of the web pages (src/core/ui.ts, ui.css): every page is built on it, and no page keeps a copy of what it holds.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "ui-test-"));

const { ICONS, PUP_ART, PUP_JS, UI_CSS, icon } = await import("../src/core/ui.ts");
const { tasksPage } = await import("../src/tasks/taskspage.ts");
const { donePage } = await import("../src/conversation/donepage.ts");
const { lockPage } = await import("../src/core/pageapp.ts");
const { OWNER_CONV } = await import("../src/core/convpaths.ts");
const { OWNER_KEY } = await import("../src/core/ownerkey.ts");
const read = (p: string) => readFileSync(new URL(`../src/${p}`, import.meta.url), "utf8");

test("ui: the task page, its PIN form and what was done carry the shared stylesheet; the cards page asks for it and the icons", () => {
  assert.ok(tasksPage("ui-key", Date.now(), "UTC").includes(UI_CSS));
  assert.ok(lockPage({ name: "Tasks", ask: "the task page" }, "/tasks/x", "unset").includes(UI_CSS));
  assert.ok(donePage({ conv: OWNER_CONV, key: OWNER_KEY, zone: "UTC" }, Date.now(), false).includes(UI_CSS));
  assert.match(read("modules/cards/page.html"), /<style>\n\{\{ui\}\}[\s\S]*const ICONS = \{\{icons\}\};/);
});

test("ui: the setup pages (Connect Notion, a card) are built on the shared stylesheet too", () => {
  assert.match(read("intake/intakeserver.ts"), /pageStart\(title, STYLE, \{ nonce, ask: true \}\)/);
});

test("ui: a page's own styles redefine none of the shared colours; the sheet loads nothing and cannot end the <style> it sits in", () => {
  const tokens = [...UI_CSS.matchAll(/(--[a-z0-9-]+):/g)].map((m) => m[1]!);
  for (const p of ["tasks/taskspage.css", "conversation/donepage.ts", "modules/cards/page.html", "intake/intakeserver.ts"]) for (const t of tokens) assert.ok(!read(p).includes(`${t}:`), `${p} redefines ${t}`);
  assert.doesNotMatch(UI_CSS, /<\/?style|url\(|@import/);
});

test("ui: an icon is a decorative line drawing in the text's colour", () => {
  for (const n of Object.keys(ICONS) as (keyof typeof ICONS)[]) assert.match(icon(n), /^<svg [^>]*stroke="currentColor"[^>]*aria-hidden="true"><.*><\/svg>$/, n);
});

test("ui: the pup is one drawing and one script for the cards and the task page, and it cheers when a task is ticked off", () => {
  const html = tasksPage("ui-key", Date.now(), "UTC", "tok", "N");
  assert.ok(html.includes(PUP_ART) && html.includes(PUP_JS));
  assert.match(html, /PUP\.react\("cheer"\)/);
  assert.match(read("modules/cards/page.html"), /<body>\n\{\{pup\}\}[\s\S]*\{\{pupjs\}\}/);
  assert.ok(!tasksPage("ui-key", Date.now(), "UTC").includes(PUP_ART)); // (without the script there is nothing to move it)
});
