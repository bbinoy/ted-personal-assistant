// The names of the objects the run has READ, by id, so a question or a journal line can say "Embassy reception, Fri 21 Nov, 18:00" instead of an id. One mechanism for every connector: the
// result of any read tool of a conversation is walked for objects that have an id-like key and a title-like key (subject, summary, title, name) and, for an event, its start time. Only text the
// connector returned, never the model's words. In memory, per conversation, kept a day, bounded. (A mail also keeps its sender.)

import { clip } from "../core/sanitize.ts";
import { resultText } from "../modules/browse/browseguard.ts";
import { forgetCreatedGuests, idsInCall, isOwnAttendee, isSelf, norm } from "./created.ts";
import { whenOf } from "./format.ts";

const TTL_MS = 24 * 3_600_000;
const MAX_SEEN = 600;
const seen = new Map<string, Map<string, { title: string; from?: string; when?: string; guests?: number; at: number }>>();
const people = new Map<string, Map<string, { name: string; at: number; field: boolean }>>(); // per conversation: address -> the name a read gave it; `field`: a sender, guest or contact field said it, not words in a text (a mail's body can pair any name with any address)
export const forgetSeen = (): void => (seen.clear(), people.clear()); // tests

const ID_KEYS = ["conversationId", "conversation_id", "threadId", "thread_id", "messageId", "message_id", "eventId", "event_id", "pageId", "page_id", "fileId", "file_id", "id"];
const TITLE_KEYS = ["subject", "summary", "title", "name"];
const FROM_KEY = /^(?:last_?)?(?:from|sender)(?:_?name|_?email|_?address)?$/i; // (Mailbird's list rows say `lastSender`)
const textOf = (v: unknown): string | undefined => {
  if (typeof v === "string") return v.replace(/\s+/g, " ").trim() || undefined;
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    return textOf(o.name) ?? textOf(o.displayName) ?? textOf(o.email) ?? textOf(o.address);
  }
  return undefined;
};

// How many guests a delete of an event row would reach: a count only, never a name. The person themself (flagged `self`, or one of their own addresses) is not a guest, and as a mere invitee of
// someone else's event they reach nobody (0). A row with a time and no attendees list has none (Google and Mailbird both leave it out then); `attendeesOmitted` is unknown. Only a row with a time is an event.
function guestCount(conv: string, o: Record<string, unknown>): number | undefined {
  if (!whenOf(o)) return undefined;
  const list = Array.isArray(o.attendees) ? o.attendees : [];
  const others = list.filter((a) => !isOwnAttendee(conv, a));
  const org = o.organizer as unknown;
  const mine = isSelf(org) || list.some((a) => isSelf(a) && (a as Record<string, unknown>).organizer === true);
  // Someone else organises (Mailbird: `organizerEmail` or an address in `organizer`; Google: `organizer.email`).
  const orgAddr = [o.organizerEmail, typeof org === "string" ? org : (org as Record<string, unknown> | undefined)?.email].find((x) => typeof x === "string" && x.includes("@")) as string | undefined;
  const orgOther = !!orgAddr && !mine && !isOwnAttendee(conv, { email: orgAddr });
  // The person is only an invitee: deleting their own copy reaches nobody (the others keep theirs), so there are no guests to count, even when the list is hidden or omitted.
  if (orgOther && list.some((a) => isOwnAttendee(conv, a))) return 0;
  if (o.attendeesOmitted === true) return undefined;
  if (others.length === 0 && list.some(isSelf) && !mine) return undefined;
  const orgListed = others.some((a) => String((a as Record<string, unknown>)?.email ?? "").trim().toLowerCase() === orgAddr?.trim().toLowerCase());
  return others.length + (orgOther && !orgListed ? 1 : 0);
}

export function rememberNames(conv: string, response: unknown, now = Date.now()): void {
  let root: unknown = response;
  const text = typeof response === "string" ? response : resultText(response);
  if (text) {
    try {
      root = JSON.parse(text);
    } catch {
      return rememberPeople(conv, text, now); // (not JSON: a rendered list we cannot read ids from, but "Name <address>" can be read)
    }
  }
  const found: [string, { title: string; from?: string; when?: string; guests?: number }][] = [];
  const walk = (v: unknown, depth: number): void => {
    if (depth > 6 || !v || typeof v !== "object" || found.length > 200) return;
    if (Array.isArray(v)) return void v.forEach((x) => walk(x, depth + 1));
    const o = v as Record<string, unknown>;
    const title = TITLE_KEYS.map((k) => textOf(o[k])).find(Boolean);
    const id = ID_KEYS.map((k) => o[k]).find((x) => (typeof x === "string" && x) || typeof x === "number");
    if (title && id !== undefined) found.push([norm(id as string | number), { title, from: Object.keys(o).filter((k) => FROM_KEY.test(k)).map((k) => textOf(o[k])).find(Boolean), when: whenOf(o), guests: guestCount(conv, o) }]);
    for (const x of Object.values(o)) walk(x, depth + 1);
  };
  walk(root, 0);
  rememberPeople(conv, root, now);
  if (!found.length) return;
  const m = seen.get(conv) ?? seen.set(conv, new Map()).get(conv)!;
  for (const [k, e] of m) if (now - e.at >= TTL_MS) m.delete(k);
  for (const [id, e] of found) m.set(id, { ...e, at: now });
  while (m.size > MAX_SEEN) m.delete(m.keys().next().value!);
}

