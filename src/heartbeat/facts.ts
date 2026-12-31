import { ledgerEntries, withoutDeleted, type Sent } from "../core/messages.ts";
import { forgetLapsed, lapsedIn, openCount, type Lapsed } from "../approvals/approvals.ts";
import { convDb } from "../core/convdb.ts";
import { OWNER, settings } from "../core/settings.ts";
import { zoneOf } from "../tenants/tenants.ts";
import { told } from "../core/told.ts";
import { emitRecord } from "../core/events.ts";
import { auditSource } from "../core/runkind.ts";
import type { Conversation } from "../conversation/conversation.ts";
import { fence } from "../core/fence.ts";
import { dayAt, dayIn, timeIn } from "../core/timezone.ts";
import { PLUGIN } from "../core/preset.ts";
import { takeWelcome } from "../core/welcome.ts";
import { lookerOf } from "../run/scope.ts";
import { resultText } from "../modules/browse/browseguard.ts";
import { HELD_FILE_DAYS, listHeld } from "../modules/send/shots.ts";
import { brokenText, scheduledIn } from "../modules/tasks/routinelist.ts";

import { reminderFacts } from "../tasks/remind.ts";
import { meetingFacts } from "../tasks/meetings.ts";
import { tasksFacts } from "../tasks/render.ts";
import { activeItems } from "../tasks/store.ts";
import { mailSlot } from "../modules/index.ts";
import { inboxBlock } from "../tasks/maildecisions.ts";
import { markOwed, markStarted, markTold, planRoutine, readRecord, routineFacts, routineStatus, settleRoutines } from "../tasks/routines.ts";
import { capabilitiesOf } from "../policy/capabilities.ts";
import { isUnsent, takeHeld, type Held } from "./notices.ts";
import { nextUpdate, updateFact, updateTold } from "./updates.ts";
import { recentLooks } from "../core/looks.ts";
import { loginExpiryFact } from "../core/loginwatch.ts";
import { FIXES, type Cause } from "../tenants/errors.ts";
import { afterLook, waitingReminders } from "./remindtick.ts";
import { afterPrep, waitingMeetings } from "./preptick.ts";

// THE FACTS CODE HANDS A RUN (CLAUDE.md §2: one agent, whatever started it). The heartbeat look and every chat turn (the owner's, a friend's, a group's) call `factsFor` and get the same
// facts for their conversation: held posts, reminders due, meetings to prepare, the welcome, a due routine or routine note, and as information the own posts of the last days,
// what was added to the list on its own and a long run of failing looks. Whichever run comes first says them; each is delivered AT MOST ONCE:
//   * the claimed ones (held posts, reminders, meetings, routines) are PENDING while the run that took them is going (`busy`, in memory): another run of the conversation does not get
//     them. `done` settles them when the run ends: the same rule as before for a look (reminders: sent or held and not urgent, else folded, or left claimed while the look's unsent words wait for the next look; prep: sent only; held posts and a skipped
//     routine's mention: the look ended posted or silent), and for a chat turn "said" means the reply carried words (a [[silent]] or reaction-only turn tells nothing and leaves them for the next run).
//   * a failed or called-off run leaves them for the next one. The claims themselves (a reminder, a meeting, a routine's period) are still written by the ticks and the planner in code.
// A look's own bookkeeping (when its next look is) is not a fact: it is part of the look's answer.

const OWN_POSTS_DAYS = 7;
const OWN_POSTS_MAX = 15;
const OWN_POST_CHARS = 100;
export const HELD_MAX = 8;
const HELD_CHARS = 400;

