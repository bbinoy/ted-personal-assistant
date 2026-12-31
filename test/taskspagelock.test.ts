import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Who may open a task page (src/modules/tasks/pageserver.ts, src/core/pagelinks.ts): every conversation's own secret link, the PIN chosen on the first visit, the lock after wrong ones, the 30 days, a new
// link that ends everything of the old one, and that a page only ever shows and changes its own conversation's list.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "taskspagelock-test-"));
process.env.INTAKE_BASE_URL = "https://ted.example.org";

const S = await import("../src/tasks/store.ts");
const L = await import("../src/core/pagelinks.ts");
const T = await import("../src/tenants/tenants.ts");
const { setSponsor } = await import("../src/conversation/groupstore.ts");
const { convDb, removeConvDir } = await import("../src/core/convdb.ts");
const { friendConvId, groupConvId } = await import("../src/core/convpaths.ts");
const { instanceDb } = await import("../src/core/instancedb.ts");
const { createTasksServer } = await import("../src/modules/tasks/tasktools.ts");
const { listening, PIN } = await import("./pagehelp.ts");

const DAY = 86_400_000;
const add = (key: string, title: string) => S.addItem({ key, zone: "Europe/Lisbon", by: "x", origin: "owner", source: "chat", now: Date.now() }, { kind: "task", title }).item.id;
const linkOf = (conv: string, renew = false) => `/tasks/${L.pageLink(conv, "tasks", { renew })!}`;
let n = 0;
/** A group the owner sponsors, with one task. */
const newGroup = (sponsor = "owner") => {
  const key = `lock-group-${++n}`;
  setSponsor(key, sponsor, "Trip");
  return { key, conv: groupConvId(key), id: add(key, `Book ferry ${n}`) };
};

async function served(fn: (ask: (path: string, o?: { form?: Record<string, string>; cookie?: string; origin?: string | null; host?: string; ip?: string }) => Promise<{ status: number; body: string; headers: Headers; cookie: string }>) => Promise<void>, o: Parameters<typeof listening>[0] = {}): Promise<void> {
  const { port, close } = await listening({ perIpPerMinute: 10_000, perTokenPerMinute: 10_000, ...o });
  try {
    await fn(async (path, a = {}) => {
      const headers: Record<string, string> = { ...(a.cookie ? { cookie: a.cookie } : {}), ...(a.ip ? { "x-forwarded-for": a.ip } : {}), ...(a.form && a.origin !== null ? { origin: a.origin ?? "https://ted.example.org" } : {}) };
      const r = await fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", headers, ...(a.form ? { method: "POST", body: new URLSearchParams(a.form) } : {}) });
      return { status: r.status, body: await r.text(), headers: r.headers, cookie: (r.headers.get("set-cookie") ?? "").split(";")[0]! };
    });
  } finally {
    close();
  }
}
const both = (pin: string) => ({ pin, again: pin });

