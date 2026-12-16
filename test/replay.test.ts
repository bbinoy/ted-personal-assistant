import { test } from "node:test";
import assert from "node:assert/strict";
import { createPipeline, group, owner, type Conversation, type Incoming } from "../src/conversation/conversation.ts";
import { createOutbound } from "../src/conversation/outbound.ts";
import { lateNote } from "../src/conversation/group.ts";
import { actedNote, replayAfterLimit, replayPrompt, replayUnanswered, unansweredSince } from "../src/conversation/replay.ts";
import { RunSlept, RunTimeout } from "../src/run/ceiling.ts";
import { settings } from "../src/core/settings.ts";
import type { AuditEntry } from "../src/core/audit.ts";
import { recordMessage, type Sent } from "../src/core/messages.ts";
import { RateLimitError } from "../src/tenants/errors.ts";
import { FULL_CAPABILITIES } from "@ted-assistant/messenger/testing";

// Replay and the one intake: what a restart lost is put through the same chain as a new message (intake.ts), in every kind of conversation.

const NOW = Date.parse("2026-10-14T12:00:00Z");
const GID = "UmVwbGF5R3JvdXA=";
const EVE = "+15555550105";
const OWNER = "+10000000000";
const line = (minAgo: number, kind: Sent["kind"], text: string, extra: Partial<Sent> = {}): Sent => {
  const ts = NOW - minAgo * 60_000;
  return { ts, at: new Date(ts).toISOString(), kind, text, ...extra };
};
const member = (minAgo: number, text: string, addressed = false): Sent => line(minAgo, "member", `Eve (a member): ${text}`, { by: EVE, ...(addressed ? { addressed: true as const } : {}) });
const act = { act: true, delaySeconds: 0, nextCheckMinutes: 30 };
const row = (minAgo: number, tool: string, source: AuditEntry["source"]): AuditEntry => ({ ts: new Date(NOW - minAgo * 60_000).toISOString(), source, tool, decision: "allow" });
const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
};

// A real pipeline over a fake messenger. `log` is what the conversation's log says; the gate and the runs are fakes that count themselves.
function rig(over: { fail?: (n: number) => Error | undefined; gate?: () => Promise<typeof act | { act: false; delaySeconds: number; nextCheckMinutes: number }>; approval?: "none" | "approved" } = {}) {
  const sent: string[] = [];
  const records: { kind: string; text: string; extra?: unknown }[] = [];
  const gates: number[] = [];
  const groupRuns: string[] = [];
  const privateRuns: { conv: string; prompt: string }[] = [];
  const steps: string[] = [];
  const messenger = { name: "fake", summary: "fake", self: "+10000000001", capabilities: FULL_CAPABILITIES, react: async () => {}, typing: async () => {}, markRead: async () => {}, send: async (_t: unknown, m: { text: string }) => (sent.push(m.text), 1) };
  const record = (_t: unknown, kind: string, _ts: number, text: string, extra?: unknown) => void (kind !== "wake" && records.push({ kind, text, extra }));
  const pipeline = createPipeline({
    messenger,
    out: createOutbound(messenger, (k, t, text, g) => record(g, k, t, text)),
    record,
    run: async (conv, prompt) => {
      steps.push("turn");
      privateRuns.push({ conv: conv.key, prompt });
      const bad = over.fail?.(privateRuns.length);
      if (bad) throw bad;
      return { text: "done" };
    },
    picture: async () => assert.fail("no picture"),
    document: async () => assert.fail("no document"),
    transcript: async () => assert.fail("no voice"),
    speech: { ready: () => false, synth: async () => assert.fail("no speech"), foreign: async () => undefined },
    approvals: { answer: async () => (steps.push("approval"), { outcome: over.approval ?? ("none" as const) }), answerReaction: () => "ignored" },
    vouch: async () => true,
    isOwner: (w) => w.from === OWNER,
    group: {
      recent: () => [],
      context: () => ({ lines: [] }),
      warm: () => {},
      gate: async () => (gates.push(1), (await over.gate?.()) ?? act),
      run: async (build) => {
        steps.push("turn");
        groupRuns.push(build().prompt);
        const bad = over.fail?.(groupRuns.length);
        if (bad) throw bad;
        return "Back now";
      },
    },
    wait: async () => {},
  });
  return { pipeline, sent, records, gates, groupRuns, privateRuns, steps };
}

