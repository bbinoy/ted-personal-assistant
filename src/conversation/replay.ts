import { readAudit, type AuditEntry, type Source } from "../core/audit.ts";
import { isReadTool } from "../policy/policy.ts";
import { foldEdits, kindIs, messagesSince, withoutDeleted, type Sent } from "../core/messages.ts";
import { auditSource } from "../core/runkind.ts";
import { LIMITS } from "../core/sanitize.ts";
import { cooldownKeyOfConv } from "../tenants/payer.ts";
import { listTenants } from "../tenants/tenants.ts";
import { group, owner, tenant, type Conversation } from "./conversationmodel.ts";
import { listGroups } from "./groupstore.ts";
import type { Pipeline } from "./conversation.ts";

// A message waiting in the burst or the queue lives only in memory (conversation.ts), so a crash or restart between "the owner wrote" and "the reply went out" loses it. The
// line is in the log before any of that happens (the intake records first), so at start-up the log tells what was never answered: lines of the owner, a friend or a group member younger than
// REPLAY_MS with no reply of the assistant after them. They go through the SAME intake again (intake.ts replay), from the burst on, with a note that they arrived before a restart.
// A private chat answers them as one turn. A group answers only the lines the log says were addressed to the assistant, or when the gate, asked again on the tail, says act; untagged chatter
// stays as unanswered as it would have been. Never an approval answer, an edit or a deleted message (below), and, when the run had acted before it died, the turn is told so and finishes the rest (its journal and the judge keep anything from being done twice).
// A chat turn that ends on its ceiling or because the Mac slept (a RunSlept, run/ceiling.ts) is replayed the same way once (replayAfterFailure), with nothing said before it.

// What answers a line (a reply of a turn, or the notice a failed turn sends), what is a question the assistant had open (the line right after one is most likely its answer, "yes", which is
// not a request to run again) and what the assistant said at all: the kinds' properties `answers`, `asks` and `said` (core/messages.ts). Unprompted notices and briefs say nothing about a message of hers.
const MAX_REPLAY_LINES = 10;
const REPLAY_MS = 30 * 60_000; // at start, an owner or friend message younger than this that was never answered (the restart lost it) is answered now
const LIMIT_REPLAY_MS = 12 * 3600_000; // when a usage limit lifts: the limit can last hours (cooldown.ts MAX_RESET_AHEAD_MS), so a line it refused is answered up to this late

// Why a line comes late: the restart lost it, the plan's usage limit refused it (the refusal is logged as kind "limit": said, but it answers nothing), or the turn that had it ended before it finished
// (it timed out, or the Mac slept: nothing was said about it, so the log shows it unanswered).
export type LateWhy = "restart" | "limit" | "failed";
export const lateWhy = (why: LateWhy): string => (why === "limit" ? "while the assistant had hit its usage limit" : why === "failed" ? "while your previous attempt stopped before it finished" : "shortly before the assistant restarted");
export const mayHave = (why: LateWhy): string => (why === "limit" ? "the limit may have cut it short" : why === "failed" ? "the earlier attempt may have done part of it" : "the restart may have come after part of it");

// Pure: the lines of someone's own (owner, member) that were never answered and are younger than `maxAgeMs`, oldest first. Edits are folded into their original and
// deleted messages are gone (an edit is not a second message; a deleted one must not be acted on). Reactions, the ledger and approval answers are never replayed.
// `refused` (a lifted usage limit): only when a limit refusal came after the last answer; then every unanswered line since that answer was refused just the same (a line written during the cooldown too).
// A group's unaddressed chatter is never one of them: of a group only the lines addressed to the assistant; `direct`: a private chat, whose lines are all meant for it.
export function unansweredSince(log: readonly Sent[], now: number, maxAgeMs: number = REPLAY_MS, refused?: { direct: boolean }): Sent[] {
  if (maxAgeMs <= 0) return [];
  const lines = foldEdits(withoutDeleted(log));
  let from = 0;
  lines.forEach((m, i) => { if (kindIs(m.kind, "answers")) from = i + 1; });
  if (refused && !lines.some((m, i) => i >= from && m.kind === "limit")) return [];
  const out: Sent[] = [];
  let before: Sent | undefined; // the last thing the assistant said before this line
  let answerSeen = false; // the one line right after an open question has been set aside
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i]!;
    if (kindIs(m.kind, "said")) (before = m), (answerSeen = false);
    if (i < from || !kindIs(m.kind, "inbound") || (refused && !refused.direct && !m.addressed)) continue;
    const age = now - Date.parse(m.at);
    if (!(age >= 0 && age <= maxAgeMs)) continue; // too old (or a clock that makes no sense)
    if (before && kindIs(before.kind, "asks") && !answerSeen) { answerSeen = true; continue; } // the first line after an open question
    out.push(m);
  }
  return out.slice(-MAX_REPLAY_LINES);
}

