import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";

// The owner's task page (src/tasks/taskspage.ts): the due buckets in the owner's clock, escaping, the routes and methods, and that only the owner's list is ever read.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "taskspage-test-"));

const S = await import("../src/tasks/store.ts");
const { tasksPage, tasksPageServer } = await import("../src/tasks/taskspage.ts");
const { OWNER_KEY } = await import("../src/core/ownerkey.ts");

const ZONE = "Pacific/Auckland"; // NZDT (UTC+13) in October 2026
const NOW = Date.parse("2026-10-22T11:00:00Z"); // Fri 23 Oct 00:00 in Auckland, Thu 22 Oct in UTC
const scope = (key: string): import("../src/tasks/store.ts").Scope => ({ key, zone: ZONE, by: "owner", origin: "owner", source: "chat", now: NOW });
const add = (key: string, title: string, o: Partial<import("../src/tasks/store.ts").NewItem> = {}) => S.addItem(scope(key), { kind: "task", title, ...o });

add(OWNER_KEY, "Pay rent", { due: "2026-10-22" }); // yesterday there
add(OWNER_KEY, "Call Sam", { due: "2026-10-23T09:00", kind: "owed_to_me", person: "Sam" });
add(OWNER_KEY, "Book flights", { due: "2026-10-27" });
add(OWNER_KEY, "Renew passport", { due: "2026-12-01" });
add(OWNER_KEY, "Tidy <script>alert(1)</script>");
add("a-friends-or-group-key", "Secret friend task");

const head = (h: string) => `<summary>${h.replace(/ (\d+)$/, ' <span class="n">$1</span>')}`; // a section's heading, "Today 2"
const index = (html: string, s: string) => html.indexOf(s);

test("tasks fall into the owner's day buckets, in the owner's zone", () => {
  const html = tasksPage(OWNER_KEY, NOW, ZONE);
  const at = ["Today 2", "This week 1", "Later 1", "No date 1"].map((h) => index(html, head(h)));
  assert.ok(at.every((i) => i >= 0), html);
  assert.ok(!html.includes("<summary>Overdue"));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.ok(index(html, "Pay rent") > at[0]! && index(html, "Pay rent") < index(html, "Call Sam") && index(html, "Call Sam") < at[1]!); // overdue first
  assert.match(html, /5 open · 1 overdue</);
  assert.match(html, /<span class="tag c\d" data-p="k:owed_to_me">waiting on<\/span><span class="tag c\d" data-p="p:Sam">Sam<\/span>/);
});

test("only Today is open; the other sections are collapsed", () => {
  const html = tasksPage(OWNER_KEY, NOW, ZONE);
  assert.ok(html.includes(`data-k="Today" open>${head("Today 2")}`));
  for (const h of ["This week", "Later", "No date"]) assert.ok(html.includes(`data-k="${h}">${head(`${h} 1`)}`), h);
});

test("overdue and urgent rows carry their classes", () => {
  const id = add(OWNER_KEY, "Fix boiler", { due: "2026-10-23", urgent: true }).item.id;
  const html = tasksPage(OWNER_KEY, NOW, ZONE);
  assert.match(html, /<li class="late"[^>]*>(?:(?!<\/li>).)*Pay rent/s);
  assert.match(html, /<li class="urgent"[^>]*>(?:(?!<\/li>).)*Fix boiler/s);
  assert.ok(!/<li class="late"[^>]*>(?:(?!<\/li>).)*Call Sam/s.test(html));
  S.dropItem(scope(OWNER_KEY), id);
});

test("a title is escaped and nothing is loaded from outside", () => {
  const html = tasksPage(OWNER_KEY, NOW, ZONE);
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&#60;script&#62;"));
  const own = [' href="/favicon.svg"', ' href="/done"', ' href="/tasks.webmanifest"', ' href="/icon-192.png"'];
  assert.ok(!/(src|href)=/.test(own.reduce((h, x) => h.replace(x, ""), html))); // (the page's own icon, its app manifest and the link to the other page are the only links)
  assert.ok(html.includes('<link rel="icon" href="/favicon.svg" type="image/svg+xml">'));
  assert.ok(!html.includes('name="token"')); // (no token, no buttons)
});

test("only the owner's list is read", () => {
  assert.ok(!tasksPage(OWNER_KEY, NOW, ZONE).includes("Secret friend task"));
});

test("only loopback and tailnet host names are served (DNS rebinding)", async () => {
  const server = tasksPageServer(() => "<p>page</p>");
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  const status = (host: string) =>
    new Promise<number>((ok, bad) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/tasks", headers: { host } }, (res) => (res.resume(), ok(res.statusCode!)));
      req.on("error", bad).end();
    });
  try {
    assert.equal(await status("evil.example"), 421);
    assert.equal(await status(`evil.example:${port}`), 421);
    assert.equal(await status("127.0.0.1:1"), 421);
    assert.equal(await status(`127.0.0.1:${port}`), 200);
    assert.equal(await status(`localhost:${port}`), 200);
    assert.equal(await status("localhost"), 200);
    assert.equal(await status("x.y.ts.net"), 200);
    assert.equal(await status("x.y.ts.net:9443"), 200);
    assert.equal(await status("ts.net.evil.example"), 421);
    const icon = await new Promise<number>((ok, bad) => {
      const req = httpRequest({ host: "127.0.0.1", port, path: "/favicon.svg", headers: { host: "evil.example" } }, (res) => (res.resume(), ok(res.statusCode!)));
      req.on("error", bad).end();
    });
    assert.equal(icon, 421); // (the icon is behind the same Host check)
  } finally {
    server.close();
  }
});

test("routes, methods and headers", async () => {
  const server = tasksPageServer(() => "<p>page</p>");
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const page = await fetch(`${base}/tasks`);
    assert.equal(page.status, 200);
    assert.equal(await page.text(), "<p>page</p>");
    assert.equal(page.headers.get("cache-control"), "no-store");
    assert.equal(page.headers.get("referrer-policy"), "same-origin");
    assert.equal(page.headers.get("x-content-type-options"), "nosniff");
    assert.match(page.headers.get("content-security-policy")!, /^default-src 'none'/);
    assert.equal((await fetch(`${base}/healthz`)).status, 200);
    assert.equal((await fetch(`${base}/`)).status, 404);
    assert.equal((await fetch(`${base}/tasks/1`)).status, 404);
    assert.equal((await fetch(`${base}/tasks`, { method: "POST", body: "x" })).status, 405);
    assert.equal((await fetch(`${base}/tasks`, { method: "HEAD" })).status, 200);
    assert.match(page.headers.get("content-security-policy")!, /form-action 'self'/);
    assert.match(page.headers.get("content-security-policy")!, /img-src 'self'/);
    for (const p of ["/favicon.svg", "/favicon.ico"]) {
      const icon = await fetch(`${base}${p}`);
      assert.equal(icon.status, 200);
      assert.match(icon.headers.get("content-type")!, /^image\/svg\+xml/);
      assert.match(icon.headers.get("cache-control")!, /max-age/);
      assert.match(await icon.text(), /^<svg /);
    }
  } finally {
    server.close();
  }
});

