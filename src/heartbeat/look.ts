import { emit } from "../core/events.ts";
import { convIdOfKey, convPaths } from "../core/convpaths.ts";
import { ledgerEntries } from "../core/messages.ts";
import { isNonAction, journalable } from "../approvals/journalrender.ts";
import type { Conversation, Pipeline } from "../conversation/conversation.ts";
import { owner } from "../conversation/conversationmodel.ts";
import { auditSource } from "../core/runkind.ts";
import { logSince } from "../run/chattail.ts";
import { lookWhy, recordCalledOff, recordWake, recordWakeKeepingPull, type LookState } from "../conversation/ledger.ts";
import { isRefusal, type Payer, type Refusal } from "../tenants/payer.ts";
import { heartbeatInstruction } from "../run/persona.ts";
import type { TurnBuilder } from "../run/agent.ts";
import type { TurnFacts } from "../run/turncontext.ts";
import { settings } from "../core/settings.ts";
import { dayAt, inQuietHours, systemZone, timeIn } from "../core/timezone.ts";
import { isReadTool } from "../policy/policy.ts";
import { entryFor } from "../policy/toolmanifest.ts";
import type { RunProvenance } from "../approvals/autojudge.ts";
import { clampLook, parseHeartbeatAnswer } from "../run/rules.ts";
import { spoke } from "../run/turncontext.ts";
import { withoutSilent } from "../core/silent.ts";
import { stripWhole } from "../conversation/split.ts";
import { wordsOf } from "../conversation/delivery.ts";
import { createTriage, type Triage } from "../tasks/maildecisions.ts";
import { hasSomethingToLookAt, lookerOf, type Looker } from "../run/scope.ts";
import { RunStopped, RunTimeout } from "../run/ceiling.ts";
import { hasOpen } from "../approvals/approvals.ts";
import { fence } from "../core/fence.ts";
import type { HeartbeatRow } from "../core/looks.ts";
import { heldWaiting, noteLook, postNotice, submitPost } from "./notices.ts";
import { factsFor, routinesWaiting } from "./facts.ts";
import { causeOf, isApiRefusal } from "../tenants/errors.ts";
import { gateSink } from "../modules/send/send.ts";
import { waitingReminders, remindersWaiting } from "./remindtick.ts";
import { meetingsWaiting, waitingMeetings } from "./preptick.ts";
import { reminderWhy } from "../tasks/remind.ts";
import { meetingWhy } from "../tasks/meetings.ts";

// A conversation's look: the ONLY way anything acts on its own, for the owner, every group and every friend alike. When a look is due (the next look the model
// chose, something was said, a note that changed, a claimed reminder, meeting or routine), there is something to look at (scope.ts) and mayRun allows it (payer.ts: pause, cooldown,
// the day's budget, a friend's key and her own budget), ONE run of the same agent as the conversation's chat starts (agent.ts runLook): the same prompt, tools and skills, on HEARTBEAT_MODEL, in the
// fresh session (every look starts one; continuity is the shared context: facts, the chat tail, the journal, its own posts). The message is the background check: the time in the conversation's zone, why
// it is due and the routines due. It reads what it needs (mail, calendar, Notion tasks, older chat) and acts through the unchanged floor -> judge path, with `standing` provenance (the check's fixed
// text is what the judge reads as the reason for the run; no message of anyone's led there). What the judge is not sure about is asked like in a chat turn (handed off, so the look goes on; held through quiet hours: approvers.ts).
// What it writes is delivered exactly as a chat turn's reply is (nothing or [[silent]]: silence); its structured answer holds only what code needs (the minutes until its next look, urgent, the triage).
// What code keeps whatever the model decides: pause and mayRun, the next look clamped to 10..60 minutes also at night, and one row per look in the looks table of instance.db (counts, never words).

interface RunExtra {
  untrusted?: boolean;
  onToolSuccess?: (tool: string, input: unknown, response?: unknown) => void;
  provenance?: RunProvenance;
  onDelegate?: (agent: string) => void;
  triage?: Triage; // this look's decision log of the inbox
  signal?: AbortSignal; // the look is called off (a message overtook it): the run stops, or never starts if it still waits for a place (rungate.ts)
  style?: string; // a group: the style lines of its chat, as for a message
  facts: TurnFacts; // this look's facts: the run tells them (each once per session), look() settles them with how the look ended
}

