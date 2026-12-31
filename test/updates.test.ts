import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Product updates (src/heartbeat/updates.ts, updates/*.md): which chat hears of which update and when, that a look is handed it alone and once, and that the real files are sound.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "updates-test-"));
process.env.TZ = "Europe/Berlin";

const U = await import("../src/heartbeat/updates.ts");
const F = await import("../src/heartbeat/facts.ts");
const { group, owner, tenant } = await import("../src/conversation/conversationmodel.ts");
const { addTenant } = await import("../src/tenants/tenants.ts");
const { settings } = await import("../src/core/settings.ts");
const { recordMessage } = await import("../src/core/messages.ts");
const { listHeld, isPng, MAX_PICTURE_BYTES } = await import("../src/modules/send/shots.ts");
type Conv = ReturnType<typeof owner>;

const s = settings as unknown as Record<string, unknown>;
s.quietStartHour = 22;
s.quietEndHour = 7;
const DAY = 86_400_000;
const real = U.readUpdates();
const cards = real.find((u) => u.name.endsWith("learning-cards"))!;
const NOON = Date.parse(`${cards.date}T11:00:00Z`); // the day the first update ships
const at = (days: number, ms = 0) => new Date(NOON + days * DAY + ms);
let n = 0;
const talked = (c: Conv, days = -10): Conv => (recordMessage("member", ++n, "Bea: hello", at(days), c.logFile), c);
const chat = (days = -10) => talked(group(`updates-${++n}`), days);
const update = (o: Partial<(typeof real)[number]> = {}) => ({ name: `${cards.date}-thing`, date: cards.date, needs: "learn" as const, groups: true, text: "A thing.", ...o });

test("the real update files parse, and each picture is a PNG small enough to be sent as a picture", () => {
  assert.ok(real.length > 0);
  for (const u of real) {
    if (!u.image) continue;
    const bytes = readFileSync(u.image);
    assert.ok(isPng(bytes) && bytes.length <= MAX_PICTURE_BYTES, u.name);
  }
});

test("a mistake in an update file throws: the name, the header, an unknown capability, groups, a missing picture", () => {
  const dir = mkdtempSync(join(tmpdir(), "updates-files-"));
  const file = "2026-05-03-thing.md";
  const head = (h: string) => `---\n${h}\n---\nA thing.\n`;
  assert.equal(U.parseUpdate(file, head("needs: learn\ngroups: no"), dir).groups, false);
  assert.throws(() => U.parseUpdate("thing.md", head("needs: learn\ngroups: no"), dir), /want <YYYY/);
  assert.throws(() => U.parseUpdate(file, "A thing.", dir), /header/);
  assert.throws(() => U.parseUpdate(file, head("needs: flying\ngroups: no"), dir), /capability/);
  assert.throws(() => U.parseUpdate(file, head("needs: learn"), dir), /yes or no/);
  assert.throws(() => U.parseUpdate(file, head("needs: learn\ngroups: no\nimage: gone.png"), dir), /no picture/);
  writeFileSync(join(dir, file), head("needs: learn\ngroups: no"));
  writeFileSync(join(dir, "README.md"), "not an update");
  assert.deepEqual(U.readUpdates(dir).map((u) => u.name), ["2026-05-03-thing"]);
});

test("who hears of it: the owner, a friend and a group that have the feature; a group only when the update is for groups", () => {
  const friend = talked(tenant(addTenant({ aci: "00000000-0000-4000-8000-0000000000dd", name: "Bea" })!.id));
  const everyone = [talked(owner()), friend, chat()];
  for (const c of everyone) assert.ok(U.nextUpdate(c, at(0), [update()]), c.kind);
  assert.deepEqual(everyone.map((c) => !!U.nextUpdate(c, at(0), [update({ groups: false })])), [true, true, false]);
  assert.equal(U.nextUpdate(friend, at(0), [update({ needs: "admin" })]), undefined, "a feature she does not have");
});

test("when: not before its date, not at night, not after 30 days, and not to a chat that began that day or later or has no words yet", () => {
  const c = chat();
  assert.equal(U.nextUpdate(c, at(-1), [update()]), undefined);
  assert.equal(U.nextUpdate(c, at(0, 11 * 3_600_000), [update()]), undefined, "23:00 or later");
  assert.ok(U.nextUpdate(c, at(1), [update()]));
  assert.equal(U.nextUpdate(c, at(31), [update()]), undefined);
  assert.equal(U.nextUpdate(chat(0), at(1), [update()]), undefined);
  assert.equal(U.nextUpdate(group(`updates-${++n}`), at(1), [update()]), undefined);
});

test("one a day, the oldest first, each once", () => {
  const c = chat();
  const two = [update({ name: "a" }), update({ name: "b" })];
  U.updateTold(c, U.nextUpdate(c, at(0), two)!, at(0).getTime());
  assert.equal(U.nextUpdate(c, at(0, 3_600_000), two), undefined);
  const b = U.nextUpdate(c, at(1), two)!;
  assert.equal(b.name, "b");
  U.updateTold(c, b, at(1).getTime());
  assert.equal(U.nextUpdate(c, at(3), two), undefined);
});

const told = (f: { blocks: string[] }) => f.blocks.some((b) => b.startsWith("A product update") && b.includes(cards.text)); // (the first update; a later one has its own turn)

test("a look is handed the update with its picture; a chat turn is not; it stays until a look sent something, then never again", () => {
  const c = chat();
  assert.ok(!told(F.factsFor(c, at(0), true)), "a chat turn answers its person");
  const silent = F.factsFor(c, at(0), false);
  assert.ok(told(silent));
  assert.match(silent.blocks.join("\n"), /Learning cards[\s\S]*Send file1, a picture/);
  assert.deepEqual(listHeld(c.key).map((f) => f.name), ["learning-cards.png"]);
  assert.ok(!told(F.factsFor(c, at(0), false)), "pending in a look: no other look has it");
  silent.done({ ended: true, said: false, sends: 0 });
  const sent = F.factsFor(c, at(0, 60_000), false);
  assert.ok(told(sent), "nothing was sent: the next look has it");
  assert.equal(listHeld(c.key).length, 1, "the picture is kept once");
  sent.done({ ended: false, said: false, abandoned: true, sends: 1 }); // (called off by a message after it went out)
  assert.ok(!told(F.factsFor(c, at(2), false)));
});

test("a look that has something else to say is not handed the update", async () => {
  const S = await import("../src/tasks/store.ts");
  const { fireReminders } = await import("../src/heartbeat/remindtick.ts");
  const c = chat();
  S.addItem({ key: c.key, zone: "Europe/Berlin", by: "owner", origin: "owner", source: "chat", now: at(0, -3_600_000).getTime() }, { title: "Call Sam", remindAt: at(0, -60_000).getTime(), due: cards.date });
  await fireReminders({ enqueue: <X,>(_c: unknown, job: () => Promise<X>) => job(), runTurn: async () => ({ spoke: true }) } as never, c, at(0), { looks: true });
  const f = F.factsFor(c, at(0), false);
  assert.match(f.blocks.join("\n"), /Call Sam/);
  assert.ok(!told(f));
  f.done({ ended: true, said: true, sends: 1 });
  const next = F.factsFor(c, at(0, 60_000), false);
  assert.match(next.blocks.join("\n"), /Open items due/); // (the task is still open: that alone never keeps an update back)
  assert.ok(told(next), "the next look has it");
});