test("app: the page installs as an app, and its service worker keeps the last copy for when the computer is off", async () => {
  const html = tasksPage(OWNER_KEY, NOW, ZONE, "t", "n0nce0n0nce0n0nce0");
  assert.ok(html.includes('<link rel="manifest" href="/tasks.webmanifest">'));
  assert.ok(html.includes(`data-at="${NOW}"`));
  assert.ok(html.includes('navigator.serviceWorker.register("/sw.js")'));
  const server = tasksPageServer(() => "<p>page</p>");
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const page = await fetch(`${base}/tasks`);
    assert.match(page.headers.get("content-security-policy")!, /manifest-src 'self'/);
    const m = await fetch(`${base}/tasks.webmanifest`);
    assert.match(m.headers.get("content-type")!, /^application\/manifest\+json/);
    const man = await m.json();
    assert.equal(man.start_url, "/tasks");
    assert.equal(man.display, "standalone");
    for (const i of man.icons) {
      const r = await fetch(`${base}${i.src}`);
      assert.equal(r.status, 200, i.src);
      assert.equal(r.headers.get("content-type"), "image/png");
      assert.deepEqual([...new Uint8Array(await r.arrayBuffer()).slice(1, 4)], [0x50, 0x4e, 0x47]); // "PNG"
    }
    const sw = await fetch(`${base}/sw.js`);
    assert.equal(sw.status, 200);
    assert.match(sw.headers.get("content-type")!, /^text\/javascript/);
    assert.equal(sw.headers.get("content-security-policy"), "default-src 'none'; connect-src 'self'");
    const src = await sw.text();
    new Function(src); // (parses)
    assert.match(src, /r\.method!=="GET"/); // (a POST is never answered from the cache)
  } finally {
    server.close();
  }
});

test("the service worker answers from the network, keeps the copy, and falls back to it when the network fails", async () => {
  const server = tasksPageServer(() => "<p>page</p>");
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const src = await (await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/sw.js`)).text();
  server.close();
  const store = new Map<string, Response>();
  const on: Record<string, (e: unknown) => void> = {};
  let up = true;
  const cache = { put: async (k: string, r: Response) => void store.set(k, r), match: async (k: string) => store.get(k)?.clone() };
  const env = {
    self: { addEventListener: (t: string, f: (e: unknown) => void) => (on[t] = f), skipWaiting: () => {} },
    clients: { claim: async () => {} },
    location: { origin: "https://ted.example.ts.net" },
    caches: { open: async () => cache, match: cache.match },
    // (a Response from fetch() has type "basic" in a browser; Node's is "default", so mark it the way the browser would)
    fetch: async () => (up ? Object.defineProperty(new Response("fresh", { status: 200 }), "type", { value: "basic" }) : Promise.reject(new TypeError("offline"))),
  };
  new Function(...Object.keys(env), src)(...Object.values(env));
  const get = async (path: string, method = "GET"): Promise<string | undefined> => {
    let answer: Promise<Response> | undefined;
    on.fetch!({ request: { method, url: `https://ted.example.ts.net${path}` }, respondWith: (p: Promise<Response>) => (answer = p), waitUntil: () => {} });
    return answer && (await answer).text();
  };
  assert.equal(await get("/tasks"), "fresh");
  await new Promise((ok) => setTimeout(ok, 0));
  assert.ok(store.has("/tasks"));
  up = false;
  assert.equal(await get("/tasks"), "fresh"); // (the kept copy)
  assert.equal(await get("/tasks/1/done", "POST"), undefined); // (not handled: goes to the network)
  assert.equal(await get("/elsewhere"), undefined);
});

// The tick-off: POST /tasks/<id>/done.
const post = (port: number, path: string, o: { host?: string; origin?: string | null; token?: string | null; type?: string; body?: string } = {}) =>
  new Promise<{ status: number; location?: string; body: string }>((ok, bad) => {
    const host = o.host ?? `127.0.0.1:${port}`;
    const body = o.body ?? (o.token === null ? "" : `token=${o.token}`);
    const headers: Record<string, string> = { host, "content-type": o.type ?? "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) };
    if (o.origin !== null) headers.origin = o.origin ?? `http://${host}`;
    const req = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c)).on("end", () => ok({ status: res.statusCode!, location: res.headers.location, body: b }));
    });
    req.on("error", bad).end(body);
  });

async function withServer(fn: (port: number, token: string) => Promise<void>): Promise<void> {
  const server = tasksPageServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  try {
    const html = await (await fetch(`http://127.0.0.1:${port}/tasks`)).text();
    await fn(port, /name="token" value="([0-9a-f]+)"/.exec(html)?.[1] ?? "");
  } finally {
    server.close();
  }
}
const statusOf = (key: string, id: number) => S.getItem(key, id)?.status;

test("a tick with the token and the page's own origin completes the task and goes back to the page", async () => {
  const id = add(OWNER_KEY, "Water plants", { due: "2026-10-22" }).item.id;
  await withServer(async (port, token) => {
    assert.ok(token.length >= 32);
    const r = await post(port, `/tasks/${id}/done`, { token });
    assert.equal(r.status, 303);
    assert.equal(r.location, "/tasks");
    assert.equal(statusOf(OWNER_KEY, id), "done");
    assert.equal((await post(port, `/tasks/${id}/done`, { token, host: `localhost:${port}` })).status, 404); // (already done: not open any more)
    const t = add(OWNER_KEY, "Sort mail").item.id;
    assert.equal((await post(port, `/tasks/${t}/done`, { token, host: "x.y.ts.net:9443", origin: "https://x.y.ts.net:9443" })).status, 303);
    assert.equal(statusOf(OWNER_KEY, t), "done");
  });
});

