import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { Scope } from "../memory/dreamplan.ts";
import { compactIfNeeded, GROUP_LOG_MAX_BYTES, messagesSince, recordMessage, withoutDeleted, type Extra, type Kind, type Sent } from "../core/messages.ts";
import { matchLines } from "../core/logsearch.ts";
import { MAX_NOTE_CHARS, type Note } from "../memory/notes.ts";
import { settings } from "../core/settings.ts";
import { convPaths, conversationsDir, groupConvId, isConvId } from "../core/convpaths.ts";
import { makeNotesDir, moveAside, readText, writeFileAtomic } from "../core/state.ts";
import { summarizeWithHaiku } from "./summarize.ts";
import { LIMITS } from "../core/sanitize.ts";
import { noteSponsored } from "../core/ownerkey.ts";
import { plainSummary } from "../tenants/tenants.ts";

// Everything a group has: its own notes (what members asked the assistant to remember there) and its own
// message history, in the same formats as the owner's, but in a conversation folder that nothing private reads
// or writes. A group is told apart by a short hash of its id (convpaths.ts groupConvId); its folder is conversations/group-<hash>/:
//   notes/        the group's notes, pages like any conversation's
//   notes-backup/ snapshots of those notes made by the group's dream
//   meta.json     the group's id and name
//   session.json  the group's resumed SDK session (like the owner's)
//   messages.jsonl everything written in the group and the assistant's replies, size-bounded
// The owner's chat cannot read it (policy.ts: only conversations/owner/); she searches a group's history with search_logs (a fixed tool), and nothing flows the other way.


export const groupLogFile = (groupId: string): string => convPaths(groupConvId(groupId)).messages;

// meta.json of a group; one that does not parse is moved aside (state.ts) and the group goes on with defaults, instead of throwing on every message of that group.
function readMeta(meta: string): { id?: string; name?: string; sponsor?: string } | undefined {
  if (!existsSync(meta)) return undefined;
  try {
    const m = JSON.parse(readFileSync(meta, "utf8"));
    if (m && typeof m === "object" && !Array.isArray(m)) return m;
    throw new Error("not an object");
  } catch (e) {
    console.error(`groups: ${meta} is unreadable (${(e as Error).message}); moved aside to ${moveAside(meta) ?? "(could not move it)"}, starting from defaults`);
    return undefined;
  }
}

// The group's folder (made on first use); the name is kept up to date in meta.json.
const named = new Map<string, string>(); // group id -> the name written in meta.json, so it is not re-read per message
export function groupDir(groupId: string, name?: string): string {
  const p = convPaths(groupConvId(groupId));
  const dir = p.dir;
  if (named.has(groupId) && (!name || named.get(groupId) === name) && existsSync(p.notes)) return dir;
  makeNotesDir(p.notes);
  const meta = p.meta;
  const known = readMeta(meta);
  // The folder is named by a 64-bit hash of the id. A different group that hashes to the same folder (someone who grinds ids) must never
  // share the first group's notes, history and session: refuse it instead.
  if (known?.id !== undefined && known.id !== groupId) throw new Error(`group folder ${groupConvId(groupId)} belongs to another group; refusing to share it`);
  const final = name || known?.name || "";
  if (!known || known.name !== final) writeFileAtomic(meta, JSON.stringify({ id: groupId, name: final, ...(known?.sponsor ? { sponsor: known.sponsor } : {}) }));
  named.set(groupId, final);
  return dir;
}

/** The group id behind a group's convId (a hash), from the group's own record; undefined when there is none. */
export const groupIdOfConv = (conv: string): string | undefined => {
  const id = readMeta(convPaths(conv).meta)?.id;
  return typeof id === "string" && groupConvId(id) === conv ? id : undefined;
};

/** A forgotten group: what is remembered in memory of its name and sponsor (its folder is the caller's to delete). */
export const forgetGroupCache = (groupId: string): void => (named.delete(groupId), sponsors.delete(groupId), noteSponsored(groupId, false));

// The SPONSOR of a group: whose membership lets us answer there, who pays for it, and whose data it is. "owner", or the id of an active friend whose capabilities allow groups. Decided once, when the group is first
// accepted (group.ts sponsorInGroup), and recorded in meta.json: a group stays with its sponsor, and nobody else takes it over silently (when the sponsor leaves, it is ignored until it is forgotten).
const OWNER_SPONSOR = "owner";
const sponsors = new Map<string, string>();
export function sponsorOf(groupId: string): string | undefined {
  let s = sponsors.get(groupId);
  if (s === undefined) {
    const v = readMeta(convPaths(groupConvId(groupId)).meta)?.sponsor;
    if (typeof v !== "string" || !/^(?:owner|[a-z][a-z0-9_-]{0,31})$/.test(v)) return undefined;
    sponsors.set(groupId, (s = v));
    noteSponsored(groupId, v !== OWNER_SPONSOR);
  }
  return s;
}
/** The friend who sponsors the group (the one that pays and whose data it is); undefined: the owner (or nobody yet). */
export const friendSponsorOf = (groupId: string): string | undefined => {
  const s = sponsorOf(groupId);
  return s === OWNER_SPONSOR ? undefined : s;
};
export function setSponsor(groupId: string, sponsor: string, name?: string): void {
  groupDir(groupId, name);
  const p = convPaths(groupConvId(groupId));
  writeFileAtomic(p.meta, JSON.stringify({ id: groupId, name: readMeta(p.meta)?.name ?? name ?? "", sponsor }));
  sponsors.set(groupId, sponsor);
  noteSponsored(groupId, sponsor !== OWNER_SPONSOR);
  console.log(`groups: ${groupConvId(groupId)} is sponsored by ${sponsor}`);
}

