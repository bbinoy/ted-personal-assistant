import type { Server } from "node:http";
import { donePage, undoDone } from "../../conversation/donepage.ts";
import { csp, linkedPageServer, newNonce, startLinkedPage, type LinkedPage, type LinkedPageOptions, type Visit } from "../../conversation/linkedpage.ts";
import type { ConvId } from "../../core/convpaths.ts";
import { pageLink } from "../../core/pagelinks.ts";
import { kindOfKey, sourceOfKey } from "../../core/ownerkey.ts";
import { settings } from "../../core/settings.ts";
import { parseQuick } from "../../tasks/quickdate.ts";
import { addItem, completeItem, editItem, effectiveStatus, getItem, hasEvent, isFocus, reminderOf, TaskError, type Scope } from "../../tasks/store.ts";
import { stepDate, tasksPage, type Dir } from "../../tasks/taskspage.ts";
import { addDays, daysBetween, localOf, parseLocal, todayIn, wallToUtc } from "../../tasks/when.ts";

// The task page: every conversation's list and what was done there (the owner's, a friend's, a group's), served by conversation/linkedpage.ts under its own secret link, INTAKE_BASE_URL/tasks/<token>, and behind
// its PIN. Here are only the actions and which page is shown. Code, no model.

/** The public address of a conversation's task page; without INTAKE_BASE_URL one that works on this computer only. `renew` replaces the link and its PIN. Undefined: the page is off, or the database is being repaired. */
export function taskPageUrl(conv: ConvId, o: { renew?: boolean } = {}): string | undefined {
  const token = settings.tasksPagePort ? pageLink(conv, "tasks", o) : undefined;
  return token && `${settings.intake.baseUrl ?? `http://127.0.0.1:${settings.tasksPagePort}`}/tasks/${token}`;
}

/** Who the history names for a change made on the page: a group's page does not know which member it is. */
const ACTOR: Record<ReturnType<typeof kindOfKey>, Pick<Scope, "by" | "origin">> = { owner: { by: "owner", origin: "owner" }, tenant: { by: "friend", origin: "friend" }, group: { by: "a member", origin: "member" } };

// ---- the actions, through the store functions the task tools use; false when the id is not an open task of this conversation ----

const isOpen = (key: string, id: number, now: number): boolean => {
  const it = getItem(key, id);
  return !!it && effectiveStatus(it, now) === "open";
};

function tickOff(s: Scope, id: number): boolean {
  const it = getItem(s.key, id);
  if (it?.doneAt !== undefined && it.doneAt >= s.now!) return true; // (ticked while the computer was off, and done since in another way: a repeating task must not skip a date)
  if (!isOpen(s.key, id, s.now!)) return false;
  completeItem({ ...s, why: { text: "ticked off on the task page" } }, id);
  return true;
}

/** Moves a task by `stepDate`'s rule. Its time stays, its reminder moves by the same days (a late task moves from today; not into the past, where it would fire at once), and a date after today takes the pin off. A repeating task whose reminder went out has the next round's: the new day gets its own again. */
function moveTask(s: Scope, id: number, dir: Dir): boolean {
  if (!isOpen(s.key, id, s.now!)) return false;
  const it = getItem(s.key, id)!;
  const today = todayIn(s.now!, s.zone);
  const date = stepDate(it.due, dir, today);
  if (!date) return true;
  const old = it.due ? parseLocal(it.due) : undefined;
  const at = it.remindAt !== undefined && old ? localOf(it.remindAt, s.zone) : undefined; // (a dateless task's reminder has no due to move with)
  const own = at && it.repeat ? reminderOf(s.key, it, s.zone)(date) : 0;
  const remindAt = own > Date.now() ? own : at && wallToUtc(s.zone, addDays(at.date, daysBetween(old!.date < today ? today : old!.date, date)), at.time);
  editItem({ ...s, why: { text: "moved on the task page" } }, id, { due: old?.time ? `${date}T${old.time}` : date, ...(remindAt !== undefined && remindAt > Date.now() ? { remindAt } : {}), ...(date > today ? { focus: false } : {}) });
  return true;
}

/** Renames a task (a title over the store's limit is refused there). */
function renameTask(s: Scope, id: number, title: string): boolean {
  if (!isOpen(s.key, id, s.now!)) return false;
  if (getItem(s.key, id)!.title !== title) editItem({ ...s, why: { text: "renamed on the task page" } }, id, { title });
  return true;
}

