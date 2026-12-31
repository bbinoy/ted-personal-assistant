import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

// The learning cards' practice page (src/modules/cards/cardspage.ts): the page, the state and review API, the one conversation a link opens, and the checks of a public surface.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "cardspage-test-"));
process.env.INTAKE_BASE_URL = "https://ted.example.org";

const S = await import("../src/cards/store.ts");
const { cardsPageServer } = await import("../src/modules/cards/cardspage.ts");
const { groupConvId, friendConvId, convPaths } = await import("../src/core/convpaths.ts");
const { recordMessage } = await import("../src/core/messages.ts");
const { addTenant } = await import("../src/tenants/tenants.ts");
const { convDb } = await import("../src/core/convdb.ts");
const { setSponsor } = await import("../src/conversation/groupstore.ts");
const { OWNER_CONV } = await import("../src/core/convpaths.ts");

const NOON = Date.parse("2026-05-12T10:00:00Z");
let n = 0;
const fresh = (sponsor = "owner") => {
  const key = `cardspage-${++n}`;
  setSponsor(key, sponsor, "Class");
  return groupConvId(key);
};
const friend = () => addTenant({ aci: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name: `Friend ${n}` })!.id;
const priv = () => friendConvId(friend()); // a private chat: one person, the implicit learner
const say = (c: string, who: string, text = "hello") => recordMessage("member", ++n + 1_000, `${who}: ${text}`, new Date(NOON), convPaths(c as never).messages); // a member's line in the group's log

