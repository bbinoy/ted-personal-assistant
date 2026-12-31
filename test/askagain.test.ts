import { after, test } from "node:test";
import assert from "node:assert/strict";
import { tick } from "./util.ts";
import { answer, answerReaction } from "./approvalrig.ts";
import * as approvals from "../src/approvals/approvals.ts";
import { makeApprove } from "../src/approvals/approvalask.ts";
import { makeCanUseTool, type Approve } from "../src/approvals/permissions.ts";
import { setContinuation } from "../src/approvals/handoff.ts";
import { takeGrant, livePending } from "../src/approvals/pendingstore.ts";
import { renderHashOf } from "../src/approvals/permissions.ts";
import { convDb } from "../src/core/convdb.ts";
import { convIdOfKey, convPaths } from "../src/core/convpaths.ts";
import { recordMessage } from "../src/core/messages.ts";
import { recordGroup } from "../src/conversation/groupstore.ts";
import { settings } from "../src/core/settings.ts";
import type { Verdict } from "../src/approvals/autojudge.ts";
import type { AnswerDeps } from "../src/approvals/approvals.ts";
import type { RunProvenance } from "../src/approvals/autojudge.ts";
import { OWNER_CHAT, OWNER_LOOK } from "./runkinds.ts";

// A question that is still open does not block the same call for ever: once the person has written since it was asked, the call is judged again on the live chat, and when it then runs the old question
// is closed, so a late yes cannot run it twice (docs/SAFETY.md). Fakes only.
(settings as { warm: boolean }).warm = false;

const CAL = "mcp__mailbird__create_calendar_event";
const opts = { signal: new AbortController().signal } as never;
const GROUP = "Zm9yZ2Vmb3JnZWZvcmdlZm9yZ2U";
setContinuation(() => {});
const sent: { text: string; ts: number }[] = [];
const send = async (text: string) => {
  const ts = Math.max(Date.now(), (sent.at(-1)?.ts ?? 0) + 1); // (one clock reading, and no two alike: an answer finds its question by it, and a question nobody answers keeps the process up for an hour)
  sent.push({ text, ts });
  return ts;
};
const compose = (async (q: { details: string }) => ({ text: `Shall I? ${q.details.split("\n")[0]}`, ms: 0 })) as never;
const approverOf = (scope: string) => makeApprove(send, { scope, source: scope === "owner" ? "chat" : "group", mayPay: false, compose });
let n = 0;
const event = () => ({ summary: `Dentist ${++n}`, startTime: "2026-10-20T10:00:00", endTime: "2026-10-20T11:00:00" });
const log = (scope: string) => convPaths(convIdOfKey(scope)).messages;
const write = (scope: string, text: string, ahead = 50): number => {
  const ts = Date.now() + ahead;
  if (scope === "owner") recordMessage("owner", ts, text, new Date(ts), log(scope));
  else recordGroup(scope, "member", ts, text);
  return ts;
};
const owner = (at = Date.now() + 100): RunProvenance => ({ kind: "owner", message: "add the dentist", at });
const canOf = (scope: string, judge: (i: unknown) => Promise<Verdict>, prov: () => RunProvenance | undefined, run = OWNER_CHAT) =>
  makeCanUseTool(approverOf(scope) as Approve, run, undefined, judge as never, undefined, undefined, false, { provenance: prov, conversation: scope });
const status = (scope: string) => convDb(convIdOfKey(scope)).all<{ status: string }>("SELECT status FROM pending_actions ORDER BY asked_at").map((r) => r.status);
const auto = async (): Promise<Verdict> => ({ decision: "auto", reason: "the person said send it again" });
const ask = async (): Promise<Verdict> => ({ decision: "ask", reason: "unsure" });
const never: AnswerDeps = { judge: async () => assert.fail("the judge must not be called"), recent: () => [] };
after(() => { for (const m of sent) { answerReaction("👎", m.ts); answerReaction("👎", m.ts, GROUP); } });
const asked = async (can: ReturnType<typeof canOf>, input: Record<string, unknown>) => {
  const before = sent.length;
  await can(CAL, input, opts);
  assert.equal(sent.length, before + 1, "the question went out");
  return sent.at(-1)!;
};
const out = async (r: Promise<unknown>) => (await r) as { behavior: string; message?: string };

test("nobody has written since the question: the repeat is refused as already asked, the judge is not called", async () => {
  const input = event();
  let judged = 0;
  const can = canOf("owner", async () => (judged++, auto()), () => owner());
  const q = await asked(canOf("owner", ask, () => owner()), input);
  const r = await out(can(CAL, input, opts));
  assert.equal(r.behavior, "deny");
  assert.match(r.message!, /already asked/);
  assert.equal(judged, 0);
  answerReaction("👎", q.ts);
});

