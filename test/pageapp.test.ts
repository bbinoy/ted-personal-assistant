import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The outbox every page of a conversation shares (src/core/pageoutbox.js), run here with a fake browser; and that no page keeps a copy of what is shared.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "pageapp-test-"));
const { OUTBOX } = await import("../src/core/pageapp.ts");

interface Entry { at: number; what: string }
function browser(answers: (what: string) => number, stored: Entry[] = []) {
  const kept = new Map<string, string>(stored.length ? [["k", JSON.stringify(stored)]] : []);
  const log: string[] = [];
  let full = false;
  const env = {
    localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { if (full) throw new Error("full"); kept.set(k, v); } },
    caches: { keys: async () => ["cards:/learn/a", "tasks:/tasks/b"], delete: async (k: string) => log.push(`forget ${k}`) },
    location: { reload: () => log.push("reload") },
    document: { hidden: false, addEventListener: () => {} },
    navigator: {},
    addEventListener: () => {},
    setInterval: () => 0,
    fetch: async (url: string) => {
      const status = answers(url.replace("/learn/a", ""));
      if (!status) throw new TypeError("offline");
      log.push(`${url.replace("/learn/a", "")} ${status}`);
      return { ok: status < 300, status, type: "basic", text: async () => "tok" };
    },
  };
  let held: string | undefined;
  const box = new Function(...Object.keys(env), `return (${OUTBOX})`)(...Object.values(env))({
    base: "/learn/a", key: "k", token: true,
    ready: (a: Entry) => a.what !== held,
    request: (a: Entry, token: string) => [`/${a.what}?${token}`, {}],
    sent: (a: Entry) => void log.push(`sent ${a.what}`),
    refused: (a: Entry, s: number) => void log.push(`refused ${a.what} ${s}`),
    state: (away: boolean) => void log.push(away ? "away" : "here"),
  }) as { list(): Entry[]; add(a: object): Entry; drop(at: number): void; flush(): Promise<boolean> };
  return { box, log, hold: (w?: string) => (held = w), fill: () => (full = true), waiting: () => box.list().map((a) => a.what) };
}

test("outbox: oldest first, each with its own moment, gone only when the server has it; sent at once by two callers, it goes once", async () => {
  let up = false;
  const b = browser(() => (up ? 200 : 0));
  const [x, y] = [b.box.add({ what: "x" }), b.box.add({ what: "y" })];
  assert.ok(y.at > x.at);
  assert.equal(await b.box.flush(), false);
  assert.deepEqual([b.waiting(), b.log], [["x", "y"], ["away"]]);
  up = true;
  assert.deepEqual(await Promise.all([b.box.flush(), b.box.flush()]), [true, true]);
  assert.deepEqual([b.waiting(), b.log.slice(1)], [[], ["/token 200", "/x?tok 200", "sent x", "/y?tok 200", "sent y", "here"]]);
});

test("outbox: what can never be done is dropped and said, a passing failure keeps the rest, and one that is held waits", async () => {
  const b = browser((p) => (p.startsWith("/gone") ? 410 : p.startsWith("/busy") ? 503 : 200));
  for (const what of ["gone", "busy", "later"]) b.box.add({ what });
  assert.equal(await b.box.flush(), false);
  assert.deepEqual([b.waiting(), b.log], [["busy", "later"], ["/token 200", "/gone?tok 410", "refused gone 410", "/busy?tok 503", "away"]]);
  b.box.drop(b.box.list()[0]!.at);
  b.hold("later");
  assert.equal(await b.box.flush(), true);
  assert.deepEqual(b.waiting(), ["later"]);
});

test("outbox: a dead or locked link forgets this link's kept page only, reloads, and keeps what waits; what waited before an update is still there", async () => {
  for (const shut of [401, 404]) {
    const b = browser(() => shut, [{ at: 5, what: "old" }]);
    assert.equal(await b.box.flush(), false);
    assert.deepEqual([b.waiting(), b.log], [["old"], [`/token ${shut}`, "forget cards:/learn/a", "reload"]]);
  }
});

test("outbox: a browser that keeps nothing still sends", async () => {
  const b = browser(() => 200);
  b.fill();
  b.box.add({ what: "x" });
  assert.deepEqual([await b.box.flush(), b.waiting()], [true, []]);
});

test("one of each: no page has a service worker, a manifest, a queue or a server of its own", () => {
  const src = new URL("../src/", import.meta.url).pathname;
  const files = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((f) => /\.(ts|js|html)$/.test(f));
  const having = (re: RegExp) => files.filter((f) => re.test(readFileSync(join(src, f), "utf8"))).sort();
  assert.deepEqual(having(/serviceWorker\.register\(/), ["core/pageoutbox.js"]);
  assert.deepEqual(having(/caches\.open\(/), ["core/pageworker.js"]);
  assert.deepEqual(having(/start_url/), ["core/pageapp.ts"]);
  assert.deepEqual(having(/createServer\(SERVER_OPTIONS/), ["conversation/linkedpage.ts", "intake/intakeserver.ts"]);
});