async function serve(o: { now?: () => number; perIpPerMinute?: number; perTokenPerMinute?: number } = {}) {
  const server = cardsPageServer({ now: () => NOON, ...o });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => server.close() };
}
const post = (url: string, body: string, headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", origin: "https://ted.example.org", ...headers }, body });

test("page: the HTML for a valid link, with the security headers, and nothing for anything else", async () => {
  const c = fresh();
  const revoked = S.cardLink(c);
  const token = S.cardLink(c, { renew: true });
  const other = S.cardLink(fresh());
  const s = await serve();
  try {
    for (const p of [`/learn/${token}`, `/learn/${token}/`]) {
      const r = await fetch(s.base + p);
      assert.equal(r.status, 200);
      assert.match(r.headers.get("content-type")!, /^text\/html/);
      assert.match(await r.text(), /<main id="app"/);
      assert.equal(r.headers.get("cache-control"), "no-store");
      assert.equal(r.headers.get("referrer-policy"), "same-origin");
      assert.equal(r.headers.get("x-robots-tag"), "noindex, nofollow, noarchive");
      assert.equal(r.headers.get("x-content-type-options"), "nosniff");
      assert.equal(r.headers.get("x-frame-options"), "DENY");
      assert.equal(r.headers.get("set-cookie"), null);
      const csp = r.headers.get("content-security-policy")!;
      assert.match(csp, /frame-ancestors 'none'/);
      assert.match(csp, /connect-src 'self'/);
      assert.match(csp, /script-src 'sha256-[A-Za-z0-9+/=]+'/);
      assert.doesNotMatch(csp, /unsafe-inline/);
    }
    assert.equal((await fetch(`${s.base}/learn/${revoked}`)).status, 404, "the old link of a renewed conversation is revoked");
    assert.equal((await fetch(`${s.base}/learn/${other}`)).status, 200, "another conversation's link is its own");
    for (const p of ["/learn/AAAAAAAAAAAAAAAAAAAAAA", "/learn/short", "/learn/", "/learn", "/", "/tasks", `/learn/${token}/other`, `/learn/${token}/../x`, "/learn/%00%00%00%00%00%00%00%00%00%00%00%00%00%00%00%00"]) {
      const r = await fetch(s.base + p);
      assert.equal(r.status, 404, p);
      assert.match(await r.text(), /^not found$|This link does not work/, "no detail");
    }
  } finally {
    s.close();
  }
});

test("state: the JSON shape, by due day, new ones last", async () => {
  const c = priv();
  const token = S.cardLink(c);
  const DAY = 86_400_000;
  S.addCards(c, [{ front: "a", back: "A", topic: "Letters" }, { front: "b", back: "B", topic: "Letters" }, { front: "c", back: "C" }, { front: "d", back: "D" }], NOON - 20 * DAY);
  const [a, b, cc] = S.listCards(c);
  S.reviewCard(c, a!.id, "", true, "chat", NOON - 10 * DAY, "UTC"); // due 8 days ago
  S.reviewCard(c, b!.id, "", true, "chat", NOON - 3 * DAY, "UTC"); // due yesterday
  S.reviewCard(c, cc!.id, "", true, "chat", NOON, "UTC"); // due in 2 days
  const s = await serve();
  try {
    const r = await fetch(`${s.base}/learn/${token}/state`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type")!, /^application\/json/);
    const j = await r.json();
    assert.deepEqual(Object.keys(j).sort(), ["cards", "learner", "learners", "name", "pick", "stats", "today", "topics"]);
    assert.deepEqual([j.learners, j.learner, j.pick], [[], null, false], "a private chat: no picker");
    assert.match(j.today, /^2026-05-1[23]$/);
    assert.deepEqual(j.cards.map((x: { front: string }) => x.front), ["a", "b", "c", "d"], "by due day, new ones last");
    assert.deepEqual(Object.keys(j.cards[0]).sort(), ["back", "due", "front", "id", "isDue", "last", "memory", "shared", "topic"]);
    assert.deepEqual(j.cards.map((x: { isDue: boolean }) => x.isDue), [true, true, false, true]);
    assert.equal(j.cards[0].shared, true);
    assert.deepEqual(Object.keys(j.stats).sort(), ["dayStreak", "rightStreak", "today", "total", "wellKnown"]);
    assert.equal(j.stats.total, 4);
    assert.deepEqual(j.topics, [{ topic: "", n: 2 }, { topic: "Letters", n: 2 }]);
  } finally {
    s.close();
  }
});

test("state: a private chat has no picker; a group asks who, from its members and learners, and never falls back to another", async () => {
  const s = await serve();
  try {
    const get = async (token: string, q = "") => fetch(`${s.base}/learn/${token}/state${q}`);
    const c1 = priv();
    S.addCards(c1, [{ front: "x", back: "X", learner: "Sam" }, { front: "y", back: "Y" }], NOON);
    const t1 = S.cardLink(c1);
    let j = await (await get(t1)).json();
    assert.deepEqual([j.pick, j.learners, j.learner, j.cards.map((x: { front: string }) => x.front)], [false, [], null, ["y"]], "one person: the implicit learner, no personal cards of a name");
    assert.equal((await get(t1, "?learner=Sam")).status, 400, "a name in a private chat is refused");
    assert.equal((await (await get(S.cardLink(OWNER_CONV))).json()).name, null, "the owner, with no name set: no name to greet");
    const c3 = friendConvId(addTenant({ aci: "00000000-0000-4000-8000-0000000000c3", name: " Mara  Silva " })!.id);
    assert.equal((await (await get(S.cardLink(c3))).json()).name, "Mara", "a friend's chat: her first name, for the greeting");

    const c2 = fresh();
    S.addCards(c2, [{ front: "x", back: "X", learner: "Sam" }, { front: "z", back: "Z", learner: "Robin" }, { front: "y", back: "Y" }], NOON);
    say(c2, "Noor (a member)");
    say(c2, "Robin (a member)", "hi");
    say(c2, "Kai (the owner)");
    say(c2, "a member");
    recordMessage("chat", 5, "Ted: not a member", new Date(NOON), convPaths(c2).messages);
    const t2 = S.cardLink(c2);
    j = await (await get(t2)).json();
    assert.deepEqual([j.pick, j.learners, j.learner, j.name, j.cards, j.stats.total], [true, ["Kai", "Noor", "Robin", "Sam"], null, null, [], 0], "members and learners, merged; nobody chosen: no cards");
    assert.equal((await get(t2, "?learner=Nobody")).status, 400, "an unknown name is never someone else");
    j = await (await get(t2, "?learner=Robin")).json();
    assert.deepEqual([j.learner, j.cards.map((x: { front: string }) => x.front).sort()], ["Robin", ["y", "z"]], "a learner sees the shared cards and their own");
    j = await (await get(t2, "?learner=Noor")).json();
    assert.deepEqual([j.learner, j.cards.map((x: { front: string }) => x.front)], ["Noor", ["y"]], "a member with no cards yet");
    say(c2, "Kim (a member)");
    assert.ok((await (await get(t2)).json()).learners.includes("Kim"), "a new line in the log is seen on the next load (the names are kept only while the log is unchanged)");
    j = await (await get(t2, "?learner=Dana&new=1")).json();
    assert.equal(j.learner, "Dana", "someone else, typed");
    assert.equal((await get(t2, `?learner=${"x".repeat(41)}&new=1`)).status, 400, "40 characters at most");
    assert.equal((await get(t2, `?learner=${encodeURIComponent("a\u0000b")}&new=1`)).status, 400, "no control characters");
  } finally {
    s.close();
  }
});

test("review: a group's person is named, a new name is created, an unknown one is refused (nothing recorded)", async () => {
  const c = fresh();
  S.addCards(c, [{ front: "q", back: "A" }], NOON);
  say(c, "Noor (a member)");
  const token = S.cardLink(c);
  const id = S.listCards(c)[0]!.id;
  const s = await serve();
  try {
    const url = `${s.base}/learn/${token}/review`;
    const rows = () => convDb(c).all<{ learner: string }>("SELECT learner FROM card_reviews ORDER BY id").map((r) => r.learner);
    assert.equal((await post(url, JSON.stringify({ learner: null, card: id, right: true }))).status, 400, "nobody named in a group");
    assert.equal((await post(url, JSON.stringify({ card: id, right: true }))).status, 400);
    assert.equal((await post(url, JSON.stringify({ learner: "Mallory", card: id, right: true }))).status, 400, "not a member, not new");
    assert.equal((await post(url, JSON.stringify({ learner: "Mallory", new: "yes", card: id, right: true }))).status, 400);
    assert.deepEqual(rows(), []);
    assert.equal((await post(url, JSON.stringify({ learner: "Noor", card: id, right: true }))).status, 200);
    assert.equal((await post(url, JSON.stringify({ learner: "  Dana  ", new: true, card: id, right: true }))).status, 200, "typed: becomes a learner");
    assert.deepEqual(rows(), ["Noor", "Dana"]);
    assert.equal((await post(url, JSON.stringify({ learner: "Dana", card: id, right: false }))).status, 200, "known from now on");
    assert.deepEqual((await (await fetch(`${s.base}/learn/${token}/state`)).json()).learners, ["Dana", "Noor"]);
  } finally {
    s.close();
  }
});

test("review: updates the memory, due and stats, is recorded as web, and refuses another learner's card", async () => {
  const c = fresh();
  S.addCards(c, [{ front: "shared", back: "S" }, { front: "mine", back: "M", learner: "Robin" }, { front: "theirs", back: "T", learner: "Sam" }], NOON);
  const token = S.cardLink(c);
  const [shared, , theirs] = S.listCards(c);
  const s = await serve();
  try {
    const url = `${s.base}/learn/${token}/review`;
    const r = await post(url, JSON.stringify({ learner: "Robin", card: shared!.id, right: true }));
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.deepEqual([j.card.id, Math.round(j.card.memory.s), j.card.last, j.card.isDue, j.card.due], [shared!.id, 2, "2026-05-12", false, "2026-05-14"]);
    assert.deepEqual([j.stats.today, j.stats.rightStreak, j.stats.total], [1, 1, 2]);
    const wrong = await (await post(url, JSON.stringify({ learner: "Robin", card: shared!.id, right: false }))).json();
    assert.ok(wrong.card.memory.s < 1);
    assert.equal(wrong.stats.rightStreak, 0);
    const rows = convDb(c).all<{ learner: string; source: string; correct: number }>("SELECT learner, source, correct FROM card_reviews ORDER BY id").map((r) => ({ ...r }));
    assert.deepEqual(rows, [{ learner: "Robin", source: "web", correct: 1 }, { learner: "Robin", source: "web", correct: 0 }]);
    assert.equal((await post(url, JSON.stringify({ learner: "Robin", card: theirs!.id, right: true }))).status, 410, "another learner's personal card");
    assert.equal((await post(url, JSON.stringify({ learner: "Robin", card: 9999, right: true }))).status, 410, "not the 404 of a dead link: the page drops the answer");
    assert.equal((await post(url, JSON.stringify({ learner: null, card: shared!.id, right: true }))).status, 400, "two learners: who answered?");
    for (const bad of ["not json", "[]", "null", JSON.stringify({ learner: "Robin", card: "1", right: true }), JSON.stringify({ learner: "Robin", card: 1.5, right: true }), JSON.stringify({ learner: "Robin", card: 1, right: "yes" }), JSON.stringify({ learner: 5, card: 1, right: true }), JSON.stringify({ learner: "Robin", card: 1, right: true, at: "now" }), JSON.stringify({ learner: "Robin", card: 1, right: true, at: -1 })]) {
      assert.equal((await post(url, bad)).status, 400, bad);
    }
    assert.equal((await post(`${s.base}/learn/AAAAAAAAAAAAAAAAAAAAAA/review`, JSON.stringify({ learner: null, card: 1, right: true }))).status, 404);
    assert.equal((await fetch(url)).status, 404);
  } finally {
    s.close();
  }
});

test("review: a private chat's single implicit learner", async () => {
  const c = priv();
  S.addCards(c, [{ front: "q", back: "A" }], NOON);
  const token = S.cardLink(c);
  const s = await serve();
  try {
    const r = await post(`${s.base}/learn/${token}/review`, JSON.stringify({ learner: null, card: S.listCards(c)[0]!.id, right: true }));
    assert.equal(r.status, 200);
    assert.equal(convDb(c).get<{ learner: string }>("SELECT learner FROM card_reviews")!.learner, "");
    assert.equal((await post(`${s.base}/learn/${token}/review`, JSON.stringify({ learner: "Sam", new: true, card: S.listCards(c)[0]!.id, right: true }))).status, 400, "a name in a private chat is refused");
  } finally {
    s.close();
  }
});

test("review: a wrong content type, a foreign Origin and a big body are refused; the page's own origin is fine", async () => {
  const c = priv();
  S.addCards(c, [{ front: "q", back: "A" }], NOON);
  const token = S.cardLink(c);
  const id = S.listCards(c)[0]!.id;
  const ok = JSON.stringify({ learner: null, card: id, right: true });
  const s = await serve();
  try {
    const url = `${s.base}/learn/${token}/review`;
    assert.equal((await post(url, ok, { "content-type": "text/plain" })).status, 415);
    assert.equal((await post(url, ok, { "content-type": "application/x-www-form-urlencoded" })).status, 415);
    assert.equal((await post(url, ok, { origin: "https://evil.example.com" })).status, 403);
    assert.equal((await post(url, ok, { origin: "null" })).status, 403);
    assert.equal((await post(url, ok, { origin: "http://127.0.0.1.evil.example.com" })).status, 403);
    const big = await post(url, JSON.stringify({ learner: null, card: id, right: true, pad: "x".repeat(5000) }));
    assert.equal(big.status, 413);
    assert.equal(convDb(c).num("SELECT COUNT(*) FROM card_reviews"), 0, "nothing was recorded");
    assert.equal((await post(url, ok, { origin: "https://ted.example.org" })).status, 200);
    assert.equal((await post(url, ok, { origin: s.base })).status, 200);
    assert.equal((await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: ok })).status, 403, "no Origin: no page of ours");
  } finally {
    s.close();
  }
});

