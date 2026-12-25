import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import type { Source } from "../core/audit.ts";
import { auditSource, type RunKind } from "../core/runkind.ts";
import { emit, type Why } from "../core/events.ts";
import { readChat, wroteSince } from "./recentchat.ts";
import { isJudgeable, judgeAction, mayAutoApprove, mayFix, notifyNote, provenanceFor, recipientsOutside, type CarriedApproval, type Provenance, type RunProvenance, type Verdict } from "./autojudge.ts";
import type { Taint } from "../run/chatsession.ts";
import { settleAsk, type Decision } from "./approvals.ts";
import { objectLines, UNNAMED } from "./describe.ts";
import { clearDeclined, declinedAgo, declinedLine, declinedMinutes, noteDeclined } from "./declined.ts";
import { describeCall } from "./format.ts";
import type { MailView } from "../policy/mailview.ts";
import { mailSlot, registered } from "../modules/index.ts";
import { archivedBy, restoredBy } from "../modules/archivecap.ts";
import { tasksNote } from "../modules/tasks/taskfacts.ts";
import { classify, denial, isReadTool } from "../policy/policy.ts";
import { indexText } from "../memory/notes.ts";
import { knownPeople } from "../modules/people/people.ts";
import { peopleIn } from "../policy/guests.ts";
import { entryFor, mailToolsOf, mailView, readsUntrusted } from "../policy/toolmanifest.ts";
import { kindOfKey, UNSCOPED_KEY } from "../core/ownerkey.ts";
import { callKey } from "../core/callkey.ts";
import { OWNER, settings } from "../core/settings.ts";
import { journalable, whyOf } from "./journalrender.ts";
import { askedRow, renderHash, takeGrant, type Pending } from "./pendingstore.ts";
import { OPEN_TOOL } from "../modules/files/module.ts";
import { heldPath } from "../modules/send/shots.ts";

// Permissions as code: policy.ts decides allow / ask / deny; "ask" goes to the owner's phone (the Approve callback).

// `o.typedYes`: a card payment, which only a typed yes from the card holder's own chat approves (approvals.ts), in a background run too; a group refuses it.
export type Approve = (
  description: string,
  call: { tool: string; input: Record<string, unknown> },
  signal: AbortSignal,
  o?: { typedYes?: boolean; provenance?: Provenance; untrusted?: boolean; handoff?: { renderHash: string; provenance?: RunProvenance } }, // (the context the judge read, shared with the question: judgecontext.ts) `handoff`: the question does not hold the turn (handoff.ts); the hash is what the person is shown
) => Promise<Decision>;

// A conversation nobody can be asked in (not set up, a person who is gone).
export const DENY_ALL: Approve = async () => ({ approved: false });

// One approver per conversation, keyed by Conversation.key (the owner's chat, a group id, "tenant:<id>"): a question goes to the
// chat that triggered the action and only an answer there applies (approvals.ts scopes it); in a group any member may answer.
// `background`: an unattended run of that conversation's own (a look, its expert, a routine, meeting prep): it asks in the same chat as a turn would, but its question
// waits through quiet hours (approvers.ts). Set by main.ts (approvers.ts); until then (and in tests) nobody is asked. Which tools a run has at all is policy.ts.
export interface ApproverOptions {
  background?: boolean;
}
let approvers: (key: string, o?: ApproverOptions) => Approve = () => DENY_ALL;
export const setApprovers = (fn: typeof approvers) => void (approvers = fn);
export const approveIn = (key: string, o?: ApproverOptions): Approve => approvers(key, o);

// Pulls id-like fields (id, conversationId, messageId...) out of tool input for the audit log.
export function idsOf(input: Record<string, unknown>): Record<string, unknown> | undefined {
  const ids = Object.fromEntries(
    Object.entries(input).filter(([k, v]) => /(^id$|Id$)/.test(k) && (typeof v === "string" || typeof v === "number")),
  );
  return Object.keys(ids).length ? { ids } : undefined;
}

// The inputs of the calls that only look things up in public data (the weather tools, a web search, a page fetch), for the audit log:
// "which coordinates did it use?", "what did it search?". Anything else logs no content (mail, calendar, notes, the browser).
const PUBLIC_LOOKUPS = /^(mcp__weather__|WebSearch$|WebFetch$|mcp__files__open_file$)/; // (open_file: its url, when it fetches an address)
export function publicArgs(tool: string, input: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!PUBLIC_LOOKUPS.test(tool)) return undefined;
  const args = Object.fromEntries(Object.entries(input).filter(([, v]) => ["string", "number", "boolean"].includes(typeof v)).map(([k, v]) => [k, typeof v === "string" ? v.slice(0, 300) : v]));
  return Object.keys(args).length ? { args } : undefined;
}

