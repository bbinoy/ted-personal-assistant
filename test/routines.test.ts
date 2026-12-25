import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// ONE schedule mechanism (tasks/routines.ts): skills declare `schedule:` in SKILL.md, a person's routine is a `routine-` note with a `when:` line; the planner is pure and tested with fixed instants in
// named zones; the record is the conversation's assistant.db in a temp data root.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "routines-"));
process.env.TZ = "Europe/Berlin";
const S = await import("../src/tasks/routines.ts");
const { readRecord } = S;
const { parseRepeat } = await import("../src/tasks/repeat.ts");
const { useConvDbAgentMode } = await import("../src/core/convdb.ts");
useConvDbAgentMode(true);
const { settings } = await import("../src/core/settings.ts");
const { ownerSkills, privateSkills, skillsFor, PLUGIN } = await import("../src/modules/skills.ts");
const { expertSetup } = await import("../src/run/delegation.ts");
const { lookInstruction } = await import("../src/heartbeat/look.ts");
const { lookerOf } = await import("../src/run/scope.ts");
const { owner, group } = await import("../src/conversation/conversation.ts");
const { statusText } = await import("../src/conversation/ownercommands.ts");
const { capabilitiesOf } = await import("../src/policy/capabilities.ts");
const { scheduledIn, scheduleLines, routineNoteReply } = await import("../src/modules/tasks/routinelist.ts");
const F = await import("../src/heartbeat/facts.ts");
const { chatSystem, groupSystem, tenantSystem } = await import("../src/run/persona.ts");
const { GROUP_CAPABILITIES } = await import("../src/policy/capabilities.ts");

const BERLIN = "Europe/Berlin";
const z = (iso: string) => new Date(iso);
const rule = (text: string) => {
  const p = parseRepeat(text);
  assert.ok(p.ok, text);
  return p.rule;
};
const skill = (name: string, skillName: string, text: string): import("../src/tasks/routines.ts").Routine => ({ name, instruction: `Run the ${PLUGIN}:${skillName} skill and deliver it as it says.`, rule: rule(text) });
const brief = skill("daily-brief", "daily-brief", "every day at 07:30");
const evening = skill("evening-wrap", "evening-wrap", "every weekday at 18:30");
const weekly = skill("weekly-review", "weekly-review", "every fri at 16:30");
const all = [brief, evening, weekly];
const opts = { who: "Alex" };
const anchor = "2026-10-01";

test("no skill schedules itself (routine notes are the only schedule); the brief, the wrap and the review keep their experts", () => {
  const skills = readdirSync(join(settings.pluginDir, "skills")).map((d) => `${PLUGIN}:${d}`);
  for (const d of readdirSync(join(settings.pluginDir, "skills"))) assert.doesNotMatch(readFileSync(join(settings.pluginDir, "skills", d, "SKILL.md"), "utf8").split("\n---")[0]!, /^schedule:/m, `${d}: a skill declares no schedule`);
  for (const name of ["daily-brief", "evening-wrap", "weekly-review"]) assert.ok(expertSetup(skills, "").agents[`expert-${name}`], `${name}: has an expert to delegate to`);
});

test("slots: a weekday rule skips the weekend, a weekly one finds its day, and the slot is wall time across both clock changes", () => {
  const w = S.slotsAround(evening, z("2026-10-24T09:00:00Z"), BERLIN, anchor); // Saturday
  assert.deepEqual([w.last?.date, w.next?.date], ["2026-10-23", "2026-10-26"], "Friday's slot behind, Monday's ahead");
  const f = S.slotsAround(weekly, z("2026-10-22T10:00:00Z"), BERLIN, anchor); // Thursday
  assert.deepEqual([f.last?.date, f.next?.date], ["2026-10-16", "2026-10-23"]);
  assert.equal(S.slotsAround(brief, z("2026-10-25T06:29:00Z"), BERLIN, anchor).next?.at.toISOString(), "2026-10-25T06:30:00.000Z", "07:30 on the day the clocks go back is 06:30Z");
  assert.equal(S.slotsAround(evening, z("2026-10-24T20:00:00Z"), BERLIN, anchor).last?.at.toISOString(), "2026-10-23T16:30:00.000Z", "summer time, +2");
  assert.equal(S.slotsAround(brief, z("2026-10-26T12:00:00Z"), BERLIN, anchor).last?.at.toISOString(), "2026-10-26T06:30:00.000Z", "winter time, +1");
  assert.equal(S.slotsAround(evening, z("2026-03-30T12:00:00Z"), BERLIN, anchor).last?.at.toISOString(), "2026-03-27T17:30:00.000Z", "before the clocks went forward");
  assert.equal(S.slotsAround(brief, z("2026-03-30T12:00:00Z"), BERLIN, anchor).last?.at.toISOString(), "2026-03-30T05:30:00.000Z", "after: 07:30 is still 07:30 on the wall, +2");
  assert.equal(S.slotsAround(evening, z("2026-10-22T23:00:00Z"), "America/New_York", anchor).last?.at.toISOString(), "2026-10-22T22:30:00.000Z", "another zone");
});

