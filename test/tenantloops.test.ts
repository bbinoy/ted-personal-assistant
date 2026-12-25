import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { told } from "./told.ts";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The loops over every conversation (wake.ts, dream.ts): a tenant with the capabilities is looked in on by the heartbeat run and dreamt like the
// owner and a group, on the instance key, with HER notes, log, session and cost file, her approvals and her chat only; one without them gets nothing;
// a suspended, cooling-down, over-budget or key-less one gets no model call; one tenant's failure leaves the others and the owner alone.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "tenant-loops-"));
process.env.CLAUDE_CODE_OAUTH_TOKEN = "owner-oauth-token"; // the instance's own login, which a tenant's call must never carry

const { settings } = await import("../src/core/settings.ts");
const T = await import("../src/tenants/tenants.ts");
const { createWakeups } = await import("../src/heartbeat/wake.ts");
const { createDreamer } = await import("../src/conversation/dream.ts");
const { ownerFacts, resetOwnerFacts } = await import("./ownerfacts.ts");
const { askGateWith } = await import("../src/conversation/gate.ts");
const { owner, tenant } = await import("../src/conversation/conversation.ts");
const { allows } = await import("../src/policy/capabilities.ts");
const { googleReady } = await import("../src/core/settings.ts");
const { recordMessage } = await import("../src/core/messages.ts");
const { sendNow, withSend } = await import("../src/modules/send/send.ts");
type Content = import("../src/modules/send/send.ts").Content;
const { recordCost, spentToday } = await import("../src/core/budget.ts");
const { noteRateLimit, resetCooldown } = await import("../src/core/cooldown.ts");
const { NOTES_DIR } = await import("../src/memory/notes.ts");
const { InstanceKeyError } = await import("../src/tenants/errors.ts");
const { INSTANCE_KEY_COOLDOWN } = await import("../src/tenants/payer.ts");

const on = settings as unknown as Record<string, unknown>;
on.instanceKeyDailyUsd = 1e9; // a friend's day is spent by hand (recordCost): the key's ceiling is test/spendcaps.test.ts (a friend's spend IS the key's in the one ledger)
on.briefBackstopHour = 24;
const KEY = "instance-key-for-the-loop-tests";
const NOON = new Date(2026, 9, 14, 12, 0, 0);
type Kind = Parameters<typeof recordMessage>[0];

let created: string[] = []; // the tenants of the test that is running (the data folder is shared by all)
beforeEach(() => {
  created = [];
  on.wakeups = true;
  on.dream = true;
  resetCooldown();
});

let n = 0;
// A tenant by the real path (approval): she has every tool a friend has.
function person(name: string): import("../src/tenants/tenants.ts").TenantRecord {
  const rec = T.addTenant({ aci: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name })!;
  T.provision(rec);
  created.push(rec.id);
  return T.tenantById(rec.id)!;
}
const said = (rec: { id: string }, text: string, at = NOON, kind: Kind = "owner") => recordMessage(kind, at.getTime() + ++n, text, at, T.tenantContext(T.tenantById(rec.id)!).logFile);

const note = (rec: { id: string }, text = "Remind her about her sister's birthday on Friday.") => writeFileSync(join(T.tenantContext(T.tenantById(rec.id)!).notesDir, "scheduling-birthday.md"), text); // something for her look to look at

