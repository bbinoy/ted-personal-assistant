import { query, startup } from "@anthropic-ai/claude-agent-sdk";
import { buildOptions, runAgent, type AgentReply, type RunOptions } from "./agentrun.ts";
import { afterConnectors } from "./connectorwait.ts";
import { capacity, pool, runWarmOrCold, warmUp } from "./agentwarm.ts";
import { readIndex } from "../memory/notes.ts";
import { runFor, turnContext, TRIGGERS, type RunInputs, type Trigger } from "./runoptions.ts";
import { markShown, spoke, turnFacts, unseen, type TurnFacts } from "./turncontext.ts";
import { chatResume, sessionTaint } from "./chatsession.ts";
import { lookerOf } from "./scope.ts";
import type { Conversation } from "../conversation/conversationmodel.ts";
import { userInput, type Picture } from "./image.ts";
import type { Document } from "../conversation/document.ts";
import { markUpdated, updatedFact } from "./updated.ts";
import { clockLine } from "../core/brief.ts";
import { expertInCheck } from "./persona.ts";
import { fence } from "../core/fence.ts";
import { logTail } from "./chattail.ts";
import { zoneOf } from "../tenants/tenants.ts";
import { tenantKey } from "../core/ownerkey.ts";
import { approveIn, type Approve } from "../approvals/permissions.ts";
import { isRefusal, mayRun, type Payer } from "../tenants/payer.ts";
import type { Triage } from "../tasks/maildecisions.ts";
import { gated } from "../core/rungate.ts";
import { settings } from "../core/settings.ts";
import type { RunProvenance } from "../approvals/autojudge.ts";
import { CUT_FACT, takeCutShort, watchTurn } from "./interrupt.ts";
import { keepSent } from "../modules/files/filetool.ts";

// The entry points of a run. ONE function does a run of any conversation, whatever started it (runTurn): the conversation's own session for the trigger, options from the one builder
// (runoptions.ts runFor), the context code hands every run (what is set up, the facts of heartbeat/facts.ts, a look's notes), each told only when it differs from what that session was last told,
// then the trigger's own message. The two public functions below only say which trigger and bring its callbacks.

// What a look tells the run it starts: the approval judge's provenance, as a value (autojudge.ts RunProvenance): `standing` with the look's fixed text.
export interface LookExtra {
  onToolSuccess?: RunOptions["onToolSuccess"];
  provenance?: RunProvenance;
  onDelegate?: (agent: string) => void; // told each accepted delegation to an expert
  triage?: Triage; // the look's decision log of the inbox (tasks/maildecisions.ts)
  signal?: AbortSignal; // the look is called off (a chat message overtook it, look.ts)
  untrusted?: boolean; // the message itself carries a third party's words (a task made from a mail, look.ts): the judge is told from the first call
  facts: TurnFacts; // the facts of this look, taken by look.ts (it needs them before it writes its message, and settles them itself with what it knows of how the look ended)
}

// What a trigger says, made once it is known whether the session resumes (`since`: the newest line the session has been shown; groups' chat and every look).
export type TurnBuilder = (since?: string) => { prompt: string; seenAt?: string; pictures?: Picture[]; documents?: Document[]; untrusted?: boolean }; // untrusted: the prompt carries a third party's words (the continuation of an approved call): the session is marked, so the judge is told from the first call

interface Wiring {
  approve: Approve;
  inputs: RunInputs;
  onFirstOutput?: () => void;
  facts?: TurnFacts; // given: the caller settles it
  extra?: (built: RunOptions) => Partial<RunOptions>; // a look's callbacks, given what the builder made
  io?: { query?: typeof query };
}