// The prompt of a private chat's replayed turn: the words as they were logged, and why they are late.
// If the run had acted before it died, the fact goes in with it (a group's turn gets the same sentence, group.ts).
export const actedNote = (since: string): string => `Earlier you had already started on this and done part of it (your journal since ${since} shows what): do not redo those steps, finish the rest, then tell them in one line what you did.`;
export function replayPrompt(lines: readonly { at: string; text: string }[], acted = false, why: LateWhy = "restart"): string {
  const said = lines.map((m) => `[${m.at}] ${m.text.slice(0, LIMITS.body)}`).join("\n\n");
  return `${lines.length === 1 ? "This message arrived" : `These ${lines.length} messages arrived, oldest first,`} ${lateWhy(why)} and ${lines.length === 1 ? "was" : "were"} never answered. Answer ${lines.length === 1 ? "it" : "them"} now, together if there are several. Say briefly that you are answering late. Before you act, check whether it was already done (the calendar, the mail, your notes): ${mayHave(why)}. If what follows shows the request is stale or already done, say that instead of repeating it.${acted ? ` ${actedNote(lines[0]!.at)}` : ""}\n\n${said}`;
}

// A tool call that changed something (the permission check logs "allow" for what needs no approval, and the owner's yes as "ask-approved"; a read does not count).
const BUILTIN_READS = new Set(["Read", "Glob", "Grep", "WebSearch", "WebFetch", "TodoWrite"]); // (the SDK's own tools that change nothing)
const DID = new Set(["allow", "auto-approved", "ask-approved", "ask-approved-modified", "granted-run", "covered-by-approval"]);

// Pure: did a run of this source act (not just read) since `sinceMs`? The audit rows carry the source (chat: the owner's; group: a group's; tenant: a friend's), not the conversation, so for a
// friend this is "anyone's friend run". If so, the replayed turn is told it had acted (it finishes the rest, it does not redo).
export function actedSince(rows: readonly AuditEntry[], source: Source, sinceMs: number): boolean {
  return rows.some((e) => e.source === source && DID.has(e.decision) && Date.parse(e.ts) >= sinceMs && !isReadTool(e.tool) && !BUILTIN_READS.has(e.tool));
}
const auditRows = (source: Source, sinceMs: number): AuditEntry[] => readAudit((e) => e.source === source && Date.parse(e.ts) >= sinceMs);

// Every conversation worth looking at: the owner's, each friend's (her own gates still apply in her run) and every group we know.
function replayConversations(): Conversation[] {
  return [owner(), ...listTenants().map((t) => tenant(t.id)), ...listGroups().map((g) => group(g.id))];
}

export interface ReplayDeps {
  pipeline: Pick<Pipeline, "replay" | "enqueue">;
  conversations?: () => Conversation[];
  now?: () => number;
  read?: (conv: Conversation) => readonly Sent[]; // (tests) default: the conversation's log
  audit?: (source: Source, sinceMs: number) => readonly AuditEntry[]; // (tests) default: logs/audit.jsonl
}

