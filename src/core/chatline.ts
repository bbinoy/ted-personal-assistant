import { parseWake, type Sent } from "./messages.ts";
import { LIMITS } from "./sanitize.ts";
import { localTime } from "./timezone.ts";
import { OWNER, settings } from "./settings.ts";

// Pure: one log line as the model reads it. The ledger shows up as what Ted did and planned. `who` is the person in the chat (speakerOf). `max`: a longer cap for a reader that needs
// whole messages (the approval judge's chat, approvals/recentchat.ts): a message over it ends in a mark that says so. `label`: an approval question says it is one.
export function tailLine(m: Sent, who: string = OWNER, o: { max?: number; label?: boolean } = {}): string {
  const t = `[${localTime(m.at)}]`;
  if (m.kind === "wake") {
    const w = parseWake(m.text);
    return w ? `${t} (you looked and planned to look again at ${localTime(w.next)})` : `${t} (you looked)`;
  }
  const all = m.text.replace(/\n+/g, " / ");
  const cap = o.max ?? LIMITS.line;
  const flat = o.max && all.length > cap ? `${all.slice(0, cap)}… [cut: ${all.length - cap} more characters]` : all.slice(0, cap);
  if (m.kind === "action") return `${t} (you acted without posting: ${flat})`;
  if (m.kind === "journal") return `${t} (you did: ${flat})`; // one line per action, with why (core/events.ts); the look reads what it already did and does not repeat it
  if (m.kind === "owner") return `${t} ${who}: ${flat}`;
  if (m.kind === "member" || m.kind === "reaction" || m.kind === "delete") return `${t} ${flat}`;
  if (m.kind === "edit") return `${t} (an edit of an earlier message, not a new one) ${flat}`;
  return `${t} ${settings.assistant}${o.label && m.kind === "approval" ? " (approval question)" : ""}: ${flat}`;
}