test("rate limit: per link and per visitor, with the last X-Forwarded-For entry as the visitor", async () => {
  const c = fresh();
  const token = S.cardLink(c);
  const s = await serve({ perTokenPerMinute: 3, perIpPerMinute: 4 });
  try {
    const hit = (t: string, ip = "198.51.100.1") => fetch(`${s.base}/learn/${t}/state`, { headers: { "x-forwarded-for": `6.6.6.6, ${ip}` } }).then((r) => r.status);
    assert.deepEqual([await hit(token), await hit(token), await hit(token), await hit(token)], [200, 200, 200, 429], "the link's budget");
    assert.equal(await hit(token, "198.51.100.2"), 429, "a new address does not reset a link's budget");
    const other = S.cardLink(fresh());
    assert.equal(await hit(other, "198.51.100.1"), 200, "its fourth hit: the address's budget is 4");
    assert.equal(await hit(other, "198.51.100.1"), 429, "the address is spent");
    assert.equal(await hit(other, "198.51.100.3"), 200, "another visitor is fine");
  } finally {
    s.close();
  }
});

test("page: card and topic text with HTML comes back as JSON text, under the CSP", async () => {
  const c = priv();
  S.addCards(c, [{ front: "<script>alert(1)</script>", back: "<!-- x --><img src=x onerror=alert(1)>", topic: "<b>T</b>" }], NOON);
  const token = S.cardLink(c);
  const s = await serve();
  try {
    const r = await fetch(`${s.base}/learn/${token}/state`);
    assert.match(r.headers.get("content-type")!, /^application\/json/);
    assert.match(r.headers.get("content-security-policy")!, /default-src 'none'/);
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    const j = await r.json();
    assert.equal(j.cards[0].front, "<script>alert(1)</script>");
    assert.equal(j.cards[0].back, "<!-- x --><img src=x onerror=alert(1)>");
    assert.equal(j.topics[0].topic, "<b>T</b>");
  } finally {
    s.close();
  }
});

