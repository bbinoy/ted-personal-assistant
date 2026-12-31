import type { Source } from "../core/audit.ts";
import { liveConvDb, peekConvDb } from "../core/convdb.ts";
import { convIdOfKey } from "../core/convpaths.ts";
import { emit, type Why } from "../core/events.ts";
import { clean, oneLine } from "../core/sanitize.ts";
import type { Db } from "../core/db.ts";
import { nextDue, nextInstant, parseRepeat, type Rule } from "./repeat.ts";
import { addDays, daysBetween, isZone, localOf, parseLocal, showInstant, showLocal, todayIn, wallToUtc } from "./when.ts";

// The tasks of ONE conversation: a typed API over the `items` and `task_events` tables of its assistant.db (core/convdb.ts, docs/ARCHITECTURE.md "Tasks"). Three kinds of item: a
// task, a promise the person made (i_owe) and something owed to them (owed_to_me). Every mutation is ONE transaction that changes the item AND appends a task_events row (before/after of the
// changed fields), then tells the event stream (a `task` event: the audit row and the journal line). Nothing is ever deleted: `dropped` is the end state (the tables have triggers that refuse a
// DELETE, and this file has no path to one). A conversation can only reach its own file: the key names it, there is no other connection (convdb.ts).
//
// A look (an unattended run) may do what a chat may: add, change, finish, snooze and drop. Its changes are attributed to "assistant (look)" in the history (`by`), the journal says why it ran, and
// every change is undone with reopen. The one limit in code is the flood guard: at most LIMITS.addedByLooksPerDay items a day per conversation added by looks (a flood of mail is not a flood of
// tasks). Where an item came from is its source (source_kind, and source_ref such as the mail id, so the same mail never adds it twice); an item from a mail carries a third party's words. `origin` records whose conversation made the row (owner, member, friend); old rows with origin `inferred` are still in the
// files and are never read as anything.
//
// Dates are LOCAL wall times in the conversation's zone ("2026-10-24" or "2026-10-24T14:30", with the zone it was set in); only remind_at and snooze_until are instants (UTC ms).

export const KINDS = ["task", "i_owe", "owed_to_me"] as const;
export const STATUSES = ["open", "done", "dropped", "snoozed"] as const;
export const ORIGINS = ["owner", "member", "friend"] as const;
export const SOURCE_KINDS = ["message", "mail", "meeting", "import", "other"] as const;
export const ACTIONS = ["added", "edited", "done", "reopened", "dropped", "snoozed", "reminded"] as const; // (old history rows may also say suggested, confirmed or rejected: eventsOf passes them through, nothing renders them)
export type Kind = (typeof KINDS)[number];
export type Status = (typeof STATUSES)[number];
export type Origin = (typeof ORIGINS)[number];
export type SourceKind = (typeof SOURCE_KINDS)[number];
export type Action = (typeof ACTIONS)[number];

export const LIMITS = { title: 200, details: 2000, person: 80, assignee: 80, tag: 30, tags: 8, ref: 300, open: 1000, addedByLooksPerDay: 10, list: 200 } as const;

export interface Item {
  id: number;
  kind: Kind;
  title: string;
  details?: string;
  due?: string; // local: YYYY-MM-DD or YYYY-MM-DDTHH:MM
  dueZone?: string;
  remindAt?: number; // UTC ms
  repeat?: string; // canonical rule text
  person?: string;
  assignee?: string;
  tags?: string[]; // open-ended labels (normaliseTags), shown as #work
  status: Status;
  snoozeUntil?: number;
  sourceKind: SourceKind;
  sourceRef?: string;
  createdAt: number;
  updatedAt: number;
  doneAt?: number;
  urgent?: boolean; // the reminder may break quiet hours (tasks/remind.ts)
  focusOn?: string; // the local day (YYYY-MM-DD) it was pinned to "Focus today"; it stays pinned until somebody takes it out
}

export interface TaskEvent {
  id: number;
  itemId: number;
  at: number;
  by: string;
  action: Action;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
}

/** Who is acting, where, and in which clock. */
export interface Scope {
  key: string; // the Conversation.key: which conversation's file, and where the event is told
  zone: string; // the conversation's time zone
  by: string; // "owner", a member's or friend's name, LOOK_BY (an unattended run), "system"
  origin: Origin; // whose conversation it is: the kind of person a new row is marked with
  unattended?: boolean; // a look or another background run: no urgent reminders, and the daily add cap
  source: Source; // the policy source of the run (the audit row)
  now?: number; // test clock
  why?: Why; // a journal line made outside a tool call (a command) says its own why; a tool's comes from the run's provenance (journalrender.ts)
  viaTool?: boolean; // a tool call: the journal line is the call's own (done event), this task event goes to the audit log only
}

