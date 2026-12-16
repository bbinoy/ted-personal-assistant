import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

// The learning cards' practice page (src/modules/cards/cardspage.ts): the page, the state and review API, the one conversation a link opens, and the checks of a public surface.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "cardspage-test-"));
process.env.INTAKE_BASE_URL = "https://ted.example.org";

const S = await import("../src/cards/store.ts");
const { cardsPageServer } = await import("../src/modules/cards/cardspage.ts");
const { groupConvId } = await import("../src/core/convpaths.ts");
const { convDb } = await import("../src/core/convdb.ts");

const NOON = Date.parse("2026-05-12T10:00:00Z");
let n = 0;
const fresh = () => groupConvId(`cardspage-${++n}`);

async function serve(o: { perIpPerMinute?: number; perTokenPerMinute?: number } = {}) {
  const server = cardsPageServer({ now: () => NOON, ...o });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, close: () => server.close() };
}
const post = (url: string, body: string, headers: Record<string, string> = {}) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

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
      assert.equal(r.headers.get("referrer-policy"), "no-referrer");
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
    for (const p of ["/learn/AAAAAAAAAAAAAAAAAAAAAA", "/learn/short", "/learn/", "/learn", "/", "/healthz", "/tasks", `/learn/${token}/other`, `/learn/${token}/../x`, "/learn/%00%00%00%00%00%00%00%00%00%00%00%00%00%00%00%00"]) {
      const r = await fetch(s.base + p);
      assert.equal(r.status, 404, p);
      assert.equal(await r.text(), "", "no detail");
    }
  } finally {
    s.close();
  }
});

test("state: the JSON shape, due cards first (most overdue first), then the rest", async () => {
  const c = fresh();
  const token = S.cardLink(c);
  const DAY = 86_400_000;
  S.addCards(c, [{ front: "a", back: "A", topic: "Letters" }, { front: "b", back: "B", topic: "Letters" }, { front: "c", back: "C" }, { front: "d", back: "D" }], NOON - 20 * DAY);
  const [a, b, cc] = S.listCards(c);
  S.reviewCard(c, a!.id, "", true, "chat", NOON - 10 * DAY, "UTC"); // box 1, due 9 days ago
  S.reviewCard(c, b!.id, "", true, "chat", NOON - 3 * DAY, "UTC"); // box 1, due 2 days ago
  S.reviewCard(c, cc!.id, "", true, "chat", NOON, "UTC"); // box 1, due tomorrow
  const s = await serve();
  try {
    const r = await fetch(`${s.base}/learn/${token}/state`);
    assert.equal(r.status, 200);
    assert.match(r.headers.get("content-type")!, /^application\/json/);
    const j = await r.json();
    assert.deepEqual(Object.keys(j).sort(), ["cards", "learner", "learners", "stats", "today", "topics"]);
    assert.deepEqual([j.learners, j.learner], [[], null]);
    assert.match(j.today, /^2026-05-1[23]$/);
    assert.deepEqual(j.cards.map((x: { front: string }) => x.front), ["a", "b", "d", "c"], "overdue first, then new, then not yet due");
    assert.deepEqual(Object.keys(j.cards[0]).sort(), ["back", "box", "due", "front", "id", "isDue", "shared", "topic"]);
    assert.deepEqual(j.cards.map((x: { isDue: boolean }) => x.isDue), [true, true, true, false]);
    assert.equal(j.cards[0].shared, true);
    assert.deepEqual(Object.keys(j.stats).sort(), ["dayStreak", "rightStreak", "today", "total", "wellKnown"]);
    assert.equal(j.stats.total, 4);
    assert.deepEqual(j.topics, [{ topic: "", n: 2 }, { topic: "Letters", n: 2 }]);
  } finally {
    s.close();
  }
});

