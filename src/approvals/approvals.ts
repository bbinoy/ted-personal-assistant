import { discardJudge, prepareJudge } from "./approvaljudge.ts";
import { applyChanges, isModifiable, type Change } from "../policy/policy.ts";
import type { Source } from "../core/audit.ts";
import { emit } from "../core/events.ts";
import { convDb } from "../core/convdb.ts";
import { convIdOfKey } from "../core/convpaths.ts";
import { isTenantKey } from "../core/ownerkey.ts";
import { judgeAnswer } from "./approvalmodel.ts";
import type { OpenView, Recent } from "./approvalprompt.ts";
import { latestSaid, recentIn } from "./recentchat.ts";
import { sameCall } from "./declined.ts";
import { callKey } from "../core/callkey.ts";
import { closePending } from "./pendingstore.ts";
import { isTypedYes, TYPED_YES_NEEDED } from "../modules/browse/paymentrules.ts";

// Human-in-the-loop approvals over Signal. Several questions may be open at once; each is
// answered by its own reaction or quoted reply, or by a plain yes / no for the newest chat one.

// Fast path: exact (normalised) phrases that need no model call.
const YES = new Set([
  "yes", "y", "yep", "yeah", "yup", "ok", "okay", "k", "sure", "go", "go ahead", "do it",
  "sure go ahead", "yes please", "please do", "approve", "approved", "confirm", "go for it", "👍", "✅",
]);
const NO = new Set([
  "no", "n", "nope", "nah", "stop", "deny", "cancel", "no thanks", "dont", "do not", "👎", "❌",
]);