const tenantLike = (): Conversation => ({ ...owner(), kind: "tenant", key: "tenant:t1", convId: "friend-t1" as never, tenantId: "t1", target: "friend-target" });

function run(r: ReturnType<typeof rig>, convs: Conversation[], logs: Record<string, Sent[]>, audit: AuditEntry[] = []) {
  const silence = console.log;
  console.log = () => {};
  let n: number;
  try {
    n = replayUnanswered({ pipeline: r.pipeline, conversations: () => convs, now: () => NOW, read: (c) => logs[c.key] ?? [], audit: () => audit });
  } finally {
    console.log = silence;
  }
  return { n };
}

test("replay: an addressed group message logged just before a restart is answered once, late", async () => {
  const r = rig({ gate: async () => assert.fail("an address needs no gate") });
  const g = group(GID);
  const { n } = run(r, [g], { [g.key]: [member(5, "@Ted when is the game?", true)] });
  await settle();
  assert.equal(n, 1);
  assert.equal(r.groupRuns.length, 1, "answered once");
  assert.match(r.groupRuns[0]!, /You were addressed[\s\S]*when is the game\?/);
  assert.ok(r.groupRuns[0]!.includes(lateNote()), "and says it is late");
  assert.deepEqual(r.sent, ["Back now"]);
  assert.deepEqual(r.records.filter((x) => x.kind === "member"), [], "replay writes no second copy of the line");
});

test("replay: untagged group chatter is not answered unless the gate, asked again on the tail, says act", async () => {
  const g = group(GID);
  const logs = { [g.key]: [member(5, "so who is bringing the ball?")] };
  const quiet = rig({ gate: async () => ({ act: false, delaySeconds: 0, nextCheckMinutes: 30 }) });
  run(quiet, [g], logs);
  await settle();
  assert.deepEqual([quiet.gates.length, quiet.groupRuns.length, quiet.sent.length], [1, 0, 0], "the gate looked once and said no: as unanswered as it would have been");
  const chatty = rig();
  run(chatty, [g], logs);
  await settle();
  assert.deepEqual([chatty.gates.length, chatty.groupRuns.length], [1, 1]);
  assert.doesNotMatch(chatty.groupRuns[0]!, /You were addressed/);
  assert.ok(chatty.groupRuns[0]!.includes(lateNote()));
  // in "tagged" mode an unaddressed line can never be answered, so nothing is even asked
  const was = settings.groupParticipation;
  (settings as { groupParticipation: string }).groupParticipation = "tagged";
  try {
    const tagged = rig({ gate: async () => assert.fail("no gate in tagged mode") });
    run(tagged, [g], logs);
    await settle();
    assert.deepEqual([tagged.gates.length, tagged.groupRuns.length], [0, 0]);
  } finally {
    (settings as { groupParticipation: string }).groupParticipation = was;
  }
});

test("replay: a burst of group lines is one turn that answers the address", async () => {
  const r = rig();
  const g = group(GID);
  run(r, [g], { [g.key]: [member(6, "hello all"), member(5, "@Ted any suggestions?", true), member(4, "me too")] });
  await settle();
  assert.equal(r.groupRuns.length, 1);
  assert.equal(r.gates.length, 0, "the address is answered whatever the gate would say");
});