test("state: learners: none, one (used without asking), two or more (asked), an unknown name", async () => {
  const s = await serve();
  try {
    const get = async (token: string, q = "") => (await fetch(`${s.base}/learn/${token}/state${q}`)).json();
    const c1 = fresh();
    S.addCards(c1, [{ front: "x", back: "X", learner: "Sam" }, { front: "y", back: "Y" }], NOON);
    const t1 = S.cardLink(c1);
    let j = await get(t1);
    assert.deepEqual([j.learners, j.learner, j.cards.length], [["Sam"], "Sam", 2], "one learner: used");
    j = await get(t1, "?learner=Nobody");
    assert.equal(j.learner, "Sam", "an unknown name with one learner falls back to the one");
    const c2 = fresh();
    S.addCards(c2, [{ front: "x", back: "X", learner: "Sam" }, { front: "z", back: "Z", learner: "Robin" }, { front: "y", back: "Y" }], NOON);
    const t2 = S.cardLink(c2);
    j = await get(t2);
    assert.deepEqual([j.learners, j.learner], [["Robin", "Sam"], null], "two: the page asks");
    j = await get(t2, "?learner=Nobody");
    assert.equal(j.learner, null);
    j = await get(t2, "?learner=Robin");
    assert.deepEqual([j.learner, j.cards.map((x: { front: string }) => x.front).sort()], ["Robin", ["y", "z"]], "a learner sees the shared cards and their own");
  } finally {
    s.close();
  }
});

test("review: updates box, due and stats, is recorded as web, and refuses another learner's card", async () => {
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
    assert.deepEqual([j.card.id, j.card.box, j.card.isDue, j.card.due], [shared!.id, 1, false, "2026-05-13"]);
    assert.deepEqual([j.stats.today, j.stats.rightStreak, j.stats.total], [1, 1, 2]);
    const wrong = await (await post(url, JSON.stringify({ learner: "Robin", card: shared!.id, right: false }))).json();
    assert.equal(wrong.card.box, 1);
    assert.equal(wrong.stats.rightStreak, 0);
    const rows = convDb(c).all<{ learner: string; source: string; correct: number }>("SELECT learner, source, correct FROM card_reviews ORDER BY id").map((r) => ({ ...r }));
    assert.deepEqual(rows, [{ learner: "Robin", source: "web", correct: 1 }, { learner: "Robin", source: "web", correct: 0 }]);
    assert.equal((await post(url, JSON.stringify({ learner: "Robin", card: theirs!.id, right: true }))).status, 404, "another learner's personal card");
    assert.equal((await post(url, JSON.stringify({ learner: "Robin", card: 9999, right: true }))).status, 404);
    assert.equal((await post(url, JSON.stringify({ learner: null, card: shared!.id, right: true }))).status, 400, "two learners: who answered?");
    for (const bad of ["not json", "[]", "null", JSON.stringify({ learner: "Robin", card: "1", right: true }), JSON.stringify({ learner: "Robin", card: 1.5, right: true }), JSON.stringify({ learner: "Robin", card: 1, right: "yes" }), JSON.stringify({ learner: 5, card: 1, right: true })]) {
      assert.equal((await post(url, bad)).status, 400, bad);
    }
    assert.equal((await post(`${s.base}/learn/AAAAAAAAAAAAAAAAAAAAAA/review`, JSON.stringify({ learner: null, card: 1, right: true }))).status, 404);
    assert.equal((await fetch(url)).status, 405);
  } finally {
    s.close();
  }
});

test("review: a private chat's single implicit learner", async () => {
  const c = fresh();
  S.addCards(c, [{ front: "q", back: "A" }], NOON);
  const token = S.cardLink(c);
  const s = await serve();
  try {
    const r = await post(`${s.base}/learn/${token}/review`, JSON.stringify({ learner: null, card: S.listCards(c)[0]!.id, right: true }));
    assert.equal(r.status, 200);
    assert.equal(convDb(c).get<{ learner: string }>("SELECT learner FROM card_reviews")!.learner, "");
  } finally {
    s.close();
  }
});

test("review: a wrong content type, a foreign Origin and a big body are refused; the page's own origin is fine", async () => {
  const c = fresh();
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
    const big = await post(url, JSON.stringify({ learner: null, card: id, right: true, pad: "x".repeat(4000) }));
    assert.equal(big.status, 413);
    assert.equal(convDb(c).num("SELECT COUNT(*) FROM card_reviews"), 0, "nothing was recorded");
    assert.equal((await post(url, ok, { origin: "https://ted.example.org" })).status, 200);
    assert.equal((await post(url, ok, { origin: s.base })).status, 200);
    assert.equal((await post(url, ok)).status, 200, "no Origin (not a browser page): the token is the credential");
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