test("review: a link opens only its own conversation: another's card id is a 410 and nothing is recorded in either", async () => {
  const a = priv();
  const b = priv();
  S.addCards(a, [{ front: "a1", back: "A" }], NOON);
  S.addCards(b, [{ front: "b1", back: "B" }, { front: "b2", back: "B" }], NOON);
  const ta = S.cardLink(a);
  const onlyInB = S.listCards(b)[1]!.id;
  assert.ok(onlyInB > S.listCards(a)[0]!.id);
  const s = await serve();
  try {
    assert.equal((await post(`${s.base}/learn/${ta}/review`, JSON.stringify({ learner: null, card: onlyInB, right: true }))).status, 410);
    for (const c of [a, b]) assert.equal(convDb(c).num("SELECT COUNT(*) FROM card_reviews"), 0);
  } finally {
    s.close();
  }
});

test("methods: HEAD answers without a body, other methods are 405, a stale link of a forgotten conversation opens nothing", async () => {
  const c = priv();
  const token = S.cardLink(c);
  const s = await serve();
  try {
    const h = await fetch(`${s.base}/learn/${token}/state`, { method: "HEAD" });
    assert.equal(h.status, 200);
    assert.equal(await h.text(), "");
    for (const m of ["PUT", "DELETE", "PATCH"]) {
      const r = await fetch(`${s.base}/learn/${token}/state`, { method: m });
      assert.equal(r.status, 405, m);
      assert.equal(r.headers.get("allow"), "GET, HEAD, POST");
    }
    assert.equal((await post(`${s.base}/learn/${token}/state`, "{}")).status, 405, "POST only to /review");
    const { removeConvDir } = await import("../src/core/convdb.ts");
    removeConvDir(c);
    assert.equal((await fetch(`${s.base}/learn/${token}`)).status, 404);
  } finally {
    s.close();
  }
});