test("replay: a run that acted before it died is replayed through the model with that fact; nothing fixed is sent; a run that only read is unchanged", async () => {
  const g = group(GID);
  const addressed = rig();
  run(addressed, [g], { [g.key]: [member(5, "@Ted put the game in the calendar", true)] }, [row(4, "mcp__calendar__create_event", "group")]);
  await settle();
  assert.equal(addressed.groupRuns.length, 1);
  assert.ok(addressed.groupRuns[0]!.includes(lateNote()) && addressed.groupRuns[0]!.includes("do not redo those steps"), "the group turn is told");
  const priv = rig();
  run(priv, [owner()], { owner: [line(5, "owner", "put dinner in my calendar", { by: OWNER })] }, [row(4, "mcp__calendar__create_event", "chat")]);
  await settle();
  assert.equal(priv.privateRuns.length, 1);
  assert.match(priv.privateRuns[0]!.prompt, /check whether it was already done[\s\S]*do not redo those steps, finish the rest, then tell them in one line/);
  assert.deepEqual(priv.sent, ["done"], "only the model's own reply, no fixed line");
  const read = rig();
  run(read, [owner()], { owner: [line(5, "owner", "put dinner in my calendar", { by: OWNER })] }, [row(4, "mcp__calendar__list_events", "chat")]);
  await settle();
  assert.equal(read.privateRuns.length, 1);
  assert.doesNotMatch(read.privateRuns[0]!.prompt, /do not redo those steps/);
  assert.match(actedNote("T"), /journal since T/);
});

test("replay: the owner's and a friend's lines are one late turn each, as before; answered chats and empty logs do nothing", async () => {
  const r = rig();
  const t = tenantLike();
  const logs: Record<string, Sent[]> = { owner: [line(6, "owner", "where is my 3pm?", { by: OWNER }), line(5, "owner", "and my 4pm?", { by: OWNER })], [t.key]: [line(5, "owner", "hi", { by: "u-1" }), line(4, "chat", "hello")], other: [] };
  const { n } = run(r, [owner(), t, { ...t, key: "tenant:t2" } as Conversation], logs);
  await settle();
  assert.equal(n, 1);
  assert.equal(r.privateRuns.length, 1);
  assert.equal(r.privateRuns[0]!.conv, "owner");
  assert.match(r.privateRuns[0]!.prompt, /These 2 messages arrived, oldest first, shortly before the assistant restarted[\s\S]*where is my 3pm\?[\s\S]*and my 4pm\?/);
  const friend = rig();
  run(friend, [t], { [t.key]: [line(5, "owner", "can you check my list?", { by: "u-1" })] });
  await settle();
  assert.deepEqual(friend.privateRuns.map((x) => x.conv), [t.key]);
  assert.match(friend.privateRuns[0]!.prompt, /This message arrived shortly before the assistant restarted/);
});

test("replay: an approval answer, an edit and a deleted message are not replayed; at most ten lines", () => {
  const approval = [line(10, "approval", "Send this email?"), line(9, "member", "Eve (a member): yes"), line(5, "member", "Eve (a member): and then book a table")];
  assert.deepEqual(unansweredSince(approval, NOW).map((m) => m.text), ["Eve (a member): and then book a table"], "only the line right after the question is its answer");
  const deleted = [line(10, "member", "Eve (a member): oops", { ts: 111 }), line(9, "delete", "[deleted]", { of: 111 })];
  assert.deepEqual(unansweredSince(deleted, NOW), []);
  const edited = [line(10, "member", "Eve (a member): tea at 5", { ts: 222, addressed: true }), line(9, "edit", "Eve (a member): tea at 6", { of: 222, ts: 223 })];
  const got = unansweredSince(edited, NOW);
  assert.deepEqual([got.length, got[0]!.text, got[0]!.addressed], [1, "Eve (a member): tea at 6", true], "once, in its newest version, still addressed");
  const many = Array.from({ length: 14 }, (_, i) => line(20 - i, "owner", `m${i}`));
  assert.deepEqual(unansweredSince(many, NOW).map((m) => m.text), many.slice(-10).map((m) => m.text));
  assert.match(replayPrompt([{ at: "x", text: "y" }]), /check whether it was already done/);
});

