import { noticeFor } from "../tenants/errors.ts";
import { tenantById, tenantContext } from "../tenants/tenants.ts";
import type { Gate } from "./gate.ts";
import type { RunProvenance } from "../approvals/autojudge.ts";
import type { Runner } from "./group.ts";
import { friendSponsorOf } from "./groupstore.ts";
import { FILE as OWNER_LOG, type Extra, type Kind } from "../core/messages.ts";
import { NOTES_DIR } from "../memory/notes.ts";
import { type Picture } from "../run/image.ts";
import { type Document } from "./document.ts";
import { tenantKey } from "../core/ownerkey.ts";
import type { LateWhy } from "./replay.ts";
import { convPaths, friendConvId, groupConvId, OWNER_CONV, type ConvId } from "../core/convpaths.ts";
import { clean, LIMITS, oneLine } from "../core/sanitize.ts";
import { type Timing } from "../core/timing.ts";
import type { Deadline } from "../core/deadline.ts";
import type { SynthLimits } from "@ted-assistant/speech/tts";
import type { IncomingDeletion, IncomingMessage, IncomingReaction, Messenger, OutgoingAttachment, Quote, Target } from "@ted-assistant/messenger";

// What a conversation is (the owner's chat or a group: data, never built by hand) and the types the pipeline (conversation.ts) works with.

export interface Conversation {
  readonly kind: "owner" | "group" | "tenant";
  readonly key: string; // queue key
  readonly convId: ConvId; // its folder: conversations/<convId>/ (core/convpaths.ts); for a group not its id
  readonly groupId?: string; // the group; unset: the owner's chat or a tenant's
  readonly tenantId?: string; // a tenant's chat (tenants.ts): her id
  readonly sponsor?: string; // a group a friend sponsors (groupstore.ts sponsorOf): her tenant id. It is billed to her, limited to her capabilities and private to her like her own chat; unset: the owner's (or any other conversation)
  readonly target?: Target; // where this conversation's messages go (the messenger's opaque target): the group id, directTarget(account id) for a tenant; unset: the owner's chat
  readonly direct: boolean; // a private one-to-one chat (the owner's or a tenant's): one person, always answered, her messages are her own
  readonly logFile: string; // this conversation's message log
  readonly notesDir: string; // this conversation's notes (the SDK auto-memory folder; the only place its file tools may write)
  readonly threadAlways: boolean; // an answer to someone who addressed us is always threaded under it
  readonly noticeEveryMs: number; // at most one error notice per this long (0: always)
  readonly notice: (e: unknown) => string | undefined; // what a failed turn says in words, if anything (tenants/errors.ts refusal)
}

const OWNER_CONVERSATION: Conversation = Object.freeze({
  kind: "owner",
  key: "owner",
  convId: OWNER_CONV,
  direct: true,
  logFile: OWNER_LOG,
  notesDir: NOTES_DIR,
  threadAlways: false,
  noticeEveryMs: 0,
  notice: noticeFor("owner"), // tells the owner where to look
});

export const owner = (): Conversation => OWNER_CONVERSATION;

// Not the group's folder itself: groupDir() (groupstore.ts) creates it, and a Conversation is only data.
export const group = (groupId: string): Conversation => {
  const convId = groupConvId(groupId);
  const p = convPaths(convId);
  return Object.freeze({
    kind: "group",
    key: groupId,
    convId,
    groupId,
    get sponsor() {
      return friendSponsorOf(groupId); // (read at use: the first message of a group is routed before its sponsor is recorded)
    },
    target: groupId,
    direct: false,
    logFile: p.messages,
    notesDir: p.notes,
    threadAlways: true, // a group scrolls: say whom you answer
    noticeEveryMs: 10 * 60_000, // a failure is reported at most this often per group
    notice: noticeFor("group"), // nobody there should be sent to a terminal
  });
};

// A tenant's private chat (tenants.ts): the group isolation machinery with one person in it. Her own folder (notes, history, session, ledger), her own
// queue and warm process, answered always like the owner's chat; never the owner's data (source "group"). Unknown id: throws, a Conversation is only made for someone registered.
export const tenant = (id: string): Conversation => {
  const rec = tenantById(id);
  if (!rec) throw new Error("not a tenant");
  const ctx = tenantContext(rec);
  return Object.freeze({
    kind: "tenant",
    key: tenantKey(id),
    convId: friendConvId(id),
    tenantId: id,
    target: ctx.target,
    direct: true,
    logFile: ctx.logFile,
    notesDir: ctx.notesDir,
    threadAlways: false,
    noticeEveryMs: 5 * 60_000, // she is waiting: told promptly, but not once per message of a flood
    notice: noticeFor("friend"), // no terminals, no logs
  });
};