type Conv = import("../src/conversation/conversation.ts").Conversation;
function rig(o: { key?: string | undefined; answer?: (c: Conv) => { message?: string; nextCheckMinutes?: number } | "throw"; ids?: string[]; now?: Date } = {}) {
  const alerts = ownerFacts();
  resetOwnerFacts();
  const seen = { provenance: [] as unknown[], runs: [] as { conv: Conv; payer: unknown; prompt: string }[], sent: [] as { conv: Conv; text: string }[] };
  const now = o.now ?? NOON;
  const pipeline = {
    canSpeak: () => false, busy: () => false, sendWhile: (c: Conv, run: () => Promise<unknown>, onSend?: (x: Content) => void) => withSend(c.key, async (x) => (x.kind === "text" && seen.sent.push({ conv: c, text: x.text }), onSend?.(x), "Sent."), run), // a look speaks with the real send tool
    enqueue: <X>(_c: unknown, job: () => Promise<X>) => job(),
    record: (conv: Conv, kind: Kind, ts: number, text: string) => recordMessage(kind, ts, text, now, conv.logFile),
    runTurn: async (conv: Conv, turn: { run: (h: unknown) => Promise<{ text: string }> }) => {
      try {
        const { text } = await turn.run({ firstOutput() {} });
        return { spoke: text.trim() !== "[[silent]]" };
      } catch (e) {
        return { spoke: false, error: e };
      }
    },
  };
  const wakeups = createWakeups({
    pipeline: pipeline as never,
    groupChats: true,
    vouch: async () => true,
    run: async (conv, payer, build, extra) => {
      seen.runs.push({ conv, payer, prompt: told(build, extra) });
      seen.provenance.push(extra.provenance);
      const a = o.answer?.(conv) ?? { message: "Good morning! A reminder from me." };
      if (a === "throw") throw new Error("run crashed");
      if (a.message && a.message !== "[[silent]]") await sendNow(conv.key, { text: a.message });
      return { text: "[[silent]]", costUsd: 0.01, structured: { nextCheckMinutes: a.nextCheckMinutes ?? 30 } };
    },
    groups: () => [],
    key: () => ("key" in o ? o.key : KEY),
    tenantIds: () => o.ids ?? created,
    notesChangedAt: () => 0,
    now: () => now,
    guards: { paused: () => false },
  });
  return { wakeups, seen, alerts };
}
const tenantRuns = (r: ReturnType<typeof rig>) => r.seen.runs.filter((x) => x.conv.tenantId).map((x) => x.conv.tenantId);