// ---- one intake: the same message goes through the same steps in a private chat and in a group ----

const say = (conv: Conversation, text: string, over: object = {}): Incoming => ({ type: "message", m: conv.direct ? { from: OWNER, text, timestamp: 900, direct: true, ...over } : { from: EVE, text, timestamp: 900, direct: false, group: { id: GID }, addressedToMe: true, fromName: "Eve", ...over } });

test("one intake: an ordinary message runs the same steps for every kind of conversation", async () => {
  const steps: Record<string, string[]> = {};
  for (const conv of [owner(), tenantLike(), group(GID)]) {
    const r = rig();
    await r.pipeline.handleIncoming(conv, say(conv, "what is on today?"));
    steps[conv.kind] = [r.records.length ? "record" : "", ...r.steps].filter(Boolean);
    assert.equal(r.records[0]!.kind, conv.direct ? "owner" : "member");
    assert.deepEqual(r.sent.length, 1, `${conv.kind} answered`);
  }
  assert.deepEqual(steps.owner, ["record", "approval", "turn"]);
  assert.deepEqual(steps.tenant, steps.owner);
  assert.deepEqual(steps.group, steps.owner, "no step differs by kind");
});

test("one intake: a command is answered in code in every conversation that has the capability, and an approval answer is consumed in all of them", async () => {
  const stop = [] as string[];
  for (const conv of [owner(), group(GID)]) {
    const r = rig();
    await r.pipeline.handleIncoming(conv, say(conv, "/stop"));
    stop.push(`${conv.kind}: ${r.sent[0]}`);
    assert.deepEqual(r.steps, [], "no model, no approval check: a command is code only");
  }
  assert.deepEqual(stop, ["owner: Nothing is running right now.", "group: Nothing is running right now."]);
  // /pause needs "admin": the owner's capability, not a group's
  const o = rig();
  await o.pipeline.handleIncoming(owner(), say(owner(), "/status"));
  assert.match(o.sent[0]!, /^Running/);
  const g = rig();
  await g.pipeline.handleIncoming(group(GID), say(group(GID), "/status"));
  assert.deepEqual([g.sent.length, g.steps], [1, ["approval", "turn"]], "in a group /status is just a message");
  // an approval answer is consumed, never run
  for (const conv of [owner(), tenantLike(), group(GID)]) {
    const a = rig({ approval: "approved" });
    await a.pipeline.handleIncoming(conv, say(conv, "yes"));
    assert.deepEqual(a.steps, ["approval"], conv.kind);
  }
});

test("one intake: an edit is a new line in both kinds, never a command, an approval answer or feedback", async () => {
  for (const conv of [owner(), group(GID)]) {
    recordMessage(conv.direct ? "owner" : "member", 900, conv.direct ? "stop" : "Eve (a member): stop", new Date(), conv.logFile, { by: conv.direct ? OWNER : EVE });
    const r = rig({ approval: "approved" });
    await r.pipeline.handleIncoming(conv, say(conv, "/stop", { timestamp: 901, edited: { targetTimestamp: 900 } }));
    assert.deepEqual(r.steps, ["turn"], conv.kind); // answered like any message; "/stop" in an edit stops nothing and "approved" is never asked
    assert.deepEqual(r.records.map((x) => x.kind), ["edit", "chat"], conv.kind);
    assert.equal(r.sent[0], conv.direct ? "done" : "Back now");
  }
});

// ---- a usage limit that lifts: what it refused is answered then ----

test("a limit refusal answers nothing: the line stays unanswered until a real reply", () => {
  const refused = [line(60, "owner", "add milk to the list"), line(59, "limit", "I've hit my usage limit"), line(30, "owner", "and book the dentist")];
  assert.deepEqual(unansweredSince(refused, NOW, 12 * 3600_000).map((m) => m.text), ["add milk to the list", "and book the dentist"]);
  assert.deepEqual(unansweredSince([...refused, line(10, "chat", "Done")], NOW, 12 * 3600_000), [], "a later real reply answers them");
  assert.deepEqual(unansweredSince([line(60, "owner", "a"), line(59, "other", "Something broke")], NOW, 12 * 3600_000), [], "any other notice still answers");
});