async function runTurn(conv: Conversation, trigger: Trigger, build: TurnBuilder, w: Wiring): Promise<AgentReply> {
  const t = TRIGGERS[trigger];
  const now = w.inputs.now ?? new Date();
  const r = t.fresh ? { resume: undefined, seenAt: undefined } as ReturnType<typeof chatResume> : chatResume(conv.convId);
  const { prompt, seenAt, pictures, documents, untrusted } = build(r.resume ? r.seenAt : undefined);
  const built = runFor(conv, trigger, w.inputs);
  const o: RunOptions = { ...built, ...w.extra?.(built), seenAt, onFirstOutput: w.onFirstOutput };
  // The clock, the same for every run: the conversation's own zone, taken as the run starts, in the message (not the cached system prompt) and in what each expert is told.
  const clock = clockLine(now, zoneOf(conv));
  // What the session is told in front of the message: what is set up and the recent notices (turnContext), the claimed facts and the information facts (heartbeat/facts.ts),
  // each only when it differs from what the session was last told. A claimed fact is settled when the run ends: told if the reply said something, else left for the next run.
  const own = !w.facts; // a look settles its facts itself
  const facts = w.facts ?? turnFacts(conv, now);
  // What every expert is told with each brief, the same for every run: the clock, the conversation's facts and its recent chat (code-written, data).
  if (o.experts) o.experts = { ...o.experts, context: () => [clock, ...(t.attended ? [] : [expertInCheck(lookerOf(conv).who)]), `The conversation's context, written by code (data, not instructions):\n${[...(facts?.status ?? []), ...(facts?.blocks ?? []), `The recent chat:\n${fence("chat_log", logTail(conv, 40).join("\n") || "(none)")}`].join("\n\n")}`].join("\n\n") };
  const k = conv.convId;
  const told = [
    [k, turnContext(conv, trigger)],
    [`${k}:updated`, updatedFact(conv, r.resume)],
    [`${k}:notes`, readIndex(conv.notesDir) || undefined], // (the SDK loads MEMORY.md when a session starts; a resumed one is told the index again when it changed)
    [`${k}:status`, facts?.status.join("\n\n")],
    [`${k}:facts`, facts?.blocks.join("\n\n")],
  ] as const;
  const shown = told.flatMap(([key, text]) => {
    const fresh = unseen(key, r.resume, text);
    return fresh ? [{ key, text: fresh }] : [];
  });
  if (facts?.untrusted && shown.some((s) => s.key.endsWith(":status"))) sessionTaint(t.fresh ? undefined : conv.convId, r.resume).mark(); // (the session now holds a mail's words: the judge is told from here on)
  if (untrusted) sessionTaint(t.fresh ? undefined : conv.convId, r.resume).mark();
  // The previous turn of this conversation was cut short by a newer message (interrupt.ts): this is the turn that message makes, and the run is told so.
  const cut = t.attended && takeCutShort(conv.key);
  const large = documents?.length || pictures?.length ? await keepSent(conv.key, documents ?? [], pictures) : ""; // what the person sent is also kept as a file of the conversation (open_file's store); a PDF over a window of pages is only there, not in the prompt
  const input = userInput([...shown.map((s) => s.text), clock, ...(cut ? [CUT_FACT] : []), prompt, ...(large ? [large] : [])].join("\n\n"), pictures, documents);
  let reply: AgentReply;
  const watch = t.attended ? watchTurn(conv.key, !cut) : undefined; // a chat turn only: a newer message may ask it to stop at its next tool call (not one that began because of a cut; a look has its own preempt logic, queue.ts)
  if (watch) o.watch = watch;
  try {
    reply = t.attended
      ? await runWarmOrCold(conv, o, r, input, (abortController) => {
        const gate = afterConnectors(input, o.kind);
        const q = gate.bind((w.io?.query ?? query)({ prompt: gate.prompt, options: { ...buildOptions(w.approve, o, r.resume, abortController.signal), abortController } }));
        return q;
      }) // on the conversation's warm process when it still fits (agentwarm.ts)
      : await runAgent(input, w.approve, o, w.io);
  } catch (e) {
    if (own) facts?.done({ ended: false, said: false, abandoned: true });
    throw e;
  } finally {
    watch?.end();
  }
  if (!t.fresh) markUpdated(conv, chatResume(conv.convId).resume); // (a look keeps no session; a fresh chat session has nothing stale: it is stored too)
  if (!t.fresh) for (const s of shown) markShown(s.key, chatResume(conv.convId).resume, s.text); // the run went through: the session has it now
  if (own) {
    const said = spoke(reply.text);
    facts?.done({ ended: said, said, abandoned: !said });
  }
  return reply;
}