test("a friend gets the heartbeat run, on the instance key, with her log and her chat only", async () => {
  const mara = person("Mara");
  const other = person("Bo");
  T.setStatus(other.id, "suspended"); // the admin stopped Bo
  note(mara);
  note(other, "Bo is a secret");
  said(mara, "remind me about my sister's birthday on Friday");
  said(other, "I am a secret of Bo");
  const r = rig();
  await r.wakeups.tick(NOON);
  assert.deepEqual(tenantRuns(r), [mara.id], "the look: only hers; Bo is suspended");
  const run = r.seen.runs.find((x) => x.conv.tenantId === mara.id)!;
  assert.deepEqual(run.payer, { kind: "instance", id: mara.id, apiKey: KEY, ledger: T.tenantContext(mara).ledger }, "billed to her, on the instance key");
  assert.match(run.prompt, /Mara: remind me about my sister's birthday/, "her words, under her name");
  assert.doesNotMatch(run.prompt, /secret of Bo/);
  assert.match(run.prompt, /Mara's local time/);
  assert.deepEqual(r.seen.provenance.slice(-1)[0] && (r.seen.provenance.slice(-1)[0] as { kind: string }).kind, "standing", "the fixed instruction, not anybody's words");
  assert.deepEqual(r.seen.sent.filter((s) => s.conv.tenantId).map((s) => [s.conv.tenantId, s.conv.target]), [[mara.id, `to:${mara.acis[0]}`]], "delivered to her chat only");
  assert.ok(r.seen.runs.some((x) => x.conv.kind === "owner"), "the owner's own look ran as well, the same way");
  assert.match(readFileSync(T.tenantContext(mara).logFile, "utf8"), /"kind":"wake"/);
  assert.doesNotMatch(readFileSync(T.tenantContext(other).logFile, "utf8"), /"kind":"wake"/);
});

test("with the wake-ups switched off, or while not active: no look at all", async () => {
  const susp = person("Ed");
  T.setStatus(susp.id, "suspended");
  note(susp);
  const r = rig();
  await r.wakeups.tick(NOON);
  assert.ok(!tenantRuns(r).includes(susp.id));
  const live = person("Flo");
  note(live);
  on.wakeups = false; // the instance's switch (.env WAKEUPS=off): no friend is looked in on
  assert.equal(await r.wakeups.look(tenant(live.id), NOON), "not-allowed");
  on.wakeups = true;
  assert.equal(allows({ kind: "tenant", tenantId: susp.id }, "heartbeat"), false);
  assert.equal(allows({ kind: "tenant", tenantId: live.id }, "wake"), true);
  assert.equal(allows({ kind: "tenant", tenantId: live.id }, "mail"), googleReady(), "her mail is her own Google: there when the instance has the OAuth client, not before");
  assert.equal(allows(tenant(live.id), "login"), false);
  assert.equal(allows(owner(), "login"), true);
});

test("a tenant's suspension, cooldown and a missing instance key each stop her look before any model call", async () => {
  const mara = person("Anna2");
  note(mara);
  const sus = rig();
  T.setStatus(mara.id, "suspended");
  await sus.wakeups.tick(NOON);
  assert.deepEqual(tenantRuns(sus), []);
  T.setStatus(mara.id, "active");
  noteRateLimit(Date.now(), INSTANCE_KEY_COOLDOWN); // the KEY is cooling down: for every friend
  const cool = rig();
  assert.equal(await cool.wakeups.look(tenant(mara.id), NOON), "cooldown");
  resetCooldown();
  on.instanceKeyDailyUsd = 50; // the key's day only warns the owner: a friend over it still gets her look
  recordCost(100, T.tenantContext(mara).ledger);
  const rich = rig();
  assert.notEqual(await rich.wakeups.look(tenant(mara.id), NOON), "blocked");
  on.instanceKeyDailyUsd = 1e9;
  // no instance key: no run, one notice for the admin however many tenants and ticks
  const bea = person("Bea");
  note(bea);
  const nokey = rig({ key: undefined });
  await nokey.wakeups.tick(NOON);
  await nokey.wakeups.tick(NOON);
  assert.deepEqual(tenantRuns(nokey), []);
  assert.equal(nokey.seen.runs.filter((r) => r.prompt.includes("TENANT_ANTHROPIC_API_KEY")).length, 1, "the owner's look is handed the notice once, however many tenants and ticks");
  assert.equal(allows({ kind: "tenant", tenantId: bea.id }, "wake"), true);
});

test("nothing to look at, no run: a friend without Google and without notes costs nothing; her own note opens the look", async () => {
  const mara = person("Moe");
  const empty = rig();
  assert.equal(await empty.wakeups.look(tenant(mara.id), NOON), "nothing-to-look-at");
  assert.deepEqual(empty.seen.runs, []);
  assert.ok(!existsSync(T.tenantContext(mara).logFile) || !/"kind":"wake"/.test(readFileSync(T.tenantContext(mara).logFile, "utf8")), "nothing recorded: the next tick asks again");
  note(mara);
  const withNote = rig();
  assert.equal(await withNote.wakeups.look(tenant(mara.id), NOON), "posted");
  assert.equal(withNote.seen.runs.length, 1);
});

test("a tenant's night is the instruction's, not a rule in code: her look runs at night too, with her time zone in it", async () => {
  const mara = person("Anna3");
  note(mara);
  T.setTimeZone(mara.id, "Pacific/Auckland");
  const night = new Date(2026, 9, 14, 3, 0, 0);
  const r = rig({ now: night, answer: () => ({}) });
  assert.equal(await r.wakeups.look(tenant(mara.id), night), "silent");
  assert.equal(r.seen.runs.length, 1);
  assert.match(r.seen.runs[0]!.prompt, /\(Pacific\/Auckland, /, "the instruction names her zone (the run path adds the clock line in it: runclock.test.ts)");
  assert.match(r.seen.runs[0]!.prompt, /Quiet hours \(night\) are 22:00-07:00\./);
  const { runFor } = await import("../src/run/runoptions.ts");
  assert.match(runFor(tenant(mara.id), "look", { apiKey: KEY }).systemPrompt, /Safe, reversible work with the tools you have \(a note, a task\)/, "no mail or calendar: the same proactivity as everyone's, within her tools (her prompt says so)");
});

test("a look that calls check_again during its run keeps the pull over its own later choice", async () => {
  const kim = person("Kim");
  note(kim);
  const { pullLook } = await import("../src/conversation/ledger.ts");
  const r = rig({ answer: (c) => (c.tenantId === kim.id ? (pullLook(c.key, 5, "her reply to the invite", NOON), { nextCheckMinutes: 60 }) : { message: "[[silent]]" }) });
  await r.wakeups.tick(NOON);
  const wakes = readFileSync(T.tenantContext(kim).logFile, "utf8").split("\n").filter((l) => l.includes('"kind":"wake"')).map((l) => JSON.parse(JSON.parse(l).text));
  assert.equal(wakes.at(-1).why, "her reply to the invite", "the last wake is the pull, not the look's 60 minutes");
  assert.equal(wakes.at(-1).next, new Date(NOON.getTime() + 5 * 60_000).toISOString());
});

test("one tenant's failing look or run does not stop the others or the owner", async () => {
  const bad = person("Gus");
  const good = person("Hal");
  note(bad);
  note(good);
  const later = new Date(NOON.getTime() + 3 * 3600_000);
  const r = rig({ now: later, answer: (c) => (c.tenantId === bad.id ? "throw" : { message: "say hi" }) });
  const err = console.error;
  console.error = () => {};
  try {
    await r.wakeups.tick(later);
  } finally {
    console.error = err;
  }
  assert.deepEqual(r.seen.sent.filter((s) => s.conv.tenantId).map((s) => s.conv.tenantId), [good.id]);
  assert.ok(r.seen.runs.some((x) => x.conv.kind === "owner"), "the owner was looked at as well");
  assert.match(readFileSync(T.tenantContext(bad).logFile, "utf8"), /"kind":"wake"/, "a failed look still chose a next one");
});

test("quiet-time compaction of a tenant needs her to be active and her access; it is hers to pay", async () => {
  const mara = person("Ivy");
  const nobeat = person("Jo");
  T.setStatus(nobeat.id, "suspended");
  const ran: string[] = [];
  const mk = (key: string | undefined) => {
    const w = createWakeups({
      pipeline: { canSpeak: () => false, busy: () => false, sendWhile: async (_c: unknown, run: () => Promise<unknown>) => run(), enqueue: async (_c: unknown, j: () => Promise<unknown>) => j(), runTurn: async () => ({ spoke: false }) } as never,
      groupChats: true,
      vouch: async () => true,
      run: async () => ({ text: "" }),
      groups: () => [],
      key: () => key,
      tenantIds: () => [mara.id, nobeat.id],
      compact: { due: () => true, run: async (c) => void ran.push(c.tenantId ?? c.kind) },
      notesChangedAt: () => 0,
      now: () => NOON,
      guards: { paused: () => false },
    });
    return w;
  };
  const w = mk(KEY);
  await w.tick(NOON);
  await w.idle();
  assert.deepEqual(ran.sort(), [mara.id, "owner"].sort(), "hers, not Jo's (suspended): the owner's too");
  ran.length = 0;
  const w2 = mk(undefined);
  await w2.tick(NOON);
  await w2.idle();
  assert.deepEqual(ran, ["owner"], "no instance key: hers does not run, the owner's does");
});

test("the gate's own call for a tenant is on the instance key and billed to her; a refusal is her cooldown only", async () => {
  const mara = person("Kim");
  const ctx = T.tenantContext(mara);
  let options: { env?: Record<string, string | undefined> } | undefined;
  const fake = (assistantError?: string) => ({
    query: ((a: { options: typeof options }) => {
      options = a.options;
      return Object.assign((async function* () {
        if (assistantError) yield { type: "assistant", error: assistantError, parent_tool_use_id: null, message: { usage: {} } };
        yield { type: "result", subtype: "success", is_error: false, total_cost_usd: 0.25, duration_api_ms: 0, structured_output: { act: false, nextCheckMinutes: 30 } };
      })(), { close() {} });
    }) as never,
  });
  const before = spentToday();
  const input = { conv: tenant(mara.id), trigger: "clock" as const, now: NOON, tail: [], payer: { kind: "instance" as const, id: mara.id, apiKey: KEY, ledger: ctx.ledger } };
  await askGateWith(input, fake());
  assert.equal(options!.env!.ANTHROPIC_API_KEY, KEY);
  assert.equal(options!.env!.CLAUDE_CODE_OAUTH_TOKEN, undefined, "never the owner's login");
  assert.equal(spentToday(ctx.ledger), 0.25);
  assert.equal(spentToday(), before, "not the instance's own ledger");
  await assert.rejects(askGateWith(input, fake("rate_limit")), InstanceKeyError);
  const { coolingDown } = await import("../src/core/cooldown.ts");
  assert.equal(coolingDown(Date.now(), INSTANCE_KEY_COOLDOWN), true, "the key's refusal is the key's: one cooldown for every friend");
  assert.equal(coolingDown(Date.now(), ""), false, "the owner's login cooldown is untouched");
});

// ---- the dream ----

const friends = (ids: () => string[]) => () => ids().map((id) => tenant(id)); // (dreamConversations(["tenant"]) for chosen friends)
const ownerNotesBefore = () => (existsSync(NOTES_DIR) ? readdirSync(NOTES_DIR).sort().join(",") : "");
const RULE = (evidence: string) => ({ ops: [{ op: "write", file: "style-sister.md", description: "her sister", text: "Her sister Eve is vegetarian.", evidence }] });
const WRITE = (evidence: string) => ({ ops: [{ op: "write", file: "people-sister.md", description: "her sister", text: "Her sister Eve is vegetarian.", evidence }] });

test("the nightly dream tidies a tenant's notes from her words only, on her key; owner's and others' notes are untouched", async () => {
  const mara = person("Mia");
  const bob = person("Ned");
  const noDream = person("Oz");
  T.setStatus(noDream.id, "suspended");
  for (const p of [mara, bob, noDream]) said(p, p === mara ? "my sister Eve is vegetarian, please remember" : "this is the private matter of someone else");
  const before = ownerNotesBefore();
  const prompts: { prompt: string; system?: string; key: string }[] = [];
  const d = createDreamer({
    key: () => KEY,
    conversations: friends(() => created),
    run: (payer) => async (prompt, system) => (prompts.push({ prompt, system, key: (payer as { apiKey: string }).apiKey }), /Ned/.test(prompt) ? RULE("my sister Eve is vegetarian") : WRITE("my sister Eve is vegetarian")),
  });
  await d.run(NOON);
  assert.equal(prompts.length, 2, "Mia and Ned; not Oz (suspended)");
  const mine = prompts.find((p) => /Mia/.test(p.prompt))!;
  assert.match(mine.prompt, /Mia: my sister Eve is vegetarian/);
  assert.doesNotMatch(mine.prompt, /someone else/);
  assert.equal(mine.key, KEY);
  assert.match(mine.system!, /Mia/);
  assert.doesNotMatch(mine.system!, new RegExp(`${settings.owner}'s memory`));
  const hers = T.tenantContext(mara);
  assert.match(readFileSync(join(hers.notesDir, "people-sister.md"), "utf8"), /vegetarian/);
  assert.ok(existsSync(hers.backupDir) && readdirSync(hers.backupDir).length > 0, "a snapshot in her folder");
  // she can undo it in her chat: her memory server has undo_dream, closed over HER scope (no `group` argument to name another)
  const { createMemoryServer } = await import("../src/modules/memory/memory-tools.ts");
  const { dreamScope } = await import("../src/modules/memory/dreamscope.ts");
  const mem = createMemoryServer({ source: "chat", notesDir: hers.notesDir, tenantLog: hers.logFile, dream: dreamScope(tenant(mara.id)) }) as unknown as { instance: { _registeredTools: Record<string, { handler: (a: object, x: object) => Promise<{ content: { text: string }[] }> }> } };
  assert.deepEqual(Object.keys(mem.instance._registeredTools).sort(), ["forget_note", "journal", "search_logs", "undo_dream"]);
  const undone = await mem.instance._registeredTools.undo_dream!.handler({}, {});
  assert.match(undone.content[0]!.text, /Restored \d+ notes/);
  assert.ok(!existsSync(join(hers.notesDir, "people-sister.md")), "her notes are back as before the dream");
  assert.equal(readdirSync(hers.backupDir).length, 0, "the snapshot is used up");
  writeFileSync(join(hers.notesDir, "people-sister.md"), "---\nname: sister\n---\n\nHer sister Eve is vegetarian.\n"); // (as the dream had left it, for the rest of this test)
  // Ned's rule note quotes her words, which are not in his log: refused, so nothing of the quote lands in his notes
  assert.ok(!existsSync(join(T.tenantContext(bob).notesDir, "style-sister.md")));
  assert.ok(!existsSync(join(T.tenantContext(noDream).notesDir, "people-sister.md")));
  assert.equal(ownerNotesBefore(), before, "the owner's notes are untouched");
  // once a day
  prompts.length = 0;
  await d.run(NOON);
  assert.equal(prompts.length, 0);
});

test("a tenant's dream: nothing new said, suspended, cooling down, no key; and one failing never stops the next", async () => {
  const quiet = person("Pia");
  const sus = person("Quin");
  const fine = person("Tia");
  const boom = person("Uma");
  for (const p of [sus, fine, boom]) said(p, `${p.name} says something worth keeping about her plans`);
  T.setStatus(sus.id, "suspended");
  const ran: string[] = [];
  const alerts = ownerFacts();
  resetOwnerFacts();
  const mk = (key: string | undefined) => {
    return createDreamer({
      key: () => key,
      run: (_payer, conv) => async () => {
        ran.push(conv.tenantId!);
        if (conv.tenantId === boom.id) throw new Error("model down");
        return { ops: [] };
      },
      conversations: friends(() => [quiet.id, sus.id, boom.id, fine.id]),
    });
  };
  await mk(KEY).run(NOON);
  assert.deepEqual(ran.sort(), [boom.id, fine.id].sort(), "the failing one is tried, the one after it still runs");
  ran.length = 0;
  noteRateLimit(Date.now(), INSTANCE_KEY_COOLDOWN); // the key is cooling down: it is the key's, so no friend's dream runs (the day stays open for each)
  await mk(KEY).run(new Date(NOON.getTime() + 86_400_000));
  assert.deepEqual(ran, [], "the key is cooling down");
  resetCooldown();
  await mk(undefined).run(new Date(NOON.getTime() + 3 * 86_400_000));
  assert.deepEqual(ran, [], "no instance key: no run");
  assert.equal(alerts.length, 1, "and one notice for the admin");
});

test("one dreamer over every kind: owner, group and friends in one pass; thresholds from the table, a failure never blocks the next, a friend's words stay out of the log", async () => {
  const { RULES, dreamConversations } = await import("../src/conversation/dream.ts");
  const { groupDir, groupLogFile } = await import("../src/conversation/groupstore.ts");
  const { convDb } = await import("../src/core/convdb.ts");
  const { OWNER_CONV } = await import("../src/core/convpaths.ts");
  const { readAudit } = await import("../src/core/audit.ts");
  const { preset } = await import("../src/core/preset.ts");
  // the table: one row per kind, the numbers are the preset's
  const r = preset().rhythm.dream;
  assert.deepEqual(Object.keys(RULES).sort(), ["group", "owner", "tenant"]);
  assert.deepEqual([RULES.owner, RULES.group, RULES.tenant].map((k) => k.minNewLines()), [r.minNewLines.direct, r.minNewLines.group, r.minNewLines.direct]);
  assert.deepEqual([RULES.owner, RULES.group, RULES.tenant].map((k) => k.nightlyCap()), [Infinity, r.maxGroupsPerNight, Infinity]);
  assert.deepEqual([RULES.owner, RULES.group, RULES.tenant].map((k) => k.logWords), [true, true, false]);
  convDb(OWNER_CONV).run("DELETE FROM dream");
  const gid = "R3JvdXBUZW5hbnRMb29wc1Rlc3Q";
  groupDir(gid, "Chess club");
  for (let i = 0; i < r.minNewLines.group; i++) recordMessage("member", 900 + i, `Eve (a member): we play on Thursdays ${i} ${"x".repeat(20)}`, new Date("2026-10-13T20:00:00Z"), groupLogFile(gid));
  recordMessage("owner", 905, "my cousin Zed is allergic to peanuts", new Date("2026-10-13T20:00:00Z"));
  const mara = person("Mia");
  const bob = person("Ned");
  said(mara, "my sister Eve is vegetarian, please remember", new Date("2026-10-13T20:00:00Z"));
  said(bob, "my brother Kit is a secret agent", new Date("2026-10-13T20:00:00Z"));
  const ran: string[] = [];
  const logged: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void logged.push(a.join(" "));
  try {
    const all = dreamConversations();
    assert.deepEqual([...new Set(all.map((c) => c.kind))].sort(), ["group", "owner", "tenant"], "every kind is visited by the one dreamer");
    await createDreamer({
      key: () => KEY,
      busy: () => false,
      run: (_payer, conv) => async () => {
        ran.push(conv.kind === "tenant" ? `tenant:${conv.tenantId}` : conv.kind);
        if (conv.kind === "owner") throw new Error("model down");
        return conv.tenantId === mara.id ? WRITE("my sister Eve is vegetarian") : { ops: [] };
      },
    }).run(NOON);
  } finally {
    console.log = log;
  }
  assert.ok(ran.includes("owner") && ran.includes("group") && ran.includes(`tenant:${mara.id}`) && ran.includes(`tenant:${bob.id}`), "the failing owner dream did not stop the group or the friends");
  const text = logged.join("\n");
  assert.doesNotMatch(text, /vegetarian|secret agent|people-sister/, "a friend's words and notes stay out of the log");
  assert.match(text, /tenant dream \(.*\): 1 change\(s\)/, "counts only");
  const rows = readAudit((e) => e.tool === "dream_run").filter((e) => (e.meta as { kind: string }).kind === "tenant");
  assert.ok(rows.length >= 2);
  for (const row of rows) assert.ok(Object.keys(row.meta as object).every((k) => ["actions", "error", "kind", "rejected", "tenant"].includes(k)), "ids and counts only (or the error)");
  assert.doesNotMatch(JSON.stringify(rows), /vegetarian|secret agent|people-sister/);
  convDb(OWNER_CONV).run("DELETE FROM dream");
});

test("her prompt says she can act later only when the loops will run for her", async () => {
  const { tenantSystem } = await import("../src/run/persona.ts");
  const { runFor } = await import("../src/run/runoptions.ts");
  const { lookerOf } = await import("../src/run/scope.ts");
  const looker = lookerOf({ kind: "tenant" });
  assert.match(tenantSystem({ name: "Vi", caps: new Set(), looker }), /You cannot act on your own later/);
  assert.match(tenantSystem({ name: "Vi", caps: new Set(), timed: true, looker }), /You can act on your own at set times/);
  const timed = person("Xan");
  assert.match(runFor(tenant(timed.id), "message", { apiKey: KEY }).systemPrompt as string, /You can act on your own at set times/);
  on.wakeups = false; // the instance switched the wake-ups off: the prompt promises nothing
  assert.match(runFor(tenant(timed.id), "message", { apiKey: KEY }).systemPrompt as string, /You cannot act on your own later/);
  on.wakeups = true;
});

test("capabilitiesOf is the one answer: instance switches, her own settings and what is set up reach the owner, a group and a friend alike", () => {
  const f = settings as unknown as { draw: boolean; dream: boolean; wakeups: boolean; google: { clientId?: string; clientSecret?: string } };
  const was = { draw: f.draw, dream: f.dream, wakeups: f.wakeups, google: { ...f.google } };
  try {
    const bea = person("Bea5");
    const her = { kind: "tenant", tenantId: bea.id } as const;
    f.google.clientId = f.google.clientSecret = undefined;
    assert.equal(allows(her, "mail"), false, "no OAuth client: no mail check, no Google tools (one readiness answer)");
    assert.equal(allows(her, "google"), false);
    f.google.clientId = "id";
    f.google.clientSecret = "secret";
    assert.equal(allows(her, "mail"), true);
    assert.equal(allows(owner(), "google"), true, "the owner's mail and calendar are her connectors: no OAuth client needed");
    // her own settings (tenant.json) reach the loops too, not only the tools
    assert.equal(allows(her, "voice"), true);
    writeFileSync(T.tenantContext(bea).configFile, JSON.stringify({ voice: false, browse: false }));
    assert.equal(allows(her, "voice"), false, "a spoken wake-up is never offered to a friend whose voice is off");
    assert.equal(allows(her, "browse"), false);
    // the instance's switches take away from everybody, the owner and groups included
    f.draw = false;
    assert.equal(allows({ kind: "group" }, "draw"), false);
    assert.equal(allows(her, "draw"), false);
    f.dream = false;
    assert.equal(allows({ kind: "group" }, "dream"), false);
    assert.equal(allows(owner(), "dream"), false);
    assert.equal(allows(her, "dream"), false);
    f.wakeups = false;
    assert.equal(allows(owner(), "wake"), false);
    assert.equal(allows(her, "wake"), false);
    // login-only: the owner has them, nobody else does
    assert.deepEqual([allows(owner(), "profile"), allows(owner(), "card"), allows(her, "profile"), allows(her, "drive"), allows({ kind: "group" }, "card")], [true, true, false, false, false]);
    T.setStatus(bea.id, "suspended");
    assert.equal(allows(her, "chat"), false, "not active: nothing");
  } finally {
    Object.assign(f, was);
  }
});

test("a friend's dream looks back at her own older lines: a later deletion or edit holds, an assistant line never grounds a rule", async () => {
  const { dreamStateConv, writeDream } = await import("../src/modules/memory/dreamscope.ts");
  const mara = person("Mia");
  const old = new Date(NOON.getTime() - 9 * 86_400_000);
  const recent = new Date(NOON.getTime() - 86_400_000);
  const log = T.tenantContext(mara).logFile;
  writeDream(dreamStateConv(tenant(mara.id)), { day: "2026-10-12", lastRunAt: new Date(NOON.getTime() - 3 * 86_400_000).toISOString() });
  recordMessage("owner", 1, "my cousin Ida lives by the sea", old, log);
  recordMessage("owner", 2, "my cousin Ida visits in June", old, log);
  recordMessage("chat", 3, "Your aunt Greta is vegetarian, I noted.", old, log);
  recordMessage("delete", 4, "[a message was deleted by its author]", recent, log, { of: 1 });
  recordMessage("edit", 5, "my cousin Ida visits in July", recent, log, { of: 2 });
  recordMessage("owner", 6, "new line after the last dream", recent, log);
  let seen = "";
  const evidence = ["my cousin Ida lives by the sea", "my cousin Ida visits in June", "aunt Greta is vegetarian", "my cousin Ida visits in July"];
  const run = () => async (prompt: string) => ((seen = prompt), { ops: evidence.map((e, i) => ({ op: "write", file: `style-x${i}.md`, description: "x", text: "A fact the run learnt.", evidence: e })) });
  await createDreamer({ key: () => KEY, conversations: friends(() => [mara.id]), run }).run(NOON);
  assert.ok(!seen.includes("lives by the sea") && !seen.includes("visits in June") && seen.includes("visits in July") && seen.includes("assistant (context only): Your aunt"));
  assert.deepEqual(readdirSync(T.tenantContext(mara).notesDir).filter((f) => f.startsWith("style-x")), ["style-x3.md"]);
});