/** Pins or unpins a task (the date stays). Nothing is written, and nothing journalled, when it is already as wanted. */
function focusTask(s: Scope, id: number, on: boolean): boolean {
  if (!isOpen(s.key, id, s.now!)) return false;
  if (isFocus(getItem(s.key, id)!) === on) return true;
  try {
    editItem({ ...s, why: { text: on ? "pinned on the task page" : "unpinned on the task page" } }, id, { focus: on });
  } catch (e) {
    if (!(e instanceof TaskError)) throw e;
  }
  return true;
}

// ---- the page ----

/** Puts an archived mail back (the mail provider's). It acts on the mailbox of the instance's own login. */
type Restore = (id: string) => Promise<number>;
const POSTS = /^\/(?:(\d{1,9})\/(done|move|focus|edit)|done\/(\d{1,16})\/undo|add)$/;

/**
 * Under the link: GET "" (the list) and "/done" (what was done); POST "/add" (title), "/<id>/done", "/<id>/move" (dir=earlier|later), "/<id>/edit" (title), "/<id>/focus" (on=1|0) and "/done/<at>/undo", each
 * answered with a redirect, or 410 when there is no such open task or entry.
 * An action may say when it was made (`at`, epoch ms): one made while the computer was off counts for its own day, and one sent again because its answer was lost is not done twice (the history has it).
 */
const tasksApp = (restoreMail?: Restore): LinkedPage => {
  const restoreFor = (v: Visit): Restore | undefined => (v.caps.has("login") ? restoreMail : undefined); // (never for a friend's own mailbox: their archived mail says to ask)
  return {
    page: "tasks",
    name: "Tasks",
    colour: "#2e7d6b",
    ask: "the task page",
    dir: new URL("./", import.meta.url),
    keep: ["", "/done"],
    needs: "tasks",
    pin: true,
    posts: POSTS,
    get(v) {
      if (v.path !== "" && v.path !== "/done") return false;
      const nonce = newNonce();
      v.send(200, "text/html", v.path ? donePage(v, v.now, !!restoreFor(v), v.token, nonce, v.base) : tasksPage(v.key, v.now, v.zone, v.token, nonce, v.base), { "content-security-policy": csp(`'nonce-${nonce}'`) });
    },
    async post(v, raw) {
      const body = new URLSearchParams(raw);
      const [, taskId, action, undo] = POSTS.exec(v.path)!;
      const at = body.get("at");
      if (at !== null && !/^[1-9]\d{11,12}$/.test(at)) return v.plain(400, "bad request");
      const now = v.moment(at === null ? undefined : Number(at));
      const scope: Scope = { key: v.key, zone: v.zone, source: sourceOfKey(v.key), now, ...ACTOR[kindOfKey(v.key)] };
      try {
        const id = Number(taskId);
        if (at !== null && !undo && hasEvent(v.key, now, scope.by)) {
          // sent before, and the answer was lost
        } else if (v.path === "/add") {
          const raw = body.get("title")?.trim();
          if (!raw) return v.plain(400, "bad request");
          const { title, due } = parseQuick(raw, todayIn(now, v.zone)); // (the same reader as the palette's preview)
          addItem({ ...scope, why: { text: "added on the task page" } }, { kind: "task", title, due });
        } else if (action === "move") {
          const dir = body.get("dir");
          if (dir !== "earlier" && dir !== "later") return v.plain(400, "bad request");
          if (!moveTask(scope, id, dir)) return v.plain(410, "not there any more");
        } else if (action === "edit") {
          const title = body.get("title")?.trim();
          if (!title) return v.plain(400, "bad request");
          if (!renameTask(scope, id, title)) return v.plain(410, "not there any more");
        } else if (action === "focus") {
          const on = body.get("on");
          if (on !== "1" && on !== "0") return v.plain(400, "bad request");
          if (!focusTask(scope, id, on === "1")) return v.plain(410, "not there any more");
        } else if (!(taskId ? tickOff(scope, id) : await undoDone(v.conv, scope, Number(undo), restoreFor(v)))) return v.plain(410, "not there any more");
      } catch (e) {
        console.error(`tasks page: ${(e as Error).message}`);
        if (e instanceof TaskError) return v.plain(409, "that cannot be done"); // (refused for good: the page drops it and says so)
        return v.plain(500, "that cannot be done right now");
      }
      return v.plain(303, "done", { location: undo ? `${v.base}/done` : v.base });
    },
  };
};

export interface TasksPageOptions extends LinkedPageOptions {
  restore?: Restore;
}
export const tasksPageServer = ({ restore, ...o }: TasksPageOptions = {}): Server => linkedPageServer(tasksApp(restore), o);
export const startTasksPage = (port: number, restore?: Restore): Server => startLinkedPage(tasksApp(restore), port);