test("the first visit chooses the PIN, and nothing of the list is shown before; a second device enters it", async () => {
  const g = newGroup();
  const base = linkOf(g.conv);
  await served(async (ask) => {
    for (const path of [base, `${base}/`]) {
      const r = await ask(path);
      assert.deepEqual([r.status, /Choose a PIN/.test(r.body), /Book ferry|<script/.test(r.body)], [401, true, false]);
    }
    assert.deepEqual([(await ask(`${base}/token`)).status, (await ask(`${base}/${g.id}/done`, { form: { token: "x" } })).status], [401, 401]);
    assert.equal((await ask(`${base}/pin`, { form: { pin: PIN, again: "111222" } })).status, 400);
    for (const weak of ["482", "4839201", "1234", "9876", "1111", "1212", "1987", "2004", "123456", "121212", "112233", "abcd"]) assert.equal((await ask(`${base}/pin`, { form: both(weak) })).status, 400, weak);
    assert.equal((await ask(`${base}/pin`, { form: both(PIN), origin: "https://evil.example" })).status, 403);
    assert.equal((await ask(`${base}/pin`, { form: both(PIN), origin: null })).status, 403);
    assert.equal(L.pinState(g.conv, "tasks"), "unset");

    const set = await ask(`${base}/pin`, { form: both(PIN) });
    assert.deepEqual([set.status, set.headers.get("location")], [303, base]);
    const page = await ask(base, { cookie: set.cookie });
    assert.deepEqual([page.status, page.body.includes(`Book ferry ${n}`)], [200, true]);

    assert.match((await ask(base)).body, /Enter the PIN/);
    assert.equal((await ask(`${base}/pin`, { form: both("482910") })).status, 401, "a PIN is set once: whoever comes second cannot choose another");
    const second = await ask(`${base}/pin`, { form: { pin: PIN } });
    assert.equal((await ask(base, { cookie: second.cookie })).status, 200);
  });
  const row = convDb(g.conv).get<{ pin: string }>("SELECT pin FROM page_link WHERE page = 'tasks'")!;
  assert.match(row.pin, /^[0-9a-f]{32}:[0-9a-f]{64}$/);
  assert.ok(!row.pin.includes(PIN), "only a hash is kept");
});

test("the cookie is for this link only, unreadable to scripts, https only; a made-up or changed one opens nothing", async () => {
  const g = newGroup();
  const other = newGroup();
  const [base, theirs] = [linkOf(g.conv), linkOf(other.conv)];
  await served(async (ask) => {
    await ask(`${theirs}/pin`, { form: both("730264") });
    const { port, close } = await listening();
    const { request } = await import("node:http");
    const raw = await new Promise<string>((ok) => {
      const body = String(new URLSearchParams(both(PIN)));
      request({ host: "127.0.0.1", port, path: `${base}/pin`, method: "POST", headers: { host: "ted.example.org", origin: "https://ted.example.org", "content-type": "application/x-www-form-urlencoded", "content-length": body.length } }, (r) => (r.resume(), ok(String(r.headers["set-cookie"])))).end(body);
    });
    close();
    for (const part of [`Path=${base};`, "HttpOnly", "SameSite=Lax", "Secure", `Max-Age=${30 * 86_400}`]) assert.ok(raw.includes(part), `${part} in ${raw}`);
    const cookie = raw.split(";")[0]!;
    assert.equal((await ask(base, { cookie })).status, 200);
    assert.equal((await ask(theirs, { cookie })).status, 401);
    for (const bad of [`${cookie}x`, cookie.replace(/=\d/, "=9"), "ted_tasks=", "ted_tasks=9999999999999.x"]) assert.equal((await ask(base, { cookie: bad })).status, 401, bad);
  });
});

test("the PIN is asked for again after 30 days", async () => {
  const g = newGroup();
  const base = linkOf(g.conv);
  let now = Date.now();
  await served(async (ask) => {
    const { cookie } = await ask(`${base}/pin`, { form: both(PIN) });
    now += 30 * DAY - 60_000;
    assert.equal((await ask(base, { cookie })).status, 200);
    now += 120_000;
    assert.equal((await ask(base, { cookie })).status, 401);
  }, { now: () => now });
});

test("ten wrong PINs in a row lock the link for good, also when sent at once; an unlocked device stays; the right one resets the count", async () => {
  const g = newGroup();
  const base = linkOf(g.conv);
  await served(async (ask) => {
    const { cookie } = await ask(`${base}/pin`, { form: both(PIN) });
    const wrong = () => ask(`${base}/pin`, { form: { pin: "000000" } });
    for (let i = 0; i < 9; i++) assert.equal((await wrong()).status, 401);
    assert.equal((await ask(`${base}/pin`, { form: { pin: PIN } })).status, 303);
    await Promise.all(Array.from({ length: 25 }, wrong));
    assert.equal(L.pinState(g.conv, "tasks"), "dead");
    assert.equal(convDb(g.conv).num("SELECT tries FROM page_link WHERE page = 'tasks'"), L.PIN_TRIES, "no try beyond the limit was checked");
    const late = await ask(`${base}/pin`, { form: { pin: PIN } });
    assert.deepEqual([late.status, late.cookie, /Locked/.test(late.body)], [401, "", true], "the right PIN comes too late");
    assert.equal((await ask(base, { cookie })).status, 200);
  });
});