// The people a read showed: "Name <address>" in any string, or an object with a name and an address. Facts for the approval judge's context (peopleFor), never the model's words.
const NAME_ADDR = /"([^<>"@\n]{2,60})"\s*<([^<>\s@]+@[^<>\s]+)>|(?<![\p{L}'.-])((?:\p{Lu}[\p{L}'.-]*\s+){0,3}\p{Lu}[\p{L}'.-]*)\s*<([^<>\s@]+@[^<>\s]+)>/gu; // ("Name" <a@b> or Capitalised Words <a@b>)
const PERSON_KEY = /^(?:last_?)?(?:from|sender|to|cc|bcc|reply_?to|recipients?|attendees?|guests?|organizer|contacts?)$/i;
const ADDR_KEYS = ["email", "address", "emailAddress", "mail"];
function rememberPeople(conv: string, root: unknown, now: number): void {
  const found: [string, string, boolean][] = [];
  const walk = (v: unknown, depth: number, key = ""): void => {
    if (depth > 8 || found.length > 200) return;
    if (typeof v === "string") return void [...v.slice(0, 4000).matchAll(NAME_ADDR)].forEach((m) => found.push([(m[2] ?? m[4])!.toLowerCase(), (m[1] ?? m[3])!.trim(), PERSON_KEY.test(key) && m[0] === v.trim()]));
    if (!v || typeof v !== "object") return;
    if (Array.isArray(v)) return void v.forEach((x) => walk(x, depth + 1, key));
    const o = v as Record<string, unknown>;
    const addr = ADDR_KEYS.map((k) => o[k]).find((x) => typeof x === "string" && x.includes("@")) as string | undefined;
    const name = ["name", "displayName"].map((k) => o[k]).find((x) => typeof x === "string" && x.trim() && !x.includes("@")) as string | undefined;
    if (addr && name) found.push([addr.toLowerCase(), name.trim(), true]);
    for (const [k, x] of Object.entries(o)) walk(x, depth + 1, k);
  };
  walk(root, 0);
  if (!found.length) return;
  const m = people.get(conv) ?? people.set(conv, new Map()).get(conv)!;
  for (const [k, e] of m) if (now - e.at >= TTL_MS) m.delete(k);
  for (const [a, name, field] of found) if (field || !m.get(a)?.field) m.set(a, { name, at: now, field }); // (words in a text never replace what a field said)
  while (m.size > MAX_SEEN) m.delete(m.keys().next().value!);
}

// "Name <address>" for each address in `text` that a read of this conversation named; empty when none.
export function peopleFor(conv: string, text: string, now = Date.now()): string[] {
  const m = people.get(conv);
  if (!m) return [];
  const out = new Set<string>();
  for (const a of text.match(/[^\s<>"',;()\\]+@[^\s<>"',;()\\]+/g) ?? []) {
    const e = m.get(a.toLowerCase().replace(/[.:]+$/, ""));
    if (e && now - e.at < TTL_MS) out.add(`${clip(e.name, 60)} <${a}>`);
  }
  return [...out];
}

// For the judge: each address with the name a FIELD gave it, and the other addresses the same name was read under (a lookalike next to the real one). What only a text says is left out.
export function namesForJudge(conv: string, addresses: readonly string[], now = Date.now()): string[] {
  const known = [...(people.get(conv) ?? [])].filter(([, e]) => e.field && now - e.at < TTL_MS);
  return addresses.flatMap((a) => {
    const name = known.find(([k]) => k === a.toLowerCase())?.[1].name;
    if (!name) return [];
    const others = known.filter(([k, e]) => k !== a.toLowerCase() && e.name.toLowerCase() === name.toLowerCase()).map(([k]) => k).slice(0, 3);
    return [`${clip(name, 60)} <${clip(a, 120)}>${others.length ? `; the same name was also read with another address: ${others.map((o) => clip(o, 120)).join(", ")}` : ""}`];
  });
}

// “Title” from sender, or “Title”, Fri 21 Nov, 18:00–19:00: how a person knows the thing. Undefined when the run has not seen it.
export const seenName = (conv: string, id: string | number): string | undefined => {
  const e = seen.get(conv)?.get(norm(id));
  return e ? `“${clip(e.title, 120)}”${e.from ? ` from ${clip(e.from, 50)}` : ""}${e.when ? `, ${e.when}` : ""}` : undefined;
};

// A calendar write named people on an event: its recorded guest count (made or read) no longer holds, so the judge is no longer told a count for it until it is read again.
export function forgetGuests(conv: string, input: Record<string, unknown>): void {
  const ids = idsInCall(input);
  forgetCreatedGuests(conv, ids);
  for (const id of ids) {
    const e = seen.get(conv)?.get(id);
    if (e) delete e.guests;
  }
}

// The guest count of a read event (guestCount, an informational fact for the judge), if a read in this conversation showed one within 24 hours and nothing named people on it since.
export const seenGuests = (conv: string, id: string | number): number | undefined => {
  const e = seen.get(conv)?.get(norm(id));
  return e && Date.now() - e.at < TTL_MS ? e.guests : undefined;
};