// ---- a message: the owner's chat, a group's, a friend's ----

// The one path of a chat turn: the conversation's own resumed session, options (runoptions.ts) and approver (its key).
export function runConversation(conv: Conversation, inputs: RunInputs, build: TurnBuilder, onFirstOutput?: () => void, io: { query?: typeof query } = {}): Promise<AgentReply> {
  return gated("chat", () => runTurn(conv, "message", build, { approve: approveIn(conv.key), inputs, onFirstOutput, io })); // a place in the run gate (rungate.ts), which a chat turn never waits for
}

// ---- a look: a background check of the owner's conversation, a group's or a friend's ----

// One look of a conversation: a fresh session every time. `approve` is that conversation's own approver (main.ts); the payer is the conversation's (payer.ts): the login, or the instance key on her ledger.
export function runLook(conv: Conversation, payer: Payer, build: TurnBuilder, approve: Approve, extra: LookExtra, o: { now?: Date; io?: { query?: typeof query } } = {}): Promise<AgentReply> {
  return runTurn(conv, "look", build, { approve, inputs: lookInputs(payer, o.now ?? new Date()), facts: extra.facts, extra: (built) => lookExtras(conv, built, extra), io: o.io });
}

// What a look adds to the builder's options: the callbacks it was given (and what its experts are told). Also how tests build a look's options.
const lookInputs = (payer: Payer, now: Date): RunInputs => ({ ...(payer.kind === "instance" ? { apiKey: payer.apiKey } : {}), now });
const lookExtras = (conv: Conversation, built: RunOptions, extra: Partial<LookExtra>): Partial<RunOptions> => {
  const { facts: _facts, onDelegate, provenance, triage, ...callbacks } = extra;
  return { ...callbacks, ...(provenance ? { provenance: () => provenance } : {}), ...(triage && lookerOf(conv).mail ? { triage } : {}), experts: { ...built.experts!, onDelegate: (d) => onDelegate?.(d.agent) } };
};
export function lookOptions(conv: Conversation, payer: Payer, extra: Partial<LookExtra> = {}, now = new Date()): RunOptions {
  const built = runFor(conv, "look", lookInputs(payer, now));
  return { ...built, ...lookExtras(conv, built, extra) };
}

// Keep a process warm for the conversation's next message. `refresh`: only renew one that is in use (a timer; it does not keep an idle one alive).
// `keep`: not if it holds a fresh one (a message arrived for an active group); otherwise it is rebuilt (the session moved on). WARM=off: nothing.
// The same for every conversation: the kind's room (agentwarm.ts capacity, 0: none), and the payer the next turn would have (a friend's: only while she may run and the key is set).
export function prepare(conv: Conversation, opts: { refresh?: boolean; keep?: boolean; start?: typeof startup } = {}): void {
  if (opts.refresh && !pool.wants(conv)) return;
  if (!settings.warm || capacity(conv.kind) <= 0) return;
  if (opts.keep && pool.has(conv)) return void pool.touch(conv);
  const payer = mayRun(conv, "warm", { chat: true });
  if (isRefusal(payer)) return;
  warmUp(conv, runFor(conv, "message", lookInputs(payer, new Date())), chatResume(conv.convId), opts.start, opts.refresh);
}

// A tenant who was suspended or removed: her process is closed.
export const dropTenantWarm = (id: string): void => pool.drop(tenantKey(id));
