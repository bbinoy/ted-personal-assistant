import { test } from "node:test";
import assert from "node:assert/strict";
import { defer, sleep, within } from "./util.ts";
import { pausing, RunSlept, RunTimeout, withCeiling, type Ceiling } from "../src/run/ceiling.ts";
import { prepare, runConversation } from "../src/run/agent.ts";
import { runAgent } from "../src/run/agentrun.ts";
import { group } from "../src/conversation/conversation.ts";
import { loadSettings, settings } from "../src/core/settings.ts";
import { readAudit } from "../src/core/audit.ts";
import { OWNER_LOOK } from "./runkinds.ts";

const never = () => new Promise<never>(() => {});

// ---- the ceiling ----

test("ceiling: a run that ends in time is returned and leaves no timer", async () => {
  assert.equal(await withCeiling(1000, async () => "done"), "done");
  await assert.rejects(withCeiling(1000, async () => { throw new Error("own"); }), /own/);
});

test("ceiling: a hung run is abandoned at the limit, aborted, and says how long", async () => {
  let signal!: AbortSignal;
  await assert.rejects(withCeiling(30, (c) => ((signal = c.signal), never())), (e: Error) => e instanceof RunTimeout && /^run timed out after 0\.\d+ minutes$/.test(e.message));
  assert.equal(signal.aborted, true);
});

test("ceiling: time spent paused (an approval wait) is not counted", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] }); // (time is moved by hand: nothing really waits)
  const done = defer<void>();
  let c!: Ceiling;
  const r = withCeiling(250, async (cc) => ((c = cc), await done.promise, "ok"));
  t.mock.timers.tick(20);
  const resume = c.pause();
  t.mock.timers.tick(500); // longer than the whole ceiling
  resume();
  resume(); // twice is harmless
  t.mock.timers.tick(10);
  done.resolve();
  assert.equal(await r, "ok");
  // ...but the time outside the pause still counts
  const resumed = defer<void>();
  const approval = defer<void>();
  const hung = withCeiling(80, async (c) => {
    await pausing(c, () => approval.promise)();
    resumed.resolve();
    await never();
  });
  t.mock.timers.tick(200);
  approval.resolve();
  await resumed.promise;
  t.mock.timers.tick(80);
  await assert.rejects(hung, RunTimeout);
});

test("settings: the run ceiling is 40 minutes for every run, a look included, and is validated", () => {
  const s = loadSettings({}) as unknown as Record<string, unknown>;
  assert.equal(s.runMaxMinutesChat, 40);
  assert.equal(s.runMaxMinutesBackground, undefined, "no second ceiling for background runs");
  assert.equal(s.heartbeatTimeoutMinutes, undefined, "none for a look either");
  assert.equal((loadSettings({ RUN_MAX_MINUTES_CHAT: "10" }) as unknown as Record<string, unknown>).runMaxMinutesChat, 10);
  assert.throws(() => loadSettings({ RUN_MAX_MINUTES_CHAT: "0" }), /RUN_MAX_MINUTES_CHAT/);
});

// ---- in the run wrapper ----

const mutable = settings as unknown as { runMaxMinutesChat: number; runIdleMinutes: number; warm: boolean };
const result = { type: "result", subtype: "success", is_error: false, result: "hi", session_id: "s", total_cost_usd: 0 };
const ok = (async function* () { yield result; });
const hung = (seen: { aborted?: () => boolean }) => ((p: any) => {
  const ctl: AbortController = p.options.abortController;
  seen.aborted = () => ctl.signal.aborted;
  return (async function* () { await never(); })();
}) as any;
let n = 0;
const gid = () => `ceil-${++n}-0123456789abcdef`;
const build = () => ({ prompt: "p" });

test("run wrapper: a hung group turn times out, aborts the query, is audited, and the next turn runs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); // (the ceiling's clock is moved by hand: nothing really waits)
  const conv = group(gid());
  const seen: { aborted?: () => boolean } = {};
  const cut = runConversation(conv, {}, build, undefined, { query: hung(seen) });
  while (!seen.aborted) await new Promise(setImmediate); // (the query is called once the ceiling runs)
  t.mock.timers.tick(settings.runMaxMinutesChat * 60_000);
  await assert.rejects(cut, /run timed out after/);
  assert.equal(seen.aborted(), true);
  assert.ok(readAudit((e) => e.tool === "run" && e.decision === "timeout" && e.source === "group").length >= 1);
  assert.equal((await runConversation(conv, {}, build, undefined, { query: (() => ok()) as any })).text, "hi");
});

test("run wrapper: a warm process that hangs is closed on timeout, and the conversation keeps no spare from before", async () => {
  const was = { ...mutable };
  mutable.runMaxMinutesChat = 0.001;
  mutable.warm = true;
  try {
    const conv = group(gid());
    const closedQuery: string[] = [];
    const closed: string[] = [];
    const built: AbortController[] = []; // each warm process's own controller: the turn it serves aborts it, and with it the browse child
    const start = ((p: any) => (built.push(p.options.abortController), Promise.resolve({ query: () => ({ close: () => void closedQuery.push("q"), async *[Symbol.asyncIterator]() { await never(); } }), close: () => void closed.push("w") }))) as any;
    prepare(conv, { start, keep: true });
    await sleep(5);
    const turn = runConversation(conv, {}, build, undefined, { query: (() => ok()) as any });
    await sleep(5);
    // a spare built while the turn runs (the session is the same, so it would fit) is dropped with the aborted run
    prepare(conv, { start: ((p: any) => (built.push(p.options.abortController), Promise.resolve({ query: () => ok(), close: () => void closed.push("spare") }))) as any });
    await assert.rejects(turn, /timed out/);
    await sleep(5);
    assert.deepEqual(closedQuery, ["q"]); // the query of the warm process was stopped
    assert.deepEqual(closed, ["spare"]);
    assert.deepEqual(built.map((c) => c?.signal.aborted), [true, false]); // the turn's process is aborted, the spare built meanwhile is not
    mutable.runMaxMinutesChat = 40;
    assert.equal((await runConversation(conv, {}, build, undefined, { query: (() => ok()) as any })).text, "hi"); // cold: nothing stale to reuse
  } finally {
    Object.assign(mutable, was);
  }
});