const MAIL_OUT = new Set(["mbSend", "gmSend", "gmReply", "gmForward", "ggSend"]); // the mail views of the calls that put mail in front of other people (not the bare action "send": mcp__send__send is the conversation's own), judged against the owner's words
// An action the owner approved is done: the same call again (same tool, same arguments) in the same conversation within half an hour is refused
// without a question, because repeating it would send, create or change it twice (a model once retried a send after a
// slow status check). A DECLINED call can still be asked again. Per conversation: another conversation's identical call is its own business, and its model is not
// told something was "already approved" that it never saw.
const DONE_WINDOW_MS = 30 * 60_000;
const done = new Map<string, number>();
// A call whose approval could not be confirmed (no question could be written, a reply could not be read) may be asked again by the
// agent, but only this many times in total, so the loop cannot spin.
const MAX_FAILED_ASKS = 2;
const failures = new Map<string, { n: number; at: number }>();
// The judge's `fix` verdicts (a call held back for wrong arguments) per tool and run: at most this many, then the owner is asked (autojudge.ts).
const MAX_FIXES = 2;
const STALE_TRIES = 2; // judge again on the fresh chat this many times when the person wrote meanwhile, then ask
export { callKey }; // (core/callkey.ts: the journal pairs a decision with its success by the same key)
// The state above is kept per conversation: the call's key behind the conversation it runs for.
const scoped = (conversation: string, key: string) => `${conversation}\u0000${key}`;
// Entries older than the window can never match again, so they are dropped as new ones come in (neither map can grow without end).
const remember = (key: string) => {
  const now = Date.now();
  for (const [k, at] of done) if (now - at >= DONE_WINDOW_MS) done.delete(k);
  done.set(key, now);
};
const failed = (key: string) => {
  const now = Date.now();
  for (const [k, f] of failures) if (now - f.at >= DONE_WINDOW_MS) failures.delete(k);
  failures.set(key, { n: (failures.get(key)?.n ?? 0) + 1, at: now });
};
// A mail draft's `attachments: ["file1"]` names a file THIS conversation holds (open_file, a browse run's PDF, a workbench output, what the person sent), never a path (paths stay never-allowed).
// Only after every check, the id becomes the stored file's own path, which the mail client reads; an id the conversation does not hold is left as it is (the client refuses it).
const withHeldFiles = (conversation: string, input: Record<string, unknown>): Record<string, unknown> =>
  Array.isArray(input.attachments) && input.attachments.some((a) => typeof a === "string" && /^file[1-9]\d*$/.test(a))
    ? { ...input, attachments: input.attachments.map((a) => (typeof a === "string" && /^file[1-9]\d*$/.test(a) ? (heldPath(conversation, a) ?? a) : a)) }
    : input;
// A call the person approved WITH an edit: what changed, kept until the call's result is handed to the run (editedNote), so the run says it in its own words. Code never writes that chat text.
const edited = new Map<string, string>();
export const editedNote = (conversation: string, tool: string, input: Record<string, unknown>): string | undefined => {
  const k = scoped(conversation, callKey(tool, input));
  const what = edited.get(k);
  edited.delete(k);
  return what && `${OWNER} approved this call with a change, so it ran with these values: ${what}. They were not told this yet; say it in your reply, in a few words.`;
};
// Only for actions that change something: opening a page again is harmless, and refusing it would just get in the way.
export const doneCount = () => done.size; // tests
export const failureCount = () => failures.size; // tests
const once = (tool: string) => tool !== "WebFetch" && tool !== OPEN_TOOL && !isReadTool(tool);