const rec = (o: Partial<import("../src/tasks/routines.ts").RoutineRecord> = {}): import("../src/tasks/routines.ts").RoutineRecord => ({ since: z("2026-10-01T00:00:00Z").getTime(), attempts: 0, told: true, ...o });
const before = (date: string) => rec({ period: date, status: "delivered", at: 1, attempts: 1 }); // the previous period's slot was served
const plan = (r: import("../src/tasks/routines.ts").Routine, iso: string, record = rec()) => S.planRoutine(r, z(iso), BERLIN, record);

test("plan: waiting, then due at its time, then done, once per period", () => {
  assert.equal(plan(evening, "2026-10-22T16:29:00Z", before("2026-10-21")).state, "done", "18:29 local on Thursday: not yet; the last slot (Wednesday) was served, so nothing is due");
  const due = plan(evening, "2026-10-22T16:31:00Z");
  assert.equal(due.state, "due");
  assert.equal(due.state === "due" && due.slot.date, "2026-10-22");
  const done = rec({ period: "2026-10-22", status: "delivered", at: z("2026-10-22T16:40:00Z").getTime(), attempts: 1 });
  assert.equal(plan(evening, "2026-10-22T17:00:00Z", done).state, "done");
  assert.equal(plan(evening, "2026-10-22T20:00:00Z", done).state, "done", "still done later the same day: never twice");
  assert.equal(plan(evening, "2026-10-23T05:00:00Z", done).state, "done", "Friday morning: Thursday's was the last slot, and it was served");
  assert.equal(plan(evening, "2026-10-23T16:31:00Z", done).state, "due", "Friday's slot is a new period");
});

test("plan: the brief is due at 07:30 and still due when late", () => {
  assert.equal(plan(brief, "2026-10-22T05:29:00Z", before("2026-10-21")).state, "done", "07:29 local: not yet");
  assert.equal(plan(brief, "2026-10-22T05:31:00Z").state, "due");
  assert.equal(plan(brief, "2026-10-22T10:00:00Z").state, "due", "12:00 local, 4.5 h late: still due");
});

test("plan: the weekly one runs once in its week, on the day", () => {
  assert.equal(plan(weekly, "2026-10-23T14:29:00Z", before("2026-10-16")).state, "done");
  assert.equal(plan(weekly, "2026-10-23T14:31:00Z").state, "due");
  const done = rec({ period: "2026-10-23", status: "delivered", at: z("2026-10-23T14:40:00Z").getTime(), attempts: 1 });
  assert.equal(plan(weekly, "2026-10-24T09:00:00Z", done).state, "done", "Saturday morning: this week's is still the Friday one, and done");
  assert.equal(plan(weekly, "2026-10-30T15:31:00Z", done).state, "due", "next Friday is a new period");
});

test("plan: a run in progress waits, a dead one is retried once, two failures give up", () => {
  const started = (attempts = 1) => rec({ period: "2026-10-22", status: "started", at: z("2026-10-22T16:31:00Z").getTime(), attempts });
  assert.equal(plan(evening, "2026-10-22T16:50:00Z", started()).state, "running", "19 min: the expert is working");
  const dead = plan(evening, "2026-10-22T17:20:00Z", started());
  assert.deepEqual([dead.state, dead.state === "due" && dead.retry], ["due", true], "49 min: it died, redo");
  const second = plan(evening, "2026-10-22T17:40:00Z", started(2));
  assert.equal(second.state, "skipped", "a second dead attempt is the last");
  const failed = rec({ period: "2026-10-22", status: "failed", at: z("2026-10-22T16:40:00Z").getTime(), attempts: 1 });
  assert.equal(plan(evening, "2026-10-22T16:45:00Z", failed).state, "due");
});

test("plan: the Mac slept through the time: the occurrence stays due until the next slot begins, whatever the period", () => {
  const served = rec({ period: "2026-10-21", status: "delivered", attempts: 1 });
  const dateOf = (p: ReturnType<typeof plan>): string | undefined => (p.state === "due" ? p.slot.date : undefined);
  assert.equal(dateOf(plan(brief, "2026-10-22T12:07:00Z", served)), "2026-10-22", "14:07 local: the 07:30 brief is 6 h late and still due");
  assert.equal(dateOf(plan(brief, "2026-10-23T05:29:00Z", served)), "2026-10-22", "still the old slot the minute before the next");
  assert.equal(dateOf(plan(brief, "2026-10-23T05:31:00Z", served)), "2026-10-23", "the next day's slot supersedes it: one run, for the new slot");
  assert.equal(dateOf(plan(weekly, "2026-10-25T09:00:00Z")), "2026-10-23", "a weekly review is due all weekend, until next Friday's slot");
  assert.equal(dateOf(plan(weekly, "2026-10-30T14:00:00Z")), "2026-10-23", "just before the next Friday");
  const monthly = skill("m", "m", "every month on the 1st at 09:00");
  assert.equal(dateOf(plan(monthly, "2026-10-28T09:00:00Z")), "2026-10-01", "a monthly routine is due until the next 1st");
  assert.equal(plan(monthly, "2026-10-28T09:00:00Z", rec({ period: "2026-10-01", status: "delivered", attempts: 1 })).state, "done");
  assert.equal(dateOf(plan(monthly, "2026-11-01T08:30:00Z")), "2026-11-01", "superseded by the new month");
});