// Whitespace collapsed, cut at a word boundary: a post quoted in a fact block.
function oneLine(text: string, max = 160): string {
  const t = text.replace(/\s+/g, " ").trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max - 1);
  const at = cut.lastIndexOf(" ");
  return `${(at > max / 2 ? cut.slice(0, at) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

// What this conversation's own looks posted in the last OWN_POSTS_DAYS (kind `notice` in its log: the looks' posts, a held post handed on), newest first, at most OWN_POSTS_MAX, each its first
// ~100 characters: the chat tail of a busy log can be shorter than a week, and a daily fact must not come round again. "" when there is none.
function ownPostsBlock(entries: readonly Sent[], now: Date, zone: string): string {
  const since = now.getTime() - OWN_POSTS_DAYS * 86_400_000;
  const posts = entries.filter((e) => e.kind === "notice" && Date.parse(e.at) >= since && Date.parse(e.at) <= now.getTime()).slice(-OWN_POSTS_MAX).reverse();
  if (posts.length === 0) return "";
  const lines = posts.map((e) => `[${dayIn(new Date(e.at), zone)} ${timeIn(new Date(e.at), zone)}] ${oneLine(e.text, OWN_POST_CHARS)}`);
  return `Your own posts here in the last ${OWN_POSTS_DAYS} days (newest first):\n${fence("own_posts", lines.join("\n"))}\nDo not repeat a fact, joke, quote or idea you posted in the last ${OWN_POSTS_DAYS} days; a recurring post (daily fact, pep talk) must be new each time.`;
}

// The files the conversation holds (modules/send/shots.ts), the newest FILES_MAX, one line each: the id the send tool and a mail draft take, the name, the size and when it was kept. "" when none.
const FILES_MAX = 8;
function heldFilesBlock(key: string, zone: string): string {
  const all = listHeld(key);
  if (!all.length) return "";
  const kb = (n: number) => (n < 1000 ? `${n} B` : n < 1_000_000 ? `${Math.round(n / 1000)} kB` : `${(n / 1_000_000).toFixed(1)} MB`);
  const lines = all.slice(-FILES_MAX).reverse().map((f) => `${f.id} "${f.name}" ${kb(f.size)}, kept ${dayIn(new Date(f.at), zone)} ${timeIn(new Date(f.at), zone)}`);
  return `Files you hold in this conversation (${HELD_FILE_DAYS} days; send(file: id), an id in a mail draft's attachments, or an id named in a workbench command):\n${lines.join("\n")}${all.length > FILES_MAX ? `\n(${all.length - FILES_MAX} older ones not listed)` : ""}`;
}

// Questions that were declined or lapsed unanswered (approvals.ts lapsedIn: background ones, and every question the hand-off left to the database, handoff.ts) and were not yet told to a run of this conversation: one line each, with how long ago (the label is the action as the approval details describe it).
const LAPSED_DAYS = 7;
const lapsedKey = (l: Lapsed) => `lapsed:${l.at}`;
function lapsedFact(convId: string, entries: readonly Lapsed[], now: number): string {
  const db = convDb(convId);
  const fresh = entries.filter((l) => now - l.at < LAPSED_DAYS * 86_400_000 && !db.get("SELECT 1 FROM told WHERE key = ?", lapsedKey(l)));
  if (!fresh.length) return "";
  const lines = fresh.map((l) => `${oneLine(l.label, 120)} (${l.outcome === "declined" ? "declined" : l.outcome === "interrupted" ? "the person said yes, but a restart came before it ran" : `no answer within ${l.wait}`}; ${Math.max(1, Math.round((now - l.at) / 60_000))} min ago, nothing was done)`);
  return `Questions that were declined or lapsed unanswered, nothing was done:\n${fence("lapsed_approvals", lines.join("\n"))}`;
}

// The owner's own looks that keep failing, as a fact (system status stays out of the chat: the run decides whether she must act). The looks table has no conversation, so this is the owner's kind only;
// a group's or a friend's failures stay in the log and `npm run doctor`. "" unless the last two looks failed.
export function failingLooksFact(conv: Conversation): string {
  if (conv.kind !== "owner") return "";
  const rows = recentLooks("owner", 10).filter((r) => r.cause !== "slept"); // (a look the Mac slept through is neither a failure nor the end of a streak)
  const run = rows.findIndex((r) => r.outcome !== "failed" && r.outcome !== "timeout");
  const failed = rows.slice(0, run < 0 ? rows.length : run);
  if (failed.length < 2) return "";
  const cause = failed[0]!.cause;
  const what = cause && cause in FIXES ? `${FIXES[cause as Cause].what}. ${FIXES[cause as Cause].fix}` : "unknown";
  return `Your own background looks failed ${failed.length} times in a row, the last at ${timeIn(new Date(failed[0]!.at), zoneOf(conv))}. Cause as code classifies the last one: ${what}. This is system status: say it only if it still matters to ${OWNER} and they have to do something, in one short line in your own words; otherwise say nothing about it.`;
}