test("a question asked by a run that had read mail keeps that flag when its call is judged again, though this session has read none", async () => {
  const input = event();
  const q = await asked(canOf("owner", ask, () => owner()), input);
  convDb(convIdOfKey("owner")).run("UPDATE pending_actions SET untrusted = 1 WHERE q_ts = ?", q.ts);
  write("owner", "and add milk to the list");
  let flag: unknown;
  await canOf("owner", async (i) => ((flag = (i as { untrustedInput: boolean }).untrustedInput), auto()), () => owner())(CAL, input, opts);
  assert.equal(flag, true);
});

test("the person wrote 'send' after the question: the call is judged on the live chat and runs, the old question is closed, a late yes grants nothing", async () => {
  const input = event();
  const q = await asked(canOf("owner", ask, () => owner()), input);
  write("owner", "send it");
  let judged = 0;
  const r = await out(canOf("owner", async () => (judged++, auto()), () => owner())(CAL, input, opts));
  assert.equal(r.behavior, "allow");
  assert.equal(judged, 1);
  assert.equal(approvals.openCount("owner"), 0);
  assert.equal(status("owner").at(-1), "superseded");
  // the reply that was still being read when the call ran: it finds nothing to answer, and no grant exists
  await answer("yes", () => {}, { timestamp: q.ts }, never);
  await tick();
  assert.equal(takeGrant("owner", CAL, input, (await renderHashOf("owner", CAL, input))!, Date.now()), undefined);
  assert.equal(livePending(convDb("owner")).filter((p) => p.status === "granted").length, 0);
});

test("judged again and still not sure: the new question replaces the old one, which is closed", async () => {
  const input = event();
  await asked(canOf("owner", ask, () => owner()), input);
  write("owner", "hmm, which one?");
  const r = await out(canOf("owner", ask, () => owner())(CAL, input, opts));
  assert.equal(r.behavior, "deny");
  assert.equal(approvals.openCount("owner"), 1);
  assert.deepEqual(status("owner").slice(-2), ["superseded", "pending"]);
  answerReaction("👎", sent.at(-1)!.ts);
});

test("a thumbs-down or a thumbs-up on the open question while the call is judged wins: the call does not run on the judge's auto", async () => {
  for (const [emoji, what] of [["👎", "no"], ["👍", "yes"]] as const) {
    const input = event();
    const q = await asked(canOf("owner", ask, () => owner()), input);
    write("owner", "ok, go");
    const r = await out(canOf("owner", async () => (answerReaction(emoji, q.ts), auto()), () => owner())(CAL, input, opts));
    assert.equal(r.behavior, "deny", `${what} during judging`);
    assert.match(r.message!, /answered while this was being judged/);
    await tick();
    if (emoji === "👍") assert.equal(status("owner").at(-1), "granted", "the yes is the one that runs, once, through its grant");
    else assert.equal(status("owner").at(-1), "declined");
  }
});

test("a group: another member's message does not unlock a member's call; the member's own newer turn does", async () => {
  const input = event();
  const old = Date.now() - 1000;
  const q = await asked(canOf(GROUP, ask, () => ({ kind: "member", message: "add the dentist", at: old })), input);
  write(GROUP, "Kim: yes please");
  let judged = 0;
  const can = (prov: RunProvenance) => canOf(GROUP, async () => (judged++, auto()), () => prov);
  assert.match((await out(can({ kind: "member", message: "add the dentist", at: old })(CAL, input, opts))).message!, /already asked/);
  assert.equal(judged, 0);
  const r = await out(can({ kind: "member", message: "send it", at: Date.now() + 100 })(CAL, input, opts));
  assert.equal(r.behavior, "allow");
  assert.equal(judged, 1);
  assert.equal(approvals.openCount(GROUP), 0);
  answerReaction("👎", q.ts, GROUP);
});

test("a background look is never judged again for an open question: a message the person wrote does not unlock it", async () => {
  const input = event();
  const q = await asked(canOf("owner", ask, () => owner()), input);
  write("owner", "send it");
  let judged = 0;
  const look = canOf("owner", async () => (judged++, auto()), () => ({ kind: "standing", task: "check the calendar" }) as RunProvenance, OWNER_LOOK);
  assert.match((await out(look(CAL, input, opts))).message!, /already asked/);
  assert.equal(judged, 0);
  answerReaction("👎", q.ts);
});

test("a different call that shares a subject or an id does not close an open question; the same call does", async () => {
  const a = event();
  const qa = await asked(canOf("owner", ask, () => owner()), a);
  const b = { ...a, startTime: "2026-10-21T10:00:00" }; // the same subject, another day
  const qb = await asked(canOf("owner", ask, () => owner()), b);
  assert.equal(approvals.openCount("owner"), 2, "both questions are open");
  answerReaction("👎", qa.ts);
  answerReaction("👎", qb.ts);
});
