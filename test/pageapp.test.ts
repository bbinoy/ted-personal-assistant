import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The outbox every page of a conversation shares (src/core/pageoutbox.js), run here with a fake browser; and that no page keeps a copy of what is shared.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "pageapp-test-"));
const { OUTBOX } = await import("../src/core/pageapp.ts");

interface Entry { at: number; what: string }
type Box = { list(): Entry[]; add(a: object, hold?: number): Entry; drop(at: number): void; free(): void; flush(): Promise<boolean>; held(): number };
function browser(answers: (what: string) => number, stored: Entry[] = [], reply = () => "{}") {
  const kept = new Map<string, string>(stored.length ? [["k", JSON.stringify(stored)]] : []);
  const log: string[] = [];
  let full = false;
  let turned = () => {};
  const timers = new Map<number, () => void>();
  const doc = { hidden: false, addEventListener: (_: string, f: () => void) => (turned = f) };
  const env = {
    localStorage: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { if (full) throw new Error("full"); kept.set(k, v); } },
    caches: { keys: async () => ["cards:/learn/a", "tasks:/tasks/b"], delete: async (k: string) => log.push(`forget ${k}`) },
    location: { reload: () => log.push("reload") },
    document: doc,
    navigator: { sendBeacon: (url: string) => log.push(`beacon ${url.replace("/learn/a", "")}`) },
    setTimeout: (f: () => void, ms: number) => (timers.set(ms, f), ms),
    clearTimeout: (id: number) => timers.delete(id),
    addEventListener: () => {},
    setInterval: () => 0,
    fetch: async (url: string) => {
      const status = answers(url.replace("/learn/a", ""));
      if (!status) throw new TypeError("offline");
      log.push(`${url.replace("/learn/a", "")} ${status}`);
      return { ok: status < 300, status, type: "basic", text: async () => "tok", json: async () => JSON.parse(reply()) as unknown };
    },
  };
  const box = new Function(...Object.keys(env), `return (${OUTBOX})`)(...Object.values(env))({
    base: "/learn/a", key: "k", token: "page",
    request: (a: Entry, token: string) => [`/${a.what}?${token}`, {}],
    sent: (a: Entry) => void log.push(`sent ${a.what}`),
    refused: (a: Entry, s: number) => void log.push(`refused ${a.what} ${s}`),
    state: (away: boolean) => void log.push(away ? "away" : "here"),
  }) as Box;
  const leave = () => ((doc.hidden = true), turned());
  const over = (ms: number) => timers.get(ms)?.();
  return { box, log, leave, over, fill: () => (full = true), waiting: () => box.list().map((a) => a.what) };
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

test("outbox: what can never be done is dropped and said, and a passing failure keeps the rest", async () => {
  const b = browser((p) => (p.startsWith("/gone") ? 410 : p.startsWith("/busy") ? 503 : 200));
  for (const what of ["gone", "busy", "later"]) b.box.add({ what });
  assert.equal(await b.box.flush(), false);
  assert.deepEqual([b.waiting(), b.log], [["busy", "later"], ["/token 200", "/gone?tok 410", "refused gone 410", "/busy?tok 503", "away"]]);
});

test("outbox: an answer that is not the server's own (a tunnel's page, a redirect) delivers nothing: the entry waits until the server says it has it", async () => {
  let reply = "<html>try later</html>";
  const b = browser(() => 200, [], () => reply);
  b.box.add({ what: "x" });
  assert.deepEqual([await b.box.flush(), b.waiting(), b.log], [false, ["x"], ["/token 200", "/x?tok 200", "away"]]);
  reply = "{}";
  assert.deepEqual([await b.box.flush(), b.waiting(), b.log.slice(3)], [true, [], ["/token 200", "/x?tok 200", "sent x", "here"]]);
});

test("outbox: a dead or locked link forgets this link's kept page only, reloads, and keeps what waits; what waited before an update is still there", async () => {
  for (const shut of [401, 404]) {
    const b = browser(() => shut, [{ at: 5, what: "old" }]);
    assert.equal(await b.box.flush(), false);
    assert.deepEqual([b.waiting(), b.log], [["old"], [`/token ${shut}`, "forget cards:/learn/a", "reload"]]);
  }
});

test("outbox: what can be undone is held until its time is up or something else is done; undone in time, it was never sent", async () => {
  const b = browser(() => 200);
  const tick = b.box.add({ what: "tick" }, 6000);
  assert.deepEqual([await b.box.flush(), b.waiting(), b.log], [true, ["tick"], ["here"]]);
  b.box.drop(tick.at);
  b.box.free();
  assert.deepEqual([await b.box.flush(), b.waiting(), b.log], [true, [], ["here", "here"]]);
  b.box.add({ what: "again" }, 6000);
  b.over(6000);
  await b.box.flush();
  assert.ok(b.log.includes("sent again"));
  b.box.add({ what: "one" }, 6000);
  b.box.add({ what: "two" }, 6000);
  await b.box.flush();
  assert.deepEqual([b.waiting(), b.log.includes("sent one")], [["two"], true]);
});

test("outbox: left while something is held, a beacon takes it and it is sent once more; it never overtakes what was done before it", async () => {
  const alone = browser(() => 200);
  alone.box.add({ what: "tick" }, 6000);
  alone.leave();
  await alone.box.flush();
  assert.deepEqual([alone.log, alone.waiting()], [["beacon /tick?page", "/token 200", "/tick?tok 200", "sent tick", "here"], []]);
  const after = browser(() => 200);
  after.box.add({ what: "rename" });
  after.box.add({ what: "tick" }, 6000);
  after.leave();
  await after.box.flush();
  assert.deepEqual(after.log, ["/token 200", "/rename?tok 200", "sent rename", "/tick?tok 200", "sent tick", "here"]);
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