// A run that needs rules a flag cannot say per call (the browse run: which element a click is, which address is fine) passes a guard.
// It sees every call first: deny it, allow it, turn it into a question with code-built text (`ask`), or leave it to the manifest
// (`defer`; `description` is then what the owner and the judge read).
export interface GuardDecision {
  kind: "deny" | "allow" | "ask" | "defer";
  reason?: string;
  description?: string;
  once?: boolean; // an approved call is not repeated
  judge?: boolean; // ask: goes to the approval judge first (a browse commit step); only its "auto" skips the owner. Without it the owner is always asked
  redacted?: Record<string, unknown>; // ask: the call as the question writer, the approval card and the audit see it (a typed secret cut to its length); the real input still runs
  facts?: Record<string, unknown>; // ask: what the judge's audit row records about the step (host, role, name)
  input?: Record<string, unknown>; // the call as it must run, when the guard narrowed it (the browse screenshot); the allowed call runs with this input
  payment?: boolean; // ask: a card payment. Never judged, never auto-approved; only the owner's typed yes approves it (approvals.ts), and it is not remembered as done (the guard keeps its own once-only)
  carried?: CarriedApproval; // ask + judge: the owner's earlier approved question of this run, offered by code (same run, conversation and host, not expired, no payment); the judge reads it as fenced data
  approved?: (question: string) => void; // ask: told the owner's question after they approve it (the guard keeps it for the rest of the run)
  allowed?: (by: "judge" | "owner") => void; // defer: told when this very call was let through by the judge's auto or by the owner's yes (the guard learns which site the run has been cleared for)
  skipped?: { reason: string; host: string }; // allow: the judge was skipped on purpose and code says why (a navigate to a site the run was already cleared for); recorded as judge-skipped
  resolve?: () => Promise<Record<string, unknown> | string>; // the call as it must run, built only now that it is allowed (the card is opened here, after the owner said yes); a string: the call is refused with that reason
}
export interface CallGuard {
  decide: (tool: string, input: Record<string, unknown>) => Promise<GuardDecision>;
}

// What the approval judge is told about the run, set by code from how the run was started (never by the model): `provenance`: whose words or which fixed or derived
// text started it (autojudge.ts RunProvenance; read at every call, since a warm process is built before the message that uses it arrives); `browseTask`: the task the
// assistant wrote for its browser worker, shown next to the provenance the sub-run inherited; `untrusted`: the run reads raw mail or web pages from its first call (the
// mail handler, the browse worker); `taint`: the session it continues has read some (chatsession.ts), which keeps the flag on in the turns after it. Either way the
// flag also turns on once the run has read mail or a page. `conversation`: the conversation the run acts for (Conversation.key; the owner's by default): the anti-repeat
// state below is kept per conversation.
export interface JudgeSetup {
  provenance?: () => RunProvenance | undefined;
  browseTask?: string;
  untrusted?: boolean;
  taint?: Taint;
  conversation?: string;
  run?: string; // this run's id: the journal pairs a call's why with its success within the run only (agentrun.ts)
  triage?: { judged: (ids: readonly string[], outcome: string, reason?: string) => void }; // the look's decision log: what the code floor and the judge said about an archive of these mail ids, shown next to the look's own reason
  notesSeen?: () => readonly string[]; // the notes this run has read so far, in order, for the journal's "per your notes: ..."
  // A run with experts (heartbeat/delegation.ts): the briefs the run wrote for them so far (read at every call: the judge reads them next to the provenance when the call is a
  // subagent's), and the type of a subagent by its id (for the audit log).
  expertBriefs?: () => readonly string[];
  agentTypeOf?: (agentID: string | undefined) => string | undefined;
  restoreFree?: boolean; // the owner's own chat: putting mail back in the inbox (archivecap.ts restoredBy) undoes an archive and runs without the judge
}

// EVERY RUN MAY ASK (the owner, 18 Nov: no difference between a background run and a chat turn for approvals). What the judge is unsure about is put to the conversation that triggered the
// action through the one ask path below, and a background run does not wait: the question is handed off (handoff.ts), the run carries on, and a yes runs the call later as a grant. A background
// question waits through quiet hours and /quiet (approvers.ts hold), and lapses like any other if nobody answers.
// Said to the model when the check itself failed (an error anywhere on the way): the call is not run.
const FAILED_CLOSED = "That call could not be checked, so it was not run. Do not retry it; tell the owner in your own words what you could not do.";

// The ONE place the code-rendered details of a call are built, for the ask path below (shown to the owner, judged). A mail send is shown as the mail client holds it right now, not as the model says it is sending (a send of a draft), the same view for
// every provider; if that cannot be read the owner would be approving blind, so there is no view and no details (`unreadable`). A call on an object by its id names the object (describe.ts);
// a guard-built step and a payment have their own text (`own`) and no object line.
async function renderCall(conversation: string | undefined, tool: string, input: Record<string, unknown>, own?: { description?: string; payment?: boolean }): Promise<{ description: string; view?: MailView } | { unreadable: true }> {
  let description = own?.description ?? describeCall(tool, input);
  let view: MailView | undefined;
  if (MAIL_OUT.has(entryFor(tool)?.view ?? "")) {
    const draft = await (mailToolsOf(tool) ?? mailSlot())?.readBack(entryFor(tool)?.view, input, conversation);
    view = mailView(tool, input, draft && { ...draft, bcc: draft.bcc ?? [], hasAttachments: draft.hasAttachments ?? false });
    if (!view || (view.action !== "forward" && view.to.length === 0)) return { unreadable: true };
    description = describeCall(tool, input, view);
  }
  // The code facts (what the call notifies, bin or permanent, tasks) are part of the one text every reader gets: the judge, the question writer and its check, the hash and a grant.
  if (!own?.payment && !own?.description) description += (await objectLines(conversation ?? UNSCOPED_KEY, tool, input)) + notifyNote(tool, input) + tasksNote(tool, conversation ?? UNSCOPED_KEY);
  return { description, view };
}

