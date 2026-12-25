import { foldEdits, kindIs, ledgerEntries, withoutDeleted, type Sent } from "../core/messages.ts";
import type { Recent } from "./approvalprompt.ts";
import { convIdOfKey, convPaths } from "../core/convpaths.ts";
import { kindOfKey } from "../core/ownerkey.ts";
import { LIMITS } from "../core/sanitize.ts";
import { localTime } from "../core/timezone.ts";
import { mentions } from "../policy/mailview.ts";

// THE CHAT THE APPROVAL JUDGE READS (the action judge, the question writer and the check): the conversation's own log, read live when it judges, oldest first, approval questions and their
// answers included (an answer is logged on arrival, before it is looked at). One JSON object per line, {at, from, kind?, text}: `from` is set by code alone ("person" in a private chat, "member"
// in a group, "assistant", "code" for the journal's own lines), so a message that quotes a mail, or a member's profile name, cannot pose as another speaker; newlines stay escaped inside `text`.
// `kind` marks an approval question, a reaction, an edit (shown beside the original, never folded into it: an edit is never an answer and names no recipient) and a journal line. A deleted message
// is gone. The journal lines shown are the last few of outward actions (mail, calendar), so a yes already used can be seen to have been used. One message in full up to LINE characters, and one
// that is longer says it is cut inside its text (a draft the judge cannot read to its end is no draft it may approve); the block is bounded and the newest lines are kept. A conversation reads only
// its own log (convPaths).
// `mark` says how much the people of the conversation have written (messages, reactions, edits, deletions): a verdict given on a chat that has changed since is stale (permissions.ts).
// `people`: some line of the log is a person's; with none there is nothing to judge a request against. `showed`: for one address, a fact: whether the person wrote it (in a group: a member), whether a
// message of ours showed it, when, and whether they wrote since. Nothing of ours counts as the person naming it.
const LINE = LIMITS.quote;
const BLOCK = 8000;
const OUTWARD = 5; // journal lines of outward actions shown (mail, calendar)
export interface ChatRead { text: string; mark: string; people: boolean; showed: (address: string) => string }
// Has a person of this private conversation written (a message, a reaction, an edit) since the message with this timestamp? Read from the log, as `mark` is.
export const wroteSince = (key: string, ts: number): boolean => ledgerEntries(convPaths(convIdOfKey(key)).messages).some((m) => !kindIs(m.kind, "said") && !kindIs(m.kind, "ledger") && m.ts > ts);
const writes = (m: Sent): boolean => !kindIs(m.kind, "said") && !kindIs(m.kind, "ledger");

export function readChat(key: string, now = Date.now()): ChatRead {
  const group = kindOfKey(key) === "group";
  const raw = ledgerEntries(convPaths(convIdOfKey(key)).messages);
  const live = withoutDeleted(raw).filter((m) => m.kind !== "delete");
  const acts = new Set(live.filter((m) => m.kind === "journal" && (m.cat === "mail" || m.cat === "calendar")).slice(-OUTWARD));
  const win: { m: Sent; line: string }[] = [];
  for (let n = 0, i = live.length - 1; i >= 0; i--) {
    const m = live[i]!;
    if (kindIs(m.kind, "ledger") && !acts.has(m)) continue;
    const from = m.kind === "journal" ? "code" : kindIs(m.kind, "said") ? "assistant" : group ? "member" : "person";
    const kind = ["approval", "reaction", "edit", "journal"].includes(m.kind) ? m.kind : undefined;
    const text = m.text.length > LINE ? `${m.text.slice(0, LINE)}… [cut: ${m.text.length - LINE} more characters]` : m.text;
    let line: string;
    try { line = JSON.stringify({ at: localTime(m.at), from, ...(kind ? { kind } : {}), text }); } catch { continue; } // (a line with a bad time is left out, it must not take the judge down)
    if (win.length && n + line.length > BLOCK) break;
    win.unshift({ m, line });
    n += line.length + 1;
  }
  const at = (m: Sent): string => localTime(m.at);
  return {
    text: win.length ? `now: ${localTime(new Date(now).toISOString())}\n${win.map((w) => w.line).join("\n")}` : "",
    mark: `${raw.filter(writes).length}/${raw.findLast(writes)?.ts}`,
    people: raw.some((m) => kindIs(m.kind, "inbound")),
    showed: (address) => {
      const find = (flag: "inbound" | "said") => win.findLastIndex((w) => kindIs(w.m.kind, flag) && mentions(w.m.text.slice(0, LINE).toLowerCase(), address));
      const theirs = find("inbound");
      const ours = find("said");
      const parts = [
        ...(theirs >= 0 ? [`${group ? "a member" : "the person"} wrote it in a message of ${at(win[theirs]!.m)}`] : []),
        ...(ours >= 0 ? [`shown in the assistant's ${win[ours]!.m.kind === "approval" ? "approval question" : "message"} of ${at(win[ours]!.m)}; ${(() => { const later = win.slice(ours + 1).filter((w) => kindIs(w.m.kind, "inbound")); return later.length ? `${group ? "members" : "the person"} wrote ${later.length} message(s) after it, the last at ${at(later.at(-1)!.m)}` : `${group ? "no member" : "the person"} has written nothing since`; })()}`] : []),
      ];
      return parts.join("; ") || "no message in the chat above shows it";
    },
  };
}

// The last few lines of a private chat (the owner's, or a friend's: `logFile`) for the answer task (approvalprompt.ts): what the person said and what the assistant told them, oldest first.
// Approval questions themselves are left out (that task gets the open ones separately), and so is the message being judged (it is already in the log by then).
const isAssistant = (kind: string) => kindIs(kind, "said") && kind !== "approval";

function recentChat(current?: string, keep = 5, logFile?: string): Recent[] {
  const lines = foldEdits(withoutDeleted(ledgerEntries(logFile)))
    .filter((m) => kindIs(m.kind, "inbound") || isAssistant(m.kind))
    .map((m): Recent => ({ from: kindIs(m.kind, "inbound") ? "owner" : "assistant", text: m.text }));
  const last = lines[lines.length - 1];
  if (current !== undefined && last?.from === "owner" && last.text === current) lines.pop();
  return lines.slice(-keep);
}

// The same for the conversation a question is asked in: every private one-to-one chat reads its own log (convPaths: the owner's, a friend's folder), so a friend's approval
// prompt knows what she just said as the owner's does. A group has none by rule (its members' words are not one person's request), and a conversation never reads
// another's log, so one person's words never reach another's approval prompt.
export function recentIn(key: string, current?: string): Recent[] {
  return kindOfKey(key) === "group" ? [] : recentChat(current, 5, convPaths(convIdOfKey(key)).messages);
}

// When did Ted last say anything in this conversation (the timestamp of his newest message of any kind, a question included)? An unquoted "yes" answers a question only if it is
// that message (approvals.ts); `skip`: timestamps left out (a registration question). undefined: nothing logged or the log cannot be read (the caller then fails closed). Every chat, a group and a friend's too, has its own log.
export function latestSaid(key: string, skip: ReadonlySet<number> = new Set()): number | undefined {
  const said = ledgerEntries(convPaths(convIdOfKey(key)).messages).filter((m) => kindIs(m.kind, "said") && !skip.has(m.ts));
  return said[said.length - 1]?.ts;
}
