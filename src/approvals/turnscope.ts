import type { RunProvenance } from "./autojudge.ts";
import { LIMITS } from "../core/sanitize.ts";
import { kindOfKey } from "../core/ownerkey.ts";

// What the approval judge's provenance (autojudge.ts RunProvenance) says that the conversation's log cannot: which message STARTED this turn and when it arrived, or that nobody's did
// (a wake-up: the derived text it was given; a continuation of an approved call: what led to the asking turn). Everything the person and the assistant said around it the judge reads from the log itself,
// live (recentchat.ts). One scope per conversation, owned by that conversation's turns: the code that starts a turn says what it is (say / derive / carry) and when it ends (end); a run reads it
// (read) at every call, because a warm process is built before the message that uses it arrives. A run of another conversation, or a job, never reads it: it has its own provenance
// (RunOptions.provenance).
//
// The owner's message stays across turns; a group member's or a tenant's message is forgotten when its turn ends, so a later wake-up of that conversation never reads an old one as its provenance.

const cut = (t: string): string => (t.length > LIMITS.quote ? `${t.slice(0, LIMITS.quote)}…` : t); // a cut message says so: the judge must not approve a draft it cannot see in full

export class TurnScope {
  readonly key: string;
  readonly member: boolean; // a group or a tenant: not the owner's chat
  #last: { text: string; at: number; reacted?: { text: string; at: number } } | undefined;
  #carried: RunProvenance | null | undefined; // a continuation turn (handoff.ts): the provenance of the turn that asked, restored; nobody's new words
  #derived: Extract<RunProvenance, { kind: "derived" }> | undefined; // (a wake-up's gate-selected task: the person's standing instruction acted on later)

  constructor(key: string) {
    this.key = key;
    this.member = kindOfKey(key) !== "owner";
  }

  // A person's message starts a turn. `reactedTo`: for a reaction, the message that was reacted to (what the owner was answering), `reactedOn`: when it was sent (0: not in the log any more).
  // `arrivedAt`: when the message was SENT (a queued message arrives long before its turn starts); default: now.
  say(text: string, reactedTo?: string, reactedOn?: number, arrivedAt?: number): void {
    this.#derived = undefined;
    this.#carried = undefined;
    this.#last = { text, at: arrivedAt ?? Date.now(), ...(reactedTo !== undefined ? { reacted: { text: cut(reactedTo), at: reactedOn ?? 0 } } : {}) };
  }

  // An unattended turn of this conversation: the text a gate or the assistant wrote for it. Not anybody's own words.
  derive(by: "gate" | "assistant", text: string): void {
    this.#derived = by === "gate" ? { kind: "derived", by, of: this.member ? "member" : "owner", text } : { kind: "derived", by, text };
  }

  // A turn nobody wrote (the continuation of an approved call): the judge is told what led to the asking turn, never the code text that starts this one or the arguments in it.
  carry(p: RunProvenance | null): void { // null: the asking turn had none, so the judge has none and the call asks (never an older message of this scope)
    this.#carried = p;
  }

  // The turn is over.
  end(): void {
    this.#derived = undefined;
    this.#carried = undefined;
    if (this.member) this.#last = undefined;
  }

  read = (): RunProvenance | undefined => {
    if (this.#derived) return this.#derived;
    if (this.#carried !== undefined) return this.#carried ?? undefined;
    const l = this.#last;
    return l && { kind: this.member ? "member" : "owner", message: l.text, at: l.at, ...(l.reacted ? { reacted: l.reacted } : {}) };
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