// The hash of what the person is shown for a call, as it renders now (a grant holds only while it is unchanged): the edited call of an approved edit, hashed the way the run will call it.
export async function renderHashOf(conversation: string, tool: string, input: Record<string, unknown>): Promise<string | undefined> {
  const r = await renderCall(conversation, tool, input);
  return "unreadable" in r ? undefined : renderHash(r.description);
}

// Said to the run when its call was asked and the turn must not wait for the answer (handoff.ts).
const HANDED_OFF = `Asked ${OWNER}; it runs on their yes. The question already went to them as its own message: do not say that you asked, do not restate the action, do not wait or repeat it. Finish anything independent, then end your turn; if you have nothing else to tell them, answer [[silent]].`;
const HELD_QUIET = `Not asked now: it is quiet hours, so the question to ${OWNER} waits and nothing ran. Do not retry it or ask again; the next check is told and puts it to them if it still matters.`;
const ALREADY_ASKED = `${OWNER} was already asked about exactly this and has not answered yet. Do not ask again or wait; end your turn.`;

export function makeCanUseTool(approve: Approve, run: RunKind, memoryDir: string | undefined, judge: typeof judgeAction = judgeAction, guard?: CallGuard, tools?: ReadonlySet<string>, tenant = false, setup: JudgeSetup = {}): CanUseTool {
  let untrusted = !!setup.untrusted;
  const isUntrusted = () => untrusted || !!setup.taint?.read();
  const markUntrusted = () => {
    untrusted = true;
    setup.taint?.mark();
  };
  const conversation = setup.conversation ?? UNSCOPED_KEY;
  const source = auditSource(run); // (the audit label)
  const notesAtStart = memoryDir ? indexText(memoryDir) : ""; // the judge reads the notes as they were when the run began: a rule a mail-steered run saves mid-run never counts for its own calls
  const knownAtStart = knownPeople(memoryDir); // the people notes of before this run: a note written during it (from mail it read) does not make an address known to the floor
  // Every row goes through the event stream (core/events.ts); a tenant's rows carry no words there (the audit log is the admin's). `ev`: on the steps that let a call run, the call and why, which the journal keeps until it succeeds.
  type Log = (tool: string, decision: string, src: Source, meta?: Record<string, unknown>, ev?: { call?: { input: Record<string, unknown>; final?: Record<string, unknown> }; why?: Why }) => void;
  const baseLog: Log = (tool, decision, src, meta, ev) => emit({ type: "tool", tool, decision, source: src, conv: conversation, ...(setup.run ? { run: setup.run } : {}), friend: tenant, ...(meta ? { meta } : {}), ...ev });
  const log = baseLog;
  // The judge's `fix` verdicts of THIS run (this closure lives as long as the run), per tool: how many, and for which exact arguments.
  const fixes = new Map<string, { n: number; keys: Set<string> }>();
  const unnamedSent = new Set<string>(); // calls already sent back once to be looked up (so a call that cannot be named is then asked, not looped)
  const runGates = registered().flatMap((m) => (m.floor?.perRun ? [m.floor.perRun()] : [])); // the modules' limits for THIS run (the archive cap)
  // Fails closed: whatever throws on the way (the guard, the audit log, the read-back of a draft, the judge's set-up, the approver) ends in a deny, never an allow.
  return async (tool, input, o) => {
    try {
      const r = await decide(tool, input, o);
      return r.behavior === "allow" && r.updatedInput ? { ...r, updatedInput: withHeldFiles(conversation, r.updatedInput) } : r;
    } catch (e) {
      console.error(`permissions: ${tool}: the check failed (${(e as Error)?.name ?? "error"}), denied`);
      try {
        log(tool, "deny-error", source, { error: (e as Error)?.name ?? "error" });
      } catch {
        /* the log may be what failed */
      }
      return { behavior: "deny", message: FAILED_CLOSED };
    }
  };
  async function decide(tool: string, input: Record<string, unknown>, { signal, agentID }: { signal: AbortSignal; agentID?: string }): Promise<PermissionResult> {
    // A call of an expert subagent (the SDK gives its id): its audit rows say which agent type made it, and the judge reads the run's briefs for the experts next to the provenance.
    const agentType = agentID ? (setup.agentTypeOf?.(agentID) ?? "subagent") : undefined;
    const log: Log = agentType ? (t, decision, src, meta, ev) => baseLog(t, decision, src, { ...meta, agent_type: agentType }, ev) : baseLog;
    const g = guard ? await guard.decide(tool, input) : undefined;
    if (g?.kind === "deny") {
      log(tool, "deny-guard", source);
      return { behavior: "deny", message: g.reason ?? `${tool} is blocked and cannot be used.` };
    }
    const base = classify(tool, input, run, memoryDir, tools);
    // A limit about the run, not the call (the archive cap): a module's gate may refuse a call the manifest would let through.
    if (base !== "deny") {
      const limit = runGates.map((gate) => gate(tool, input)).find((m) => m !== undefined);
      if (limit !== undefined) setup.triage?.judged(archivedBy(tool, input) ?? [], "refused", "the run's archive cap"); // (the cap refused these: they stay in the inbox with that verdict in the decision log)
      if (limit !== undefined) {
        log(tool, "deny-run-cap", source, idsOf(input));
        return { behavior: "deny", message: limit };
      }
    }
    // Bringing mail back ("bring back the Digitec mail") in the owner's own chat: the reverse of an archive, so no judge and no question; audited and journaled like an allow.
    if (base === "ask" && !g && setup.restoreFree && restoredBy(tool, input)) {
      log(tool, "allow", source, { ...idsOf(input), free: "restore" }, journalable(tool, input) ? { call: { input }, why: whyOf({ conv: conversation, step: "allow", notes: setup.notesSeen?.(), input, provenance: setup.provenance?.() }) } : undefined);
      return { behavior: "allow", updatedInput: input };
    }
    const verdict = g?.kind === "allow" && base !== "deny" ? "allow" : g?.kind === "ask" && base !== "deny" ? "ask" : base;
    // The call as it must run: what the guard narrowed, or built only now (a card typed by code after the yes), else the model's own.
    const final = async (): Promise<{ input: Record<string, unknown> } | { deny: string }> => {
      if (!g?.resolve) return { input: g?.input ?? input };
      const r = await g.resolve();
      return typeof r === "string" ? { deny: r } : { input: r };
    };
    if (verdict === "allow") {
      if (readsUntrusted(tool, undefined, conversation)) markUntrusted();
      // Reads log tool + decision only (a public lookup adds its inputs). Writes also log the ids they touch (ids, never
      // content), so "what did it archive?" can always be answered from the audit log.
      if (g?.skipped) log(tool, "judge-skipped", source, { reason: g.skipped.reason, host: g.skipped.host });
      const reads = isReadTool(tool);
      log(tool, "allow", source, publicArgs(tool, input) ?? (reads ? undefined : idsOf(input)), reads || g?.resolve || !journalable(tool, input) ? undefined : { call: { input, ...(g?.input ? { final: g.input } : {}) }, why: whyOf({ conv: conversation, step: "allow", notes: setup.notesSeen?.(), input, provenance: setup.provenance?.() }) });
      const f = await final();
      if ("deny" in f) return { behavior: "deny", message: f.deny };
      return { behavior: "allow", updatedInput: f.input };
    }
    if (verdict === "deny") {
      // A tool module may have more to say about its own denied tool (a record for the audit log, or a message for the model).
      const d = denial(tool, input);
      if (d?.record) {
        log(d.record.tool, d.record.decision, source, d.record.meta);
        return { behavior: "deny", message: d.message ?? `${tool} is blocked by policy (or its input is) and cannot be used.` };
      }
      log(tool, "deny-policy", source, d?.withIds ? idsOf(input) : undefined);
      return { behavior: "deny", message: d?.message ?? `${tool} is blocked by policy (or its input is) and cannot be used.` };
    }
    const key = callKey(tool, input);
    const memo = scoped(conversation, key);
    const onceOnly = g ? !!g.once && !g.payment : once(tool);
    const doneAt = onceOnly ? done.get(memo) : undefined;
    if (doneAt !== undefined && Date.now() - doneAt < DONE_WINDOW_MS) {
      log(tool, "deny-already-done", source);
      return { behavior: "deny", message: "That exact call was already approved and done a moment ago. Do not repeat it; check its result once if you need to be sure it went through." };
    }
    let reopened: Pending | undefined; // the open question about this very call that the person wrote after (see below)
    const rendered = await renderCall(setup.conversation, tool, input, g);
    if ("unreadable" in rendered) {
      log(tool, "deny-unreadable-draft", source);
      return { behavior: "deny", message: "That mail could not be read back, so it cannot be shown for approval and was not sent." };
    }
    // A yes the person gave to exactly this call (same tool, arguments and conversation, the draft unchanged since it was shown) lets it run once. Never for a guard step or a payment: they ask in the foreground.
    const shownHash = renderHash(rendered.description);
    if (!g) {
      const granted = takeGrant(conversation, tool, input, shownHash, Date.now());
      if (granted) {
        log(tool, "granted-run", source, { grant: granted.id, ...idsOf(input) }, journalable(tool, input) ? { call: { input }, why: whyOf({ conv: conversation, step: "approved", input, granted: granted.question }) } : undefined);
        if (onceOnly) remember(memo);
        if (readsUntrusted(tool, undefined, conversation)) markUntrusted();
        return { behavior: "allow", updatedInput: granted.input };
      }
      // An open question about exactly this call holds a repeat back only while nobody has written since it was asked. A person's turn after that (in a group: the turn of the member whose words
      // carry it) is judged on the live chat, in which the question is visible; a look never is. If it runs, the old question is closed with it (settleAsk).
      const open = askedRow(conversation, tool, input, shownHash, Date.now());
      const p = setup.provenance?.();
      const newer = open && (p?.kind === "owner" || p?.kind === "member") && (kindOfKey(conversation) === "group" ? (p.at ?? 0) > open.qTs : wroteSince(conversation, open.qTs));
      if (open && !newer) {
        log(tool, "deny-already-asked", source);
        return { behavior: "deny", message: ALREADY_ASKED };
      }
      reopened = open;
      if (open?.untrusted) markUntrusted(); // (the asking run had read mail or pages: the call is still theirs, whatever this session has read)
    }
    let description = rendered.description;
    const view: MailView | undefined = rendered.view;
    // A decline is final until the person asks again in a new message (declined.ts): the question and the judge are told, and the judge cannot loosen it.
    const declinedMs = g?.payment ? undefined : declinedAgo(conversation, tool, input, Date.now(), g?.description);
    if (declinedMs !== undefined) description += `\n${declinedLine(declinedMs)}`;
    // A delete or change of an object the run never saw by name is not asked by its id: the run looks it up first (a read), so the question can name it. The second time, the owner is asked.
    if (!g && declinedMs === undefined && description.includes(UNNAMED) && !unnamedSent.has(key)) {
      unnamedSent.add(key);
      log(tool, "judge-fix", source, { reason: "unnamed-object", count: unnamedSent.size });
      return { behavior: "deny", message: "Not run, nobody was asked: this call names an object only by its id, and no question can be put to the person about an id. Look the object up first with a read tool (for a calendar event: its day in the calendar; for a contact: search_contacts), so you know its title and time, then call this again. Name it by title and time in anything you say to the person." };
    }
    let judgeSaid: Verdict["decision"] | undefined;
    let judged: Verdict | undefined;
    // The same for every call in every place: the floor (a guard step, or isJudgeable), then the judge, told by code whose words or which standing task led
    // here. With nothing on record there is nothing to judge the action against and the owner is asked.
    const provenance = provenanceFor(setup.provenance?.(), source, setup.browseTask, agentID ? setup.expertBriefs?.() : undefined);
    // A fact for the judge, not a floor: a send, or an event's guests, reaching someone the person's words, contacts and accounts do not account for, in a run that has read
    // untrusted mail or pages. The judge weighs it with the person's standing rules in the notes; it fails toward asking.
    const reached = view && MAIL_OUT.has(entryFor(tool)?.view ?? "") ? view : entryFor(tool)?.action === "calendar-write" ? { action: "send" as const, to: peopleIn(input), cc: [], bcc: [] } : undefined;
    const own = reached && isUntrusted() ? await mailToolsOf(tool)?.ownAddresses?.(conversation).catch(() => []) : undefined; // the person's own mail accounts as the provider reports them; unconfirmed: none
    // The judge reads the conversation's own chat as it is when it judges (recentchat.ts). The person's words for the recipient check: the message that started the turn, nothing else; every other
    // address is listed with the chat's fact about it. With a person's request on record but no line of a person in the log there is nothing to read it against: ask.
    const judgeOnce = async () => {
      const chat = readChat(conversation);
      const words = provenance?.kind === "owner" || provenance?.kind === "member" ? provenance.message : "";
      const outside = reached && isUntrusted() ? recipientsOutside(reached, input, words, knownAtStart, own ?? []) : [];
      if (outside.length) log(tool, "judge-fact", source, { reason: "recipients-outside", recipients: outside.length });
      const blind = (provenance?.kind === "owner" || provenance?.kind === "member") && !chat.people;
      const v: Verdict = blind ? { decision: "ask", reason: "no message of the person is in the log" } : await judge({ description, provenance: provenance!, untrustedInput: isUntrusted(), approved: g?.carried, notes: notesAtStart || undefined, ...(provenance?.kind === "derived" && provenance.by === "assistant" ? {} : { chat: chat.text }), ...(reached && isUntrusted() ? { outside: outside.map((a) => `${a}: ${chat.showed(a)}`) } : {}) });
      return { v, mark: chat.mark };
    };
    if (settings.autoApprove !== "off" && provenance && !g?.payment && (g?.kind !== "ask" || g.judge === true) && (g?.judge === true || isJudgeable(tool, input, view))) {
      // New words while judging: a person who wrote in this conversation after the chat was read for the judge may have changed their mind ("no wait"), so an auto on the old chat is stale. The
      // judge reads the fresh chat (STALE_TRIES times), then the person is asked. One rule for a refusal, a correction and any other message; it is no special case.
      let read = await judgeOnce();
      for (let n = 0; read.v.decision === "auto" && readChat(conversation).mark !== read.mark; n++) {
        log(tool, "judge-stale", source, { retry: n + 1 });
        read = n < STALE_TRIES ? await judgeOnce() : { ...read, v: { decision: "ask", reason: "the person wrote while this was being judged" } };
      }
      judged = read.v;
      if (declinedMs !== undefined && judged.decision !== "ask") {
        judgeSaid = judged.decision;
        judged = { decision: "ask", reason: judged.reason };
      }
      // A `fix` only ever denies, with a hint (nobody is asked, nothing runs). It is ask where code says so: a send, delete, payment or guard step
      // (mayFix), a third fix for the tool in this run, or the same arguments again, so a confused model cannot loop. 
      const fx = fixes.get(tool) ?? { n: 0, keys: new Set<string>() };
      if (judged.decision === "fix") {
        const why = !mayFix(tool, { guardStep: g?.kind === "ask", payment: g?.payment, input }) ? "not-fixable" : fx.n >= MAX_FIXES ? "fix-cap" : fx.keys.has(key) ? "same-arguments" : undefined;
        if (!why) {
          fixes.set(tool, { n: fx.n + 1, keys: fx.keys.add(key) });
          log(tool, "judge-fix", source, { reason: judged.reason, mode: settings.autoApprove, count: fx.n + 1, ...g?.facts });
          return { behavior: "deny", message: `Not run, nobody was asked: ${JSON.stringify(judged.reason)}. Correct the arguments and call the tool again, once. If you cannot tell the right value, ask ${OWNER} in chat instead of guessing.` };
        }
        judged = { decision: "ask", reason: judged.reason };
        log(tool, "judge-ask", source, { reason: judged.reason, mode: settings.autoApprove, fix: why, ...g?.facts, ...(g?.carried ? { carried: g.carried.id } : {}) });
      } else log(tool, `judge-${judged.decision}`, source, { reason: judged.reason, mode: settings.autoApprove, ...g?.facts, ...(g?.carried ? { carried: g.carried.id } : {}) });
      if (mayAutoApprove(settings.autoApprove, judged)) {
        if (reopened && !settleAsk(conversation, reopened.id, { tool, input })) {
          log(tool, "deny-answered-meanwhile", source);
          return { behavior: "deny", message: "That question was answered while this was being judged. Nothing was run by this call; do not repeat it." };
        }
        setup.triage?.judged(archivedBy(tool, input) ?? [], "allowed", judged.reason);
        log(tool, "auto-approved", source, { reason: judged.reason, ...publicArgs(tool, input) }, // (a page fetch: its address is in the audit)
           !journalable(tool, input) ? undefined : { call: { input, ...(g?.input ? { final: g.input } : {}) }, why: whyOf({ conv: conversation, step: "auto-approved", notes: setup.notesSeen?.(), input, provenance, judge: judged.reason }) }); // silent on purpose: logged, never announced (npm run report shows them)
        if (g?.carried) log(tool, "covered-by-approval", source, { approval: g.carried.id, approvedAt: new Date(g.carried.at).toISOString(), host: g.carried.host, approvedStep: g.carried.step, approvedControl: g.carried.label });
        if (onceOnly) remember(memo);
        if (readsUntrusted(tool, undefined, conversation)) markUntrusted();
        g?.allowed?.("judge");
        return { behavior: "allow", updatedInput: g?.input ?? input };
      }
    }
    if (declinedMs !== undefined) log(tool, "redeclined", source, { minutes: declinedMinutes(declinedMs), ...(judgeSaid ? { judge: judgeSaid } : {}) });
    if ((failures.get(memo)?.n ?? 0) >= MAX_FAILED_ASKS) {
      log(tool, "deny-reask-cap", source);
      return { behavior: "deny", message: `Asking ${OWNER} about this exact call failed ${MAX_FAILED_ASKS} times, so it is not asked again. Do not retry it; tell ${OWNER} in your own words what you could not do, and drop it unless they bring it up again.` };
    }
    setup.triage?.judged(archivedBy(tool, input) ?? [], "asked", judged?.reason ?? "needs a yes");
    log(tool, "ask-sent", source); // logged before the wait, so a stuck approval is visible
    const d = await approve(description, { tool, input: g?.redacted ?? input }, signal, { ...(g?.payment ? { typedYes: true } : {}), ...(g ? {} : { handoff: { renderHash: shownHash, provenance: setup.provenance?.() } }), provenance, untrusted: isUntrusted() });
    if (d.held) {
      log(tool, "ask-held", source); // quiet hours: the wish waits as a held post for the next look (approvers.ts)
      return { behavior: "deny", message: HELD_QUIET };
    }
    if (d.handedOff) {
      log(tool, "ask-handed-off", source);
      return { behavior: "deny", message: HANDED_OFF };
    }
    if (d.superseded) {
      log(tool, "ask-superseded", source);
      return { behavior: "deny", message: "That question was closed because a newer question about the same action was asked. Nothing was executed; wait for the answer to the newer one." };
    }
    if (d.failure) {
      failed(memo);
      log(tool, "ask-failed", source, { reason: d.failure });
      return { behavior: "deny", message: `The approval could not be confirmed: ${d.failure}. Nothing was executed.${d.feedback ? ` ${OWNER} had replied: ${JSON.stringify(d.feedback)}.` : ""} Decide yourself: ask ${OWNER} again in your own words (at most ${MAX_FAILED_ASKS - (failures.get(memo)?.n ?? 0)} more time(s) for this call), rephrase the request, or drop the action.` };
    }
    failures.delete(memo);
    if (judged) log(tool, "judge-vs-owner", source, { judge: judged.decision, ownerApproved: d.approved });
    log(
      tool,
      d.approved ? (d.updatedInput ? "ask-approved-modified" : "ask-approved") : d.feedback ? "ask-feedback" : "ask-declined",
      source,
      undefined,
      d.approved && !g?.resolve && journalable(tool, input) ? { call: { input, final: g?.input ?? (g?.redacted ? input : (d.updatedInput ?? input)) }, why: whyOf({ conv: conversation, step: "approved", notes: setup.notesSeen?.(), input, provenance }) } : undefined,
    );
    if (d.approved) clearDeclined(conversation, tool, input, Date.now(), g?.description);
    else if (!d.feedback && !signal.aborted && !g?.payment) noteDeclined(conversation, tool, input, Date.now(), g?.description); // a no or silence (not a reply, not an aborted turn)
    if (d.approved && onceOnly) remember(memo);
    if (d.approved && readsUntrusted(tool, undefined, conversation)) markUntrusted();
    if (d.approved && !d.updatedInput && d.question) g?.approved?.(d.question);
    if (d.approved && !d.updatedInput) g?.allowed?.("owner");
    if (d.approved && g?.payment && g.resolve) {
      const f = await final(); // the card is opened only now, after the owner's typed yes
      return "deny" in f ? { behavior: "deny", message: f.deny } : { behavior: "allow", updatedInput: f.input };
    }
    if (d.approved && d.updatedInput && d.changes?.length && !g?.input && !g?.redacted) {
      if (edited.size > 50) edited.delete(edited.keys().next().value!);
      edited.set(scoped(conversation, callKey(tool, d.updatedInput)), d.changes.map((c) => `${c.field} = ${c.value}`).join(", "));
    }
    if (d.approved) return { behavior: "allow", updatedInput: g?.input ?? (g?.redacted ? input : (d.updatedInput ?? input)) }; // g.input: the call as code must run it (a saved detail typed by code), never the owner's edit
    return {
      behavior: "deny",
      message: d.feedback
        ? `${OWNER} did NOT approve this call, and its question is closed. They replied: ${JSON.stringify(d.feedback)}. Nothing was executed. Make a new proposal now, in this turn, with the arguments changed as that reply asks (call the tool again; a fresh question is asked), if you still want to act; do not repeat the original unchanged, and do not ask ${OWNER} in chat what they just told you.`
        : d.expired
          ? `${OWNER} did not answer in time. Nothing was done. Do not retry it now; mention it in your next message to ${OWNER} if it still matters.`
          : `${OWNER} declined. Do not retry.`,
    };
  };
}
