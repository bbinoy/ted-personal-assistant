import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

// The connections page (src/modules/intake/pageserver.ts): a friend's own secret link and PIN, what is connected, and a button that only makes a one-time link. It takes and shows no secret.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "connectpage-test-"));
process.env.INTAKE_BASE_URL = "https://ted.example.org";
process.env.GOOGLE_OAUTH_CLIENT_ID = "";

const T = await import("../src/tenants/tenants.ts");
const L = await import("../src/intake/intakelinks.ts");
const P = await import("../src/core/pagelinks.ts");
const { readAudit } = await import("../src/core/audit.ts");
const { journalable } = await import("../src/approvals/journalrender.ts");
const { friendConvId, OWNER_CONV } = await import("../src/core/convpaths.ts");
const { createIntakeServer } = await import("../src/intake/intaketools.ts");
const { connectPageServer } = await import("../src/modules/intake/pageserver.ts");

T.ensureOwner({ number: "+15555550114" });
let n = 0;
const friend = (name: string) => {
  const rec = T.addTenant({ aci: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name })!;
  T.setStatus(rec.id, "active");
  return rec;
};
const ORIGIN = "https://ted.example.org";
const PIN = "4839";

async function served(fn: (ask: (path: string, o?: { form?: Record<string, string>; cookie?: string; origin?: string }) => Promise<{ status: number; body: string; to: string | null; cookie: string }>, links: InstanceType<typeof L.LinkStore>) => Promise<void>) {
  const links = new L.LinkStore(mkdtempSync(join(tmpdir(), "connect-links-")));
  const server = connectPageServer({ perIpPerMinute: 10_000, perTokenPerMinute: 10_000 }, links);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  try {
    await fn(async (path, a = {}) => {
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { redirect: "manual", headers: { ...(a.cookie ? { cookie: a.cookie } : {}), ...(a.form ? { origin: a.origin ?? ORIGIN } : {}) }, ...(a.form ? { method: "POST", body: new URLSearchParams(a.form) } : {}) });
      return { status: r.status, body: await r.text(), to: r.headers.get("location"), cookie: (r.headers.get("set-cookie") ?? "").split(";")[0]! };
    }, links);
  } finally {
    server.close();
  }
}
const tokenOf = (html: string) => /name="token" value="([^"]+)"/.exec(html)![1]!;

test("behind the PIN a friend sees what is connected; a button makes one single-use link for that service and goes there", async () => {
  const ann = friend("Ann");
  const base = new URL(L.connectPageUrl(friendConvId(ann.id))!).pathname;
  await served(async (ask, links) => {
    const shut = await ask(base);
    assert.deepEqual([shut.status, /Choose a PIN/.test(shut.body), /Notion/.test(shut.body)], [401, true, false]);
    assert.equal((await ask(`${base}/notion`, { form: { token: "x" } })).status, 401);
    const { cookie } = await ask(`${base}/pin`, { form: { pin: PIN, again: PIN } });
    const page = await ask(base, { cookie });
    assert.match(page.body, /Notion<div class="soon">Not connected</);
    assert.doesNotMatch(page.body, /Google|<script|type="(?:text|password)"/, "Google is not set up here, and the page asks for nothing itself");
    const token = tokenOf(page.body);
    assert.equal((await ask(`${base}/notion`, { cookie, form: { token: "x" } })).status, 403);
    assert.equal((await ask(`${base}/notion`, { cookie, form: { token }, origin: "https://evil.example" })).status, 403);
    for (const no of ["card", "profile", "google", "nothing"]) assert.equal((await ask(`${base}/${no}`, { cookie, form: { token } })).status, 410, no);
    assert.equal(links.count(), 0);

    const go = await ask(`${base}/notion`, { cookie, form: { token } });
    const code = /^https:\/\/ted\.example\.org\/i\/([A-Za-z0-9_-]{22})$/.exec(go.to ?? "")![1]!;
    assert.equal(go.status, 303);
    assert.deepEqual(links.peek(code), { tenant: ann.id, purpose: "notion" });
    assert.equal(links.peek(code, Date.now() + 15 * 60_000 + 1), undefined, "it lapses after 15 minutes");

    L.recordDone(ann.id, "notion", [{ name: "notion connection", chars: 40 }]);
    assert.match((await ask(base, { cookie })).body, /Connected · Today<[\s\S]*Reconnect Notion/);
    await new Promise((r) => setTimeout(r, 5));
    L.markNeedsReconnect(ann.id, "notion");
    assert.match((await ask(base, { cookie })).body, /No longer works</);
  });
});

test("a suspended friend's page is dead, the owner has none, and a link opens no other friend's connections", async () => {
  const bea = friend("Bea");
  const cy = friend("Cy");
  L.recordDone(cy.id, "notion", [{ name: "notion connection", chars: 40 }]);
  const base = new URL(L.connectPageUrl(friendConvId(bea.id))!).pathname;
  const other = new URL(L.connectPageUrl(friendConvId(cy.id))!).pathname;
  await served(async (ask, links) => {
    const { cookie } = await ask(`${base}/pin`, { form: { pin: PIN, again: PIN } });
    const page = await ask(base, { cookie });
    assert.match(page.body, /Not connected/);
    assert.equal((await ask(other, { cookie })).status, 401);
    assert.equal((await ask(`${other}/notion`, { cookie, form: { token: tokenOf(page.body) } })).status, 401);
    T.setStatus(bea.id, "suspended");
    assert.equal((await ask(base, { cookie })).status, 404);
    assert.equal((await ask(`${base}/notion`, { cookie, form: { token: tokenOf(page.body) } })).status, 404);
    assert.equal((await ask(`/connect/${P.pageLink(OWNER_CONV, "connect")!}`)).status === 200, false);
    assert.equal(links.count(), 0);
  });
});

test("the assistant hands out the page's link, the same one until it is renewed; neither journal nor audit holds it", async () => {
  const dan = friend("Dan");
  const [a, b] = InMemoryTransport.createLinkedPair();
  await createIntakeServer({ id: dan.id }).instance.connect(a);
  const client = new Client({ name: "t", version: "1" });
  await client.connect(b);
  const link = async (args: Record<string, unknown> = {}) => /\/connect\/([A-Za-z0-9_-]{22})/.exec(((await client.callTool({ name: "get_setup_link", arguments: args })) as { content: { text: string }[] }).content[0]!.text)![1]!;
  const first = await link();
  assert.equal(await link(), first);
  const second = await link({ renew: true });
  assert.notEqual(second, first);
  assert.equal(P.resolvePageLink("connect", first), undefined);
  assert.ok(![first, second].some((x) => JSON.stringify(readAudit(() => true)).includes(x)));
  assert.equal(journalable("mcp__intake__get_setup_link", {}), false);
  await client.close();
});