test("plan: a routine first seen after its slot owes nothing for it; the day the clocks go back the slot is 18:30 local", () => {
  assert.equal(plan(evening, "2026-10-22T18:30:00Z", rec({ since: z("2026-10-22T18:00:00Z").getTime() })).state, "waiting");
  assert.equal(S.planRoutine(evening, z("2026-10-22T18:30:00Z"), BERLIN, undefined).state, "waiting", "no record yet");
  assert.equal(plan(skill("d", "d", "every day at 18:30"), "2026-10-25T17:29:00Z", before("2026-10-24")).state, "done");
  assert.equal(plan(skill("d", "d", "every day at 18:30"), "2026-10-25T17:31:00Z").state, "due");
});

test("an interval counts from the day the routine was first seen; editing the rule moves the next occurrence, and what ran today does not run again", () => {
  const every2 = { name: "x", rule: rule("every 2 weeks on monday at 09:00"), instruction: "x" };
  const first = rec({ since: z("2026-10-19T06:00:00Z").getTime() }); // seen on a Monday
  assert.equal(S.nextText(every2, z("2026-10-20T06:00:00Z"), BERLIN, first), "every 2 weeks on monday at 09:00, next Mon 2 Nov 09:00");
  const at9 = { name: "x", rule: rule("every day at 09:00"), instruction: "x" };
  const at10 = { name: "x", rule: rule("every day at 10:00"), instruction: "x" };
  const ranToday = rec({ period: "2026-10-22", status: "delivered", at: z("2026-10-22T07:05:00Z").getTime(), attempts: 1 });
  assert.match(S.nextText(at9, z("2026-10-22T07:30:00Z"), BERLIN, ranToday), /next tomorrow 09:00/);
  assert.match(S.nextText(at10, z("2026-10-22T07:30:00Z"), BERLIN, ranToday), /next today 10:00/, "the edit moved the next occurrence to 10:00 today");
  assert.equal(S.planRoutine(at10, z("2026-10-22T08:30:00Z"), BERLIN, ranToday).state, "done", "10:30 local: the 10:00 slot is today's, which was served at 09:05; the edit starts at the next occurrence");
  assert.equal(S.planRoutine(at10, z("2026-10-23T08:30:00Z"), BERLIN, ranToday).state, "due", "the next day it runs at the new time");
});

test("the record: first sight, started, delivered; a retry counts; a skip is noted once and told once", () => {
  const conv = "owner";
  const T = z("2026-10-22T16:31:00Z");
  const f1 = S.routineFacts(conv, all, T, BERLIN, opts);
  assert.equal(f1.text, "", "the first sight starts the record: nothing is owed for a slot already gone");
  assert.ok(S.readRecord(conv, "evening-wrap"));
  const T2 = z("2026-10-23T16:31:00Z"); // Friday: the evening wrap's slot and the weekly's (14:30Z) are both behind it; the brief's (05:30Z) is 11 h gone and still due
  const late = S.routineFacts(conv, all, T2, BERLIN, opts);
  assert.equal(late.due?.routine.name, "daily-brief", "the brief is 11 h late and still due: it comes first");
  assert.match(late.text, /daily-brief: due now .*It was due at 07:30, 11 h ago \(the Mac was asleep\): decide if it still helps/, "the lateness is a fact, the run decides");
  const f2c = S.routineFacts(conv, [evening, weekly], T2, BERLIN, { ...opts, approvals: 2 });
  assert.equal(f2c.due?.routine.name, "evening-wrap", "routines are in order; the weekly (2 h late) waits for the next look");
  assert.match(f2c.text, /evening-wrap: due now \(every weekday at 18:30\)\. Delegate it now: call the Agent tool with subagent_type "expert"/);
  assert.match(f2c.text, /Run the ted-personal-assistant:evening-wrap skill and deliver it as it says/);
  assert.match(f2c.text, /every time it writes is exactly as the clock line gives it/);
  assert.match(f2c.text, /Code counted 2 open approvals waiting for Alex/);
  assert.match(f2c.text, /weekly-review: also due, but one routine per look/);

  S.markStarted(conv, "evening-wrap", f2c.due!.plan.slot.date, T2.getTime());
  assert.match(S.routineFacts(conv, [evening, weekly], new Date(T2.getTime() + 10 * 60_000), BERLIN, opts).text, /evening-wrap: started 10 min ago, the expert is still working; wait\./);
  S.markFinished(conv, "evening-wrap", true, T2.getTime() + 5 * 60_000);
  const f3 = S.routineFacts(conv, [evening, weekly], new Date(T2.getTime() + 20 * 60_000), BERLIN, opts);
  assert.equal(f3.due?.routine.name, "weekly-review", "the evening wrap is done today; the weekly goes next");
  assert.doesNotMatch(f3.text, /evening-wrap/, "a done routine is not mentioned");
  assert.ok(S.readRecord(conv, "evening-wrap")!.lastDelivered);

  // a retry: started, died (failed), started again: two attempts; a message calling the look off gives one back
  S.markStarted(conv, "weekly-review", "2026-10-23", T2.getTime());
  S.markFinished(conv, "weekly-review", false, T2.getTime() + 60_000);
  assert.equal(S.readRecord(conv, "weekly-review")!.status, "failed");
  S.markStarted(conv, "weekly-review", "2026-10-23", T2.getTime() + 120_000);
  assert.equal(S.readRecord(conv, "weekly-review")!.attempts, 2);
  S.markFinished(conv, "weekly-review", false, T2.getTime() + 180_000, true);
  assert.equal(S.readRecord(conv, "weekly-review")!.attempts, 1);

  S.markStarted(conv, "weekly-review", "2026-10-23", T2.getTime() + 240_000); // the second attempt died too: the weekly is given up
  const asleep = z("2026-10-25T14:00:00Z");
  const f4 = S.routineFacts(conv, [weekly], asleep, BERLIN, opts);
  assert.equal(f4.text, "", "nothing is due: a missed routine is no message of its own (the status and the doctor show it)");
  assert.deepEqual(f4.told, []);
  const monday = z("2026-10-26T17:45:00Z"); // the evening wrap is due: the missed weekly review rides along as one line, once
  const f5 = S.routineFacts(conv, [weekly, evening], monday, BERLIN, opts);
  assert.match(f5.text, /Missed, nothing for Alex to do: weekly-review did not run on 2026-10-23 \(two attempts failed\) and will not be redone\. Put it as one short line in the message the expert writes now, if that message is a brief/);
  assert.deepEqual(f5.told, ["weekly-review"]);
  S.markTold(conv, f5.told);
  assert.doesNotMatch(S.routineFacts(conv, [weekly, evening], new Date(monday.getTime() + 60_000), BERLIN, opts).text, /Missed/, "told once, then quiet");
  assert.equal(S.readRecord(conv, "weekly-review")!.status, "skipped");
});