test("after a limit: only lines the refusal left, within the window, and a line after the last refusal is not touched", () => {
  const log = [line(13 * 60, "owner", "too old"), line(5 * 60, "owner", "add milk"), line(5 * 60 - 1, "limit", "limit"), line(10, "owner", "arrived after the last refusal")];
  assert.deepEqual(unansweredSince(log, NOW, 12 * 3600_000, { direct: true }).map((m) => m.text), ["add milk", "arrived after the last refusal"], "a line written during the cooldown was refused too");
  assert.deepEqual(unansweredSince([line(20, "owner", "chatter")], NOW, 12 * 3600_000, { direct: true }), [], "no refusal: nothing to replay");
});

test("after a limit, a group's unaddressed chatter is not replayed, an addressed line is", () => {
  const log = [member(50, "so who brings the ball?"), member(40, "@Ted when is the game?", true), line(39, "limit", "limit")];
  assert.deepEqual(unansweredSince(log, NOW, 12 * 3600_000, { direct: false }).map((m) => m.text), ["Eve (a member): @Ted when is the game?"]);
});

test("a restart replays a limit-refused line younger than 30 minutes", async () => {
  const r = rig();
  const { n } = run(r, [owner()], { [owner().key]: [line(20, "owner", "add milk"), line(19, "limit", "limit")] });
  await settle();
  assert.equal(n, 1);
  assert.equal(r.privateRuns.length, 1);
});

test("replayPrompt says it was the usage limit, not a restart", () => {
  const p = replayPrompt([{ at: "x", text: "y" }], false, "limit");
  assert.match(p, /while the assistant had hit its usage limit/);
  assert.doesNotMatch(p, /restart/);
  assert.match(lateNote("limit"), /usage limit/);
});

test("replayAfterLimit: the owner's refused lines are answered once, by the key's own conversations only", async () => {
  const r = rig();
  const friend = tenantLike();
  const logs = { [owner().key]: [line(300, "chat", "old chatter"), line(90, "owner", "add milk to the list"), line(89, "limit", "I've hit my usage limit")], [friend.key]: [line(90, "member", "friend line"), line(89, "limit", "x")] };
  const silence = console.log;
  console.log = () => {};
  try {
    replayAfterLimit({ pipeline: r.pipeline, conversations: () => [owner(), friend], now: () => NOW, read: (c) => logs[c.key] ?? [], audit: () => [] }, "");
    await settle();
  } finally {
    console.log = silence;
  }
  assert.equal(r.privateRuns.length, 1, "the friend is on another key");
  assert.match(r.privateRuns[0]!.prompt, /while the assistant had hit its usage limit[\s\S]*add milk to the list/);
});

test("replayAfterLimit reads the log after the turn that ended the limit has answered", async () => {
  const r = rig();
  const log: Sent[] = [line(90, "owner", "add milk"), line(89, "limit", "limit")];
  let release!: () => void;
  const running = r.pipeline.enqueue(owner(), () => new Promise<void>((res) => (release = res))); // (the turn whose call ended the limit)
  await settle(); // (the turn is running)
  replayAfterLimit({ pipeline: r.pipeline, conversations: () => [owner()], now: () => NOW, read: () => log, audit: () => [] }, "");
  log.push(line(1, "chat", "Done")); // the turn answered meanwhile
  release();
  await running;
  await settle();
  assert.equal(r.privateRuns.length, 0, "answered already: not twice");
});

// ---- a turn that ends early (the ceiling, a sleep) is replayed once ----

