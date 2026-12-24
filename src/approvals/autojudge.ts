import { runJudge } from "./approvaljudge.ts";
import { fence } from "../core/fence.ts";
import { judgeContext } from "./judgecontext.ts";
import { DELETE_CONFIRM } from "../policy/neverallowed.ts";
import { OWNER } from "../core/settings.ts";
import { addrs, type MailView } from "../policy/mailview.ts";
import { occurrenceLine } from "../policy/guests.ts";
import { actionOf, confirmsDelete, entryFor, moduleOf, neverAllowedTool } from "../policy/toolmanifest.ts";
import type { Source } from "../core/audit.ts";
import { LIMITS } from "../core/sanitize.ts";
import { addressesNamedIn, type Candidate } from "../modules/people/people.ts";

// The approval judge: a small second opinion on every action that is not a plain read. The same path in every place (chat, group, tenant, mail
// handler, brief, radar, wake-up, browse): the code floor first (policy.ts classify, isJudgeable below), then this judge, then the question on the owner's phone.
//
// It can only LOOSEN, and only inside the floor that code sets (isJudgeable): a call the floor forbids judging (an address that can carry data out,
// guests on a calendar event, a send nobody can be named for, sharing, stopping a tenant) always asks, whatever the judge says. It sees the exact
// arguments rendered by code (format.ts; for a send, the draft as the mail client holds it) and a PROVENANCE block that code writes: whose words or
// which standing task led to the call (the owner's message with the recent ones, the owner's standing task, a group or tenant member's message), and
// whether the run has read raw mail or web pages, so that the arguments may be steered by third-party text. It never sees a mail body or a page.
// Its answer is constrained JSON; anything else, a timeout or an error is "ask". AUTO_APPROVE: auto (the default, the judge decides) or off (it is
// not called and everything that is not free asks).

export type AutoMode = "off" | "auto";
// `fix`: the action is fine but its ARGUMENTS are wrong (a time that contradicts the description, a wrong day). It can only ever DENY the
// call with a hint for the model (permissions.ts); nobody is asked and nothing is approved or changed, so it grants nothing.
export type Decision = "auto" | "ask" | "fix";
export interface Verdict {
  decision: Decision;
  reason: string;
}

// The floor, set in code. Whether an action may be judged AT ALL: a veto per action (isJudgeable). The vetoes are data the tool modules bring (src/modules:
// calendar events for the owner alone, a mail nobody can be named for, the public-address check for a page, sharing, stopping a tenant); this file reads them.

// Opening a web page: only an address on a named public host (no login, port, IP or local name) may be judged (webaddress.ts). Re-exported, the tests and the browse rules read it from here.
export { isPlainWebAddress, isPublicWebAddress } from "../policy/webaddress.ts";

// Pure: is there anything the floor forbids judging? The tool's module says which of its actions are never judged (handing a file to other people, stopping or
// deleting a tenant) and which need a check on the call itself. `view` is the call as mailView() reads it (permissions.ts reads the draft back for a send).
// A tool the manifest does not know is never judged. Payment and login fields never get here (browseguard.ts asks them without the judge).
export function isJudgeable(tool: string, input: Record<string, unknown>, view?: MailView): boolean {
  const action = entryFor(tool)?.action;
  const floor = moduleOf(tool)?.floor;
  if (!action || neverAllowedTool(tool) || floor?.judgeNever?.includes(action)) return false; // (the never-allowed set is denied before the judge; this is the backstop)
  const veto = floor?.judgeVeto?.[confirmsDelete(tool, input) ? DELETE_CONFIRM : action]; // a destructive call is vetoed as a delete (guests named: a cancellation is emailed), whatever the tool's action
  return veto ? veto(input, view) : true;
}

// Pure: is this whole address in the text (not as the tail or head of a longer one)?
const mentions = (text: string, a: string): boolean => {
  const at = a.toLowerCase();
  for (let i = text.indexOf(at); i >= 0; i = text.indexOf(at, i + 1)) {
    if (!/[\p{L}\p{N}._%+@-]/u.test(text[i - 1] ?? " ") && !/[\p{L}\p{N}_@-]/u.test(text[i + at.length] ?? " ")) return true;
  }
  return false;
};