test("page: one <style> and one <script>, the two the CSP pins by hash (a second block would be blocked)", () => {
  const html = readFileSync(new URL("../src/modules/cards/page.html", import.meta.url), "utf8");
  assert.deepEqual([html.match(/<style\b/g)?.length, html.match(/<script\b/g)?.length, /\sstyle="|\son[a-z]+="/.test(html)], [1, 1, false]);
});

test("app: each link has its own manifest and icons, so the installed app opens that deck; an unknown link has none", async () => {
  const token = S.cardLink(fresh());
  const s = await serve();
  try {
    const html = await (await fetch(`${s.base}/learn/${token}`)).text();
    assert.match(html, new RegExp(`<link rel="manifest" href="/learn/${token}/manifest.webmanifest">`));
    assert.doesNotMatch(html, /\{\{app\}\}/);
    const r = await fetch(`${s.base}/learn/${token}/manifest.webmanifest`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type")!, /^application\/manifest\+json/);
    assert.match(r.headers.get("content-security-policy")!, /manifest-src 'self'/);
    const m = (await r.json()) as { id: string; start_url: string; scope: string; display: string; icons: { src: string; sizes: string; purpose?: string }[] };
    assert.deepEqual([m.id, m.start_url, m.scope, m.display], [...Array(3).fill(`/learn/${token}`), "standalone"], "the link's own deck, an app of its own");
    assert.deepEqual(m.icons.map((i) => [i.sizes, i.purpose ?? "any"]), [["192x192", "any"], ["512x512", "any"], ["512x512", "maskable"]]);
    for (const i of m.icons) {
      const png = await fetch(s.base + i.src);
      assert.equal(png.status, 200, i.src);
      assert.equal(png.headers.get("content-type"), "image/png");
      assert.deepEqual([...new Uint8Array(await png.arrayBuffer()).slice(1, 4)], [0x50, 0x4e, 0x47], "a PNG");
    }
    assert.equal((await fetch(`${s.base}/learn/AAAAAAAAAAAAAAAAAAAAAA/manifest.webmanifest`)).status, 404);
    assert.equal((await fetch(`${s.base}/learn/AAAAAAAAAAAAAAAAAAAAAA/icon-192.png`)).status, 404);
  } finally {
    s.close();
  }
});

test("review: an answer given while Ted was away counts for its own day, once, and never over a newer one", async () => {
  const c = priv();
  const DAY = 86_400_000;
  S.addCards(c, [{ front: "q", back: "A" }, { front: "r", back: "B" }], NOON - 9 * DAY);
  const [q, r] = S.listCards(c);
  const s = await serve();
  try {
    const url = `${s.base}/learn/${S.cardLink(c)}/review`;
    const send = async (card: number, right: boolean, at: number) => (await post(url, JSON.stringify({ learner: null, card, right, at }))).json();
    let j = await send(q!.id, true, NOON - DAY);
    assert.deepEqual([j.card.last, j.card.due, j.stats.today, j.stats.dayStreak], ["2026-05-11", "2026-05-13", 0, 1], "yesterday's answer: due from yesterday, not one of today's");
    j = await send(q!.id, true, NOON - DAY);
    assert.deepEqual([j.card.due, convDb(c).num("SELECT COUNT(*) FROM card_reviews")], ["2026-05-13", 1], "sent again (the reply was lost): recorded once");
    S.reviewCard(c, r!.id, "", true, "chat", NOON - DAY, "UTC");
    j = await send(r!.id, false, NOON - 2 * DAY);
    assert.deepEqual([j.card.last, j.card.due, j.stats.rightStreak], ["2026-05-11", "2026-05-13", 2], "answered in chat since: the late one is logged, the newer one stands");
    await send(r!.id, true, NOON + DAY);
    assert.equal(convDb(c).num("SELECT MAX(at) FROM card_reviews"), NOON, "a clock that is ahead: now at the latest");
    const rows = () => convDb(c).num("SELECT COUNT(*) FROM card_reviews");
    const before = rows();
    await send(r!.id, true, NOON + DAY);
    assert.equal(rows(), before, "and sent again: recorded once");
  } finally {
    s.close();
  }
});

test("review: a device's clock 90 seconds ahead, the reply lost, sent again 40 seconds later: recorded once, although its moment is believable by then", async () => {
  const c = priv();
  S.addCards(c, [{ front: "q", back: "A" }], NOON - 86_400_000);
  let now = NOON;
  const s = await serve({ now: () => now });
  try {
    const url = `${s.base}/learn/${S.cardLink(c)}/review`;
    for (const later of [0, 40_000, 120_000]) {
      now = NOON + later;
      assert.equal((await post(url, JSON.stringify({ learner: null, card: S.listCards(c)[0]!.id, right: true, at: NOON + 90_000 }))).status, 200);
    }
    assert.deepEqual([convDb(c).num("SELECT COUNT(*) FROM card_reviews"), convDb(c).num("SELECT MAX(at) FROM card_reviews")], [1, NOON]);
  } finally {
    s.close();
  }
});

test("away: the page's worker is the link's own, and a database under repair is 503, never an empty deck", async () => {
  const c = priv();
  S.addCards(c, [{ front: "q", back: "A" }], NOON);
  const token = S.cardLink(c);
  const s = await serve();
  try {
    const w = await fetch(`${s.base}/learn/${token}/sw.js`);
    assert.deepEqual([w.status, w.headers.get("content-type"), w.headers.get("service-worker-allowed")], [200, "text/javascript; charset=utf-8", `/learn/${token}`]);
    assert.equal(w.headers.get("content-security-policy"), "default-src 'none'; connect-src 'self'");
    assert.equal((await fetch(`${s.base}/learn/AAAAAAAAAAAAAAAAAAAAAA/sw.js`)).status, 404);
    writeFileSync(`${convPaths(c).db}.damaged`, JSON.stringify({ at: new Date(NOON).toISOString(), keptAs: "x" }));
    assert.equal((await fetch(`${s.base}/learn/${token}/state`)).status, 503);
    assert.equal((await post(`${s.base}/learn/${token}/review`, JSON.stringify({ learner: null, card: 1, right: true }))).status, 503);
  } finally {
    s.close();
  }
});

test("access: a suspended friend's link, and one of a group nobody sponsors, opens nothing; back in, the same link works", async () => {
  const { setStatus } = await import("../src/tenants/tenants.ts");
  const id = friend();
  const [hers, group, orphan] = [friendConvId(id), fresh(id), groupConvId("cardspage-nobody")];
  for (const c of [hers, group, orphan]) S.addCards(c, [{ front: "Secret front", back: "A" }], NOON);
  const s = await serve();
  try {
    const all = async (c: string) => {
      const link = `${s.base}/learn/${S.cardLink(c as never)}`;
      const r = await fetch(link);
      return [r.status, (await fetch(`${link}/state`)).status, (await post(`${link}/review`, JSON.stringify({ learner: null, card: 1, right: true }))).status, /Ask in the chat for the cards page/.test(await r.text())];
    };
    const gone = [404, 404, 404, true];
    assert.deepEqual(await all(hers), [200, 200, 200, false]);
    assert.deepEqual(await all(orphan), gone);
    setStatus(id, "suspended");
    assert.deepEqual([await all(hers), await all(group)], [gone, gone]);
    assert.equal(convDb(hers).num("SELECT COUNT(*) FROM card_reviews"), 1);
    setStatus(id, "active");
    assert.deepEqual((await all(hers)).slice(0, 2), [200, 200]);
  } finally {
    s.close();
  }
});