// ---- what a conversation may do: capabilities.ts capabilitiesOf (its record, the instance's switches and what is set up), not its kind ----
// (the `login` capability says it runs on the instance's own Claude login; speakerOf and zoneOf: tenants/tenants.ts)

// A message with its picture or document, once prepared (the bytes go to the model for this turn; keepSent in modules/files also keeps them as a file of the conversation; src/run/image.ts).
export type Held = IncomingMessage & { voice?: boolean; picture?: Picture; document?: Document; edit?: { before?: string } }; // voice: the text is a transcript of a voice message (set by hear); edit: an edit of a message that was answered already, with the version it replaces

export type Incoming = { type: "message"; m: IncomingMessage } | { type: "reaction"; r: IncomingReaction } | { type: "deletion"; d: IncomingDeletion };

// What a message is while it waits for its turn (the burst, the queue): the message once prepared, plus what every conversation's turn needs of it. `line`: how it reads in the history (a voice
// message is marked, a picture has its caption); `said`: the same labelled with whoever said it, at full length (a group's turn answers this); `continuation`: not a message at all but the code-written turn for a call the person approved (or a reply to re-propose from), with the provenance of the turn that asked; it has no author, quote or timestamp to answer; `late`: it was found in the log after a restart or a lifted usage limit (replay.ts), written at `at`; `acted`: the run that died had already done something.
export type Entry = Held & { line: string; said: string; author?: string; arrivedAt: number; late?: { at: string; acted?: true; why?: LateWhy }; reaction?: { emoji: string; on: string; journal?: string[] }; continuation?: { provenance?: RunProvenance } };
// When this person's message arrived on this machine, for turnscope.ts ledBy (a replayed one: when it was first logged); a reaction is no message.
export const heardAt = (e: Entry): number | undefined => (e.reaction ? undefined : e.late ? Date.parse(e.late.at) : e.arrivedAt);

// What a group's turn is made of beyond the shared pipeline.
export interface GroupDeps {
  recent?: (conv: Conversation) => string[]; // the tail of that history, for the gate (default chattail.ts logTail)
  context?: (groupId: string, since?: string) => { lines: string[]; seenAt?: string }; // what the run is shown (default: the group's log)
  run?: Runner; // default: the real run (group.ts realRunner)
  gate?: Gate;
  warm?: (conv: Conversation, afterTurn: boolean) => void; // keeps a warm model process ready for the group (default: the real one, unless a test supplies its own runner)
}

// What one run needs. The intake's turn row (intake.ts WAYS) builds it.
export interface RunHooks {
  firstOutput: () => void; // the model produced its first message (timing only)
}

export interface Turn {
  run: (hooks: RunHooks) => Promise<{ text: string; costUsd?: number }>;
  timing?: Timing; // the burst's timing, logged as one line when the turn ends (timing.ts)
  target?: { author: string; timestamp: number }; // the message to react to (and to show status icons on)
  threadUnder?: Quote; // what a threaded answer quotes
  hadQuote?: boolean; // the message was itself a reply: thread the answer
  announce: boolean; // somebody is waiting: a failure is explained to them
  stamps?: number[]; // the timestamps of the lines this turn answers: if it times out they are replayed once (replay.ts)
  late?: boolean; // the turn is itself a replay (replay.ts): if it fails it is not replayed again
  reaction?: boolean; // the turn answers a reaction: no typing, no status icons, no apology
  background?: boolean; // nobody wrote: a wake-up (wake.ts). Like a reaction, no typing, icons or apology; the answer is still compacted after
  voiceIn?: boolean; // the message answered is a voice note: a spoken reply is likely, so the voice server is started now (delivery.ts)
  kind?: Kind; // how the reply is logged (default "chat"); the owner's wake-ups are "notice", which the chat is told about
}

export interface TurnResult {
  spoke: boolean; // something was said (words or voice)
  error?: unknown;
  noticed?: boolean; // the failure was explained in the conversation
}