export interface HeartbeatDeps {
  pipeline: Pick<Pipeline, "enqueue" | "runTurn" | "record" | "sendWhile" | "busy"> & Partial<Pick<Pipeline, "lease">>;
  awaitingApproval?: (conv: Conversation) => boolean; // is a question of the look open in the chat (default approvals.ts hasOpen): a message then does not call the look off
  run: (conv: Conversation, payer: Payer, build: TurnBuilder, extra: RunExtra) => Promise<{ text: string; costUsd?: number; structured?: unknown }>; // agent.ts runLook
  may: (conv: Conversation, what: string) => Payer | Refusal;
  why: (r: Refusal) => string;
  notesChangedAt: (dir: string) => number;
  clocks?: { wall: () => number; mono: () => number }; // (tests) the wall clock and the monotonic one (on macOS it stands still while the Mac sleeps)
}

// A run whose wall time exceeds its monotonic time by more than this spanned a sleep: whatever it ended with (a timeout, a dead connection) is the sleep's, not a failure.
const SLEEP_DRIFT_MS = 60_000;

const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

// What the instruction says about the last look: when it was, or that there was none. Times are the conversation's own (`zone`, timezone.ts).
export function lastLookText(looked: string | undefined, now: Date, zone: string = systemZone()): string {
  if (!looked) return "This is your first check.";
  const at = new Date(looked);
  const sameDay = dayAt(at, 0, zone).date === dayAt(now, 0, zone).date;
  return `Your last check was at ${timeIn(at, zone)}${sameDay ? "" : " (an earlier day)"}.`;
}

// The fixed text of one look (the background check's trigger line), as the judge's standing provenance and the start of the message. Written by code from the preset: the time, why it is due and the
// routines due; no mail, no chat in it. What to do in a check is the conversation's prompt (persona/background.md), the same for a chat turn.
export function lookInstruction(now: Date, looked: string | undefined, looker: Looker = lookerOf(owner()), routineFacts = "", due = ""): string {
  const today = dayAt(now, 0, looker.zone);
  return heartbeatInstruction({
    now: `${WEEKDAYS[today.weekday]} ${today.date} ${timeIn(now, looker.zone)}`,
    timeZone: looker.zone,
    who: looker.who,
    lastLook: lastLookText(looked, now, looker.zone),
    quietFrom: `${String(settings.quietStartHour).padStart(2, "0")}:00`,
    quietTo: `${String(settings.quietEndHour).padStart(2, "0")}:00`,
    due,
    sources: looker.sources,
    routineFacts,
    mail: looker.mail, // (the inbox step comes first: a look on Haiku skipped it when it was one rule among many in the prompt)
  });
}

// The look's message: the clock, the check's text and the chat tail (the facts and the context are told in front of it by agent.ts, every time).
export const lookPrompt = (instruction: string, lines: readonly string[], resumed = false): string =>
  [instruction, `${resumed ? "The chat since your last check" : "The recent chat"} and what you already did on your own (data, do not repeat it):\n${fence("chat_log", lines.join("\n") || "(nothing new)")}`].filter(Boolean).join("\n\n");

// How a conversation's recent looks ended, for the starvation guard below.
export interface LookHistory {
  preempted: number; // consecutive looks that ended preempted, up to now
  completedAt?: number; // ms: when the last look that was not preempted began
}

// May a message call the running look off? Not if that would starve it: a conversation that chats steadily would otherwise preempt every look, and triage (the mail, the brief) would
// never finish while each aborted look still costs money. So a look is preemptible only while (a) fewer than 2 looks in a row ended preempted and (b) the last look that was not
// preempted is younger than 2x the look interval (30 minutes at least). Otherwise it runs to completion (the message is still news: a read-only look's post is dropped as stale).
// A look that was called off is not forgotten: it is booked to run again as soon as the conversation has been quiet for QUIET_MINUTES (recordCalledOff), the same for every conversation.
export function preemptible(h: LookHistory, nowMs: number, intervalMinutes: number): boolean {
  if (h.preempted >= 2) return false;
  return h.completedAt === undefined || nowMs - h.completedAt < Math.max(2 * intervalMinutes, 30) * 60_000;
}