test("a tick without the right token or origin is refused, the same way, and changes nothing", async () => {
  const id = add(OWNER_KEY, "Feed cat").item.id;
  await withServer(async (port, token) => {
    const bad = [
      await post(port, `/tasks/${id}/done`, { token: null }),
      await post(port, `/tasks/${id}/done`, { token: "0".repeat(token.length) }),
      await post(port, `/tasks/${id}/done`, { token: token.slice(1) }),
      await post(port, `/tasks/${id}/done`, { token, origin: null }),
      await post(port, `/tasks/${id}/done`, { token, origin: "null" }), // (what a browser sends under no-referrer)
      await post(port, `/tasks/${id}/done`, { token, origin: "http://evil.example" }),
      await post(port, `/tasks/${id}/done`, { token, origin: `http://127.0.0.1:${port + 1}` }),
      await post(port, `/tasks/${id}/done`, { token, origin: `https://127.0.0.1:${port}` }),
      await post(port, `/tasks/${id}/done`, { token, host: "x.y.ts.net", origin: "https://other.y.ts.net" }),
    ];
    for (const r of bad) assert.deepEqual([r.status, r.body], [403, "forbidden"]);
    assert.equal(statusOf(OWNER_KEY, id), "open");
    assert.equal((await post(port, `/tasks/${id}/done`, { token, type: "text/plain" })).status, 415);
    assert.equal((await post(port, `/tasks/${id}/done`, { token, body: `token=${token}&x=${"a".repeat(5000)}` })).status, 413);
    assert.equal(statusOf(OWNER_KEY, id), "open");
  });
});

test("a tick from a foreign Host is misdirected", async () => {
  const id = add(OWNER_KEY, "Post letter").item.id;
  await withServer(async (port, token) => {
    assert.equal((await post(port, `/tasks/${id}/done`, { token, host: "evil.example", origin: "http://evil.example" })).status, 421);
    assert.equal(statusOf(OWNER_KEY, id), "open");
  });
});

test("another conversation's task is refused, and a GET changes nothing", async () => {
  let other = 0;
  for (let i = 0; i < 60; i++) other = add("a-friends-or-group-key", `Friend errand ${i}`).item.id; // (ids count per conversation: this one is past every owner id)
  const mine = add(OWNER_KEY, "Own errand").item.id;
  assert.ok(other > mine);
  await withServer(async (port, token) => {
    assert.equal((await post(port, `/tasks/${other}/done`, { token })).status, 404);
    assert.equal(statusOf("a-friends-or-group-key", other), "open");
    assert.equal((await post(port, "/tasks/abc/done", { token })).status, 405);
    assert.equal((await post(port, "/tasks", { token })).status, 405);
    assert.equal((await fetch(`http://127.0.0.1:${port}/tasks/${mine}/done`)).status, 404);
    assert.equal((await fetch(`http://127.0.0.1:${port}/tasks`, { method: "DELETE" })).status, 405);
    assert.equal(statusOf(OWNER_KEY, mine), "open");
  });
});

test("a repeating task moves to its next due, like the tool", async () => {
  const id = add(OWNER_KEY, "Stretch", { due: "2026-10-22", repeat: "every day" }).item.id;
  await withServer(async (port, token) => {
    assert.equal((await post(port, `/tasks/${id}/done`, { token })).status, 303);
    const it = S.getItem(OWNER_KEY, id)!;
    assert.equal(it.status, "open");
    assert.ok(it.due! > "2026-10-22" && it.doneAt !== undefined);
  });
});

test("the page's one script runs only with the response's nonce, and the CSP has no unsafe-inline for scripts", async () => {
  const get = async (port: number) => {
    const r = await fetch(`http://127.0.0.1:${port}/tasks`);
    return { csp: r.headers.get("content-security-policy")!, html: await r.text() };
  };
  const server = tasksPageServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    const port = (server.address() as AddressInfo).port;
    const [a, b] = [await get(port), await get(port)];
    const nonce = (x: { csp: string }) => /script-src 'nonce-([A-Za-z0-9+/=]{16,})'(;|$)/.exec(x.csp)?.[1];
    assert.ok(nonce(a) && nonce(b) && nonce(a) !== nonce(b)); // (new for every response)
    for (const x of [a, b]) {
      const script = /script-src ([^;]*)/.exec(x.csp)![1]!;
      assert.ok(!script.includes("unsafe-inline") && !script.includes("http") && !script.includes("*"));
      assert.match(x.csp, /^default-src 'none'; /);
      assert.ok(x.html.includes(`<script nonce="${nonce(x)}">`));
      assert.equal(x.html.match(/<script/g)!.length, 1); // (one script, not an external one)
      assert.ok(!/<script[^>]* src=/.test(x.html));
      assert.ok(x.html.includes('<noscript><meta http-equiv="refresh" content="60"></noscript>'));
      assert.ok(!/<meta http-equiv="refresh"/.test(x.html.replace(/<noscript>.*?<\/noscript>/s, "")));
    }
  } finally {
    server.close();
  }
});