test("run wrapper: a turn that times out while its warm process is still starting aborts it once it is up", async () => {
  const was = { ...mutable };
  mutable.runMaxMinutesChat = 0.001;
  mutable.warm = true;
  try {
    const conv = group(gid());
    const up = defer<void>();
    const closedQuery: string[] = [];
    let built: AbortController | undefined;
    const warm = { query: () => ({ close: () => void closedQuery.push("q"), async *[Symbol.asyncIterator]() { await never(); } }), close: () => {} };
    prepare(conv, { start: ((p: any) => ((built = p.options.abortController), up.promise.then(() => warm))) as any, keep: true });
    await assert.rejects(runConversation(conv, {}, build, undefined, { query: (() => ok()) as any }), /timed out/);
    up.resolve();
    await sleep(5);
    assert.equal(built?.signal.aborted, true);
    assert.deepEqual(closedQuery, ["q"]);
  } finally {
    Object.assign(mutable, was);
  }
});

test("run wrapper: a look has the same ceiling as a chat turn and its approval wait is not counted", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] }); // (the ceiling's clock is moved by hand: nothing really waits)
  const was = { ...mutable };
  mutable.runMaxMinutesChat = 7;
  mutable.runIdleMinutes = 60; // (the idle clock has its own test: here only the ceiling may cut)
  try {
    const opts = { kind: OWNER_LOOK, systemPrompt: "x", maxTurns: 1, maxBudgetUsd: 1 } as const;
    // a (slow) approval waits longer than the whole ceiling, and the run still finishes
    const slowApproval = ((p: any) => (async function* () {
      await p.options.canUseTool("mcp__x__do", {}, { signal: new AbortController().signal });
      yield result;
    })()) as any;
    const approve = async () => (t.mock.timers.tick(8 * 60_000), { approved: true });
    // classify() asks for an unknown tool, so the approval is reached
    assert.equal((await runAgent("p", approve, opts, { query: slowApproval })).text, "hi");
    // a run that merely hangs is still cut, at the chat turn's ceiling
    const seen: { aborted?: () => boolean } = {};
    const cut = runAgent("p", approve, opts, { query: hung(seen) });
    while (!seen.aborted) await new Promise(setImmediate); // (the query is called once the ceiling runs)
    t.mock.timers.tick(7 * 60_000);
    await assert.rejects(cut, /timed out after 7 minutes/);
    assert.equal(seen.aborted(), true);
    assert.ok(readAudit((e) => e.tool === "run" && e.decision === "timeout" && e.source === "background").length >= 1);
  } finally {
    Object.assign(mutable, was);
  }
});

test("a run is called off when the Mac sleeps (the signal it took), like a timeout", async () => {
  const asleep = new AbortController();
  let aborted = false;
  const running = withCeiling(60_000, (c) => new Promise<never>(() => c.signal.addEventListener("abort", () => (aborted = true))), undefined, asleep.signal);
  asleep.abort(new Error("the Mac slept"));
  await assert.rejects(running, RunSlept);
  assert.ok(aborted, "the query is aborted too");
});

test("idle: a run with no progress is cut early; a busy one runs on; a pause holds it; a nested run of the same scope keeps its parent alive", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] }); // (time is moved by hand: nothing really waits)
  const busy = async (c: Ceiling, times: number) => {
    for (let i = 0; i < times; i++) (await sleep(20), c.touch());
  };
  const idle = (e: unknown) => e instanceof RunTimeout && e.idle && /without progress/.test(e.message);
  // stuck: nothing for 60 ms, the ceiling is far off
  await assert.rejects(within(t, 60, withCeiling(60_000, () => never(), undefined, undefined, 60)), idle);
  // busy: progress every 20 ms for 200 ms
  assert.equal(await within(t, 200, withCeiling(60_000, async (c) => (await busy(c, 10), "done"), undefined, undefined, 60)), "done");
  // an approval wait longer than the idle time
  assert.equal(await within(t, 150, withCeiling(60_000, async (c) => (await pausing(c, () => sleep(150))(), "ok"), undefined, undefined, 60)), "ok");
  // a browse run working inside the parent's tool call (same scope): the parent stays alive, also while the nested run waits for an approval
  assert.equal(await within(t, 270, withCeiling(60_000, () => withCeiling(60_000, async (inner) => {
    await busy(inner, 6);
    await pausing(inner, () => sleep(150))();
    return "parent";
  }, "scope-a", undefined, 60), "scope-a", undefined, 60)), "parent");
  // a run in another scope does not
  await assert.rejects(within(t, 60, withCeiling(60_000, () => withCeiling(60_000, async (inner) => (await busy(inner, 10), never()), "scope-b", undefined, 1_000), "scope-c", undefined, 60)), idle);
});

test("settings: RUN_IDLE_MINUTES is 5 by default and validated", () => {
  assert.equal((loadSettings({}) as unknown as Record<string, unknown>).runIdleMinutes, 5);
  assert.equal((loadSettings({ RUN_IDLE_MINUTES: "3" }) as unknown as Record<string, unknown>).runIdleMinutes, 3);
  assert.throws(() => loadSettings({ RUN_IDLE_MINUTES: "0" }), /RUN_IDLE_MINUTES/);
});
