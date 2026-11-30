// What the assistant itself made in a conversation (a draft, a calendar event, a Notion page), by id, so that an approval question and the journal can name it by the title it was given. In memory only, per conversation (the key is
// Conversation.key like the other per-conversation state: one conversation's ids tell nothing about another's), kept 24 hours and pruned as new ones come in.
// Code writes it from the results of the tools a module lists as creating something (modules/types.ts ModuleFloor.creates); a model, a mail or a page never does.

import { clip } from "../core/sanitize.ts";
import { whenOf } from "./format.ts";
import { namesPeople } from "../policy/guests.ts";

const TTL_MS = 24 * 60 * 60_000;
const MAX_PER_CONVERSATION = 500;
const seen = new Map<string, Map<string, { at: number; label?: string; guests?: number }>>();

// An id as comparable text: a Notion page id with or without dashes or in its URL, a number or a string otherwise.
export const norm = (v: string | number): string => {
  const s = String(v).trim();
  const hex = /([0-9a-f]{8})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{4})-?([0-9a-f]{12})/i.exec(s);
  return (hex ? hex.slice(1).join("") : s).toLowerCase();
};

const ID_KEY = /^(id|(event|message|draft|page|file|thread|conversation|contact)_?id)$/i;

// Pure. The ids a create result holds: the values of id-like keys anywhere in it (as JSON text, escaped or not), and any page id in a Notion address.
export function idsInResult(response: unknown): string[] {
  const text = typeof response === "string" ? response : JSON.stringify(response ?? "") ?? "";
  const out = new Set<string>();
  for (const m of text.matchAll(/\\?"([A-Za-z_]{2,20})\\?"\s*:\s*\\?"?([A-Za-z0-9_@.-]{1,80})/g)) if (ID_KEY.test(m[1]!)) out.add(norm(m[2]!));
  for (const m of text.matchAll(/notion\.so\/[^\s"\\]*?([0-9a-f]{32})\b/gi)) out.add(norm(m[1]!));
  return [...out];
}

// Pure. The ids a call names (the draft, event, page or file it is about), to compare with what the assistant created.
export function idsInCall(input: Record<string, unknown>): string[] {
  const out = new Set<string>();
  const walk = (v: unknown, depth: number): void => {
    if (depth > 3 || !v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (ID_KEY.test(k) && (typeof x === "string" || typeof x === "number") && String(x) !== "") out.add(norm(x));
      else walk(x, depth + 1);
    }
  };
  walk(input, 0);
  return [...out];
}

// The guest count as its own line (never inside the Named line: a title could say anything), written by code; a count only, never a name.
export const guestsLine = (n: number): string => `\nGuests: ${n === 0 ? "none" : n} (counted by code)`;

// The person's own mail addresses per conversation (what the provider reports, read by the run's tool hook), so a count of guests can leave them out without an async call.
// A conversation never reads another's: a friend's own addresses are not the owner's.
const own = new Map<string, Set<string>>();
export const learnOwn = (conversation: string, addresses: readonly string[]): void => void (addresses.length && own.set(conversation, new Set(addresses.map((a) => a.trim().toLowerCase()))));
// An attendee that is the person themself: flagged `self`, or carrying one of their own addresses.
export const isSelf = (a: unknown): boolean => !!a && typeof a === "object" && (a as Record<string, unknown>).self === true;
export const isOwnAttendee = (conversation: string, a: unknown): boolean => {
  if (!a || typeof a !== "object") return false;
  const o = a as Record<string, unknown>;
  return isSelf(a) || (typeof o.email === "string" && !!own.get(conversation)?.has(o.email.trim().toLowerCase()));
};

// Pure. How many people a creating call invites: none when it names nobody, the length of its `attendees` list (the person themself not counted), else unknown. Only an event (a call with a time) has guests.
export function callGuests(input: Record<string, unknown>, conversation = ""): number | undefined {
  if (!whenOf(input)) return undefined;
  if (!namesPeople(input)) return 0;
  const a = input.attendees;
  return Array.isArray(a) ? a.filter((x) => !isOwnAttendee(conversation, x)).length : undefined;
}

// Pure. What the creating call said the thing is: its title (summary, title, subject or name, wherever the call has one) and when it is, as in an approval text.
const NAME_KEY = /^(summary|title|subject|name)$/i;
export function callLabel(input: Record<string, unknown>): string | undefined {
  let title: string | undefined;
  const walk = (v: unknown, depth: number): void => {
    if (title !== undefined || depth > 4 || !v || typeof v !== "object") return;
    for (const [k, x] of Object.entries(v)) {
      if (NAME_KEY.test(k) && typeof x === "string" && x.trim()) return void (title ??= x.trim());
      walk(x, depth + 1);
    }
  };
  walk(input, 0);
  if (title === undefined) return undefined;
  const when = whenOf(input);
  return `“${clip(title, 120)}”${when ? `, ${when}` : ""}`;
}

export function noteCreated(conversation: string, ids: readonly string[], now = Date.now(), label?: string, guests?: number): void {
  if (!ids.length) return;
  for (const [c, m] of seen) {
    for (const [id, e] of m) if (now - e.at >= TTL_MS) m.delete(id);
    if (!m.size) seen.delete(c);
  }
  const m = seen.get(conversation) ?? seen.set(conversation, new Map()).get(conversation)!;
  for (const id of ids) m.set(id, { at: now, ...(label ? { label } : {}), ...(guests !== undefined ? { guests } : {}) });
  while (m.size > MAX_PER_CONVERSATION) m.delete(m.keys().next().value!);
}

// The title (and time) the creating call gave the thing this call names, if the assistant made it here within 24 hours.
export function createdLabel(conversation: string, input: Record<string, unknown>, now = Date.now()): string | undefined {
  const m = seen.get(conversation);
  for (const id of idsInCall(input)) {
    const e = m?.get(id);
    if (e?.label && now - e.at < TTL_MS) return e.label;
  }
  return undefined;
}

// The guest count the creating call gave the event this call names (callGuests), if the assistant made it here within 24 hours and nothing named people on it since.
export function createdGuests(conversation: string, input: Record<string, unknown>, now = Date.now()): number | undefined {
  const m = seen.get(conversation);
  for (const id of idsInCall(input)) {
    const e = m?.get(id);
    if (e?.guests !== undefined && now - e.at < TTL_MS) return e.guests;
  }
  return undefined;
}

// A later write named people on the event: what was recorded about its guests no longer holds (unknown until read again).
export function forgetCreatedGuests(conversation: string, ids: readonly string[]): void {
  for (const id of ids) {
    const e = seen.get(conversation)?.get(id);
    if (e) delete e.guests;
  }
}

export const forgetCreated = (): void => (seen.clear(), own.clear()); // tests