/** What went wrong, in words for the person or the model. */
export class TaskError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TaskError";
  }
}

/** How the history names the changes of an unattended run. */
export const LOOK_BY = "assistant (look)";

/** Pinned to "Focus today". No day ends it: the person or a run (the daily brief) decides. */
export const isFocus = (it: Item): boolean => it.focusOn !== undefined;

export const nowOf = (s: Scope): number => s.now ?? Date.now();

// ---- rows ----

interface Row {
  id: number;
  kind: Kind;
  title: string;
  details: string | null;
  due: string | null;
  due_zone: string | null;
  remind_at: number | null;
  repeat: string | null;
  person: string | null;
  assignee: string | null;
  tags: string | null; // JSON array
  status: Status;
  snooze_until: number | null;
  source_kind: SourceKind;
  source_ref: string | null;
  created_at: number;
  updated_at: number;
  done_at: number | null;
  urgent: number | null;
  focus_on: string | null;
}
const opt = <T>(v: T | null): T | undefined => (v === null ? undefined : v);
const toItem = (r: Row): Item => ({
  id: r.id,
  kind: r.kind,
  title: r.title,
  ...(r.details !== null ? { details: r.details } : {}),
  ...(r.due !== null ? { due: r.due } : {}),
  ...(r.due_zone !== null ? { dueZone: r.due_zone } : {}),
  ...(r.remind_at !== null ? { remindAt: r.remind_at } : {}),
  ...(r.repeat !== null ? { repeat: r.repeat } : {}),
  ...(r.person !== null ? { person: r.person } : {}),
  ...(r.assignee !== null ? { assignee: r.assignee } : {}),
  ...(r.tags ? { tags: JSON.parse(r.tags) as string[] } : {}),
  status: r.status,
  ...(r.snooze_until !== null ? { snoozeUntil: r.snooze_until } : {}),
  sourceKind: r.source_kind,
  ...(r.source_ref !== null ? { sourceRef: r.source_ref } : {}),
  createdAt: r.created_at,
  updatedAt: r.updated_at,
  ...(opt(r.done_at) !== undefined ? { doneAt: r.done_at! } : {}),
  ...(r.urgent ? { urgent: true } : {}),
  ...(r.focus_on !== null ? { focusOn: r.focus_on } : {}),
});

export const writeDb = (key: string): Db => {
  const db = liveConvDb(convIdOfKey(key));
  if (!db) throw new TaskError("Tasks cannot be changed right now: this conversation's database is being repaired (the owner has been told).");
  return db;
};
export const readDb = (key: string): Db | undefined => peekConvDb(convIdOfKey(key));

export function getItem(key: string, id: number): Item | undefined {
  const r = readDb(key)?.get<Row>("SELECT * FROM items WHERE id = ?", id);
  return r && toItem(r);
}

export function eventsOf(key: string, id: number): TaskEvent[] {
  const rows = readDb(key)?.all<{ id: number; item_id: number; at: number; by: string; action: Action; before: string | null; after: string | null }>("SELECT * FROM task_events WHERE item_id = ? ORDER BY id", id) ?? [];
  return rows.map((r) => ({ id: r.id, itemId: r.item_id, at: r.at, by: r.by, action: r.action, ...(r.before ? { before: JSON.parse(r.before) as Record<string, unknown> } : {}), ...(r.after ? { after: JSON.parse(r.after) as Record<string, unknown> } : {}) }));
}

/** Whether `by` made a change at this very moment: the tasks page sends an action again when it never heard that it arrived. */
export const hasEvent = (key: string, at: number, by: string): boolean => !!readDb(key)?.get("SELECT 1 FROM task_events WHERE at = ? AND by = ?", at, by);

// ---- validation: strict, in words the model can act on ----