// Everything held back (notices.ts takeHeld, newest first: quiet hours or /quiet) as a fact block written by code: what was written when and that it was not delivered, at most HELD_MAX,
// each trimmed. The run says again only what is still true today, in today's words; "" when there is none.
export function heldBlock(held: readonly Pick<Held, "text" | "at" | "why">[], now: Date, zone: string): string {
  if (held.length === 0) return "";
  const today = dayIn(now, zone);
  const yesterday = dayAt(now, -1, zone).date;
  const when = (at: number | undefined): string => {
    if (at === undefined) return "earlier";
    const day = dayIn(new Date(at), zone);
    return `${timeIn(new Date(at), zone)} ${day === today ? "today" : day === yesterday ? "yesterday" : `on ${day}`}`;
  };
  const age = (at: number): string => `${Math.max(0, Math.round((now.getTime() - at) / 3_600_000))} h ago`;
  const lines = held.slice(0, HELD_MAX).map((h) => `${isUnsent(h) ? "Written by your last check but never sent, so nobody has seen it" : "Held back and not sent"} (written ${when(h.at)}, ${age(h.at)}): "${oneLine(h.text, HELD_CHARS)}"`);
  return `${fence("held_posts", lines.join("\n"))}\nThese were not delivered. Say again (in a background check: with the send tool) only what is still true and still matters now, in today's words; anything outdated or already resolved (check the journal, the brief status line, the chat log) you drop silently.`;
}

// What is pending in a run right now, per conversation (memory only: a restart ends every run, so nothing can be stuck).
const busy = new Map<string, Set<string>>();
const isBusy = (key: string, id: string): boolean => busy.get(key)?.has(id) ?? false;


/** How the run ended. `ended`: it went well (a look posted or stayed silent; a chat turn replied). `said`: it told the person something. `held`: what it said was held for later. `abandoned`: called off or failed, nothing is settled. `sends`: pieces it sent while it worked. */
interface End {
  ended: boolean;
  said: boolean;
  held?: boolean;
  abandoned?: boolean;
  sends?: number;
  unsent?: boolean; // the look wrote words it did not send and kept them for the next look: the reminders it was handed stay claimed for it
  acted?: number; // tool calls of the run that were not reads
}

export interface Facts {
  blocks: string[]; // the claimed facts, delivered once (in the prompt, fenced where they quote anything)
  status: string[]; // information that is not claimed: own posts, what was added to the list, failing looks (a chat session is told only when these change)
  routines: string; // a look: the routines section of its instruction (what to delegate or do now); a chat turn: "" (it only sees their status)
  handedUnsent: boolean; // the blocks hold words a look wrote and never sent (a look handed them passes none on)
  untrusted: boolean; // a block carries a mail's words (a task made from mail): acting on it is judged like acting on the mail
  onDelegate(agent: string): void; // the run handed a task to its expert
  onTool(tool: string, input: unknown, response?: unknown): void; // a tool of the run succeeded
  done(end: End): void; // settle what the run was handed, once, and release it
}