test("a new link: the old one is a 404, its devices are locked out, and a new PIN is chosen", async () => {
  const g = newGroup();
  const old = linkOf(g.conv);
  assert.equal(linkOf(g.conv), old, "asking again gives the same link");
  await served(async (ask) => {
    const { cookie } = await ask(`${old}/pin`, { form: both(PIN) });
    const base = linkOf(g.conv, true);
    assert.notEqual(base, old);
    const gone = await ask(old, { cookie });
    assert.deepEqual([gone.status, /Ask in the chat for the task page/.test(gone.body), /Book ferry/.test(gone.body)], [404, true, false]);
    assert.equal((await ask(`${old}/pin`, { form: { pin: PIN } })).status, 404);
    const r = await ask(base, { cookie });
    assert.deepEqual([r.status, /Choose a PIN/.test(r.body)], [401, true]);
  });
});

test("search engines are told no on every answer, and a link leaves in no Referer", async () => {
  const g = newGroup();
  const base = linkOf(g.conv);
  await served(async (ask) => {
    const { cookie } = await ask(`${base}/pin`, { form: both(PIN) });
    for (const r of [await ask(base), await ask(base, { cookie }), await ask("/tasks/none"), await ask(`${base}/manifest.webmanifest`), await ask(`${base}/sw.js`)]) {
      assert.equal(r.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
      assert.equal(r.headers.get("referrer-policy"), "same-origin");
      assert.equal(r.headers.get("cache-control"), "no-store");
    }
    for (const r of [await ask(base), await ask(base, { cookie })]) assert.match(r.body, /<meta name="robots" content="noindex, nofollow, noarchive">/);
  });
});

test("a friend and a group see and change their own list only, in the history as themselves", async () => {
  const rec = T.addTenant({ aci: "44444444-4444-4555-8666-777777777777", name: "Robin" })!;
  const hers = { key: `tenant:${rec.id}`, conv: friendConvId(rec.id), id: add(`tenant:${rec.id}`, "Water the ferns") };
  const g = newGroup();
  add("owner", "Owner errand");
  await served(async (ask) => {
    for (const [c, by] of [[hers, "friend"], [g, "a member"]] as const) {
      const base = linkOf(c.conv);
      const { cookie } = await ask(`${base}/pin`, { form: both(PIN) });
      const html = (await ask(base, { cookie })).body;
      assert.ok(html.includes(S.getItem(c.key, c.id)!.title) && !html.includes("Owner errand"));
      const token = /name="token" value="([0-9a-f]+)"/.exec(html)![1]!;
      assert.equal((await ask(`${base}/${c.id}/done`, { cookie, form: { token } })).status, 303);
      assert.equal(S.getItem(c.key, c.id)!.status, "done");
      assert.equal(convDb(c.conv).get<{ by: string }>("SELECT by FROM task_events ORDER BY id DESC LIMIT 1")!.by, by);
      assert.equal((await ask(`${base}/add`, { cookie, form: { token, title: "From the page" } })).status, 303);
      assert.ok(S.listItems(c.key, {}, Date.now(), "UTC").some((i) => i.title === "From the page"));
    }
    assert.ok(!S.listItems("owner", {}, Date.now(), "UTC").some((i) => i.title === "From the page"));
    assert.equal((await ask(linkOf("owner"))).status, 401);

    const base = linkOf(hers.conv);
    T.setStatus(rec.id, "suspended");
    assert.equal((await ask(base)).status, 404, "a suspended friend's page is gone");
    assert.equal((await ask(linkOf(newGroup(rec.id).conv))).status, 404, "and the groups she sponsors");
  });
});

test("everybody has their own page of what was done: own journal, own undo, and never the owner's mailbox", async () => {
  const { recordMessage } = await import("../src/core/messages.ts");
  const { journalText } = await import("../src/core/sinks/journalsink.ts");
  const { convPaths } = await import("../src/core/convpaths.ts");
  const rec = T.addTenant({ aci: "55555555-4444-4555-8666-777777777777", name: "Kim" })!;
  const g = newGroup();
  const all = [{ key: "owner", conv: "owner", by: "owner" }, { key: `tenant:${rec.id}`, conv: friendConvId(rec.id), by: "friend" }, { key: g.key, conv: g.conv, by: "a member" }].map((c, i) => {
    const id = add(c.key, `Added in ${i}`);
    const at = Date.now() - 60_000 + i * 10;
    const line = (ts: number, cat: string, what: string, undo: string) => recordMessage("journal", ts, journalText({ what, why: { text: "a look" }, undo }), new Date(ts), convPaths(c.conv).messages, { cat });
    line(at, "task", `Added task #${id} 'Added in ${i}'`, `say 'drop task #${id}'`);
    line(at + 1, "archive", `Archived “Newsletter ${i}”`, `npm run restore mail${i}, or say 'restore that'`);
    return { ...c, id, at };
  });
  const restored: string[] = [];
  await served(async (ask) => {
    for (const [i, c] of all.entries()) {
      const base = linkOf(c.conv);
      assert.deepEqual([(await ask(`${base}/done`)).status, (await ask(`${base}/done/${c.at}/undo`, { form: { token: "x" } })).status], [401, 401], "not without the PIN");
      const { cookie } = await ask(`${base}/pin`, { form: both(PIN) });
      assert.ok((await ask(base, { cookie })).body.includes(`href="${base}/done"`));
      const html = (await ask(`${base}/done`, { cookie })).body;
      for (const j of all.keys()) assert.equal(html.includes(`Newsletter ${j}`), i === j, `${c.by} sees journal ${j}`);
      const token = /name="token" value="([0-9a-f]+)"/.exec(html)![1]!;
      const undo = async (at: number) => (await ask(`${base}/done/${at}/undo`, { cookie, form: { token } })).status;
      assert.equal(await undo(all[(i + 1) % 3]!.at), 410, "another conversation's entry is not there");
      assert.equal(await undo(c.at), 303);
      assert.equal(S.getItem(c.key, c.id)!.status, "dropped");
      assert.equal(convDb(c.conv).get<{ by: string }>("SELECT by FROM task_events ORDER BY id DESC LIMIT 1")!.by, c.by);
      assert.equal(html.includes(`/done/${c.at + 1}/undo`), i === 0);
      assert.equal(await undo(c.at + 1), i === 0 ? 303 : 410);
    }
  }, { restore: async (id) => (restored.push(id), 0) });
  assert.deepEqual(restored, ["mail0"]);
});

test("a link opens its own page only; a group nobody sponsors and a forgotten conversation have none", async () => {
  const g = newGroup();
  assert.equal(L.resolvePageLink("tasks", L.pageLink(g.conv, "learn")!), undefined);
  assert.equal(L.resolvePageLink("learn", L.pageLink(g.conv, "tasks")!), undefined);
  const base = linkOf(g.conv);
  const orphan = groupConvId("nobodys-group");
  add("nobodys-group", "Orphan");
  await served(async (ask) => {
    assert.equal((await ask(linkOf(orphan))).status, 404);
    removeConvDir(g.conv);
    assert.equal((await ask(base)).status, 404);
  });
  assert.equal(instanceDb().num("SELECT COUNT(*) FROM page_links WHERE conv = ?", g.conv), 0);
});

test("rate limit: per visitor and per link", async () => {
  const [a, b] = [linkOf(newGroup().conv), linkOf(newGroup().conv)];
  await served(async (ask) => {
    for (let i = 0; i < 3; i++) assert.equal((await ask(a, { ip: "198.51.100.1" })).status, 401);
    assert.equal((await ask(b, { ip: "198.51.100.1" })).status, 429);
    assert.equal((await ask(b, { ip: "198.51.100.2" })).status, 401);
  }, { perIpPerMinute: 3 });
  await served(async (ask) => {
    for (let i = 0; i < 3; i++) await ask(a, { ip: `198.51.100.${i}` });
    assert.equal((await ask(a, { ip: "198.51.100.9" })).status, 429);
  }, { perTokenPerMinute: 3 });
});

test("the task_page tool posts the conversation's link, and renews it when asked; the journal never holds it", async () => {
  const g = newGroup();
  const { journalable } = await import("../src/approvals/journalrender.ts");
  const tools = (createTasksServer({ key: g.key, source: "group", unattended: false, zone: () => "UTC" }) as unknown as { instance: { _registeredTools: Record<string, { handler: (a: unknown) => Promise<{ content: { text: string }[] }> }> } }).instance._registeredTools;
  const call = async (a: object) => (await tools.task_page!.handler(a)).content[0]!.text;
  const url = (t: string) => /^https:\/\/ted\.example\.org(\/tasks\/[\w-]{22})\n/.exec(t)![1]!;
  const first = url(await call({}));
  assert.equal(first, linkOf(g.conv));
  assert.equal(url(await call({})), first);
  const renewed = await call({ renew: true });
  assert.notEqual(url(renewed), first);
  assert.match(renewed, /old one no longer works/);
  assert.equal(journalable("mcp__tasks__task_page", { renew: true }), false);
});

test("a page's link, PIN and unlocked devices outlive the step that lets the schema hold any page", async () => {
  const { openDb } = await import("../src/core/db.ts");
  const { CONV_SCHEMA } = await import("../src/core/convdb.ts");
  const path = join(mkdtempSync(join(tmpdir(), "pagelinks-pin-")), "conv.db");
  const old = openDb(path, { migrations: CONV_SCHEMA.filter((m) => m.version <= 38) });
  old.run("INSERT INTO page_link (page, token, created, pin, key, tries) VALUES ('tasks', 'tok', 5, 'salt:hash', 'key', 3)");
  old.close();
  const db = openDb(path, { migrations: CONV_SCHEMA });
  db.run("INSERT INTO page_link (page, token, created) VALUES ('connect', 'new', 6)");
  assert.deepEqual(db.all("SELECT * FROM page_link ORDER BY created").map((r) => ({ ...r })), [{ page: "tasks", token: "tok", created: 5, pin: "salt:hash", key: "key", tries: 3 }, { page: "connect", token: "new", created: 6, pin: null, key: null, tries: 0 }]);
  db.close();
});

test("the move of the cards page's links keeps every link working", async () => {
  const { openDb } = await import("../src/core/db.ts");
  const { CONV_SCHEMA } = await import("../src/core/convdb.ts");
  const { INSTANCE_SCHEMA } = await import("../src/core/instancedb.ts");
  const dir = mkdtempSync(join(tmpdir(), "pagelinks-migration-"));
  const upTo = (schema: typeof CONV_SCHEMA, v: number) => schema.filter((m) => m.version <= v);
  for (const [file, schema, before, insert, after] of [
    ["conv.db", CONV_SCHEMA, 37, "INSERT INTO card_link (id, token, created) VALUES (1, 'tok', 5)", "SELECT page, token AS x, created FROM page_link"],
    ["instance.db", INSTANCE_SCHEMA, 7, "INSERT INTO card_links (hash, conv, created) VALUES ('tok', 'owner', 5)", "SELECT page, hash AS x, created FROM page_links"],
  ] as const) {
    const old = openDb(join(dir, file), { migrations: upTo(schema, before) });
    old.run(insert);
    old.close();
    const db = openDb(join(dir, file), { migrations: schema });
    assert.deepEqual(db.all(after).map((r) => ({ ...r })), [{ page: "learn", x: "tok", created: 5 }], file);
    db.close();
  }
});