export const groupScope = (groupId: string): Scope => {
  groupDir(groupId); // (the folder is made first)
  const p = convPaths(groupConvId(groupId));
  return { notesDir: p.notes, backupsDir: p.notesBackup, maxNotes: settings.memoryMaxNotes };
};

interface KnownGroup {
  id: string;
  name: string;
  sponsor?: string;
  dir: string;
  convId: string;
}

export function listGroups(): KnownGroup[] {
  try {
    return readdirSync(conversationsDir())
      .filter((c) => isConvId(c) && c.startsWith("group-"))
      .map((convId) => ({ convId, dir: convPaths(convId).dir, meta: convPaths(convId).meta }))
      .filter(({ meta }) => existsSync(meta))
      .map(({ convId, dir, meta }) => ({ ...(JSON.parse(readFileSync(meta, "utf8")) as { id: string; name: string }), dir, convId }));
  } catch {
    return [];
  }
}

// ---- history ----

// A line in the group's log. What members wrote is kind "member" (text starts with who wrote it); the
// assistant's own replies are kind "chat". An edit is kind "edit" (the new text of an earlier line) and a deletion kind "delete" (a marker).
// A friend's group is summarised by no model (that call would run on the owner's login, with her words): its log is cut by size, like her own chat's (tenants.ts plainSummary).
export function recordGroup(groupId: string, kind: Kind, ts: number, text: string, extra?: Extra): void {
  const file = groupLogFile(groupId);
  recordMessage(kind, ts, text, new Date(), file, extra);
  void compactIfNeeded(friendSponsorOf(groupId) ? plainSummary : summarizeWithHaiku, GROUP_LOG_MAX_BYTES, file).catch((e) => console.error("group log: compaction failed:", (e as Error).message));
}

const groupHistorySince = (groupId: string, sinceIso?: string): Sent[] => messagesSince(sinceIso, groupLogFile(groupId));

const MAX_UNSEEN = 60;
const lineOf = (m: Sent) => `[${new Date(m.at).toTimeString().slice(0, 5)}] ${m.kind === "chat" ? `${settings.assistant}: ` : m.kind === "edit" ? "(edited an earlier message, this is its new text) " : ""}${m.text.replace(/\n+/g, " / ").slice(0, LIMITS.logLine)}`;

// The lines a run should be shown, oldest first. A fresh session gets the last n lines. A resumed one already
// holds everything up to `since` (and the assistant's own replies), so it gets only what members wrote after
// that: the cheaper way for messages nobody answered to reach the model, prepended to the next turn instead of
// a model call each. seenAt is the newest line in the log now, stored with the session once the run is made.
export function groupContext(groupId: string, since?: string, n = 25): { lines: string[]; seenAt?: string } {
  // What a member took back (deleted for everyone) is not shown, only that it happened; an edit is a line of its own that says so.
  const all = withoutDeleted(groupHistorySince(groupId)).filter((m) => m.kind === "member" || m.kind === "chat" || m.kind === "edit" || m.kind === "delete" || m.kind === "reaction");
  const picked = since ? all.filter((m) => m.kind !== "chat" && m.at > since).slice(-MAX_UNSEEN) : all.slice(-n);
  return { lines: picked.map(lineOf), seenAt: all.at(-1)?.at ?? since };
}

// The last few lines of context before a new message, oldest first.

// Search one conversation's history file (the oldest part is one summary line; words must all appear) (a tenant's, tenants.ts): the file is the scope, closed over by the memory server.
export function searchHistoryFile(file: string, args: { query?: string; sinceHours?: number; limit?: number }): string {
  const hits = matchLines(readText(file) ?? "", { query: args.query, sinceHours: args.sinceHours });
  if (hits.length === 0) return "No matching messages.";
  const limit = Math.max(1, Math.min(60, Math.floor(args.limit ?? 25)));
  return `${hits.length > limit ? `Showing the last ${limit} of ${hits.length} matching lines.\n` : ""}${hits.slice(-limit).join("\n")}`;
}

// ---- notes ----

// The group's notes are the SDK's auto-memory, written with the file tools inside this folder (policy.ts).
// There is no write-time check on them: containment is the only gate. What is read back is bounded where it
// is read (groupNotesBlock, the dream).
export const groupNotesDir = (groupId: string): string => convPaths(groupConvId(groupId)).notes;


// Pure: the group's notes as fenced data for the group's prompt.
export function groupNotesBlock(notes: readonly Note[]): string {
  const lines = notes.map((n) => `- ${n.file}: ${n.text.replace(/\s*\n\s*/g, " ").slice(0, MAX_NOTE_CHARS)}${n.expires ? ` (until ${n.expires})` : ""}`);
  return lines.length ? lines.join("\n") : "";
}


/** At start: the groups that friends sponsor are known as such before the first event (audit rows of such a group are wordless from the start). */
export const loadSponsors = (): void => void listGroups().forEach((g) => sponsorOf(g.id));

/** The groups the OWNER may see and search: not those a friend sponsors (their words and names are the friend's, like her own chat: docs/SAFETY.md). */
export const listOwnerGroups = (): KnownGroup[] => listGroups().filter((g) => !g.sponsor || g.sponsor === OWNER_SPONSOR);