const cleanTag = (raw: string): string => oneLine("task tag", raw, 100_000).trim().replace(/^#+/, "").trim().toLowerCase().replace(/\s+/g, "-");

/** Tags as stored: trimmed, a leading # dropped, lower case, runs of spaces one hyphen, no duplicates, in the given order; null for none. Too long or too many is the model's to fix. */
export function normaliseTags(v: readonly string[] | null | undefined): string[] | null | undefined {
  if (v === undefined || v === null) return v === null ? null : undefined;
  const out: string[] = [];
  for (const raw of v) {
    const t = cleanTag(raw);
    if (!t) continue;
    if (t.length > LIMITS.tag) throw new TaskError(`tag "${t.slice(0, 20)}…" is too long (${LIMITS.tag} characters at most): use a short label.`);
    if (!out.includes(t)) out.push(t);
  }
  if (out.length > LIMITS.tags) throw new TaskError(`at most ${LIMITS.tags} tags per task.`);
  return out.length ? out : null;
}

export const oneText = (label: string, v: string, max: number): string => {
  const t = oneLine(`task ${label}`, v, 100_000).trim();
  if (!t) throw new TaskError(`${label} is empty.`);
  if (t.length > max) throw new TaskError(`${label} is too long (${max} characters at most): shorten it${label === "title" ? " and put the rest in details" : ""}.`);
  return t;
};
export const optText = (label: string, v: string | null | undefined, max: number): string | null | undefined => (v === undefined ? undefined : v === null || !v.trim() ? null : oneText(label, v, max));
export const cleanDetails = (v: string | null | undefined): string | null | undefined => {
  if (v === undefined) return undefined;
  const t = v === null ? "" : clean("task details", v, { max: 100_000 }).trim();
  if (t.length > LIMITS.details) throw new TaskError(`details is too long (${LIMITS.details} characters at most).`);
  return t || null;
};
export function checkDue(due: string | null | undefined): string | null | undefined {
  if (due === undefined || due === null) return due;
  if (!parseLocal(due)) throw new TaskError(`due "${due.slice(0, 40)}" is not a local date: write YYYY-MM-DD or YYYY-MM-DDTHH:MM (24-hour clock, the person's time zone, no zone suffix), resolving words like "friday" or "tomorrow" from today's date.`);
  return due;
}
export function checkRepeat(r: string | null | undefined): string | null | undefined {
  if (r === undefined || r === null) return r;
  const p = parseRepeat(r);
  if (!p.ok) throw new TaskError(p.error);
  return p.text;
}
function checkInstant(label: string, v: number | null | undefined): number | null | undefined {
  if (v === undefined || v === null) return v;
  if (!Number.isInteger(v) || v < 946_684_800_000 || v > 4_102_444_800_000) throw new TaskError(`${label} is not a sensible time.`);
  return v;
}

// ---- what an event says ----

const NOUN: Record<Kind, string> = { task: "task", i_owe: "promise", owed_to_me: "item owed to you" };
const VERB: Record<Action, string> = { added: "Added", edited: "Edited", done: "Completed", reopened: "Reopened", dropped: "Dropped", snoozed: "Snoozed", reminded: "Reminded about" };
const FIELD_NAMES: Record<string, string> = { title: "title", details: "details", due: "due", remind_at: "reminder", repeat: "repeat", person: "person", assignee: "assignee", tags: "tags", kind: "kind", urgent: "urgent", focus_on: "focus" };

/** The line for the journal and the tool's reply: "Added task #4 'Call Sam' (due Fri 24 Oct)". `zone` and `now` put dates in the conversation's clock. */
export function lineOf(action: Action, it: Item, o: { zone: string; now: number; changed?: readonly string[]; next?: string }): string {
  const today = todayIn(o.now, o.zone);
  const title = it.title.length > 70 ? `${it.title.slice(0, 69)}…` : it.title;
  const bits: string[] = [];
  if (action === "snoozed" && it.snoozeUntil !== undefined) bits.push(`until ${showInstant(it.snoozeUntil, o.zone, o.now)}`);
  else if (action === "edited" && o.changed?.length) bits.push(`changed ${o.changed.map((f) => FIELD_NAMES[f] ?? f).join(", ")}`);
  else if (action === "done" && o.next) bits.push(`next: ${showLocal(o.next, today)}`);
  else if (it.due && (action === "added" || action === "reopened")) bits.push(`due ${showLocal(it.due, today)}`);
  if (action === "added" && it.person) bits.push(it.kind === "i_owe" ? `you owe ${it.person}` : it.kind === "owed_to_me" ? `${it.person} owes you` : `with ${it.person}`);
  if (action === "added" && it.assignee) bits.push(`for ${it.assignee}`);
  return `${VERB[action]} ${NOUN[it.kind]} #${it.id} '${title}'${bits.length ? ` (${bits.join(", ")})` : ""}`;
}

// ---- mutations ----

interface Change {
  action: Action;
  set: Partial<Record<keyof Row, string | number | null>>;
  next?: string;
  keepUpdated?: boolean; // bookkeeping, not an edit: updated_at stays (a reminder being marked sent is not the person touching the item)
  silent?: boolean; // the history row only, no event: the journal line comes later (a reminder is journaled when it was TOLD, heartbeat/remindtick.ts)
}

/** One transaction: the item's changed columns and the history row; then the event. Returns the item as it is now and the line. */
function commit(scope: Scope, id: number, c: Change): { item: Item; line: string } {
  const db = writeDb(scope.key);
  const now = nowOf(scope);
  const out = db.tx(() => {
    const row = db.get<Row>("SELECT * FROM items WHERE id = ?", id);
    if (!row) throw new TaskError(`There is no item #${id} on this list.`);
    const before: Record<string, unknown> = {};
    const after: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(c.set)) {
      const was = row[k as keyof Row];
      if (was === v) continue;
      before[k] = was;
      after[k] = v;
    }
    db.run(`UPDATE items SET ${[...Object.keys(c.set), ...(c.keepUpdated ? [] : ["updated_at"])].map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, ...([...Object.values(c.set), ...(c.keepUpdated ? [] : [now])] as (string | number | null)[]), id);
    db.run("INSERT INTO task_events (item_id, at, by, action, before, after) VALUES (?, ?, ?, ?, ?, ?)", id, now, scope.by, c.action, Object.keys(before).length ? JSON.stringify(before) : null, Object.keys(after).length ? JSON.stringify(after) : null);
    return { item: toItem(db.get<Row>("SELECT * FROM items WHERE id = ?", id)!), changed: Object.keys(after).filter((k) => k !== "status" && k !== "updated_at" && k !== "snooze_until" && k !== "done_at") };
  });
  const line = lineOf(c.action, out.item, { zone: scope.zone, now, changed: out.changed, next: c.next });
  if (!c.silent) told(scope, out.item.id, c.action, line);
  return { item: out.item, line };
}

export function told(scope: Scope, id: number, action: Action, line: string): void {
  try {
    emit({ type: "task", id: String(id), state: action, text: line, source: scope.source, conv: scope.key, ...(scope.why ? { why: scope.why } : {}), ...(scope.viaTool ? { viaTool: true } : {}) });
  } catch (e) {
    console.error(`tasks: the event for #${id} (${action}) could not be told (${(e as Error)?.message ?? "error"})`); // (the change is made and in the history; the audit log is a record of it)
  }
}

/** Only the person whose chat it is (the owner, a friend in hers) can make a reminder break quiet hours: not a group member, never a background look. */
export const mayUrgent = (scope: Scope): boolean => !scope.unattended && (scope.origin === "owner" || scope.origin === "friend");

export interface NewItem {
  title: string;
  kind?: Kind;
  details?: string;
  due?: string;
  remindAt?: number;
  repeat?: string;
  person?: string;
  assignee?: string;
  tags?: string[];
  urgent?: boolean; // only the person's own words may set it (never a background look)
  sourceKind?: SourceKind;
  sourceRef?: string;
}

export const norm = (t: string): string => t.toLowerCase().replace(/\s+/g, " ").trim();

/** The item this one repeats, if any: the same source (a mail, a message), or the same title, kind and due among the live ones. A repeat is not added again. */
function duplicateOf(db: Db, title: string, kind: Kind, due: string | undefined, ref: { kind: SourceKind; ref?: string }): Item | undefined {
  if (ref.ref) {
    const r = db.get<Row>("SELECT * FROM items WHERE source_kind = ? AND source_ref = ? AND kind = ? ORDER BY id DESC LIMIT 1", ref.kind, ref.ref, kind);
    if (r) return toItem(r);
  }
  const rows = db.all<Row>("SELECT * FROM items WHERE kind = ? AND status IN ('open', 'snoozed')", kind);
  const hit = rows.find((r) => norm(r.title) === norm(title) && (r.due ?? "") === (due ?? ""));
  return hit && toItem(hit);
}

const byLooks = "e.action = 'added' AND e.by = ?";

/** How many items looks added in this conversation since the start of today, in its zone. */
function addedToday(db: Db, zone: string, now: number): number {
  const p = parseLocal(todayIn(now, zone))!;
  return db.num(`SELECT COUNT(*) FROM task_events e WHERE ${byLooks} AND e.at >= ?`, LOOK_BY, wallToUtc(zone, p.date, "00:00"));
}

/** The items looks added since an instant: the fact a look is told about the list (tasks/render.ts tasksFacts). */
export function addedByLooks(key: string, since: number): Item[] {
  return readDb(key)?.all<Row>(`SELECT i.* FROM items i JOIN task_events e ON e.item_id = i.id WHERE ${byLooks} AND e.at >= ? ORDER BY i.id LIMIT 50`, LOOK_BY, since).map(toItem) ?? [];
}

/** The items finished or dropped since an instant and still closed, newest first (a repeating one stays open: its last round is what was finished): the fact a run is told so that an older source does not bring them back (tasks/render.ts tasksFacts). */
export function closedLately(key: string, since: number, max: number): { item: Item; at: number }[] {
  const rows = readDb(key)?.all<Row & { closed_at: number }>(
    "SELECT i.*, e.at AS closed_at FROM items i JOIN task_events e ON e.id = (SELECT MAX(id) FROM task_events WHERE item_id = i.id AND action IN ('done', 'dropped')) WHERE (i.status IN ('done', 'dropped') OR (i.repeat IS NOT NULL AND e.action = 'done')) AND e.at >= ? ORDER BY e.at DESC, e.id DESC LIMIT ?",
    since, max,
  ) ?? [];
  return rows.map((r) => ({ item: toItem(r), at: r.closed_at }));
}

/** Open items whose due date or reminder was moved on at least `min` different calendar days in `zone` (history rows 'edited' that set due or remind_at; many clicks in one sitting are one day), with that day count and when the first move was: the fact a run is told about tasks that slide (tasks/render.ts tasksFacts). */
export function slidingItems(key: string, min: number, zone: string): { item: Item; moves: number; since: number }[] {
  const db = readDb(key);
  if (!db) return [];
  const ev = db.all<{ item_id: number; at: number }>("SELECT e.item_id, e.at FROM task_events e JOIN items i ON i.id = e.item_id WHERE i.status = 'open' AND e.action = 'edited' AND (json_extract(e.after, '$.due') IS NOT NULL OR json_extract(e.after, '$.remind_at') IS NOT NULL) ORDER BY e.at");
  const by = new Map<number, { days: Set<string>; since: number }>();
  for (const e of ev) {
    const g = by.get(e.item_id) ?? { days: new Set<string>(), since: e.at };
    g.days.add(localOf(e.at, zone).date);
    by.set(e.item_id, g);
  }
  return [...by].filter(([, g]) => g.days.size >= min).sort((x, y) => y[1].days.size - x[1].days.size).slice(0, 20).flatMap(([id, g]) => {
    const r = db.get<Row>("SELECT * FROM items WHERE id = ?", id);
    return r ? [{ item: toItem(r), moves: g.days.size, since: g.since }] : [];
  });
}

export interface Added {
  item: Item;
  line: string;
  duplicate?: boolean; // it was already there: nothing was added
}

export function addItem(scope: Scope, n: NewItem): Added {
  const db = writeDb(scope.key);
  const now = nowOf(scope);
  const kind = n.kind ?? "task";
  if (!KINDS.includes(kind)) throw new TaskError(`kind must be one of ${KINDS.join(", ")}.`);
  const status: Status = "open";
  const sourceKind = n.sourceKind ?? "message";
  if (!SOURCE_KINDS.includes(sourceKind)) throw new TaskError(`source_kind must be one of ${SOURCE_KINDS.join(", ")}.`);
  const title = oneText("title", n.title, LIMITS.title);
  const details = cleanDetails(n.details) ?? null;
  const due = checkDue(n.due) ?? null;
  const repeat = checkRepeat(n.repeat) ?? null;
  const remindAt = checkInstant("remind_at", n.remindAt) ?? null;
  if (repeat && !due && remindAt === null) throw new TaskError("A repeating task needs a due date or a reminder time to start from.");
  if (!isZone(scope.zone)) throw new TaskError("This conversation has no usable time zone.");
  const person = optText("person", n.person, LIMITS.person) ?? null;
  const assignee = optText("assignee", n.assignee, LIMITS.assignee) ?? null;
  const tags = normaliseTags(n.tags) ?? null;
  const ref = n.sourceRef === undefined ? null : oneText("source_ref", n.sourceRef, LIMITS.ref);
  const dup = duplicateOf(db, title, kind, due ?? undefined, { kind: sourceKind, ref: ref ?? undefined });
  if (dup) return { item: dup, line: `Already on the list: #${dup.id} '${dup.title}' (${dup.status})`, duplicate: true };
  const live = db.num("SELECT COUNT(*) FROM items WHERE status IN ('open', 'snoozed')");
  if (live >= LIMITS.open) throw new TaskError(`The list is full (${LIMITS.open} open items): finish or drop some first.`);
  if (scope.unattended && addedToday(db, scope.zone, now) >= LIMITS.addedByLooksPerDay) throw new TaskError(`${LIMITS.addedByLooksPerDay} tasks were already added on your own today in this conversation (the daily cap against a flood of mail): add no more today; mention the rest in your message if they matter.`);
  const id = db.tx(() => {
    const r = db.run(
      "INSERT INTO items (kind, title, details, due, due_zone, remind_at, repeat, person, assignee, tags, status, origin, source_kind, source_ref, created_at, updated_at, urgent) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      kind, title, details, due, due ? scope.zone : null, remindAt, repeat, person, assignee, tags && JSON.stringify(tags), status, scope.origin, sourceKind, ref, now, now, n.urgent && mayUrgent(scope) ? 1 : null,
    );
    const after = { kind, title, ...(details ? { details } : {}), ...(due ? { due } : {}), ...(remindAt !== null ? { remind_at: remindAt } : {}), ...(repeat ? { repeat } : {}), ...(person ? { person } : {}), ...(assignee ? { assignee } : {}), ...(tags ? { tags: JSON.stringify(tags) } : {}), status };
    db.run("INSERT INTO task_events (item_id, at, by, action, before, after) VALUES (?, ?, ?, 'added', NULL, ?)", r.lastInsertRowid, now, scope.by, JSON.stringify(after));
    return r.lastInsertRowid;
  });
  const item = toItem(db.get<Row>("SELECT * FROM items WHERE id = ?", id)!);
  const line = lineOf("added", item, { zone: scope.zone, now });
  told(scope, id, "added", line);
  return { item, line };
}

export interface Patch {
  title?: string;
  kind?: Kind;
  details?: string | null;
  due?: string | null;
  remindAt?: number | null;
  repeat?: string | null;
  person?: string | null;
  assignee?: string | null;
  tags?: string[] | null; // replaces the list
  urgent?: boolean;
  focus?: boolean; // true: pinned to focus today (code writes the local day it was pinned); false: not
}

const live = (it: Item, what: string): void => {
  if (it.status === "done" || it.status === "dropped") throw new TaskError(`#${it.id} is ${it.status}; reopen it before you ${what}.`);
};
const need = (scope: Scope, id: number): Item => {
  const it = getItem(scope.key, id);
  if (!it) throw new TaskError(`There is no item #${id} on this list.`);
  return it;
};

export function editItem(scope: Scope, id: number, p: Patch): { item: Item; line: string } {
  const it = need(scope, id);
  live(it, "change it");
  const set: Change["set"] = {};
  if (p.title !== undefined) set.title = oneText("title", p.title, LIMITS.title);
  if (p.kind !== undefined) {
    if (!KINDS.includes(p.kind)) throw new TaskError(`kind must be one of ${KINDS.join(", ")}.`);
    set.kind = p.kind;
  }
  const details = cleanDetails(p.details);
  if (details !== undefined) set.details = details;
  const due = checkDue(p.due);
  if (due !== undefined) (set.due = due), (set.due_zone = due ? scope.zone : null);
  const remind = checkInstant("remind_at", p.remindAt);
  if (remind !== undefined) set.remind_at = remind;
  const repeat = checkRepeat(p.repeat);
  if (repeat !== undefined) set.repeat = repeat;
  const person = optText("person", p.person, LIMITS.person);
  if (person !== undefined) set.person = person;
  const assignee = optText("assignee", p.assignee, LIMITS.assignee);
  if (assignee !== undefined) set.assignee = assignee;
  const tags = normaliseTags(p.tags);
  if (tags !== undefined) set.tags = tags && JSON.stringify(tags);
  if (p.urgent !== undefined && mayUrgent(scope)) set.urgent = p.urgent ? 1 : null; // (a group member's urgent is ignored)
  if (p.focus !== undefined) {
    set.focus_on = p.focus ? (it.focusOn ?? todayIn(nowOf(scope), scope.zone)) : null;
  }
  if (!Object.keys(set).length) throw new TaskError("Nothing to change: give at least one field to update.");
  const finalRepeat = set.repeat !== undefined ? set.repeat : (it.repeat ?? null);
  const finalDue = set.due !== undefined ? set.due : (it.due ?? null);
  const finalRemind = set.remind_at !== undefined ? set.remind_at : (it.remindAt ?? null);
  if (finalRepeat && !finalDue && finalRemind === null) throw new TaskError("A repeating task needs a due date or a reminder time to start from.");
  return commit(scope, id, { action: "edited", set });
}

/**
 * How a repeating item is reminded, as it was last set: so many days from its due date, at a clock time. Read from the history, because once a reminder has fired remind_at is a round ahead of the due.
 * An edit that moves both by the same days (the task page) moves the round, not the distance.
 */
function leadOf(key: string, it: Item, zone: string): { days: number; time: string } {
  const lead = (due: string, at: number) => ({ days: daysBetween(due.slice(0, 10), localOf(at, zone).date), time: localOf(at, zone).time });
  let due: string | null = null;
  let at: number | null = null;
  let out: ReturnType<typeof lead> | undefined;
  for (const e of eventsOf(key, it.id)) {
    const oldDue: string | null = due;
    const oldAt: number | null = at;
    if (e.after?.due !== undefined) due = e.after.due as string | null;
    if (e.after?.remind_at !== undefined) at = e.after.remind_at as number | null;
    if ((e.action !== "added" && e.action !== "edited") || !due || at === null || (out && at === oldAt)) continue;
    const [was, now] = [oldDue && oldAt !== null ? lead(oldDue, oldAt) : undefined, lead(due, at)];
    if (!out || due === oldDue || was?.days !== now.days || was.time !== now.time) out = now;
  }
  return out ?? lead(it.due!, it.remindAt!);
}

/** For an item with a due date and a reminder: the reminder of the round due on a given date. */
export function reminderOf(key: string, it: Item, conversationZone: string): (due: string) => number {
  const zone = it.dueZone ?? conversationZone;
  const { days, time } = leadOf(key, it, zone);
  return (due) => wallToUtc(zone, addDays(due.slice(0, 10), days), time);
}

/** The first reminder still ahead at `now` of a repeating item with a due date and a reminder, counting its rounds from the one due on `due`. */
export function reminderAhead(key: string, it: Item, rule: Rule, due: string, now: number, conversationZone: string): number {
  const of = reminderOf(key, it, conversationZone);
  for (let d = due; ; d = nextDue(rule, due, d.slice(0, 10))) {
    const at = of(d);
    if (at > now) return at;
  }
}

/** Done. A repeating item is not finished: it moves to its next due (and reminder) and stays open; done_at records this completion and the history says 'done'. */
export function completeItem(scope: Scope, id: number): { item: Item; line: string; next?: string } {
  const it = need(scope, id);
  if (it.status === "done") throw new TaskError(`#${id} is already done.`);
  if (it.status === "dropped") throw new TaskError(`#${id} was dropped; reopen it first if it should be done.`);
  const now = nowOf(scope);
  const rule = it.repeat ? parseRepeat(it.repeat) : undefined;
  if (rule?.ok && (it.due || it.remindAt !== undefined)) {
    const today = todayIn(now, scope.zone);
    const set: Change["set"] = { status: "open", snooze_until: null, done_at: now, ...(isFocus(it) ? { focus_on: null } : {}) }; // (the pin was for this round)
    let next: string | undefined;
    if (it.due) {
      next = nextDue(rule.rule, it.due, today);
      set.due = next;
      if (it.remindAt !== undefined) set.remind_at = reminderAhead(scope.key, it, rule.rule, next, now, scope.zone);
    } else {
      const at = nextInstant(rule.rule, Math.max(now, it.remindAt!), scope.zone, localOf(it.remindAt!, scope.zone).date);
      set.remind_at = at;
      next = `${localOf(at, scope.zone).date}T${localOf(at, scope.zone).time}`;
    }
    const r = commit(scope, id, { action: "done", set, next });
    return { ...r, next };
  }
  return commit(scope, id, { action: "done", set: { status: "done", done_at: now, snooze_until: null } });
}

export function reopenItem(scope: Scope, id: number): { item: Item; line: string } {
  const it = need(scope, id);
  if (it.status !== "done" && it.status !== "dropped" && it.status !== "snoozed") throw new TaskError(`#${id} is ${it.status}, not done or dropped.`);
  return commit(scope, id, { action: "reopened", set: { status: "open", done_at: null, snooze_until: null } });
}

/** The end state: the item stays in the history, off every list. */
export function dropItem(scope: Scope, id: number): { item: Item; line: string } {
  const it = need(scope, id);
  if (it.status === "dropped") throw new TaskError(`#${id} is already dropped.`);
  return commit(scope, id, { action: "dropped", set: { status: "dropped", snooze_until: null } });
}

/** Out of the way until an instant (UTC ms): it is not open, not overdue and not reminded until then. */
export function snoozeItem(scope: Scope, id: number, until: number): { item: Item; line: string } {
  const it = need(scope, id);
  live(it, "snooze it");
  const t = checkInstant("until", until)!;
  if (t <= nowOf(scope)) throw new TaskError("Snooze until a time in the future.");
  return commit(scope, id, { action: "snoozed", set: { status: "snoozed", snooze_until: t } });
}

/** A reminder of this item came due and was claimed (the history row, and its next remind_at). Silent: the journal says "Reminded about ..." only once it was told (heartbeat/remindtick.ts). */
export function noteReminded(scope: Scope, id: number, remindAt: number | null = null): void {
  commit(scope, id, { action: "reminded", set: { remind_at: remindAt }, keepUpdated: true, silent: true });
}

/** Snoozes whose time has come are open again (the history says so). Returns the items woken. */
export function wakeSnoozed(scope: Scope): Item[] {
  const db = readDb(scope.key);
  if (!db) return [];
  const now = nowOf(scope);
  return db.all<Row>("SELECT * FROM items WHERE status = 'snoozed' AND snooze_until <= ? ORDER BY id", now).map((r) => commit(scope, r.id, { action: "reopened", set: { status: "open", snooze_until: null } }).item);
}

// ---- reading ----

export interface Filter {
  status?: Status | readonly Status[]; // default: open (a snooze that has run out counts as open)
  kind?: Kind;
  person?: string; // contains, case-insensitive
  assignee?: string;
  tags?: readonly string[]; // the item has all of them
  q?: string; // every word in the title, details, person or assignee
  dueFrom?: string; // local date, inclusive
  dueTo?: string;
  overdue?: boolean;
  noDate?: boolean;
  limit?: number;
}

/** The status the person sees: a snooze whose time has passed is open again, even before wakeSnoozed has written it down. */
export const effectiveStatus = (it: Item, now: number): Status => (it.status === "snoozed" && it.snoozeUntil !== undefined && it.snoozeUntil <= now ? "open" : it.status);

export type DueClass = "overdue" | "today" | "upcoming" | "none";
export function dueClass(it: Item, now: number, zone: string): DueClass {
  const p = it.due ? parseLocal(it.due) : undefined;
  if (!p) return "none";
  const today = todayIn(now, zone);
  if (p.time) {
    if (wallToUtc(it.dueZone ?? zone, p.date, p.time) < now) return "overdue";
  } else if (p.date < today) return "overdue";
  return p.date === today ? "today" : "upcoming";
}

const dueKey = (it: Item): string => (it.due ? (it.due.length === 10 ? `${it.due}T23:59` : it.due) : "9999-99-99T99:99"); // (an all-day due sorts after the timed ones of its day)

const allItems = (key: string, kind?: Kind): Item[] => readDb(key)?.all<Row>("SELECT * FROM items" + (kind ? " WHERE kind = ?" : ""), ...(kind ? [kind] : [])).map(toItem) ?? [];

/** How many items the list holds at all, and how many came from the one-time import (modules/tasks/taskfacts.ts: has the list moved out of Notion yet?). */
export function storeFacts(key: string): { items: number; imported: number } {
  const all = allItems(key);
  return { items: all.length, imported: all.filter((it) => it.sourceKind === "import").length };
}


/** Every open or snoozed item (the reminder tick reads these; no cap, unlike a list). */
export const activeItems = (key: string): Item[] => allItems(key).filter((it) => it.status === "open" || it.status === "snoozed");

export function listItems(key: string, f: Filter = {}, now = Date.now(), zone = "UTC"): Item[] {
  const want = f.status === undefined ? ["open"] : Array.isArray(f.status) ? f.status : [f.status];
  const wantTags = (f.tags ?? []).map(cleanTag).filter(Boolean);
  const words = norm(f.q ?? "").split(" ").filter(Boolean);
  const out = allItems(key, f.kind).filter((it) => {
    if (!want.includes(effectiveStatus(it, now))) return false;
    if (f.person && !norm(it.person ?? "").includes(norm(f.person))) return false;
    if (f.assignee && !norm(it.assignee ?? "").includes(norm(f.assignee))) return false;
    if (wantTags.length && !wantTags.every((t) => it.tags?.includes(t))) return false;
    if (words.length) {
      const hay = norm(`${it.title} ${it.details ?? ""} ${it.person ?? ""} ${it.assignee ?? ""}`);
      if (!words.every((w) => hay.includes(w))) return false;
    }
    const day = it.due?.slice(0, 10);
    if (f.dueFrom && !(day && day >= f.dueFrom)) return false;
    if (f.dueTo && !(day && day <= f.dueTo)) return false;
    if (f.overdue && dueClass(it, now, zone) !== "overdue") return false;
    if (f.noDate && it.due) return false;
    return true;
  });
  out.sort((a, b) => dueKey(a).localeCompare(dueKey(b)) || a.id - b.id);
  return out.slice(0, Math.min(f.limit ?? 50, LIMITS.list));
}

/** The tags on the open and snoozed items, most used first, with how many items carry each: the fact that lets a run reuse "work" instead of inventing "job". */
export function tagCounts(key: string): { tag: string; count: number }[] {
  const n = new Map<string, number>();
  for (const it of activeItems(key)) for (const t of it.tags ?? []) n.set(t, (n.get(t) ?? 0) + 1);
  return [...n].map(([tag, count]) => ({ tag, count })).sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export interface Counts {
  open: number;
  overdue: number;
  today: number;
  upcoming: number;
  noDate: number;
  waiting: number; // owed_to_me, open
  owe: number; // i_owe, open
  snoozed: number;
  done: number;
  dropped: number;
}

export function counts(key: string, now = Date.now(), zone = "UTC"): Counts {
  const c: Counts = { open: 0, overdue: 0, today: 0, upcoming: 0, noDate: 0, waiting: 0, owe: 0, snoozed: 0, done: 0, dropped: 0 };
  for (const it of allItems(key)) {
    const s = effectiveStatus(it, now);
    if (s === "open") {
      c.open++;
      const d = dueClass(it, now, zone);
      if (d === "overdue") c.overdue++;
      else if (d === "today") c.today++;
      else if (d === "upcoming") c.upcoming++;
      else c.noDate++;
      if (it.kind === "owed_to_me") c.waiting++;
      if (it.kind === "i_owe") c.owe++;
    } else c[s]++;
  }
  return c;
}