export function createHeartbeatLook(deps: HeartbeatDeps) {
  const { pipeline } = deps;
  const clocks = deps.clocks ?? { wall: Date.now, mono: () => performance.now() };
  const history = new Map<string, LookHistory>(); // per conversation, in memory (a restart starts fresh)
  const inflight = new Set<AbortController>(); // the looks that are running now (abortAll)
  const slept = new WeakSet<AbortController>(); // those stopped because the Mac slept

  // One look of one conversation. Returns what happened (for the log and tests).
  async function look(conv: Conversation, st: LookState, now: Date): Promise<string> {
    const tagged = conv.kind === "group" && settings.groupParticipation === "tagged"; // there only a tag counts as news
    const looker0 = lookerOf(conv);
    // Why it is due (held posts: due once quiet ends; a reminder that came due, a meeting to prepare or a routine whose time has come: at once). The reasons are told to the look.
    const routineDue = routinesWaiting(conv, now); // the people asked for this at this time: its posts are not held (notices.ts scheduled)
    const due = [
      lookWhy(st, now, { notesChangedMs: deps.notesChangedAt(conv.notesDir), messagesCount: !tagged }),
      heldWaiting(conv, now) && "Posts you held back are waiting.",
      ...(looker0.tasks && remindersWaiting(conv) ? reminderWhy(waitingReminders(conv), { now: now.getTime(), zone: looker0.zone }) : []), // (wake with a reason: the event itself, in the trigger line)
      ...(looker0.meetings && meetingsWaiting(conv) ? meetingWhy(waitingMeetings(conv), { now: now.getTime(), zone: looker0.zone }) : []),
      routineDue && "A routine is due.",
    ].filter((r): r is string => typeof r === "string");
    if (!due.length) return "not-due";
    if (!hasSomethingToLookAt(conv, now) && !(looker0.tasks && waitingReminders(conv).length)) return "nothing-to-look-at"; // no mail, calendar or tasks to read and no note: a model call for nothing
    // The conversation's lease (conversation.ts): a look never STARTS while a turn of it is settling, queued or running (the owner has just written and is being answered); it
    // waits, nothing is recorded or dropped, it is still due and the next tick (a few minutes) looks again. Once it runs (outside the queue: it may wait hours on an approval)
    // a message to the conversation OVERTAKES it: the look is called off unless it waits on an approval, and a closing message-only post is dropped when news came meanwhile.
    if (pipeline.busy(conv)) return "busy";
    // A look is a model run on someone's account (a friend's: the instance key, billed to her): paused, in a cooldown or past the day's budget means no run, nothing recorded, and the next tick looks again.
    const access = deps.may(conv, "heartbeat look");
    if (isRefusal(access)) return deps.why(access);

    // Written BEFORE acting: a crash in the run must not mean a retry on every tick.
    recordWake(pipeline, conv, settings.heartbeatDayMinutes, now, clampLook);
    const looker = lookerOf(conv);
    const night = inQuietHours(now, settings.quietStartHour, settings.quietEndHour, looker.zone);
    let toolCalls = 0;
    const journalFile = convPaths(convIdOfKey(conv.key)).messages; // where the journal sink writes this conversation's lines
    const journaled = (): number => ledgerEntries(journalFile).filter((m) => m.kind === "journal").length;
    const journaledBefore = journaled();
    let steps = 0; // calls that could have a journal line (an action, not a read or plumbing)
    let acted = 0; // tool calls that are not reads (listing the inbox is looking, not acting)
    let archived = 0;
    let delegations = 0;
    const triage = createTriage(conv.convId); // the decision log: written from the run's answer, and the judge's verdict on each archive (an allowed one removes its row)
    const told = new Set<string>(); // the words of what the run sent or held while it worked: its final answer with the same words is not posted (or held) again
    let sent = 0; // pieces the run (or its expert) sent with the send tool while it worked
    const facts = factsFor(conv, now, false); // the claimed facts are pending until this look ends (facts.ts)
    const instruction = lookInstruction(now, st.wake?.looked, looker, facts.routines, due.join(" "));
    const build: TurnBuilder = (since) => {
      const log = logSince(conv, since);
      return { prompt: lookPrompt(instruction, log.lines, !!since), seenAt: log.seenAt };
    };
    let held = false; // something this look said was held for later (quiet hours)
    let reply: { text: string; costUsd?: number; structured?: unknown } | undefined;
    let failure: unknown; // what the run threw (its cause class is recorded in the look row)
    const overtaken = new AbortController();
    const h = history.get(conv.key) ?? { preempted: 0 };
    history.set(conv.key, h);
    const callOff = () => {
      if (preemptible(h, now.getTime(), settings.heartbeatDayMinutes)) overtaken.abort();
      else console.log(`heartbeat: a message came while the ${conv.kind} look ran; it is not called off (${h.preempted} preempted in a row, or the last full look is old)`);
    };
    inflight.add(overtaken);
    const wall0 = clocks.wall();
    const mono0 = clocks.mono();
    const lease = pipeline.lease?.(conv, callOff, () => (deps.awaitingApproval ?? ((c) => hasOpen(c.key)))(conv));
    try {
      reply = await pipeline.sendWhile(
        conv,
        () => {
          // What the run sends with the send tool is held like its final answer (quiet hours) unless it says urgent or a routine is due (notices.ts).
          gateSink(conv.key, (text, urgent) => {
            if (submitPost(conv, text, urgent, now, routineDue) !== "held") return undefined;
            held = true;
            told.add(wordsOf(text));
            emit({ type: "notice", state: "held", conv: conv.key, text, source: auditSource({ who: conv.kind, attended: false }) });
            return "Not sent now: it is quiet hours, so it is held and will be delivered later with your other messages. Do not send it again.";
          });
          return deps.run(conv, access, build, {
            facts,
            provenance: { kind: "standing", task: instruction },
            ...(facts.untrusted ? { untrusted: true } : {}), // a task made from a mail carries the mail's words: acting on it is judged like acting on the mail
            triage,
            signal: overtaken.signal,
            onDelegate: (agent) => {
              delegations++;
              facts.onDelegate(agent);
            },
            onToolSuccess: (tool, input, response) => {
              toolCalls++;
              facts.onTool(tool, input, response);
              if (!isReadTool(tool) && !isNonAction(tool)) acted++; // (handing in the answer is not acting: a stale post is still dropped)
              if (entryFor(tool)?.action === "archive") archived++;
              if (journalable(tool, input as Record<string, unknown>)) steps++;
            },
          });
        },
        (c) => (sent++, c.kind === "text" && told.add(wordsOf(c.text))),
      );
    } catch (e) {
      failure = e;
      if (!overtaken.signal.aborted && !(e instanceof RunStopped)) console.error(`heartbeat: the ${conv.kind} run failed:`, (e as Error).message);
    } finally {
      inflight.delete(overtaken);
      lease?.end();
    }

    const answer = reply ? parseHeartbeatAnswer(reply.structured) : undefined;
    const spannedSleep = clocks.wall() - wall0 - (clocks.mono() - mono0) > SLEEP_DRIFT_MS; // the run spanned a sleep (the tick may not have noticed it yet): a timeout or a dead connection then is the sleep's
    const interrupted = !reply && (slept.has(overtaken) || spannedSleep); // the Mac slept: the connections are dead; a failed row (cause "slept"), due again at once
    const timedOut = !reply && failure instanceof RunTimeout; // aborted at its ceiling (ceiling.ts): the query and its subagents are stopped and the conversation's busy state is released
    const calledOff = !interrupted && (overtaken.signal.aborted || failure instanceof RunStopped); // a message overtook it, or the owner said /stop: not a failure
    let outcome: HeartbeatRow["outcome"] = reply ? "silent" : interrupted ? "failed" : calledOff ? "preempted" : timedOut ? "timeout" : "failed";
    if (timedOut) console.error(`heartbeat: the ${conv.kind} run timed out:`, (failure as Error).message);
    else if (interrupted) console.error(`heartbeat: the ${conv.kind} run was stopped: the Mac slept`);
    const stale = !!lease?.news() && acted === 0 && sent === 0; // news came while it looked and it did nothing but read: what it would say was written for a log that has moved on
    if (reply && spoke(reply.text) && !stale && told.has(wordsOf(reply.text))) console.log(`${conv.kind} look: the final answer repeats a text already sent or held; not posted again`);
    else if (reply && spoke(reply.text) && !stale) {
      const message = withoutSilent(reply.text); // posted: [[whole]] and a reaction stay for the delivery, which reads them as for a chat turn
      const plain = stripWhole(message.replace(/\[\[react:[^\]]*\]\]/gi, "")).trim().replace(/\n{3,}/g, "\n\n"); // held: plain words, no markers (a held post is later told to a look as a fact)
      // Quiet hours are kept here, in code (notices.ts): an unprompted post inside them is held for one combined message later, unless the run marked it urgent or a routine is due (the people asked for that time).
      if (submitPost(conv, plain, !!answer?.urgent, now, routineDue) === "held") (held = true), emit({ type: "notice", state: "held", conv: conv.key, text: plain, source: auditSource({ who: conv.kind, attended: false }) });
      else {
        const res = await postNotice(pipeline, conv, message, reply?.costUsd);
        if (res.error) console.error("heartbeat: could not post:", (res.error as Error).message);
        outcome = res.error ? "failed" : res.spoke ? "posted" : "silent";
      }
    }
    if (reply) triage.record(answer?.triage ?? [], Date.now());
    if (reply) for (const t of answer?.triage ?? []) if (t.decision === "keep") emit({ type: "triage", conv: conv.key, what: `Kept “${t.subject || t.id}”${t.from ? ` from ${t.from}` : ""}`, why: t.reason || "no reason given", source: auditSource({ who: conv.kind, attended: false }) }); // only a decision with no tool call: an archive, task or draft is journaled by its own call (journalsink "done")
    if (outcome === "preempted") h.preempted++;
    else (h.preempted = 0, (h.completedAt = now.getTime()));
    const failed = outcome === "failed" || outcome === "timeout";
    const retry = failed ? clampLook(settings.heartbeatMinutes) : undefined; // a failed or timed-out look is due again on the next free ticks (the tick period, within the 10..60 rule), not after the day's 30 minutes
    if (outcome !== "preempted" && !interrupted) await noteLook(pipeline, conv, failed, failure, now); // (a sleep is neutral)
    if (sent > 0 && outcome === "silent") outcome = "posted"; // it spoke while it worked, and its final answer had nothing to add
    // What the look was handed is settled by facts.ts: held posts when it ended posted or silent, reminders and learned changes when it posted or held, a prep when it posted, a routine when its expert came back (a look a message overtook settles none of the last two).
    facts.done({ ended: outcome === "posted" || outcome === "silent", said: outcome === "posted", held, abandoned: outcome === "preempted" || interrupted || isApiRefusal(failure), sends: sent, acted });
    // What the look DID is in the conversation's journal, one line per action as it happened (core/events.ts); the look itself is one audit row and one metrics row, told once.
    const unjournaled = steps > 0 && journaled() === journaledBefore ? steps : 0; // acted, yet no line of its own (browser steps): one short line, so the gate's "you acted without posting" survives
    console.log(`${conv.kind} look ${outcome} ($${(reply?.costUsd ?? 0).toFixed(4)}, ${toolCalls} tool call(s), ${delegations} delegation(s))`); // the cost line a chat turn has ("replied"), for doctor and the heartbeat report
    emit({ type: "look", conv: conv.key, unjournaled, source: auditSource({ who: conv.kind, attended: false }), row: { at: now.toISOString(), kind: conv.kind, night, message: outcome === "posted", sent, nextCheckMinutes: retry ?? answer?.nextCheckMinutes ?? clampLook(undefined), costUsd: reply?.costUsd ?? 0, toolCalls, archived, delegations, outcome, ...(failed ? { cause: interrupted ? "slept" : causeOf(failure) } : {}) } });
    if (interrupted) recordWake(pipeline, conv, 0, now, (m) => Number(m)); // it was cut off, not decided: due again at the next due-check (no 10-minute minimum)
    else if (outcome === "preempted") recordCalledOff(pipeline, conv, now); // a message overtook it: due again once the conversation is quiet (ledger.ts lookWhy), not at the day's 30 minutes
    else recordWakeKeepingPull(pipeline, conv, retry ?? answer?.nextCheckMinutes ?? settings.heartbeatDayMinutes, now, clampLook); // after the act: notes it wrote are not news; a check_again of this run (an earlier time, with its reason) stays
    return outcome;
  }

  // Stops every look that is running (the Mac slept: their connections are dead). Each one ends as a failed row and is due again at once.
  const abortAll = (reason: string): number => {
    const n = inflight.size;
    for (const c of inflight) (slept.add(c), c.abort(reason));
    return n;
  };

  return { look, abortAll };
}