test("settling a look: delivered only when it finished; an attempt comes back only when the look was called off and nothing reached the person", () => {
  const conv = "friend-settle000000000";
  const start = () => S.markStarted(conv, "evening-wrap", "2026-11-02", 1_000);
  const none = new Set<string>();
  const readOf = () => S.readRecord(conv, "evening-wrap")!;
  S.routineFacts(conv, [evening], z("2026-11-02T09:00:00Z"), BERLIN, opts); // creates the record
  start();
  S.settleRoutines(conv, new Set(["evening-wrap"]), none, { calledOff: false, sends: 0 }, 2_000);
  assert.deepEqual([readOf().status, readOf().attempts], ["failed", 1]);
  start();
  S.settleRoutines(conv, new Set(["evening-wrap"]), none, { calledOff: true, sends: 0 }, 3_000);
  assert.deepEqual([readOf().status, readOf().attempts], ["failed", 1], "called off before anything left: the attempt is given back");
  start();
  S.settleRoutines(conv, new Set(["evening-wrap"]), none, { calledOff: true, sends: 1 }, 4_000);
  assert.deepEqual([readOf().status, readOf().attempts], ["failed", 2], "called off after a send: not given back");
  start();
  S.settleRoutines(conv, new Set(["evening-wrap"]), new Set(["evening-wrap"]), { calledOff: true, sends: 0 }, 5_000);
  assert.equal(readOf().status, "delivered");
});

// ---- routine notes ----
let n = 0;
const groupWith = (when: string | undefined, body = "Post a fun fact for the group.", file = "routines/fun-fact.md") => {
  const conv = group(`routine-group-${++n}-0123456789abcdef`);
  mkdirSync(join(conv.notesDir, "routines"), { recursive: true });
  writeFileSync(join(conv.notesDir, file), `---\n${when === undefined ? "" : `when: ${when}\n`}---\n${body}\n`);
  return conv;
};
const ZONE = BERLIN;
const at = (iso: string) => z(iso);

// The look hands the due note to the general expert (started at the delegation); `result` false: the expert came back with nothing.
const delegateNote = (look: ReturnType<typeof F.factsFor>, result = true): void => {
  look.onDelegate("expert");
  look.onTool("Agent", { subagent_type: "expert" }, { content: [{ type: "text", text: result ? "the pep talk" : "" }] });
};