// lowercase, drop punctuation and apostrophes, collapse spaces (emoji kept).
function normalise(text: string): string {
  return text
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[.,!?;:]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// What the open question resolves to. `feedback` is set when the owner replied
// with something other than a clear yes/no: the agent gets it as the reason for
// the denial and can act on it in the same turn (e.g. "yes but make it 16:00").
export interface Decision {
  approved: boolean;
  feedback?: string;
  updatedInput?: Record<string, unknown>; // set when approved with an accepted edit
  changes?: Change[]; // with updatedInput: what the person changed (field and new value), for the run to say (handoff.ts approvedPrompt)
  question?: string; // set by makeApprove (approvalask.ts): the question exactly as the owner was shown it and answered
  expired?: true; // set by request() when nobody answered in time (not a no): a caller that keeps the matter open can tell the two apart
  superseded?: true; // a newer question about the same action was asked while this one was open: this one is closed, nothing was approved
  held?: true; // a look's question that must wait for the end of quiet hours (approvers.ts): nothing was sent, nothing asked yet
  handedOff?: true; // the question is sent and kept in the database (handoff.ts): the turn does not wait for it, and the answer arrives as a grant and a turn of its own
  failure?: string; // the approval could not be run (no question could be written, the reply could not be read): nothing was approved, the agent is told why and decides what to do
}

export interface Answer {
  outcome: "none" | "approved" | "declined" | "feedback" | "modified" | "clarify";
  changes?: Change[]; // for "modified": what was applied
  reply?: string; // for "clarify" (which one do you mean; a payment needs a typed yes): what to tell the owner. The message was consumed and the approval stays open
}

// One open question. Kept in `open` keyed by its conversation and the timestamp of its "Approve?" message (known once the send resolved): two conversations can
// hold a message with the same timestamp, and a reply or a reaction in one never reaches the other's question.
interface Open {
  resolve: (d: Decision) => void;
  label: string;
  call: { tool: string; input: Record<string, unknown> };
  ts: number; // 0 until the "Approve?" message is sent
  done: boolean;
  shown: string; // the question text as sent (what the judge is shown)
  askedAt: number;
  source: Source;
  scope: string; // the conversation it was asked in (Conversation.key): an answer from another conversation never applies, whoever gives it (the admin included)
  handedOff: boolean; // its turn is over (handoff.ts): a message that cannot be read must not close it
  quoteOnly: boolean; // a stranger's registration: only a quote of it or a reaction on it answers it (SAFETY.md)
  typedYes: boolean; // a card payment: only a typed yes approves it (isTypedYes); never a reaction, an emoji, a voice message or the judge's own reading
}
// How long a question (any run alike) waits before it lapses: a day, since it no longer holds a turn (silently: a journal line). A look's question waits the same; a stranger's registration waits a day.
export const APPROVAL_TIMEOUT_MINUTES = 24 * 60;
const slot = (scope: string, ts: number) => `${scope}:${ts}`;
const open = new Map<string, Open>();
let openChat = 0; // open approvals (every run's): they share the one warm judge
const closed = new Map<string, { label: string; expired: boolean }>(); // recently ended approvals (scope and timestamp -> label, and whether nobody answered in time): a quoted reply to one must not land on another

// Questions that were declined or that nobody answered in time (every question handed off, handoff.ts, and any other that lapsed), kept in the conversation's database (`lapsed_approvals`, core/convdb.ts; pruned after 7 days, heartbeat/convretention.ts) so a restart keeps them: what the
// next look is told about (heartbeat/facts.ts lapsedFact).
export interface Lapsed { seq: number; at: number; label: string; wait: string; outcome: "lapsed" | "declined" | "interrupted" }
export const lapsedIn = (scope: string): Lapsed[] => convDb(convIdOfKey(scope)).all<Lapsed>("SELECT seq, at, label, wait, outcome FROM lapsed_approvals ORDER BY seq");
export const forgetLapsed = (scope: string, gone: readonly Lapsed[]): void => {
  const db = convDb(convIdOfKey(scope));
  db.tx(() => gone.forEach((l) => db.run("DELETE FROM lapsed_approvals WHERE seq = ?", l.seq)));
};
export const noteLapsed = (scope: string, label: string, wait: string, outcome: Lapsed["outcome"] = "lapsed"): void => {
  try {
    convDb(convIdOfKey(scope)).run("INSERT INTO lapsed_approvals (at, label, wait, outcome) VALUES (?, ?, ?, ?)", Date.now(), label, wait, outcome);
  } catch (e) {
    console.error("approvals: could not keep a lapsed approval:", (e as Error).message);
  }
};

const sameKey = (a: { tool: string; input: Record<string, unknown> }, b: { tool: string; input: Record<string, unknown> }): boolean => a.tool === b.tool && callKey(a.tool, a.input) === callKey(b.tool, b.input);

// A call that ran on its own judgement while a question about exactly it was open (permissions.ts): close that question, so a late yes cannot run it twice. False when the question was answered
// meanwhile (a yes, a no, a thumb, an edit, or a newer question took its place): nothing here may then run the call. Synchronous, so nothing can answer between the check and the caller's allow.
export function settleAsk(scope: string, id: string, call: { tool: string; input: Record<string, unknown> }): boolean {
  const still = [...open.values()].filter((o) => o.scope === scope && !o.done && sameKey(o.call, call));
  if (!still.length || !closePending(scope, id, "superseded")) return false;
  for (const o of still) o.resolve({ approved: false, superseded: true });
  return true;
}

// How many questions are waiting for an answer in this conversation ("/status", conversation/ownercommands.ts).
export const openCount = (scope: string): number => [...open.values()].filter((o) => o.scope === scope && !o.done).length;

// "15 min", "2 h", "1 h 30 min".
export function formatWait(minutes: number): string {
  const m = Math.round(minutes);
  if (m < 60) return `${m} min`;
  return m % 60 === 0 ? `${m / 60} h` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

// A tenant's rows in the audit log (the admin's) carry no words (audit.ts wordless), and her questions stay out of the console log too.
// An audit row of the approval path, in the conversation `scope`: a friend's carry no words (the event stream makes them wordless, core/events.ts).
const row = (tool: string, decision: string, source: Source, scope: string, meta: Record<string, unknown>): void => emit({ type: "tool", tool, decision, source, conv: scope, meta });

const REACT_YES = new Set(["👍", "✅"]);
const REACT_NO = new Set(["👎", "❌"]);

// A reaction counts only if it is on an open "Approve?" message itself; it answers that one. A card payment is the exception: a 👍 never
// approves it ("needs_text": the question stays open and the owner is told to type yes); a 👎 declines it like any other.
// Is a question of this conversation open that a living run waits on (a browse step, a payment)? A heartbeat look parked on one is not called off by a message: that message may be its answer (queue.ts lease).
// A handed-off question holds no run, so it parks nothing.
export const hasOpen = (scope: string): boolean => [...open.values()].some((o) => o.scope === scope && !o.done && !o.handedOff);

export function answerReaction(emoji: string, targetTimestamp: number, scope: string, by?: string): "approved" | "declined" | "ignored" | "needs_text" {
  const current = open.get(slot(scope, targetTimestamp));
  if (!current || current.done || current.scope !== scope) return "ignored";
  const e = emoji.replace(/[︎️]/g, ""); // drop variation selectors
  if (current.typedYes && REACT_YES.has(e)) {
    row(current.call.tool, "answer-reaction-refused", current.source, scope, { by, scope, question: current.shown });
    return "needs_text";
  }
  if (REACT_YES.has(e) || REACT_NO.has(e)) {
    row(current.call.tool, "answer-reaction", current.source, scope, { by, scope, approved: REACT_YES.has(e), question: current.shown });
    current.resolve({ approved: REACT_YES.has(e) });
    return REACT_YES.has(e) ? "approved" : "declined";
  }
  return "ignored";
}

// Feed an incoming message while approvals may be open in its conversation (read() below). Result: "none" = a normal message;
// "approved" / "declined" / "modified" = consumed as the answer; "feedback" = consumed as feedback; "clarify" = consumed, the
// approval stays open. `onJudging` fires just before the (slower) model judge starts, for an ack.
export interface AnswerDeps {
  judge?: typeof judgeAnswer;
  recent?: (reply: string) => Recent[];
  latest?: (scope: string, skip: ReadonlySet<number>) => number | undefined; // the timestamp of the last message Ted sent in the chat, leaving out those of `skip` (default: its log)
}
// `scope`: the conversation the message arrived in; only approvals asked there can be answered. `by`: who wrote it (audit).
// `voice`: the text is an automatic transcript of a voice message.
export interface Ctx {
  scope: string;
  by?: string;
  voice?: boolean;
}
export async function answer(text: string, onJudging: () => void, quote: { timestamp: number } | undefined, deps: AnswerDeps = {}, ctx: Ctx): Promise<Answer> {
  const mine = [...open.values()].filter((o) => o.scope === ctx.scope && !o.done);
  // A plain yes that quotes a question which has ended (timed out, answered): nothing is run from it. Said so, not passed on as a chat message.
  if (mine.length === 0 && quote && quote.timestamp !== 0 && closed.has(slot(ctx.scope, quote.timestamp)) && YES.has(normalise(text))) return { outcome: "clarify", reply: endedReply(ctx.scope, quote.timestamp) };
  if (mine.length === 0) return { outcome: "none" };
  return read(text, onJudging, quote, deps, ctx, mine);
}

const ENDED = "That question has already ended. Reply to one that is still open, or react to it.";
// A late yes: nothing is run from it, the owner is told why and that asking again is all it takes.
const TIMED_OUT = "That question timed out before you answered, so nothing was done. Just ask me again if you still want it.";
const endedReply = (scope: string, ts: number) => (closed.get(slot(scope, ts))?.expired ? TIMED_OUT : `${ENDED} Or just ask me again.`);
const WHICH = "Which one do you mean? Reply to the question itself, or react to it.";

// Code decides only two things: an exact plain yes / no that unambiguously targets the one
// open approval (it is the single open one, or the reply quotes it), and the safety invariants below. Every other message is read by
// the judge against ALL open approvals (which one(s), yes / no / an allowed edit / something else); nothing is matched by words
// here and there is no length rule. Invariants kept in code: only this function (a message after the ask) or a reaction resolves an
// approval; an edit applies only through applyChanges (the allow-list); any judge failure or unusable answer approves nothing, is
// logged and is silent: the message goes on as a normal chat message.
async function read(text: string, onJudging: () => void, quote: { timestamp: number } | undefined, deps: AnswerDeps, ctx: Ctx, mine: readonly Open[]): Promise<Answer> {
  const live = [...mine].sort((a, b) => a.ts - b.ts);
  const t = normalise(text);
  const found = quote && quote.timestamp !== 0 ? open.get(slot(ctx.scope, quote.timestamp)) : undefined;
  const quoted = found?.scope === ctx.scope ? found : undefined;
  // ONE RULE FOR EVERY QUESTION, whoever asked it: a reply that quotes a question answers it, a reaction on it answers it, and an unquoted message answers one only if that question is the
  // newest thing Ted sent in this chat (nothing of his came after it: no reply, notice or other question). Otherwise an unquoted "yes" is about something else and never reaches it,
  // neither on the fast path nor through the judge, a typed YES to a payment included.
  // A stranger-registration question (`quoteOnly`: it grants a person access) is answered only by a quote or a reaction, and is never the message that takes a bare yes away from an older question.
  // When the log cannot say what Ted sent last (unreadable, empty), only the newest question is eligible: it fails toward not answering.
  const plain = live.filter((o) => !o.quoteOnly);
  const latest = (deps.latest ?? latestSaid)(ctx.scope, new Set(live.filter((o) => o.quoteOnly).map((o) => o.ts))) ?? plain[plain.length - 1]?.ts;
  const eligible = quoted ? [quoted] : plain.filter((o) => latest !== undefined && o.ts >= latest);
  const direct = quoted && !quoted.done ? quoted : eligible.length === 1 && !quote ? eligible[0] : undefined;
  // Nothing it can answer: a chat message for something else, no judge call for it.
  if (eligible.length === 0) return { outcome: "none" };
  // A card payment: the fast path approves only a typed yes (not 👍, ok, sure, and not a transcript of a voice message); any other yes is asked for again.
  const typedOk = (o: Open) => !o.typedYes || (isTypedYes(text) && !ctx.voice);
  if (direct && (YES.has(t) || NO.has(t) || (direct.typedYes && isTypedYes(text)))) {
    if (!NO.has(t) && !typedOk(direct)) return row(direct.call.tool, "answer-refused", direct.source, ctx.scope, { by: ctx.by, scope: direct.scope, reply: text, question: direct.shown }), { outcome: "clarify", reply: TYPED_YES_NEEDED };
    const approved = !NO.has(t);
    row(direct.call.tool, "answer-fast", direct.source, ctx.scope, { by: ctx.by, scope: direct.scope, reply: text, approved, question: direct.shown });
    direct.resolve({ approved });
    return { outcome: approved ? "approved" : "declined" };
  }
  const ids = new Map(eligible.map((o, i) => [`A${i + 1}`, o]));
  const views: OpenView[] = eligible.map((o, i) => ({
    id: `A${i + 1}`,
    ageMs: Date.now() - o.askedAt,
    question: o.shown,
    args: isModifiable(o.call.tool) ? o.call.input : undefined,
    typedYes: o.typedYes,
  }));
  const quotedId = quoted && [...ids].find(([, o]) => o === quoted)?.[0];
  onJudging();
  const started = Date.now();
  const j = await (deps.judge ?? judgeAnswer)(text, views, (deps.recent ?? ((reply) => recentIn(ctx.scope, reply)))(text), quote && quote.timestamp !== 0 || ctx.voice ? { id: quotedId, ended: !!quote && !quoted && closed.has(slot(ctx.scope, quote.timestamp)), voice: ctx.voice } : undefined);
  const stillOpen = () => eligible.filter((o) => !o.done);
  const record = (what: string, o?: Open) => row(o?.call.tool ?? "approval", `answer-${what}`, o?.source ?? "chat", ctx.scope, { by: ctx.by, scope: o?.scope ?? ctx.scope, reply: text, question: o?.shown, verdict: j && `${j.target} ${j.outcome}`, reason: j?.reason, ms: Date.now() - started });
  // A reply that is neither yes nor no (a change, a condition, a question, "later") ends that approval: it is superseded by the owner's new instruction. The pending call
  // fails back to the agent with the owner's words, and the agent makes a fresh proposal in the same turn if it still wants to act, so no old approval stays open next to a new
  // question. A card payment is the exception (it stays open until a typed yes or a no: the caller handles it).
  const supersede = (o: Open) => {
    record("superseded", o);
    o.resolve({ approved: false, feedback: text });
  };
  // "Yes to both": each part is applied to its own approval; a part that is not a plain yes / no is superseded like any other reply. An unknown or ended approval is skipped, never guessed.
  const multi = (parts: readonly { target: string; outcome: "approve" | "decline" | "other" }[]): Answer => {
    let approved = 0;
    let declined = 0;
    let replaced = 0;
    for (const p of parts) {
      const o = ids.get(p.target);
      if (!o || o.done || o.typedYes && p.outcome !== "decline") continue; // "yes to both" is no typed yes to a payment, and no reply replaces one
      if (p.outcome === "other") {
        supersede(o);
        replaced++;
        continue;
      }
      record(p.outcome === "approve" ? "approved" : "declined", o);
      o.resolve({ approved: p.outcome === "approve" });
      if (p.outcome === "approve") approved++;
      else declined++;
    }
    const ask = stillOpen().length ? WHICH : undefined;
    if (approved + declined + replaced === 0) return { outcome: "clarify", reply: ask };
    return { outcome: approved ? "approved" : declined ? "declined" : "feedback", ...(ask ? { reply: ask } : {}) };
  };
  if (!j) {
    // Not approved, and not silent for the agent: every open chat approval returns the owner's words as feedback, so the agent
    // decides itself whether to ask again, rephrase or drop the action (permissions.ts caps the re-asks).
    record("failed");
    const chat = eligible.filter((o) => !o.done && !o.handedOff); // (a handed-off question stays open and the message is an ordinary one: no turn waits on it)
    for (const o of chat) o.resolve({ approved: false, feedback: text, failure: "the owner's reply could not be read as a yes or no" });
    return chat.length ? { outcome: "feedback" } : { outcome: "none" };
  }
  if (j.outcome === "unrelated") return record("unrelated"), { outcome: "none" };
  if (j.outcome === "multi") return multi(j.answers ?? []);
  if (j.target === "unclear") {
    record("unclear");
    return { outcome: "clarify", reply: WHICH };
  }
  const current = ids.get(j.target);
  if (!current || current.done) return { outcome: "none" }; // resolved or expired while the judge thought
  // A payment resolves only through the direct paths (the sole open approval, or a reply that quotes it), never because the answer model chose it as the target of a message
  // that quotes nothing: "YES" meant for the calendar question must not pay when the model picks the payment. Ask which one is meant.
  if (current.typedYes && current !== direct) {
    record("refused", current);
    return { outcome: "clarify", reply: `${WHICH} A payment is approved only by typing yes as a reply to its own question.` };
  }
  const call = current.call;
  if (j.outcome === "decline") {
    record("declined", current);
    current.resolve({ approved: false });
    return { outcome: "declined" };
  }
  if (j.outcome === "approve" && !typedOk(current)) {
    record("refused", current); // the judge read a yes, but a payment needs the typed word itself
    return { outcome: "clarify", reply: TYPED_YES_NEEDED };
  }
  if (j.outcome === "approve") {
    record("approved", current);
    current.resolve({ approved: true });
    return { outcome: "approved" };
  }
  if (j.outcome === "approve_modified" && current.typedYes) {
    record("refused", current);
    return { outcome: "clarify", reply: TYPED_YES_NEEDED }; // a payment is never edited
  }
  if (j.outcome === "approve_modified") {
    const patched = applyChanges(call.tool, call.input, j.changes ?? []);
    if (patched) {
      record("modified", current);
      current.resolve({ approved: true, updatedInput: patched, changes: j.changes });
      return { outcome: "modified", changes: j.changes };
    }
    supersede(current); // a change code does not allow (a recipient): not approved, the agent gets the words and re-proposes
    return { outcome: "feedback" };
  }
  // other: a condition, a change, a delay, a question...
  if (quote && !quoted && closed.has(slot(ctx.scope, quote.timestamp))) {
    record("clarify", current); // it quotes a question that has ended: that says nothing about this open one
    return { outcome: "clarify", reply: endedReply(ctx.scope, quote.timestamp) };
  }
  if (current.typedYes) {
    record("clarify", current);
    return { outcome: "clarify", reply: TYPED_YES_NEEDED }; // a payment stays open until a typed yes or a no
  }
  supersede(current);
  return { outcome: "feedback" };
}

// A question that does not hold its turn (handoff.ts): once it is sent `sent` stores it and the promise resolves at once with `handedOff`; the question stays open here and `decided` gets what it
// ends in (a yes, a no, a reply, silence), whenever that is. Never for a payment.
export interface Handoff {
  sent: (ts: number, expiresAt: number) => void;
  decided: (d: Decision) => void;
}

// Ask in `opts.scope`, the conversation that triggered the action, and nowhere else. Resolves "not approved" on no, timeout, or an aborted turn.
// Several may be open at once.
// It waits APPROVAL_TIMEOUT_MINUTES (or `minutes`: a stranger's registration). A question nobody answers lapses SILENTLY: no line in the chat, one line in that conversation's journal.
export function request(
  send: (text: string) => Promise<number>, // returns the sent message's timestamp
  description: string,
  call: { tool: string; input: Record<string, unknown> },
  signal: AbortSignal | undefined,
  opts: { scope: string; source: Source; quoteOnly?: boolean; question?: string; typedYes?: boolean; minutes?: number; handoff?: Handoff; resumed?: boolean },
): Promise<Decision> {
  if (signal?.aborted) return Promise.resolve({ approved: false });
  const minutes = opts.minutes ?? APPROVAL_TIMEOUT_MINUTES;
  return new Promise<Decision>((resolve) => {
    const label = description.split("\n")[0] ?? "";
    const named = isTenantKey(opts.scope) ? `(${opts.scope})` : label;
    const shown = opts.question ?? description; // a model-written question; the label stays the code's first line
    const finish = (d: Decision, why?: string) => {
      if (entry.done) return;
      entry.done = true;
      if (entry.ts) {
        closed.set(slot(opts.scope, entry.ts), { label, expired: !!d.expired });
        if (closed.size > 50) closed.delete(closed.keys().next().value!);
      }
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (entry.ts && open.get(slot(opts.scope, entry.ts)) === entry) open.delete(slot(opts.scope, entry.ts));
      // The warm judge is shared and single-use: drop it only when no other chat approval is left to use it.
      if (--openChat === 0) discardJudge();
      if (why) console.log(`approval ${why}: ${named}`);
      resolve(d);
      if (opts.handoff && entry.ts) opts.handoff.decided(d);
    };
    const entry: Open = { resolve: finish, label, call, ts: 0, done: false, shown, askedAt: Date.now(), source: opts.source, scope: opts.scope, handedOff: !!opts.handoff, quoteOnly: !!opts.quoteOnly, typedYes: !!opts.typedYes };
    const onAbort = () => finish({ approved: false });
    const timer = setTimeout(() => {
      finish({ approved: false, expired: true }, `expired after ${formatWait(minutes)}`);
      // Silent in the chat (CLAUDE.md: expiries are system status): the journal says it, so "what happened to X?" has an answer; a chat turn's model is told it was not answered in time.
      if (!opts.handoff) noteLapsed(opts.scope, label, formatWait(minutes)); // (a handed-off question's lapse is noted once, by handoff.ts)
      if (entry.ts) emit({ type: "expired", tool: call.tool, label, wait: formatWait(minutes), source: opts.source, conv: opts.scope });
    }, minutes * 60_000);
    signal?.addEventListener("abort", onAbort);
    console.log(`approval requested: ${named}`);
    // At most one open question per conversation for one action: a newer question about the same call closes the older one (declined.ts sameCall).
    for (const o of open.values()) if (o.scope === opts.scope && !o.done && !o.typedYes && !opts.typedYes && o.call.tool === call.tool && sameCall(call.tool, o.call.input, call.input)) o.resolve({ approved: false, superseded: true });
    openChat++;
    if (!opts.resumed) prepareJudge(); // warm the judge while the owner reads the question (a restart does it once for all it brings back)
    // The message is the model's question, as written: no header, no footer. A 👍 / 👎 or a reply on it answers it (open is keyed by its timestamp).
    send(shown)
      .then((ts) => {
        if (entry.done) return;
        try {
          opts.handoff?.sent(ts, Date.now() + minutes * 60_000);
        } catch (e) {
          console.error("approvals: could not keep a handed-off question:", (e as Error).message);
          return finish({ approved: false, failure: "the question was sent but could not be kept, so nothing can be run on its answer" }); // (a failure, not a no)
        }
        entry.ts = ts;
        open.set(slot(opts.scope, ts), entry);
        if (opts.handoff) {
          signal?.removeEventListener("abort", onAbort); // the turn ends now: that is no answer
          resolve({ approved: false, handedOff: true });
        }
      })
      .catch(() => finish({ approved: false }));
  });
}
