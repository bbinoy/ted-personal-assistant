import { foldEdits, kindIs, ledgerEntries, withoutDeleted, type Sent } from "../core/messages.ts";
import type { Recent } from "./approvalprompt.ts";
import { convIdOfKey, convPaths } from "../core/convpaths.ts";
import { isTenantKey, kindOfKey } from "../core/ownerkey.ts";
import { tailLine } from "../core/chatline.ts";
import { LIMITS } from "../core/sanitize.ts";
import { localTime } from "../core/timezone.ts";
import { mentions } from "../policy/mailview.ts";
import { speakerOf } from "../tenants/tenants.ts";

// THE CHAT THE APPROVAL JUDGE READS (the action judge, the question writer and the check): the conversation's own log, read live when it judges, oldest first, with the speaker and the
// time on each line, approval questions and their answers included (the answer to a question is a line like any other: it is logged on arrival, before it is looked at). The same lines a run
// is shown (core/chatline.ts); one message in full up to LINE characters, and one that is longer ends in a mark that says so (a draft the judge cannot read to its end is no draft it may approve);
// the whole block is bounded and the newest lines are kept. A conversation reads only its own log (convPaths): a group's lines carry the speaker's name, a friend's her name.
// `mark` says how much the people of the conversation have written (messages, reactions, edits, deletions): a verdict given on a chat that has changed since is stale (permissions.ts).
// `said`: the person's own words in the block, for the recipient check (a group has none here: only the member whose message started the turn counts, autojudge.ts).
// `showed`: for one address, a fact: whether a message of ours in the block showed it, when, and whether the person has written since. Nothing of ours counts as the person naming it.
const LINE = LIMITS.quote;
const BLOCK = 8000;
export interface ChatRead { text: string; mark: string; said: string; showed: (address: string) => string }
const writes = (m: Sent): boolean => !kindIs(m.kind, "said") && !kindIs(m.kind, "ledger");

export function readChat(key: string, now = Date.now()): ChatRead {
  const raw = ledgerEntries(convPaths(convIdOfKey(key)).messages);
  const who = speakerOf({ tenantId: isTenantKey(key) ? key.slice("tenant:".length) : undefined });
  const all = foldEdits(withoutDeleted(raw)).filter((m) => !kindIs(m.kind, "ledger"));
  const win: { m: Sent; line: string }[] = [];
  for (let n = 0, i = all.length - 1; i >= 0; i--) {
    const line = ((): string => { try { return tailLine(all[i]!, who, { max: LINE, label: true }); } catch { return ""; } })(); // (a line with a bad time is left out, it must not take the judge down)
    if (!line || (win.length && n + line.length > BLOCK)) { if (line) break; continue; }
    win.unshift({ m: all[i]!, line });
    n += line.length + 1;
  }
  const people = win.filter((w) => kindIs(w.m.kind, "inbound"));
  return {
    text: win.length ? `now: ${localTime(new Date(now).toISOString())}\n${win.map((w) => w.line).join("\n")}` : "",
    mark: `${raw.filter(writes).length}/${raw.findLast(writes)?.ts}`,
    said: kindOfKey(key) === "group" ? "" : people.map((w) => w.m.text).join("\n"),
    showed: (address) => {
      const at = win.findLastIndex((w) => kindIs(w.m.kind, "said") && mentions(w.m.text.slice(0, LINE).toLowerCase(), address));
      if (at < 0) return "no message in the chat above shows it";
      const later = win.slice(at + 1).filter((w) => kindIs(w.m.kind, "inbound"));
      return `shown in the assistant's ${win[at]!.m.kind === "approval" ? "approval question" : "message"} of ${localTime(win[at]!.m.at)}; ${later.length ? `the person wrote ${later.length} message(s) after it, the last at ${localTime(later.at(-1)!.m.at)}` : "the person has written nothing since"}`;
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