// One conversation's unanswered lines (a restart: the young ones; a lifted limit or a failed turn: the ones left, up to LIMIT_REPLAY_MS) put back through the intake. Returns whether there were any.
function replayOne(conv: Conversation, deps: ReplayDeps, why: LateWhy): boolean {
  const now = (deps.now ?? Date.now)();
  const log = deps.read ? deps.read(conv) : messagesSince(undefined, conv.logFile);
  const lines = why === "limit" ? unansweredSince(log, now, LIMIT_REPLAY_MS, { direct: conv.direct }) : unansweredSince(log, now);
  if (!lines.length) return false;
  replayLines(conv, lines, deps, why);
  return true;
}

// `lines` of one conversation put back through the intake, told whether the run had acted since the first of them.
function replayLines(conv: Conversation, lines: readonly Sent[], deps: ReplayDeps, why: LateWhy): void {
  console.log(`replay: ${lines.length} message(s) in ${conv.kind}${conv.tenantId ? ` ${conv.tenantId}` : ""} from ${why === "limit" ? "the usage limit" : why === "failed" ? "a turn that stopped early" : "before the restart"}`);
  // The run may have acted (a calendar event, archived mail, a note) before it died: the replayed turn is told so, as a fact, and finishes the rest without redoing it.
  const since = Date.parse(lines[0]!.at);
  const source = auditSource({ who: conv.kind, attended: true });
  const acted = actedSince((deps.audit ?? auditRows)(source, since), source, since);
  if (acted) console.log(`replay: ${conv.kind} had acted since its oldest unanswered message; the replayed turn is told`);
  void deps.pipeline.replay(conv, lines, acted, why).catch((e) => console.error("replay: failed:", (e as Error).message));
}

// Puts what each conversation lost back through the intake (pipeline.replay: the burst, the answer decision, the turn). Returns how many conversations had something to replay. Never throws
// and never waits for the turns.
export function replayUnanswered(deps: ReplayDeps): number {
  let n = 0;
  for (const conv of (deps.conversations ?? replayConversations)()) {
    try {
      if (replayOne(conv, deps, "restart")) n++;
    } catch (e) {
      console.error("replay: could not read a log:", (e as Error).message);
    }
  }
  return n;
}

// The usage limit of one payer's cooldown key has lifted (cooldown.ts onLimitLifted): what the limit refused in that payer's conversations (the owner's and her groups on the login's key,
// friends and their sponsored groups on the instance key's) is answered now. The log is read in the conversation's own queue, after any turn running there (the call that ended the limit may
// be that turn's own, and it is about to answer its lines), so nothing is answered twice: when a new message's own successful turn is what lifts the limit, its reply answers the older lines too (they
// are in its chat context). A friend's "paused" reply while her key cools down is a plain chat reply (tenantrun.ts), so it answers her earlier lines: only her first refusal is kept as unanswered.
// Never throws and never waits for the turns.
export function replayAfterLimit(deps: ReplayDeps, key: string): void {
  for (const conv of (deps.conversations ?? replayConversations)()) {
    if (cooldownKeyOfConv(conv) !== key) continue;
    deps.pipeline.enqueue(conv, async () => void replayOne(conv, deps, "limit")).catch((e) => console.error("replay: after the limit failed:", (e as Error).message));
  }
}

// A chat turn ended on its ceiling or because the Mac slept: its own lines (by timestamp; the log has them as written, edits folded in) go through the intake once more, after the turn, in a
// private chat as one turn and in a group only those addressed to the assistant. Its own lines, not "what is unanswered": the turn may have sent a progress line, which the log counts as an answer.
// The replayed turn is marked late (Turn.late): if it fails too, it ends with the short failure note. Returns false when there is nothing to replay (the caller says the failure note).
export function replayAfterFailure(deps: ReplayDeps, conv: Conversation, stamps: readonly number[]): boolean {
  const log = deps.read ? deps.read(conv) : messagesSince(undefined, conv.logFile);
  const lines = foldEdits(withoutDeleted(log)).filter((m) => kindIs(m.kind, "inbound") && stamps.includes(m.ts) && (conv.direct || m.addressed)).slice(-MAX_REPLAY_LINES);
  if (!lines.length) return false;
  replayLines(conv, lines, deps, "failed");
  return true;
}