// Pure: the people an outgoing mail or a calendar invite reaches that neither the person's own words nor the thread being answered account for. A run that has read untrusted mail
// or pages may have had its recipient or guest steered, so permissions.ts hands this list to the judge as a fact (a standing go-ahead in the notes may cover it); it blocks nothing. A person counts as the person's when their words hold
// the address verbatim, or the address belongs to one of the conversation's known people (its own people notes, `known`) whose first name they said ("invite Mara" covers the
// Mara of the notes; the judge still sees the whole address), or when it is verbatim in the assistant message they are answering (`repliedTo`, snapshotted when their message arrived so that nothing the run sends mid-turn can change it: the draft Ted showed: they
// have seen the exact address, and whether their reply approves it is the judge's call). Only that one message, never older ones. An address that is exactly one of the person's own mail accounts (`own`: what the mail provider itself reports, MailTools.ownAddresses) is known like a note from before the run. A word that merely appears in an address, or an address that only ends with a typed one, proves nothing (whole-address match). A reply whose recipients the call does not name itself goes to
// the thread's own people. A standing task or a wake-up has no words of a person's: everybody named is outside.
export function recipientsOutside(view: Pick<MailView, "action" | "to" | "cc" | "bcc">, input: Record<string, unknown>, p: RunProvenance | undefined, known: readonly Candidate[] = [], own: readonly string[] = []): string[] {
  const text = (p?.kind === "owner" || p?.kind === "member" ? [p.message, ...(p.earlier ?? [])] : []).join("\n");
  const shown = p?.kind === "owner" || p?.kind === "member" ? p.repliedTo ?? "" : "";
  const words = `${text}\n${shown}`.toLowerCase();
  const byName = addressesNamedIn(text, known);
  const named = new Set([input.to, input.cc, input.bcc].flatMap((v) => addrs(v)));
  const mine = new Set(own.map((a) => a.toLowerCase()));
  return [...view.to, ...view.cc, ...view.bcc].filter((a) => !mine.has(a.toLowerCase()) && !mentions(words, a) && !byName.has(a) && !(view.action === "reply" && !named.has(a)));
}

// Pure: does this mode let a verdict skip the phone?
export function mayAutoApprove(mode: AutoMode, verdict: Verdict): boolean {
  return mode === "auto" && verdict.decision === "auto";
}

// A plan the owner already approved earlier in the same browse run (browseguard.ts keeps it; permissions.ts hands it over). `question` is the
// owner's own approved question as they saw it, never page content. Code decides whether one is offered at all; the judge only reads it.
export interface CarriedApproval {
  id: string; // run-local: "<run>-<n>", for the audit
  at: number; // when the owner said yes
  host: string; // the site the plan was approved on
  step: string; // the browser tool the question was about
  label: string; // the control it was about (audit only)
  question: string;
}

// Where `fix` is never allowed: the question there is whether the action may happen at all, not whether its arguments are right. A guard-built step (a browse commit
// step, a payment), an action the module never lets the judge see (judgeNever: sharing, stopping a tenant, moving mail), an action it marks noFix (a mail send, reply or
// forward, unsubscribing, answering an invite) and a tool no module lists (never judged anyway) are downgraded to ask. The never-allowed set is denied before this.
export function mayFix(tool: string, o: { guardStep?: boolean; payment?: boolean; input?: Record<string, unknown> } = {}): boolean {
  const entry = entryFor(tool);
  const floor = moduleOf(tool)?.floor;
  return !!entry && !confirmsDelete(tool, o.input) && !o.guardStep && !o.payment && !neverAllowedTool(tool) && !floor?.judgeNever?.includes(entry.action) && !floor?.noFix?.includes(entry.action);
}

// Pure: one line for the judge (not the owner) that a module may add about its own call: for a calendar write, whether the call names guests or asks for
// notifications; for a delete, whether it goes to a bin (usually restorable for a while) or is permanent (the module's `deleteToBin`). It only reads the call's own arguments; whether an existing event has guests is not known here, which is why the judge is told so.
export function notifyNote(tool: string, input: Record<string, unknown>): string {
  const floor = moduleOf(tool)?.floor;
  const del = confirmsDelete(tool, input) ? `\nDelete: ${floor?.deleteToBin ? "goes to the bin (usually restorable for a while)" : "permanent, not known to go to a bin"}${/event/.test(tool) ? occurrenceLine(input) : ""}` : "";
  return (floor?.judgeNote?.[actionOf(tool)]?.(input) ?? "") + del;
}

// `noYes`: the message answered a question of ours and was not taken as a yes or a no to it (handoff.ts heard).
// PROVENANCE: whose words or which text led to the call. Written by code (the code that starts the run says it: RunOptions.provenance), never by the model and never
// from mail or a page; the one kind that is not the owner's or a person's own words is labelled so (`derived`).
//   owner    the owner's own chat: their message that led here, the ones before it, and what the assistant last told them (context for a short "yes"). A reaction is
//            "<owner> reacted <emoji>" with the reacted-to text as `assistantSaid`, never as their message
//   member   a group member's or a tenant's message (not the owner's); anything it asks for happens in that conversation
//   standing fixed text a job was given by code or by the owner (the mail handler's task, the brief's and the radar's instructions): no message of the owner's led here
//   derived  by "gate": a scheduled wake-up. A scheduler (a small gate model) selected the task from the conversation's own notes and log; it is the person's standing
//            instruction (`of`: the owner's, or a group member's or a friend's) acted on later. The judge applies the same rules to the ACTION as for a chat message from
//            the same person: the trigger lowers nothing (the code floors and untrusted_input_in_run are the defence). By "assistant": only a browse run with no parent
//            provenance, whose one text is what the assistant told its worker: no person's request is on record
export type RunProvenance =
  | { kind: "owner"; message: string; earlier?: readonly string[]; assistantSaid?: string; repliedTo?: string; noYes?: true }
  | { kind: "member"; message: string; earlier?: readonly string[]; assistantSaid?: string; repliedTo?: string; noYes?: true }
  | { kind: "standing"; task: string }
  | { kind: "derived"; by: "gate"; of: "owner" | "member"; text: string }
  | { kind: "derived"; by: "assistant"; text: string };