const logLine = (conv: Conversation, kind: Sent["kind"], text: string, ts: number, extra: object = {}) => recordMessage(kind, ts, text, new Date(ts), conv.logFile, extra);

test("a chat turn that timed out says nothing and is replayed once, in every kind of conversation", async () => {
  for (const conv of [owner(), tenantLike(), group(GID)]) {
    const r = rig({ fail: (n) => (n === 1 ? new RunTimeout(60_000) : undefined) });
    const ts = Date.now() - 60_000;
    if (conv.direct) logLine(conv, "owner", "put dinner in my calendar", ts, { by: OWNER });
    else logLine(conv, "member", "Eve (a member): @Ted put the game in the calendar", ts, { by: EVE, addressed: true });
    await r.pipeline.handleIncoming(conv, say(conv, "x", { timestamp: ts, text: "put dinner in my calendar" }));
    await settle();
    const runs = conv.direct ? r.privateRuns.map((x) => x.prompt) : r.groupRuns;
    assert.equal(runs.length, 2, `${conv.kind}: the replay ran once, not twice`);
    assert.match(runs[1]!, /while your previous attempt stopped before it finished/, conv.kind);
    assert.ok(r.sent.every((s) => !/Something went wrong/.test(s)), `${conv.kind}: no note before the replay`);
  }
});

test("a replay that fails again is not replayed; it ends with the short failure note", async () => {
  const r = rig({ fail: () => new RunSlept() });
  const o = owner();
  const ts = Date.now() - 60_000;
  logLine(o, "owner", "book the dentist", ts, { by: OWNER });
  await r.pipeline.handleIncoming(o, say(o, "book the dentist", { timestamp: ts }));
  await settle();
  assert.equal(r.privateRuns.length, 2, "one turn and one replay");
  assert.deepEqual(r.sent, ["⚠️ Something went wrong, try again."], "nothing before the replay; the short note once the replay fails");
});

test("a usage limit keeps its own path: no replay at once, the limit notice is said", async () => {
  const r = rig({ fail: () => new RateLimitError("rate_limit") });
  const o = owner();
  await r.pipeline.handleIncoming(o, say(o, "add milk"));
  await settle();
  assert.equal(r.privateRuns.length, 1);
  assert.equal(r.records.at(-1)!.kind, "limit");
});

test("replayPrompt and lateNote say the earlier attempt stopped", () => {
  assert.match(replayPrompt([{ at: "x", text: "y" }], true, "failed"), /while your previous attempt stopped before it finished[\s\S]*earlier attempt may have done part[\s\S]*do not redo those steps/);
  assert.match(lateNote("failed"), /previous attempt stopped/);
});

test("a turn that sent a progress line and then timed out has its own lines replayed once", async () => {
  const o = owner();
  const ts = Date.now() - 60_000;
  logLine(o, "owner", "put dinner in my calendar", ts, { by: OWNER });
  const r = rig({ fail: (n) => { if (n !== 1) return undefined; logLine(o, "chat", "On it, digging in now", Date.now()); return new RunTimeout(60_000); } }); // (the send tool's line is logged as an answer)
  const silence = console.log;
  console.log = () => {};
  try {
    await r.pipeline.handleIncoming(o, say(o, "put dinner in my calendar", { timestamp: ts }));
    await settle();
  } finally {
    console.log = silence;
  }
  assert.equal(r.privateRuns.length, 2, "replayed once although the log shows an answer after the line");
  assert.match(r.privateRuns[1]!.prompt, /previous attempt stopped[\s\S]*put dinner in my calendar/);
});

test("a timed-out turn with no line to replay ends with the short failure note, not silence", async () => {
  const r = rig({ fail: () => new RunTimeout(60_000) });
  const o = owner();
  await r.pipeline.handleIncoming(o, say(o, "x", { timestamp: 4242 })); // (the log has no such line)
  await settle();
  assert.deepEqual([r.privateRuns.length, r.sent], [1, ["⚠️ Something went wrong, try again."]]);
});