test("the script posts the tick from the page (same token, same origin) and keeps the open sections over a refresh", () => {
  const html = tasksPage(OWNER_KEY, NOW, ZONE, "tok", "N0NCE");
  assert.ok(html.includes('<script nonce="N0NCE">'));
  assert.ok(html.includes('class="tick" method="post"')); // (without script the form posts as before)
  assert.match(html, /act\(new URL\(f\.action\)\.pathname/); // (every form goes through the queue)
  assert.match(html, /sessionStorage/);
  assert.doesNotThrow(() => new Function(/<script nonce="N0NCE">(.*)<\/script>/s.exec(html)![1]!)); // (it at least parses)
  assert.match(html, /d\.open=v\.o\[d\.dataset\.k\]/);
});

test("This week is split by day in time order; Later by Monday-started week; the empty heading goes with its last task (script parses)", () => {
  const key = "subgroups-key";
  add(key, "Wed late", { due: "2026-10-28T18:00" });
  add(key, "Wed early", { due: "2026-10-28T08:00" });
  add(key, "Tue", { due: "2026-10-27" });
  add(key, "Later Mon", { due: "2026-11-02" }); // week of Mon 2 Nov
  add(key, "Later Sun", { due: "2026-11-08" }); // same week
  add(key, "Later next", { due: "2026-11-09" });
  const html = tasksPage(key, NOW, ZONE, "tok", "N");
  const at = ["Tue 27 Oct", "Wed 28 Oct", "Week of Mon 2 Nov", "Week of Mon 9 Nov"].map((h) => index(html, `<li class="sub">${h}</li>`));
  assert.ok(at.every((i) => i >= 0), html);
  assert.deepEqual([...at].sort((a, b) => a - b), at);
  assert.ok(index(html, "Wed early") < index(html, "Wed late") && index(html, "Wed late") < at[2]!);
  assert.ok(index(html, "Later Sun") > at[2]! && index(html, "Later Sun") < at[3]!);
  assert.ok(index(html, "Later next") > at[3]!);
  assert.ok(!html.includes('<li class="sub"></li>'));
  assert.match(html, /classList\.contains\("sub"\)\)\{li\.hidden=!on/);
  assert.doesNotThrow(() => new Function(/<script nonce="N">(.*)<\/script>/s.exec(html)![1]!));
});

test("sub-headings follow the owner's local day, not UTC's", () => {
  const now = Date.parse("2026-10-30T11:00:00Z"); // Sat 31 Oct 00:00 in Auckland, still Fri 30 Oct in UTC
  add("zone-edge-key", "Edge", { due: "2026-11-07T23:30" }); // today+7 there: the last day of This week (UTC's today+7 would be 6 Nov)
  add("zone-edge-key", "Beyond", { due: "2026-11-08" }); // first day of Later, in the week of Mon 2 Nov
  const html = tasksPage("zone-edge-key", now, ZONE);
  assert.ok(html.includes('<li class="sub">Sat 7 Nov</li>'), html);
  assert.ok(html.includes('<li class="sub">Week of Mon 2 Nov</li>'), html);
});

// The date buttons: POST /tasks/<id>/move.
const { stepDate } = await import("../src/tasks/taskspage.ts");
const { systemZone } = await import("../src/core/timezone.ts");
const { addDays, dueLabel, localOf, wallToUtc, todayIn } = await import("../src/tasks/when.ts");
const { ledgerEntries } = await import("../src/core/messages.ts");
const { convIdOfKey, convPaths } = await import("../src/core/convpaths.ts");
const { peekConvDb } = await import("../src/core/convdb.ts");

test("the date rule: today is the minimum, a past date never jumps past today", () => {
  const rows: [string | undefined, "earlier" | "later", string, string | undefined][] = [
    [undefined, "earlier", "2026-10-22", "2026-10-22"],
    [undefined, "later", "2026-10-22", "2026-10-22"],
    ["2026-10-10", "earlier", "2026-10-22", "2026-10-22"],
    ["2026-10-10T09:00", "later", "2026-10-22", "2026-10-22"],
    ["2026-10-21", "later", "2026-10-22", "2026-10-22"],
    ["2026-10-22", "later", "2026-10-22", "2026-10-23"],
    ["2026-10-22T09:00", "earlier", "2026-10-22", undefined],
    ["2026-10-24", "later", "2026-10-22", "2026-10-25"],
    ["2026-10-24", "earlier", "2026-10-22", "2026-10-23"],
    ["2026-10-23", "earlier", "2026-10-22", "2026-10-22"], // (tomorrow back to today, never below)
    ["2026-10-31", "later", "2026-10-22", "2026-11-01"], // month end
    ["2026-11-01", "earlier", "2026-10-22", "2026-10-31"],
    ["2026-12-31", "later", "2026-10-22", "2027-01-01"], // year end
    ["2027-01-01", "earlier", "2026-10-22", "2026-12-31"],
    ["2028-02-28", "later", "2026-10-22", "2028-02-29"], // leap day
    ["2026-03-01", "later", "2026-02-28", "2026-03-02"],
    ["2026-03-01", "earlier", "2026-02-28", "2026-02-28"],
  ];
  for (const [due, dir, today, want] of rows) assert.equal(stepDate(due, dir, today), want, `${due} ${dir} on ${today}`);
});

const today = () => todayIn(Date.now(), systemZone());
const sc = (now = Date.now()) => ({ key: OWNER_KEY, zone: systemZone(), by: "owner", origin: "owner" as const, source: "chat" as const, now });
const addNow = (title: string, o: Partial<import("../src/tasks/store.ts").NewItem> = {}) => S.addItem(sc(), { kind: "task", title, ...o }).item.id;
const dueOf = (id: number) => S.getItem(OWNER_KEY, id)!.due;
const moveBody = async (port: number, id: number, token: string, dir: string) => {
  const r = await fetch(`http://127.0.0.1:${port}/tasks/${id}/move`, { method: "POST", redirect: "manual", headers: { origin: `http://127.0.0.1:${port}`, "content-type": "application/x-www-form-urlencoded" }, body: `token=${token}&dir=${dir}` });
  return { status: r.status, location: r.headers.get("location"), text: await r.text() };
};

test("a move changes only the date, keeps the time, and today is the earliest", async () => {
  const t = today();
  const timed = addNow("Dentist", { due: `${addDays(t, 3)}T14:30` });
  const dateless = addNow("Sort drawer");
  const late = addNow("Old bill", { due: addDays(t, -9) });
  const todayId = addNow("Standup", { due: t });
  await withServer(async (port, token) => {
    let r = await moveBody(port, timed, token, "later");
    assert.deepEqual([r.status, r.location], [303, "/tasks"]);
    assert.equal(dueOf(timed), `${addDays(t, 4)}T14:30`);
    assert.equal(S.getItem(OWNER_KEY, timed)!.dueZone, systemZone());
    r = await moveBody(port, timed, token, "earlier");
    assert.equal(r.status, 303);
    assert.equal(dueOf(timed), `${addDays(t, 3)}T14:30`);

    r = await moveBody(port, dateless, token, "later");
    assert.equal(dueOf(dateless), t); // (no date: today, with no time)
    r = await moveBody(port, late, token, "later");
    assert.equal(dueOf(late), t);
    r = await moveBody(port, todayId, token, "earlier"); // (does nothing)
    assert.equal(dueOf(todayId), t);
    for (let i = 1; i <= 3; i++) await moveBody(port, todayId, token, "later");
    assert.equal(dueOf(todayId), addDays(t, 3)); // (three taps, three days)
    assert.equal((await moveBody(port, todayId, token, "sideways")).status, 400);
  });
});

test("a move needs the token and the page's origin, and only touches the owner's open tasks", async () => {
  const id = addNow("Hold", { due: addDays(today(), 2) });
  const done = addNow("Finished", { due: addDays(today(), 2) });
  S.completeItem(sc(), done);
  let other = 0;
  for (let i = 0; i < 60; i++) other = add("another-key", `Other errand ${i}`, { due: addDays(today(), 2) }).item.id;
  await withServer(async (port, token) => {
    const url = `/tasks/${id}/move`;
    const zeros = "0".repeat(token.length);
    for (const r of [await post(port, url, { token: null, body: "dir=later" }), await post(port, url, { body: `token=${zeros}&dir=later` }), await post(port, url, { origin: "http://evil.example", body: `token=${token}&dir=later` }), await post(port, url, { origin: null, body: `token=${token}&dir=later` })])
      assert.deepEqual([r.status, r.body], [403, "forbidden"]);
    assert.equal(dueOf(id), addDays(today(), 2));
    assert.equal((await moveBody(port, 999_999, token, "later")).status, 404);
    assert.equal((await moveBody(port, done, token, "later")).status, 404);
    assert.equal(dueOf(done), addDays(today(), 2));
    assert.equal((await moveBody(port, other, token, "later")).status, 404);
    assert.equal(S.getItem("another-key", other)!.due, addDays(today(), 2));
  });
});

test("a move shifts the reminder by the same days, drops today's focus mark when it leaves today, and is in the history and journal", async () => {
  const t = today();
  const zone = systemZone();
  const id = addNow("Ring plumber", { due: addDays(t, 5), remindAt: wallToUtc(zone, addDays(t, 5), "08:15") });
  S.editItem(sc(), id, { focus: true });
  const overdue = addNow("Late thing", { due: addDays(t, -4), remindAt: wallToUtc(zone, addDays(t, 1), "09:00") });
  const soon = addNow("Soon thing", { due: addDays(t, 2), remindAt: wallToUtc(zone, t, "00:01") });
  const dateless = addNow("Loose end", { remindAt: wallToUtc(zone, addDays(t, 2), "10:00") });
  await withServer(async (port, token) => {
    await moveBody(port, id, token, "later");
    const it = S.getItem(OWNER_KEY, id)!;
    assert.equal(it.due, addDays(t, 6));
    assert.deepEqual(localOf(it.remindAt!, zone), { date: addDays(t, 6), time: "08:15" });
    assert.equal(it.focusOn, undefined); // (the new date is after today)
    await moveBody(port, overdue, token, "earlier"); // (4 days late to today: the reminder moves 4 days with it)
    assert.deepEqual(localOf(S.getItem(OWNER_KEY, overdue)!.remindAt!, zone), { date: addDays(t, 5), time: "09:00" });
    await moveBody(port, soon, token, "earlier"); // (a day back would put the reminder in the past, where it would fire at once: it stays)
    assert.equal(dueOf(soon), addDays(t, 1));
    assert.deepEqual(localOf(S.getItem(OWNER_KEY, soon)!.remindAt!, zone), { date: t, time: "00:01" });
    await moveBody(port, dateless, token, "later");
    assert.equal(dueOf(dateless), t);
    assert.deepEqual(localOf(S.getItem(OWNER_KEY, dateless)!.remindAt!, zone), { date: addDays(t, 2), time: "10:00" }); // (nothing to shift)
  });
  const ev = peekConvDb(convIdOfKey(OWNER_KEY))!.all<{ item_id: number; by: string; action: string; after: string }>("SELECT * FROM task_events WHERE item_id = ? ORDER BY id", id).at(-1)!;
  assert.deepEqual([ev.by, ev.action], ["owner", "edited"]);
  assert.ok(Object.keys(JSON.parse(ev.after)).includes("due"));
  const lines = ledgerEntries(convPaths(convIdOfKey(OWNER_KEY)).messages).filter((m) => m.kind === "journal").map((m) => m.text);
  assert.ok(lines.some((l) => l.startsWith(`Edited task #${id} 'Ring plumber' (changed due, reminder, focus)`) && l.includes("moved on the task page")), lines.join("\n"));
});

test("a focus mark stays when the task moves to today", async () => {
  const id = addNow("Keep focus", { due: addDays(today(), -2) });
  S.editItem(sc(), id, { focus: true });
  await withServer(async (port, token) => {
    await moveBody(port, id, token, "later");
    assert.equal(S.getItem(OWNER_KEY, id)!.focusOn, today());
  });
});

test("a repeating task moves only this occurrence: the rule stays and the next one follows from the new date", async () => {
  const t = today();
  const id = addNow("Water plants", { due: addDays(t, 2), repeat: "every day" });
  await withServer(async (port, token) => {
    await moveBody(port, id, token, "later");
    const it = S.getItem(OWNER_KEY, id)!;
    assert.deepEqual([it.due, it.repeat, it.status], [addDays(t, 3), "every day", "open"]);
    S.completeItem(sc(), id);
    assert.equal(dueOf(id), addDays(t, 4)); // (the day after the moved one, one live item)
    assert.equal(S.getItem(OWNER_KEY, id)!.repeat, "every day");
  });
});

test("the buttons are on open rows with the title in their label, off done rows, and earlier is disabled for a task due today", () => {
  const key = "stepper-key";
  const t = todayIn(NOW, ZONE);
  S.addItem(scope(key), { kind: "task", title: "Due today", due: t });
  S.addItem(scope(key), { kind: "task", title: "Due soon", due: addDays(t, 2) });
  const closed = S.addItem(scope(key), { kind: "task", title: "Closed one", due: addDays(t, 2) }).item.id;
  S.completeItem(scope(key), closed);
  const html = tasksPage(key, NOW, ZONE, "tok", "N");
  const li = (title: string) => new RegExp(`<li[^>]*>(?:(?!</li>).)*${title}(?:(?!</li>).)*</li>`, "s").exec(html)![0];
  assert.equal((li("Due today").match(/class="step"/g) ?? []).length, 1);
  assert.match(li("Due today"), /<button name="dir" value="earlier"[^>]* aria-label="Move earlier: Due today" disabled>/);
  assert.ok(!/value="later"[^>]* disabled/.test(li("Due today")));
  assert.ok(!/value="earlier"[^>]* disabled/.test(li("Due soon")));
  assert.match(li("Due soon"), /aria-label="Move later: Due soon"/);
  assert.ok(!li("Closed one").includes('class="step"'));
  assert.ok(!tasksPage(key, NOW, ZONE).includes('class="step"')); // (no token, no buttons)
  assert.doesNotThrow(() => new Function(/<script nonce="N">(.*)<\/script>/s.exec(html)![1]!));
});

test("a date is said in words near today, and a date button says the day it leads to; with no date or a past one there is one way, to today", () => {
  const t = "2026-05-12";
  const said = ["2026-05-08", "2026-05-11", "2026-05-12T09:30", "2026-05-13", "2026-05-15T18:00", "2027-01-04", "2027-05-10"].map((d) => dueLabel(d, t));
  assert.deepEqual(said, ["4 days ago", "Yesterday", "Today 09:30", "Tomorrow", "Fri 15 May 18:00", "Mon 4 Jan", "Mon 10 May 2027"]);
  const key = "labels-key";
  const day = todayIn(NOW, ZONE);
  S.addItem(scope(key), { kind: "task", title: "Late one", due: addDays(day, -3) });
  S.addItem(scope(key), { kind: "task", title: "Dateless one" });
  S.addItem(scope(key), { kind: "task", title: "Soon one", due: addDays(day, 2) });
  const html = tasksPage(key, NOW, ZONE, "tok", "N");
  const buttons = (title: string) => [...rowOf(html, title).matchAll(/<button name="dir"[^>]*?( disabled)?>(?:<svg.*?<\/svg>)?<span class="l">([^<]*)/g)].map((m) => (m[1] ? "off" : m[2]));
  assert.deepEqual(buttons("Late one"), ["off", "Today"]);
  assert.deepEqual(buttons("Dateless one"), ["off", "Today"]);
  assert.deepEqual(buttons("Soon one"), ["Tomorrow", dueLabel(addDays(day, 3), day)]);
});

// The pin button: POST /tasks/<id>/focus.
const focusBody = async (port: number, id: number, token: string, on: string) => {
  const r = await fetch(`http://127.0.0.1:${port}/tasks/${id}/focus`, { method: "POST", redirect: "manual", headers: { origin: `http://127.0.0.1:${port}`, "content-type": "application/x-www-form-urlencoded" }, body: `token=${token}&on=${on}` });
  return { status: r.status, location: r.headers.get("location") };
};
const clearFocus = () => {
  for (const it of S.listItems(OWNER_KEY, { limit: 200 }, Date.now(), systemZone())) if (S.isFocus(it, today())) S.editItem(sc(), it.id, { focus: false });
};
const journal = () => ledgerEntries(convPaths(convIdOfKey(OWNER_KEY)).messages).filter((m) => m.kind === "journal").map((m) => m.text);
const rowOf = (html: string, title: string) => new RegExp(`<li[^>]*>(?:(?!</li>).)*${title}(?:(?!</li>).)*</li>`, "s").exec(html)![0];

test("a pin puts the task in Focus today and an unpin takes it out, with the date untouched and one journal line each", async () => {
  clearFocus();
  const later = addNow("Pin next week", { due: addDays(today(), 7) });
  const late = addNow("Pin overdue", { due: addDays(today(), -3) });
  const loose = addNow("Pin dateless");
  await withServer(async (port, token) => {
    for (const id of [later, late, loose]) {
      const was = dueOf(id);
      assert.deepEqual(await focusBody(port, id, token, "1"), { status: 303, location: "/tasks" });
      assert.equal(S.getItem(OWNER_KEY, id)!.focusOn, today());
      assert.equal(dueOf(id), was);
    }
    const html = await (await fetch(`http://127.0.0.1:${port}/tasks`)).text();
    const focus = /<details class="sec focus"[^>]* open>.*?<\/details>/s.exec(html)![0];
    for (const t of ["Pin next week", "Pin overdue", "Pin dateless"]) {
      assert.ok(focus.includes(t), t);
      assert.match(rowOf(html, t), /aria-pressed="true"/);
    }
    await focusBody(port, later, token, "1"); // (a stale page tapped twice: nothing more)
    assert.equal(journal().filter((l) => l.includes("'Pin next week'") && l.includes("pinned on the task page")).length, 1);
    assert.deepEqual(await focusBody(port, later, token, "0"), { status: 303, location: "/tasks" });
    assert.equal(S.getItem(OWNER_KEY, later)!.focusOn, undefined);
    assert.equal(dueOf(later), addDays(today(), 7));
    const before = journal().length;
    await focusBody(port, later, token, "0");
    assert.equal(journal().length, before);
    assert.ok(journal().some((l) => l.includes("'Pin next week'") && l.includes("unpinned on the task page")));
    assert.equal((await focusBody(port, later, token, "maybe")).status, 400);
  });
});

test("a pin needs the token and the page's origin, and only touches the owner's open tasks", async () => {
  clearFocus();
  const id = addNow("Guarded pin");
  const done = addNow("Finished pin");
  S.completeItem(sc(), done);
  const other = add("another-key", "Other pin").item.id;
  await withServer(async (port, token) => {
    const url = `/tasks/${id}/focus`;
    for (const r of [await post(port, url, { token: null, body: "on=1" }), await post(port, url, { body: `token=${"0".repeat(token.length)}&on=1` }), await post(port, url, { origin: "http://evil.example", body: `token=${token}&on=1` }), await post(port, url, { origin: null, body: `token=${token}&on=1` })])
      assert.deepEqual([r.status, r.body], [403, "forbidden"]);
    assert.equal(S.getItem(OWNER_KEY, id)!.focusOn, undefined);
    for (const x of [999_999, done, other]) assert.equal((await focusBody(port, x, token, "1")).status, 404);
    assert.equal(S.getItem(OWNER_KEY, done)!.focusOn, undefined);
    assert.equal(S.getItem("another-key", other)!.focusOn, undefined);
  });
});

test("there is no limit on pins", () => {
  clearFocus();
  const ids = Array.from({ length: 7 }, (_, i) => addNow(`Many pin ${i}`));
  for (const id of ids) S.editItem(sc(), id, { focus: true });
  const html = tasksPage(OWNER_KEY, Date.now(), systemZone(), "tok");
  assert.equal(ids.filter((id) => S.getItem(OWNER_KEY, id)!.focusOn === today()).length, 7);
  assert.ok(!/<button name="on"[^>]*disabled/.test(html) && !html.includes("is full"));
});

test("the command palette is served with the script, and its add goes through a guarded POST", async () => {
  const html = tasksPage(OWNER_KEY, Date.now(), systemZone(), "tok", "N");
  assert.match(html, /<div id="cmdk" data-token="tok"[^>]* hidden>/);
  assert.match(html, /e\.metaKey\|\|e\.ctrlKey/);
  assert.match(html, /"Add: "\+hint\(t\)/);
  assert.match(html, /<button type="button" class="icon-btn" id="plus"/);
  assert.match(html, /if\(C\.hidden\)openC\(\);else close\(\)/);
  assert.ok(!tasksPage(OWNER_KEY, Date.now(), systemZone(), "tok").includes(`id="cmdk"`));
  assert.ok(!tasksPage(OWNER_KEY, Date.now(), systemZone(), "tok").includes(`id="plus"`));
  const added: (string | undefined)[][] = [];
  const server = tasksPageServer(undefined, undefined, undefined, undefined, undefined, (t, d) => void added.push([t, d]));
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  try {
    const token = /name="token" value="([0-9a-f]+)"/.exec(await (await fetch(`http://127.0.0.1:${port}/tasks`)).text())?.[1] ?? "";
    assert.equal((await post(port, "/tasks/add", { body: `token=${"0".repeat(token.length)}&title=Nope` })).status, 403);
    assert.equal((await post(port, "/tasks/add", { origin: "http://evil.example", body: `token=${token}&title=Nope` })).status, 403);
    assert.equal((await post(port, "/tasks/add", { body: `token=${token}&title=%20` })).status, 400);
    assert.equal((await post(port, "/tasks/add", { body: `token=${token}&title=Buy+stamps` })).status, 303);
    assert.deepEqual(added, [["Buy stamps", undefined]]);
    assert.equal((await post(port, "/tasks/add", { body: `token=${token}&title=Fix+bike+tomorrow+at+3pm` })).status, 303);
    const tomorrow = addDays(todayIn(Date.now(), systemZone()), 1);
    assert.deepEqual(added[1], ["Fix bike", `${tomorrow}T15:00`]);
  } finally {
    server.close();
  }
});

test("no token, no pin button; the script saves the page state before a pin", () => {
  addNow("Bare pin");
  assert.ok(!tasksPage(OWNER_KEY, Date.now(), systemZone()).includes("/focus"));
  const html = tasksPage(OWNER_KEY, Date.now(), systemZone(), "tok", "N");
  assert.match(html, /class="pin" method="post" action="\/tasks\/\d+\/focus"/);
  assert.doesNotThrow(() => new Function(/<script nonce="N">(.*)<\/script>/s.exec(html)![1]!));
});

test("the pill bar lists the tags and the fields the rows show, with counts; every row carries its pills; without script there is no bar", () => {
  const k = "pill-page-key";
  const mk = (title: string, o: Partial<import("../src/tasks/store.ts").NewItem> = {}) => S.addItem(scope(k), { title, ...o });
  mk("Draft the report", { tags: ["work", "london"], due: "2026-10-23" });
  mk("Send the invoice", { tags: ["work"], person: "Ana", kind: "owed_to_me" });
  mk("Book the dentist", { tags: ["private"], remindAt: NOW + 3_600_000 });
  mk("Water the plants", { repeat: "every monday at 09:00", due: "2026-10-26" });
  mk("Plain one");
  mk("Call back", { person: "Zed" });
  mk("Text back", { person: "Zed" });
  const html = tasksPage(k, NOW, ZONE, "tok", "nonce1");
  const bar = /<div class="pillbar".*?<\/div><\/div>/s.exec(html)![0];
  const [top, people] = bar.split('<div class="pills people">') as [string, string];
  assert.match(bar, /aria-pressed="true">all<\/button>/);
  assert.match(bar, /data-p="t:work" aria-pressed="false">work <span class="n">2<\/span>/);
  assert.match(bar, /data-p="k:owed_to_me"[^>]*>waiting on /);
  assert.match(people, /data-p="p:Ana"/); // people sit in their own scrolling row
  assert.ok(people.indexOf("p:Zed") < people.indexOf("p:Ana")); // (most tasks first)
  assert.ok(!top.includes("p:Ana") && !people.includes("t:work"));
  assert.match(bar, /role="group" aria-label="Filter tasks"/);
  assert.match(bar, /data-p="r:reminder"/);
  assert.match(bar, /data-p="r:repeats"/);
  assert.ok(top.indexOf(">all<") < top.indexOf("t:work") && top.indexOf("t:work") < top.indexOf("k:owed_to_me")); // "all" first, then the most used (2 before 1), ties by label
  assert.ok(top.indexOf("t:london") < top.indexOf("t:private") && top.indexOf("t:private") < top.indexOf("k:owed_to_me")); // (the 1s by label)
  const rowOf = (title: string) => new RegExp(`<li[^>]*>(?:(?!</li>).)*${title}`, "s").exec(html)![0];
  assert.match(rowOf("Draft the report"), /data-pills="\[&#34;t:work&#34;,&#34;t:london&#34;\]"/);
  assert.doesNotMatch(rowOf("Plain one"), /data-pills/);
  assert.match(html, /<span class="tag (c\d)" data-p="t:work">work<\/span><span class="tag c\d" data-p="t:london">london<\/span>/); // (the row shows them as small pills)
  const colour = (re: RegExp) => re.exec(html)?.[1];
  assert.equal(colour(/class="pill chip (c\d)" data-p="t:work"/), colour(/class="tag (c\d)" data-p="t:work"/), "a tag has the same colour in the bar and on the row");
  assert.ok(!tasksPage(k, NOW, ZONE, "tok").includes('class="pills"')); // (no nonce, no script: no bar)
  assert.ok(!tasksPage(OWNER_KEY, NOW, ZONE, "tok", "nonce1").includes('data-p="t:'));
  assert.match(html, /localStorage/);
});

test("the page's inline script parses (the pill filter lives in it)", async () => {
  const { Script } = await import("node:vm");
  const src = /<script nonce="n1">([\s\S]*)<\/script>/.exec(tasksPage(OWNER_KEY, NOW, ZONE, "tok", "n1"))![1]!;
  assert.doesNotThrow(() => new Script(src));
  assert.match(src, /aria-pressed|setAttribute\("aria-pressed"/);
});

test("POST /tasks/add stores the date read from the text and keeps the rest as the title", async () => {
  await withServer(async (port, token) => {
    assert.equal((await post(port, "/tasks/add", { body: `token=${token}&title=Fix+bike+tomorrow+at+3pm` })).status, 303);
    const tomorrow = addDays(todayIn(Date.now(), systemZone()), 1);
    const it = S.listItems(OWNER_KEY, { limit: 200 }, Date.now(), systemZone()).find((i) => i.title === "Fix bike");
    assert.equal(it?.due, `${tomorrow}T15:00`);
  });
});

test("a double click edits an open task's title in place: only open rows carry an id; POST /tasks/<id>/edit renames, guarded like the other posts", async () => {
  const id = addNow("Fix bkie");
  const html = tasksPage(OWNER_KEY, Date.now(), systemZone(), "tok", "N");
  assert.match(html, new RegExp(`<li[^>]* data-id="${id}"`));
  assert.ok(!tasksPage(OWNER_KEY, Date.now(), systemZone()).includes("data-id="), "no token, no editing");
  assert.match(html, /addEventListener\("dblclick"/);
  const server = tasksPageServer();
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const port = (server.address() as AddressInfo).port;
  try {
    const token = /name="token" value="([0-9a-f]+)"/.exec(await (await fetch(`http://127.0.0.1:${port}/tasks`)).text())?.[1] ?? "";
    assert.equal((await post(port, `/tasks/${id}/edit`, { body: `token=${"0".repeat(token.length)}&title=Nope` })).status, 403);
    assert.equal((await post(port, `/tasks/${id}/edit`, { body: `token=${token}&title=%20` })).status, 400);
    assert.equal((await post(port, `/tasks/999999/edit`, { body: `token=${token}&title=Nope` })).status, 404);
    assert.equal((await post(port, `/tasks/${id}/edit`, { body: `token=${token}&title=Fix+bike` })).status, 303);
    assert.equal(S.getItem(OWNER_KEY, id)?.title, "Fix bike");
  } finally {
    server.close();
  }
});

// Actions made while the computer was off: the page sends them later, each with the moment it was made (`at`).
const form = (token: string, o: Record<string, string | number>) => ({ body: String(new URLSearchParams({ token, ...Object.fromEntries(Object.entries(o).map(([k, v]) => [k, String(v)])) })) });
const DAY_MS = 86_400_000;

test("a late action counts for the moment it was made: a daily task ticked yesterday is due today, 'tomorrow' is read from that day", async () => {
  const at = Date.now() - DAY_MS;
  const yesterday = todayIn(at, systemZone());
  const daily = addNow("Late vitamins", { due: yesterday, repeat: "every day" });
  const moved = addNow("Late errand", { due: yesterday });
  await withServer(async (port, token) => {
    assert.equal((await post(port, `/tasks/${daily}/done`, form(token, { at }))).status, 303);
    assert.equal(dueOf(daily), today());
    assert.equal(S.getItem(OWNER_KEY, daily)!.doneAt, at);
    assert.equal((await post(port, `/tasks/${moved}/move`, form(token, { at: at + 1, dir: "later" }))).status, 303);
    assert.equal(dueOf(moved), today());
    assert.equal((await post(port, "/tasks/add", form(token, { at: at + 2, title: "Late parcel tomorrow" }))).status, 303);
    assert.equal(S.listItems(OWNER_KEY, { limit: 200 }, Date.now(), systemZone()).find((i) => i.title === "Late parcel")?.due, today());
  });
});

test("an action sent again because its answer was lost is not done twice", async () => {
  const at = Date.now() - 60_000;
  const daily = addNow("Twice vitamins", { due: today(), repeat: "every day" });
  const step = addNow("Twice moved", { due: today() });
  await withServer(async (port, token) => {
    for (let i = 0; i < 2; i++) {
      assert.equal((await post(port, `/tasks/${daily}/done`, form(token, { at }))).status, 303);
      assert.equal((await post(port, `/tasks/${step}/move`, form(token, { at: at + 1, dir: "later" }))).status, 303);
      assert.equal((await post(port, "/tasks/add", form(token, { at: at + 2, title: "Twice added" }))).status, 303);
    }
    assert.equal(dueOf(daily), addDays(today(), 1));
    assert.equal(dueOf(step), addDays(today(), 1));
    const added = S.listItems(OWNER_KEY, { limit: 200 }, Date.now(), systemZone()).filter((i) => i.title === "Twice added");
    assert.equal(added.length, 1);
    S.completeItem(sc(), added[0]!.id); // (finished meanwhile: sent once more, it does not come back)
    assert.equal((await post(port, "/tasks/add", form(token, { at: at + 2, title: "Twice added" }))).status, 303);
    assert.equal(S.listItems(OWNER_KEY, { limit: 200 }, Date.now(), systemZone()).filter((i) => i.title === "Twice added").length, 0);
  });
});

test("a repeating task ticked late, but done since in the chat, does not skip a date", async () => {
  const id = addNow("Both vitamins", { due: today(), repeat: "every day" });
  S.completeItem(sc(), id);
  await withServer(async (port, token) => assert.equal((await post(port, `/tasks/${id}/done`, form(token, { at: Date.now() - 3_600_000 }))).status, 303));
  assert.equal(dueOf(id), addDays(today(), 1));
});

test("what can never be taken is told apart from what may be tried again; a strange moment is refused; one ahead of the clock is now", async () => {
  const id = addNow("Odd moments", { due: today() });
  await withServer(async (port, token) => {
    assert.equal((await post(port, "/tasks/add", form(token, { title: "long words ".repeat(30) }))).status, 409); // (over the store's limit)
    for (const at of ["0", "-5", "soon", "1e12", ""]) assert.equal((await post(port, `/tasks/${id}/done`, form(token, { at }))).status, 400, at);
    assert.equal(statusOf(OWNER_KEY, id), "open");
    assert.equal((await post(port, `/tasks/${id}/done`, form(token, { at: Date.now() + DAY_MS }))).status, 303);
    assert.ok(S.getItem(OWNER_KEY, id)!.doneAt! <= Date.now());
  });
});

test("the page asks for the token of the running server, on its own Host only, and the service worker never keeps it", async () => {
  await withServer(async (port, token) => {
    const r = await fetch(`http://127.0.0.1:${port}/tasks/token`);
    assert.deepEqual([r.status, await r.text(), r.headers.get("cache-control"), r.headers.get("access-control-allow-origin")], [200, token, "no-store", null]);
    const foreign = await new Promise<number>((ok, bad) => httpRequest({ host: "127.0.0.1", port, path: "/tasks/token", headers: { host: "evil.example" } }, (x) => (x.resume(), ok(x.statusCode!))).on("error", bad).end());
    assert.equal(foreign, 421);
    assert.ok(!(await (await fetch(`http://127.0.0.1:${port}/sw.js`)).text()).includes("/tasks/token"));
  });
});