export interface PipelineDeps {
  messenger: Pick<Messenger, "capabilities" | "self" | "react" | "typing" | "markRead">; // `self`: the author of messages of ours that a reaction points at
  out: {
    reply(text: string, opts?: { plain?: boolean; quote?: Quote; kind?: Kind; target?: Target }): Promise<number>;
    replyPlain(text: string, kind?: Kind): Promise<number>;
    sendVoice(file: string, spoken: string, target?: Target): Promise<number>;
    sendAttachment(attachment: OutgoingAttachment, caption: string, opts?: { quote?: Quote; kind?: Kind; target?: Target }): Promise<number>;
  };
  record: (target: Target, kind: Kind, ts: number, text: string, extra?: Extra) => void; // into that conversation's log (target: a group id, a person's direct target for a tenant, none for the owner)
  run: (conv: Conversation, prompt: string, ownerMessage: string, pictures?: Picture[], hooks?: RunHooks, documents?: Document[], reactedTo?: string, reactedAt?: number, arrivedAt?: number, continuation?: { provenance?: RunProvenance }) => Promise<{ text: string; costUsd?: number }>; // one turn of a private chat (the owner's, a tenant's: for her the gates, her key, the run, the disclosure; tenantrun.ts)
  picture: (m: IncomingMessage) => Promise<Picture>; // throws a sentence the sender can be told
  longText?: (m: IncomingMessage) => Promise<{ text: string; cut: boolean } | undefined>; // the full text of a long message (the messenger's attachment, by id only); undefined when it cannot be read
  document: (m: IncomingMessage) => Promise<Document>; // a PDF or a text file (src/conversation/document.ts); throws a sentence the sender can be told, also for a kind of file that is not supported
  transcript: (m: IncomingMessage, conv: Conversation) => Promise<string>; // throws a sentence the sender can be told
  speech: { ready: () => boolean; warm?: (conversation: string) => void; synth: (words: string, conversation: string, limits?: SynthLimits) => Promise<string>; foreign: (words: string, conversation: string) => Promise<string | undefined>; timeoutMs?: number; deadline?: (ms: number) => Deadline }; // spoken replies: local TTS, a file
  approvals: { answer: (text: string, working: () => void, quote: { timestamp: number } | undefined, deps: undefined, ctx: { scope: string; by?: string; voice?: boolean }) => Promise<{ outcome: "none" | "approved" | "modified" | "declined" | "feedback" | "clarify"; changes?: { field: string; value: unknown }[]; reply?: string }>; answerReaction: (emoji: string, ts: number, scope: string, by?: string) => string };
  vouch: (groupId: string) => Promise<boolean>; // is this group's sponsor (the owner, or a friend who may add us to her groups) in it?
  isOwner: (who: { from: string; fromUuid?: string }) => boolean;
  group?: GroupDeps; // what a group's answer decision and turn are made of (group.ts); the defaults are the real ones, a test supplies its own
  compact?: (conv: Conversation, mode: "urgent") => Promise<void>; // after an answer is out, only if the conversation grew far past the limit; the next message waits for it. Every conversation (quiet-time compaction is the heartbeat's, wake.ts)
  afterTurn?: (conv: Conversation) => void; // after any turn, success or not (the owner: warm up the process for the next message)
  now?: () => number;
  wait?: (ms: number) => Promise<void>; // the settling pause (tests)
  settleMs?: () => number; // how long a burst must be quiet before it is answered (default: queue.ts SETTLE_MS)
  settleMaxMs?: () => number; // the longest a burst may wait since its first message, however long it keeps going (default: queue.ts SETTLE_MAX_MS)
}

// What a settled burst hands its owner: whether a newer message has taken over, and the one queued run that takes every
// message gathered by the time the run starts (oldest first).
export interface Batch<T> {
  stale: () => boolean;
  timing: Timing; // this burst's timing; zero is the arrival of its newest message
  run: (job: (items: T[]) => Promise<void>) => Promise<void>;
}

// A message as it comes in from the messenger, cleaned: text (also a picture's caption), the sender's name and the quoted text.
export const cleanIncoming = (m: IncomingMessage): IncomingMessage => ({
  ...m,
  text: clean("message", m.text, { max: LIMITS.message }),
  ...(m.fromName ? { fromName: oneLine("group member name", m.fromName, LIMITS.name) } : {}),
  ...(m.quote ? { quote: { ...m.quote, text: clean("quoted message", m.quote.text, { max: LIMITS.quote }) } } : {}),
});
