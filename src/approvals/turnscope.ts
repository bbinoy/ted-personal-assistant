import type { RunProvenance } from "./autojudge.ts";
import { LIMITS } from "../core/sanitize.ts";
import { kindOfKey } from "../core/ownerkey.ts";
import { agoText } from "../core/timezone.ts";

// What a conversation's turn is known to have been asked, for the approval judge's provenance (autojudge.ts RunProvenance): the person's message that started the
// turn and the two before it (a send is judged against what was said about it, which may have been a message ago: "reply to Silvan that Tuesday works" ... "send it"),
// what the assistant last told the owner in chat (so that a plain "yes, send" is read against it; never consent by itself), or, for an unattended turn of the
// conversation (a wake-up), the derived text it was given. One scope per conversation, owned by that conversation's turns: the code that starts a turn says what
// it is (say / derive) and when it ends (end); a run reads it (read) at every call, because a warm process is built before the message that uses it arrives. A run of
// another conversation, or a job, never reads it: it has its own provenance (RunOptions.provenance). The judge's prompt is written from this value in code.
//
// The owner's messages stay across turns (the recent ones are context for a short reply); a group member's or a tenant's message is forgotten when its turn ends, so a later
// wake-up of that conversation never reads an old one as its provenance.

const KEEP = 3;
const cut = (t: string): string => (t.length > LIMITS.quote ? `${t.slice(0, LIMITS.quote)}…` : t); // a cut message says so: the judge must not approve a draft it cannot see in full

export class TurnScope {
  readonly key: string;
  readonly member: boolean; // a group or a tenant: not the owner's chat
  #recent: { text: string; at: number; reactedOn?: number }[] = []; // reactedOn: for a reaction, when the message it was on was sent (0: not in the log any more)
  #wroteAt = 0; // the person's newest message of any kind (an answer to a question included), when it arrived
  #ledAt: number | undefined; // when the message that leads this turn arrived on this machine (not when it was sent)
  #said = "";
  #repliedTo = ""; // the assistant message as it stood when the person's message arrived: the one they answer. Unlike #said, a message the run sends mid-turn never changes it (the recipient floor reads this)
  #carried: RunProvenance | null | undefined; // a continuation turn (handoff.ts): the provenance of the turn that asked, restored; nobody's new words
  #derived: Extract<RunProvenance, { kind: "derived" }> | undefined; // (a wake-up's gate-selected task: the person's standing instruction acted on later)

  constructor(key: string) {
    this.key = key;
    this.member = kindOfKey(key) !== "owner";
  }

  // A person's message starts a turn. `assistantSaid`: for a reaction, the message that was reacted to (what the owner was answering).
  // `reactedOn`: for a reaction, when that message was sent. A reaction answers only the message it was on: once the person has written since, the judge is told so.
  // `arrivedAt`: when the message was SENT (a queued message arrives long before its turn starts); default: now.
  say(text: string, assistantSaid?: string, reactedOn?: number, arrivedAt?: number): void {
    this.#derived = undefined;
    this.#carried = undefined;
    this.#recent = [...this.#recent, { text, at: arrivedAt ?? Date.now(), ...(reactedOn !== undefined ? { reactedOn } : {}) }].slice(-KEEP);
    if (assistantSaid !== undefined) this.#said = cut(assistantSaid);
    this.#repliedTo = this.#said;
  }

  // A message of the person's leads the turn that is starting: when it arrived here. undefined: none does (a reaction, a continuation, a gate's turn). A question asked before
  // then no longer blocks asking about the same call again (permissions.ts).
  ledBy(at: number | undefined): void {
    this.#ledAt = at;
  }

  ledAt = (): number | undefined => this.#ledAt;

  // The person wrote something (a message that answered an open question too): the pipeline says so on arrival.
  wrote(at = Date.now()): void {
    this.#wroteAt = at;
  }

  // An unattended turn of this conversation: the text a gate or the assistant wrote for it. Not anybody's own words.
  derive(by: "gate" | "assistant", text: string): void {
    this.#derived = by === "gate" ? { kind: "derived", by, of: this.member ? "member" : "owner", text } : { kind: "derived", by, text };
  }

  // What the assistant last told the owner in chat (a draft it showed, a plan it announced).
  assistantSaid(text: string): void {
    this.#said = cut(text);
  }

  // A turn nobody wrote (the continuation of an approved call): the judge is told what led to the asking turn, never the code text that starts this one or the arguments in it.
  carry(p: RunProvenance | null): void { // null: the asking turn had none, so the judge has none and the call asks (never an older message of this scope)
    this.#carried = p;
  }

  // The turn is over.
  end(): void {
    this.#derived = undefined;
    this.#carried = undefined;
    this.#ledAt = undefined;
    if (this.member) this.#recent = [];
  }

  // A reaction line, with a note when the person has written since the message it was on (code-built, for the judge).
  #shown(m: { text: string; reactedOn?: number }, now: number): string {
    if (m.reactedOn === undefined || this.#wroteAt <= m.reactedOn) return m.text;
    const on = m.reactedOn === 0 ? "an older message" : `a message from ${agoText(now - m.reactedOn)}`;
    return `${m.text} [a reaction answers only the message it was on: this one was on ${on}, and the owner has written since]`;
  }

  // When the person's newest message of this turn arrived (ms), for the journal's "your message at 09:12" (approvals/journalrender.ts); undefined when there is none.
  lastSaidAt = (): number | undefined => this.#recent.at(-1)?.at;

  read = (now = Date.now()): RunProvenance | undefined => {
    if (this.#derived) return this.#derived;
    if (this.#carried !== undefined) return this.#carried ?? undefined;
    const last = this.#recent.at(-1);
    if (last === undefined) return undefined;
    return this.member ? { kind: "member", message: last.text, ...(this.#said ? { assistantSaid: this.#said } : {}), ...(this.#repliedTo ? { repliedTo: this.#repliedTo } : {}) } : { kind: "owner", message: this.#shown(last, now), earlier: this.#recent.slice(0, -1).map((m) => this.#shown(m, now)), assistantSaid: this.#said || undefined, ...(this.#repliedTo ? { repliedTo: this.#repliedTo } : {}) };
  };
}

const scopes = new Map<string, TurnScope>();
export const scopeOf = (key: string): TurnScope => scopes.get(key) ?? scopes.set(key, new TurnScope(key)).get(key)!;

// Run `fn` as an unattended turn of the conversation with derived provenance (a wake-up: the gate's task).
export async function derivedTurn<T>(key: string, by: "gate" | "assistant", text: string, fn: () => Promise<T>): Promise<T> {
  const scope = scopeOf(key);
  scope.derive(by, text);
  try {
    return await fn();
  } finally {
    scope.end();
  }
}