test("a routine note in a group fires once at its time, is done when the look posted, and is due again the next day", () => {
  const conv = groupWith("every day at 08:00");
  const seen = F.factsFor(conv, at("2026-10-22T05:00:00Z"), false); // 07:00: first sight
  assert.equal(seen.routines, "");
  seen.done({ ended: true, said: false });
  const look = F.factsFor(conv, at("2026-10-22T06:05:00Z"), false); // 08:05
  assert.match(look.routines, /fun-fact: due now \(every day at 08:00\)\. Delegate it now: call the Agent tool with subagent_type "expert" \(or the expert named for a heavy skill the note runs\) and a self-contained brief that holds the note's instruction word for word \(Post a fun fact for the group\.\)/);
  assert.doesNotMatch(look.routines, /yourself/);
  assert.equal(readRecord(conv.convId, "fun-fact")?.status, undefined, "not started until the delegation");
  look.onDelegate("expert");
  assert.equal(readRecord(conv.convId, "fun-fact")?.status, "started");
  look.onTool("Agent", { subagent_type: "expert" }, { content: [{ type: "text", text: "the pep talk" }] });
  assert.equal(F.factsFor(conv, at("2026-10-22T06:06:00Z"), false).routines, "", "pending in the look that has it: another look is not handed it too");
  look.done({ ended: true, said: true });
  assert.equal(readRecord(conv.convId, "fun-fact")?.status, "delivered");
  assert.equal(F.factsFor(conv, at("2026-10-22T06:40:00Z"), false).routines, "", "not again today");
  const next = F.factsFor(conv, at("2026-10-23T06:05:00Z"), false);
  assert.match(next.routines, /fun-fact: due now[\s\S]*Post a fun fact/);
  delegateNote(next);
  next.done({ ended: true, said: true });
});

test("a look that finds a routine 6 h late is told so; one that chooses to skip it (the expert answers [[silent]]) is done, not retried", () => {
  const conv = groupWith("every day at 08:00");
  F.factsFor(conv, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  const late = F.factsFor(conv, at("2026-10-22T12:10:00Z"), false);
  assert.match(late.routines, /fun-fact: due now .*It was due at 08:00, 6 h ago \(the Mac was asleep\)/);
  delegateNote(late);
  late.done({ ended: true, said: false }); // the expert skipped it, with its reason in the log
  assert.equal(readRecord(conv.convId, "fun-fact")?.status, "delivered");
  assert.equal(F.routinesWaiting(conv, at("2026-10-22T12:20:00Z")), false, "not retried");
  assert.equal(F.routinesWaiting(conv, at("2026-10-23T06:01:00Z")), true, "the next slot supersedes");
});

test("a routine note is done when its expert came back with a result and the look ended well, silent or not; an empty expert or a failed look leaves it for the retry, then it is given up", () => {
  const conv = groupWith("every day at 08:00");
  F.factsFor(conv, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  const quiet = F.factsFor(conv, at("2026-10-22T06:05:00Z"), false);
  delegateNote(quiet);
  quiet.done({ ended: true, said: false }); // the expert answered [[silent]]: nothing to say
  assert.equal(readRecord(conv.convId, "fun-fact")?.status, "delivered");
  const e = groupWith("every day at 08:00", "Do e", "routines/e.md");
  F.factsFor(e, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  const empty = F.factsFor(e, at("2026-10-22T06:05:00Z"), false);
  delegateNote(empty, false); // the expert ran out of turns: no result
  empty.done({ ended: true, said: false });
  assert.equal(readRecord(e.convId, "e")?.status, "failed", "an expert that returned nothing leaves it for the retry");
  const n = groupWith("every day at 08:00", "Do n", "routines/n.md");
  F.factsFor(n, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  F.factsFor(n, at("2026-10-22T06:05:00Z"), false).done({ ended: true, said: false }); // never delegated: not started, still due
  assert.equal(readRecord(n.convId, "n")?.status, undefined);
  const c = groupWith("every day at 08:00", "Do x", "routines/x.md");
  F.factsFor(c, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  const lx = F.factsFor(c, at("2026-10-22T06:05:00Z"), false);
  delegateNote(lx);
  lx.done({ ended: false, said: false });
  assert.equal(readRecord(c.convId, "x")?.status, "failed");
  assert.match(F.factsFor(c, at("2026-10-22T06:20:00Z"), false).routines, /the earlier attempt died: whatever it had already sent is in the chat log/);
  const d = groupWith("every day at 08:00", "Do y", "routines/y.md");
  F.factsFor(d, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  for (const m of [5, 15]) {
    const l = F.factsFor(d, at(`2026-10-22T06:${String(m).padStart(2, "0")}:00Z`), false);
    delegateNote(l);
    l.done({ ended: false, said: false });
  }
  assert.match(F.factsFor(d, at("2026-10-22T06:30:00Z"), false).status.join("\n"), /y: did not run on 2026-10-22 \(two attempts failed\)/);
});

test("a look the API refused (an expired login) is no attempt: the routine is still due on recovery within the catch-up window, and skipped past it", () => {
  const conv = groupWith("every day at 08:00", "Do r", "routines/r.md");
  F.factsFor(conv, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  for (const m of ["05", "15", "25"]) {
    const l = F.factsFor(conv, at(`2026-10-22T06:${m}:00Z`), false);
    delegateNote(l, false);
    l.done({ ended: false, said: false, abandoned: true }); // (look.ts passes abandoned for a refused run)
  }
  const back = F.factsFor(conv, at("2026-10-22T08:30:00Z"), false);
  assert.match(back.routines, /r: due now/, "three refused runs used no attempt");
  assert.equal(readRecord(conv.convId, "r")?.attempts, 0);
  assert.match(F.factsFor(conv, at("2026-10-22T11:00:00Z"), false).status.join("\n"), /r: (due now|skipped)/);
});

test("a due routine makes the conversation's look due on the next tick: at its time, until handed over, and not once done", () => {
  const conv = groupWith("every day at 08:00");
  F.factsFor(conv, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false }); // first sight
  assert.equal(F.routinesWaiting(conv, at("2026-10-22T05:59:00Z")), false, "07:59: not yet");
  assert.equal(F.routinesWaiting(conv, at("2026-10-22T06:01:00Z")), true, "08:01: due");
  const look = F.factsFor(conv, at("2026-10-22T06:02:00Z"), false);
  delegateNote(look);
  assert.equal(F.routinesWaiting(conv, at("2026-10-22T06:03:00Z")), false, "started: not due");
  look.done({ ended: true, said: true });
  assert.equal(F.routinesWaiting(conv, at("2026-10-22T06:10:00Z")), false, "done");
  assert.equal(F.routinesWaiting(conv, at("2026-10-22T11:00:00Z")), false);
  assert.equal(F.routinesWaiting(conv, at("2026-10-23T06:01:00Z")), true, "the next day");
});

test("a chat turn sees a routine note's status and never starts or records it; only the look runs it", () => {
  const conv = groupWith("every day at 08:00");
  F.factsFor(conv, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  const chat = F.factsFor(conv, at("2026-10-22T06:05:00Z"), true);
  assert.match(chat.status.join("\n"), /Routines, status only[\s\S]*fun-fact: due now/);
  assert.equal(chat.routines, "");
  chat.done({ ended: true, said: true });
  assert.equal(readRecord(conv.convId, "fun-fact")?.status, undefined);
  const look = F.factsFor(conv, at("2026-10-22T06:06:00Z"), false);
  assert.match(look.routines, /fun-fact: due now[\s\S]*Post a fun fact/);
  delegateNote(look);
  look.done({ ended: true, said: true });
  assert.match(F.factsFor(conv, at("2026-10-22T06:30:00Z"), true).status.join("\n"), /fun-fact: delivered /);
});

test("a look handed a routine is told to do it and nothing else about it: no status line that says it is started, running or not for it to start", () => {
  const conv = groupWith("every day at 08:00");
  F.factsFor(conv, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  const look = F.factsFor(conv, at("2026-10-22T06:06:00Z"), false);
  assert.match(look.routines, /fun-fact: due now[\s\S]*Post a fun fact/);
  const told = [...look.status, look.routines, ...look.blocks].join("\n");
  assert.doesNotMatch(look.status.join("\n"), /fun-fact/, "not in the status block of the run that was handed it");
  assert.doesNotMatch(told, /never start one yourself|the next look runs it|a look started it|being produced/);
  delegateNote(look);
  look.done({ ended: true, said: true });
});

test("an unparseable when: is never silent: the status says so, the tool reply says so when the note is written, and the doctor line says it never runs", () => {
  const conv = groupWith("whenever you feel like it");
  const o = { notesDir: conv.notesDir, zone: ZONE, now: at("2026-10-22T06:05:00Z") };
  const s = scheduledIn(o);
  assert.deepEqual(s.routines, []);
  assert.match(`${s.broken[0]!.file} ${s.broken[0]!.why}`, /routines\/fun-fact\.md has a when: line that cannot be read \(Cannot read the repeat rule "whenever you feel like it"/);
  assert.match(F.factsFor(conv, o.now, true).status.join("\n"), /Routine notes that will never run, fix their when: line[\s\S]*routines\/fun-fact\.md has a when: line that cannot be read/);
  assert.match(F.factsFor(conv, o.now, false).status.join("\n"), /will never run/);
  assert.match(scheduleLines(conv.convId, o)[0]!, /never runs/);
  const file = join(conv.notesDir, "routines/fun-fact.md");
  const bad = routineNoteReply("Write", { file_path: file }, conv.notesDir, ZONE, o.now)!;
  assert.match(bad, /This routine will NOT run: routines\/fun-fact\.md has a when: line that cannot be read/);
  const none = groupWith(undefined);
  assert.match(routineNoteReply("Write", { file_path: join(none.notesDir, "routines/fun-fact.md") }, none.notesDir, ZONE, o.now)!, /has no `when:` line/);
  assert.match(scheduledIn({ ...o, notesDir: none.notesDir }).broken[0]!.why, /no `when:` line/);
  writeFileSync(file, "---\nwhen: every mon and thu at 9\n---\nSummarise my week.\n");
  assert.equal(routineNoteReply("Edit", { file_path: file }, conv.notesDir, ZONE, o.now), "Routine saved: every monday, thursday at 09:00, next today 09:00 (Europe/Berlin). Tell the person this schedule and when it runs next, in your own words.");
  assert.equal(routineNoteReply("Write", { file_path: join(conv.notesDir, "people-mara.md") }, conv.notesDir, ZONE, o.now), undefined, "only routine notes");
  assert.equal(routineNoteReply("Read", { file_path: file }, conv.notesDir, ZONE, o.now), undefined, "only writes");
  assert.equal(routineNoteReply("Write", { file_path: "/etc/x.md" }, conv.notesDir, ZONE, o.now), undefined, "only inside the notes folder");
  assert.equal(scheduledIn({ ...o, notesDir: conv.notesDir }).routines[0]!.name, "fun-fact");
});

test("editing a note's when: moves the next occurrence from then on", () => {
  const conv = groupWith("every day at 08:00");
  const o = { notesDir: conv.notesDir, zone: ZONE, now: at("2026-10-22T06:05:00Z") };
  F.factsFor(conv, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false });
  const first = F.factsFor(conv, o.now, false);
  delegateNote(first);
  first.done({ ended: true, said: true });
  assert.match(scheduleLines(conv.convId, o)[0]!, /^fun-fact: every day at 08:00, next tomorrow 08:00; last \d\d-\d\d \d\d:\d\d/);
  writeFileSync(join(conv.notesDir, "routines/fun-fact.md"), "---\nwhen: every weekday at 18:30\n---\nPost a fun fact for the group.\n");
  assert.match(scheduleLines(conv.convId, o)[0]!, /every weekday at 18:30, next today 18:30/);
  assert.equal(F.factsFor(conv, at("2026-10-22T06:30:00Z"), false).routines, "", "nothing is due before the new time");
  assert.equal(F.factsFor(conv, at("2026-10-22T16:35:00Z"), false).routines, "", "it already ran today (at the old time): the edit starts with the next occurrence");
  const next = F.factsFor(conv, at("2026-10-23T16:35:00Z"), false);
  assert.match(next.routines, /fun-fact: due now \(every weekday at 18:30\)[\s\S]*Post a fun fact/);
  next.done({ ended: true, said: true });
});

test("a note routine: the cap and an expired or inferred note", () => {
  const conv = groupWith("every day at 08:00");
  const o = { notesDir: conv.notesDir, zone: ZONE, now: at("2026-10-22T06:05:00Z") };
  assert.deepEqual(scheduledIn(o).routines.map((r) => r.name), ["fun-fact"], "nothing is scheduled but notes");
  writeFileSync(join(conv.notesDir, "routines/old.md"), "---\nwhen: every day at 08:00\nexpires: 2026-10-01\n---\nOld.\n");
  assert.ok(!scheduledIn(o).routines.some((r) => r.name === "old"), "past its expires: day");
  for (let i = 0; i < 25; i++) writeFileSync(join(conv.notesDir, `routines/z${String(i).padStart(2, "0")}.md`), "---\nwhen: every day at 08:00\n---\nz\n");
  assert.equal(scheduledIn(o).routines.length, 20);
});

test("the selfTimed text is gone from every prompt; the promise points at the when: note where the conversation has a look", () => {
  const OLD = /A check reads the notes every hour or so/;
  const withLook = new Set(GROUP_CAPABILITIES);
  const noLook = new Set([...GROUP_CAPABILITIES].filter((c) => c !== "wake" && c !== "heartbeat"));
  for (const [name, text] of [["chat", chatSystem()], ["group", groupSystem({ caps: withLook as never })], ["tenant", tenantSystem({ name: "Eve", caps: withLook as never, timed: true, looker: lookerOf({ kind: "tenant" }) })]] as const) {
    assert.doesNotMatch(text, OLD, name);
    assert.match(text, /routines\/<short-slug>\.md[\s\S]*`when:`/, `${name}: the when: note`);
  }
  assert.doesNotMatch(groupSystem({ caps: noLook as never }), /routine-<short-slug>/, "a group without a look is not promised one");
  assert.match(tenantSystem({ name: "Eve", caps: noLook as never, timed: false, looker: lookerOf({ kind: "tenant" }) }), /You cannot act on your own later or on a schedule/);
  assert.doesNotMatch(lookInstruction(new Date(2026, 9, 14, 9, 0), undefined, lookerOf(owner())), /a note says is due|note asks for it and it is due/);
});

test("the look: how routines work is the prompt's; the message holds the facts only when there are some", () => {
  const looker = lookerOf(owner());
  const now = new Date(2026, 9, 14, 9, 0, 0);
  assert.match(chatSystem(), /Routines are things that happen at a set time[\s\S]*routine notes/);
  const plain = lookInstruction(now, undefined, looker);
  assert.doesNotMatch(plain, /Routines are things that happen at a set time|daily-brief: due now/);
  const withFacts = lookInstruction(now, undefined, looker, "daily-brief: due now (every day at 07:30).");
  assert.match(withFacts, /daily-brief: due now \(every day at 07:30\)\./);
});

test("skills: all three are in the plugin, the owner is offered them, they are heavy (own expert) and never shared with a friend or a group", () => {
  const owned = ownerSkills();
  for (const s of ["evening-wrap", "weekly-review"]) {
    assert.ok(owned.includes(`${PLUGIN}:${s}`), `${s}: offered to the owner`);
    assert.ok(privateSkills().includes(s), `${s}: private`);
    assert.ok(expertSetup(owned, "").delegated.has(s), `${s}: delegated to expert-${s}`);
  }
  const everything = new Set(["chat", "mail", "calendar", "notion", "tasks", "weather", "draw", "browse"] as const);
  for (const s of skillsFor(everything as never)) assert.ok(!/evening-wrap|weekly-review/.test(s), `a friend or group never gets ${s}`);
  assert.equal(lookerOf(owner()).skills.includes(`${PLUGIN}:evening-wrap`), true);
  assert.ok(capabilitiesOf(owner()).has("heartbeat"));
});

test("/status lists every scheduled item with its next and last run", () => {
  const lines = S.routineLines("owner", all, z("2026-10-22T09:00:00Z"), BERLIN);
  assert.match(lines[1]!, /^evening-wrap: every weekday at 18:30, next today 18:30; last /);
  const text = statusText({ spentUsd: 1, limitUsd: 20, approvals: 0, down: [], routines: lines });
  assert.match(text, /\nRoutines: daily-brief: every day at 07:30, next tomorrow 07:30; last .* \| evening-wrap: every weekday at 18:30, next today 18:30; last .* \| weekly-review: every friday at 16:30, next tomorrow 16:30; last .*\.\nConnectors: none down\./);
  assert.doesNotMatch(statusText({ spentUsd: 1, limitUsd: 20, approvals: 0, down: [] }), /Routines/, "no facts, no line");
});

test("the wrap and the review: their experts have the run's whole tool set (the mail sweep and the tidy-up need mail and task tools), never the Agent tool", () => {
  const set = expertSetup(ownerSkills(), "");
  for (const s of ["evening-wrap", "weekly-review"]) {
    assert.equal(set.agents[`expert-${s}`]!.tools, undefined, `${s}: no lean allowlist`);
    assert.deepEqual(set.agents[`expert-${s}`]!.disallowedTools, ["Agent"]);
  }
});

test("a rule may end with an IANA zone: it runs on that clock, across the clock change, whatever zone the conversation is in; a rule without one is unchanged", () => {
  const zurich = rule("every day at 08:00 Europe/Zurich");
  assert.equal(zurich.zone, "Europe/Zurich");
  assert.equal((parseRepeat("every day at 08:00 europe/zurich") as { text: string }).text, "every day at 08:00 Europe/Zurich", "canonical text keeps the zone");
  assert.equal((parseRepeat("every weekday at 17:45 Europe/London") as { text: string }).text, "every weekday at 17:45 Europe/London");
  const r = { name: "x", rule: zurich, instruction: "x" };
  const LONDON = "Europe/London";
  const rec = { since: z("2026-03-01T00:00:00Z").getTime(), attempts: 0, told: false };
  // before the change to summer time (Sun 29 Mar 2026): 08:00 Zurich is 07:00 UTC; after it 06:00 UTC
  assert.equal(S.slotsAround(r, z("2026-03-28T06:00:00Z"), LONDON, "2026-03-01").next!.at.toISOString(), "2026-03-28T07:00:00.000Z");
  assert.equal(S.slotsAround(r, z("2026-03-28T10:00:00Z"), LONDON, "2026-03-01").next!.at.toISOString(), "2026-03-29T06:00:00.000Z");
  assert.equal(S.planRoutine(r, z("2026-03-30T06:30:00Z"), LONDON, rec).state, "due", "08:30 in Zurich: its 08:00 slot is due");
  assert.equal(S.planRoutine(r, z("2026-03-30T05:30:00Z"), LONDON, { ...rec, since: z("2026-03-30T00:00:00Z").getTime() }).state, "waiting", "07:30 in Zurich (06:30 in London): not yet");
  assert.match(S.nextText(r, z("2026-03-30T05:30:00Z"), LONDON), /every day at 08:00 Europe\/Zurich, next today 08:00/);
  assert.match(S.routineStatus(owner().convId, [r], z("2026-03-30T06:30:00Z"), LONDON), /x: /);
  // without a zone: the conversation's clock, as before
  const plain = { name: "y", rule: rule("every day at 08:00"), instruction: "y" };
  assert.equal(S.slotsAround(plain, z("2026-03-28T06:00:00Z"), LONDON, "2026-03-01").next!.at.toISOString(), "2026-03-28T08:00:00.000Z");
  assert.equal(rule("every day at 08:00").zone, undefined);
});

test("an unknown time zone in a repeat rule is unreadable and says so", () => {
  const p = parseRepeat("every day at 08:00 Europe/Atlantis");
  assert.equal(p.ok, false);
  assert.match((p as { error: string }).error, /time zone that does not exist/);
  assert.equal(parseRepeat("every day at 08:00 Mars/Olympus").ok, false);
});

// ---- the brief, the wrap and the review are routine notes like any other ----
const briefIn = (when: string) => groupWith(when, "Run the ted-personal-assistant:daily-brief skill and deliver the brief as it says.", "routines/daily-brief.md");

test("a note that runs the daily brief: the expert and the delivery line, one record under the note's name, any expert counts; moving its time moves the run; forgetting it ends it", () => {
  const conv = briefIn("every day at 07:30");
  F.factsFor(conv, at("2026-10-22T05:00:00Z"), false).done({ ended: true, said: false }); // 07:00 Berlin: first sight
  const look = F.factsFor(conv, at("2026-10-22T06:00:00Z"), false); // 08:00
  assert.match(look.routines, /daily-brief: due now \(every day at 07:30\)\. Delegate it now: call the Agent tool with subagent_type "expert"[\s\S]*Run the ted-personal-assistant:daily-brief skill/);
  assert.doesNotMatch(look.routines, /How to deliver/, "the delivery sentence is the prompt's, not a routine fact");
  look.onDelegate("expert-daily-brief");
  assert.equal(readRecord(conv.convId, "daily-brief")?.status, "started");
  look.onTool("Agent", { subagent_type: "expert-daily-brief" }, { content: [{ type: "text", text: "the brief" }] });
  look.done({ ended: true, said: true });
  assert.equal(readRecord(conv.convId, "daily-brief")?.status, "delivered");
  assert.equal(F.factsFor(conv, at("2026-10-22T07:00:00Z"), false).routines, "", "not twice the same day");
  writeFileSync(join(conv.notesDir, "routines/daily-brief.md"), "---\nwhen: every day at 09:00\n---\nRun the ted-personal-assistant:daily-brief skill and deliver the brief as it says.\n");
  assert.match(scheduleLines(conv.convId, { notesDir: conv.notesDir, zone: ZONE, now: at("2026-10-22T07:10:00Z") })[0]!, /^daily-brief: every day at 09:00, next tomorrow 09:00/);
  rmSync(join(conv.notesDir, "routines/daily-brief.md"));
  assert.deepEqual(scheduledIn({ notesDir: conv.notesDir, zone: ZONE, now: at("2026-10-23T08:00:00Z") }).routines, [], "forgotten: nothing runs");
});