/** The facts of a conversation for one run at `now`. Reuses the per-fact planners and records (notices, remindtick, preptick, tasks/*); this only picks, holds and settles them. */
export function factsFor(conv: Conversation, now: Date, attended: boolean): Facts {
  const looker = lookerOf(conv);
  const t = now.getTime();
  const zone = looker.zone;
  const mine = new Set<string>();
  const grab = (id: string): boolean => {
    if (isBusy(conv.key, id)) return false;
    (busy.get(conv.key) ?? busy.set(conv.key, new Set()).get(conv.key)!).add(id);
    mine.add(id);
    return true;
  };

  const held = (() => {
    const h = takeHeld(conv, now); // (pending: deleted in done only when the run ended well)
    return h.held.length && grab("held") ? h : { held: [] as Held[], done: () => {} };
  })();
  const welcome = looker.own ? takeWelcome() : ""; // (once ever, on the owner's first run, whichever it is)
  const handed = looker.tasks ? waitingReminders(conv).filter((w) => grab(`rem:${w.item.id}|${w.key}`)) : [];
  const prepping = looker.meetings ? waitingMeetings(conv).filter((m) => grab(`prep:${m.eventId}|${m.startMs}`)) : [];
  const tasks = looker.tasks ? tasksFacts(conv.key, t, zone) : { text: "", fromMail: false };
  const dueFacts = looker.tasks ? reminderFacts(handed, attended ? [] : activeItems(conv.key), { now: t, zone, group: conv.kind === "group" }) : "";
  const skill = `${PLUGIN}:meeting-prep`;
  const prepFacts = meetingFacts(prepping, { now: t, zone, skill: looker.skills.includes(skill) ? skill : undefined });

  // The routines (tasks/routines.ts): the scheduled skills this conversation has (the daily brief among them) and its routine notes. EVERY run sees their status; only a look acts on them, one per look: every routine is delegated
  // to an expert (a skill to its variant, a note to the general one; recorded as started at the delegation, done when the expert returned a result). A chat turn never starts one. A routine the look is handed is pending
  // (`busy`), and the record says started, so no second look runs it.
  const started = new Set<string>();
  const finished = new Set<string>();
  // An emailed brief has two required parts: the email, by the mail provider's send-to-self tool (modules MailSlot.brief.tool), and the short chat message. Code looks at the run's successful tool calls (an
  // expert's too) and its sends; a brief that ended without a part is failed and owes it, so the retry path runs it again for that part only (routines.ts markOwed).
  const emailTool = looker.own && looker.mail ? mailSlot()?.brief.tool() : undefined;
  const emailed = (r: { instruction: string }): boolean => !!emailTool && /daily-brief/.test(r.instruction);
  let selfMailed = 0; // routine emails sent to the owner: like a send, they cannot be taken back
  const { routines: ownRoutines, broken } = scheduledIn({ notesDir: conv.notesDir, zone, now });
  const routines = attended ? undefined : routineFacts(conv.convId, ownRoutines.filter((r) => !isBusy(conv.key, `routine:${r.name}`)), now, zone, { who: looker.who, approvals: openCount(conv.key), });
  const routineNames = [...(routines?.due ? [routines.due.routine.name] : []), ...(routines?.told ?? [])];
  for (const n of routineNames) grab(`routine:${n}`);
  const start = (name: string): void => {
    if (!started.has(name) && routines?.due?.routine.name === name) (started.add(name), markStarted(conv.convId, name, routines.due.plan.slot.date, Date.now())); // (a second delegation of the same routine is not another attempt)
  };

  const lapsedNow = !isBusy(conv.key, "lapsed") ? lapsedIn(conv.key).slice() : [];
  const lapsed = lapsedFact(conv.convId, lapsedNow, t);
  if (lapsed) grab("lapsed");
  const blocks = [heldBlock(held.held, now, zone), welcome, dueFacts, prepFacts].filter(Boolean);
  // A product update (updates.ts) is the look's, like a routine: a chat turn answers its person. Only a look with nothing else to say gets it, so what that look sends is the update (open items due soon do not count: they are in nearly every look).
  const fresh = attended || held.held.length || welcome || handed.length || prepping.length || lapsed || routines?.due ? undefined : nextUpdate(conv, now);
  const update = fresh && grab("update") ? fresh : undefined;
  if (update) blocks.push(updateFact(conv, update));
  const status = [heldFilesBlock(conv.key, zone), looker.mail ? inboxBlock(conv.convId, t) : "", looker.mail ? mailSlot()?.folders?.() ?? "" : "", ownPostsBlock(withoutDeleted(ledgerEntries(conv.logFile)), now, zone), tasks.text && fence("task_list_facts", tasks.text), settings.tasksPageUrl && capabilitiesOf(conv).has("login") ? `Your owner's task page (tasks grouped like /tasks, with tick-off): ${settings.tasksPageUrl}` : "", routineStatus(conv.convId, ownRoutines.filter((r) => r.name !== routines?.due?.routine.name), now, zone), broken.length ? `Routine notes that will never run, fix their when: line (front matter, a repeat rule like "every weekday at 18:30"): ${broken.map(brokenText).join("; ")}.` : "", failingLooksFact(conv), looker.own ? loginExpiryFact(now, zone, FIXES.login.fix) : "", lapsed].filter(Boolean);
  let settled = false;
  return {
    blocks,
    status,
    routines: routines?.text ?? "",
    handedUnsent: held.held.some(isUnsent),
    untrusted: tasks.fromMail || held.held.some(isUnsent), // (words a look wrote and did not send may come from a mail it read: acting on them is judged like acting on the mail)
    onDelegate: () => {
      if (routines?.due) start(routines.due.routine.name); // (any expert: the general one, or a heavy skill's)
    },
    onTool: (tool, input, response) => {
      const args = (input ?? {}) as { subagent_type?: unknown };
      const due = routines?.due?.routine;
      if (due && (tool === "Agent" || tool === "Task") && typeof args.subagent_type === "string" && started.has(due.name) && resultText(response).trim()) finished.add(due.name); // the expert came back with a result (a run that ran out of turns has none)
      if (emailTool && tool === emailTool) selfMailed++;
    },
    done: (end) => {
      if (settled) return;
      settled = true;
      const abandoned = end.abandoned ?? false;
      const sends = (end.sends ?? 0) + selfMailed;
      try {
        if (update && (sends > 0 || end.held)) updateTold(conv, update, t); // (also when the look was called off after it sent: it is out)
        if (end.ended) held.done(); // (a failed or called-off run leaves the held posts for the next one)
        const due = routines?.due?.routine.name;
        if (due && sends > 0 && !started.has(due) && readRecord(conv.convId, due)?.owes === "chat") (start(due), finished.add(due)); // (the look sent the owed chat message itself, without the expert: that settles it, or every later look would send it again)
        if (due && !end.ended) finished.delete(due); // (a routine's message is the look's answer: a look that failed or was called off leaves it for the retry)
        let owes: "email" | "chat" | undefined;
        if (due && started.has(due) && emailed(routines!.due!.routine)) {
          const before = readRecord(conv.convId, due); // (what an earlier attempt of this period got out stays out)
          const mailed = selfMailed > 0 || before?.owes === "chat";
          const chatted = end.said || !!end.held || (end.sends ?? 0) > 0 || !!before?.chatSent; // (held: queued, it goes out later)
          owes = !mailed ? "email" : chatted ? undefined : "chat";
          if (owes) finished.delete(due);
          markOwed(conv.convId, due, owes, chatted);
        }
        if (due && finished.has(due) && sends === 0) {
          console.log(`${conv.kind} routine ${due} finished and nothing was sent`); // (the expert came back and sent nothing: counts only, so we can see how often)
          emitRecord("routine", "finished-unsent", auditSource({ who: conv.kind, attended: false }));
        }
        settleRoutines(conv.convId, started, finished, { calledOff: abandoned, sends }, Date.now());
        if (routines?.told.length && end.ended && !abandoned) markTold(conv.convId, routines.told);
        if (handed.length && (attended ? end.said : !abandoned && !end.unsent)) afterLook(conv, handed, { posted: end.said, held: !!end.held }, Date.now(), zone);
        if (prepping.length && (attended ? end.said : !abandoned)) afterPrep(conv, prepping, end.said, t); // (a look a message overtook leaves them claimed: the next run is handed them)
        if (lapsed && end.ended && !abandoned) {
          for (const l of lapsedNow) told(convDb(conv.convId), lapsedKey(l), { once: true });
          forgetLapsed(conv.key, lapsedNow);
        }
      } finally {
        for (const id of mine) busy.get(conv.key)?.delete(id);
      }
    },
  };
}

// Is a routine due right now (its latest slot has begun, not started)? Then the conversation's look is due at once, like a claimed reminder: the 5-minute tick asks, no timer of its own.
export function routinesWaiting(conv: Conversation, now: Date): boolean {
  const looker = lookerOf(conv);
  const { routines } = scheduledIn({ notesDir: conv.notesDir, zone: looker.zone, now });
  return routines.some((r) => planRoutine(r, now, looker.zone, readRecord(conv.convId, r.name)).state === "due");
}