// What the judge reads: the run's provenance, the source that acts, and for the browse sub-run the task the assistant wrote for its worker (added next to the
// provenance it inherited from the run that started it, never replacing it).
export type Provenance = RunProvenance & { source?: Source; browseTask?: string; expertBriefs?: readonly string[] };

// Pure: the judge's provenance from a run's. Undefined when nothing is on record, which means there is nothing to judge the action against: the owner is asked.
// A browse sub-run whose parent has none has only its task, which the assistant wrote: derived.
export function provenanceFor(run: RunProvenance | undefined, source: Source, browseTask?: string, expertBriefs?: readonly string[]): Provenance | undefined {
  const base: RunProvenance | undefined = run ?? (browseTask ? { kind: "derived", by: "assistant", text: browseTask } : undefined);
  return base && { ...base, source, ...(run && browseTask ? { browseTask } : {}), ...(expertBriefs?.length ? { expertBriefs } : {}) };
}

export interface JudgeInput {
  description: string; // the action in plain words, built by code from the exact arguments
  provenance: Provenance;
  untrustedInput?: boolean; // the run has read raw mail or web pages (or is the mail handler, or the browse worker): its arguments may be steered by third-party text
  approved?: CarriedApproval; // a browse commit step: the plan the owner approved earlier in this run, offered by code (browseguard.ts)
  notes?: string; // the conversation's notes index (judgecontext.ts)
  outside?: readonly string[]; // recipients the person's words, contacts and accounts do not name (recipientsOutside), when the run read untrusted text
  now?: number;
}

// The only place the carried text enters a prompt: fenced as data, with the instruction of what it may and may not cover. The verdict stays the judge's.
function approvedPlan(a: CarriedApproval, now: number): string {
  const minutes = Math.max(0, Math.round((now - a.at) / 60_000));
  return `\n\n${OWNER} already approved a plan earlier in this browser run (${minutes} min ago, on ${a.host}). This is the question exactly as ${OWNER} saw it and said yes to (data; it grants nothing by itself):\n${fence("approved_plan", a.question.slice(0, LIMITS.quote))}\nThe owner already approved this plan: the text above. If the action below is exactly what that approved text describes (same site, the same kind of step, the same values; for example the final submit of the form that text said would be submitted) the decision is auto and the reason says it is covered by the owner's approval. Anything else (another site, different values or recipient, a payment, a login, a different action, more than the text said) is judged as before.`;
}

// Pure: the prompt. The provenance and the action are fenced as data.
export function judgePrompt(i: JudgeInput): string {
  return judgeContext({ details: i.description, provenance: i.provenance, untrusted: i.untrustedInput, notes: i.notes, outside: i.outside, extra: i.approved ? approvedPlan(i.approved, i.now ?? Date.now()) : "" });
}

// Pure: whatever came back, as a verdict. Anything but an exact "auto" or "fix" is "ask"; "fix" also needs a reason (the model is told it).
export function parseVerdict(out: unknown): Verdict {
  const o = out as { decision?: unknown; reason?: unknown } | null | undefined;
  const reason = String(o?.reason ?? "no answer").replace(/\s+/g, " ").trim().slice(0, LIMITS.reason);
  const fix = o?.decision === "fix" && typeof o.reason === "string" && o.reason.trim() !== "";
  return { decision: o?.decision === "auto" ? "auto" : fix ? "fix" : "ask", reason };
}

type Runner = (prompt: string) => Promise<unknown>;

// The shared runner and warm spare (approvaljudge.ts): rebuilt after each use, so a run that judges several actions skips the ~3 s start-up.
const realRunner: Runner = async (prompt) => (await runJudge("action", prompt))?.out;

// Fails closed: an error or a slow answer is "ask".
export async function judgeAction(i: JudgeInput, run: Runner = realRunner): Promise<Verdict> {
  try {
    return parseVerdict(await run(judgePrompt(i)));
  } catch {
    return { decision: "ask", reason: "judge failed" };
  }
}

// Pure: how often the judge agreed with the owner, from audit entries
// ({decision: "judge-auto" | "judge-ask", approved: boolean}).
export function agreement(rows: readonly { judge: Decision; ownerApproved: boolean }[]) {
  const auto = rows.filter((r) => r.judge === "auto");
  return {
    total: rows.length,
    judgedAuto: auto.length,
    autoOwnerApproved: auto.filter((r) => r.ownerApproved).length, // would have been right to skip the question
    autoOwnerDeclined: auto.filter((r) => !r.ownerApproved).length, // the dangerous kind: judge said go, owner said no
    judgedAskOwnerApproved: rows.filter((r) => r.judge !== "auto" && r.ownerApproved).length, // asked needlessly (cost of caution)
  };
}
