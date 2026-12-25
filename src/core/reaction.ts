import { fence } from "./fence.ts";
import { OWNER } from "./settings.ts";

// The model may answer with an emoji reaction on the owner's message instead of (or before) a text,
// for acknowledgements that need no words: thanks, ok, a joke that landed. Its reply starts with
// "[[react: 👍]]". A model sometimes thinks aloud first: a marker that starts a later line starts the
// reply there, and what stands before it is its thinking, not sent. A marker is never sent as text.

const MARK = /\[\[react:\s*([^\]]{1,16}?)\s*\]\]/g;

export const isOneEmoji = (s: string) => {
  const parts = [...new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(s)];
  return parts.length === 1 && /\p{Extended_Pictographic}/u.test(s);
};

// { reaction, text }: the emoji to react with (if any) and what remains to be said. More than one paragraph before the marker is an answer, not a thought: it is kept.
export function splitReaction(reply: string): { reaction?: string; text: string } {
  const m = [...reply.matchAll(MARK)].find((x) => isOneEmoji(x[1]!));
  if (!m) return { text: reply };
  const rest = (s: string) => s.replace(MARK, (all, e: string) => (isOneEmoji(e) ? "" : all)).trim();
  const before = reply.slice(0, m.index);
  const words = rest(before);
  const after = rest(reply.slice(m.index + m[0].length));
  const ownLine = /(^|\n)[ \t]*$/.test(before);
  if (ownLine && after && !/\n\s*\n/.test(words)) return { reaction: m[1]!, text: after };
  return { reaction: m[1]!, text: [words, after].filter(Boolean).join(ownLine ? "\n\n" : " ") };
}

// What the owner said by reacting, for the approval judge's provenance: the reaction itself, never the text of the message it is on.
export const reactionMessage = (emoji: string): string => `${OWNER} reacted ${emoji}`;

// The prompt for a reaction the owner put on a message: what they reacted with, and the message
// (from the message log; it is fenced because it may quote mail). It carries no instruction on
// what to do: the model judges, and the owner's notes can tune it.
export function reactionPrompt(emoji: string, msg?: { at: string; kind: string; text: string }, journal?: readonly string[]): string {
  const about = msg
    ? `to this message of yours (${msg.kind}, sent ${msg.at.slice(0, 16).replace("T", " ")} UTC):\n${fence("reacted_message", msg.text)}`
    : "to a message that is no longer in your log (or to one of their own).";
  return `${reactionMessage(emoji)} ${about}${reactionJournal(journal)}`;
}

// The journal lines as a block for a prompt (data: they may quote mail); nothing when there are none.
export const reactionJournal = (lines?: readonly string[]): string => (lines?.length ? `\n\nWhat you did around that time, and why:\n${fence("journal", lines.join("\n"), 3000)}` : "");
