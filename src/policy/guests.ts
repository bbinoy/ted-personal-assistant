// Does a call name people: guests of a calendar event, recipients, e-mail addresses? ONE reader of the call's own arguments, by the words in the key, for the
// judge's veto (a call that would email people is never judged), the "Notifies:" line, a friend's Google and the edit-and-approve rule (policy.ts applyChanges).
// The real fields are many (attendees, attendeeEmails, addedAttendees, addedAttendeeEmails, guests, ...), so keys are read case-insensitively by token,
// camelCase or snake_case; a key that REMOVES people (removedAttendeeEmails) names nobody new.

const TOKENS = /^(attendees?|guests?|invitees?|recipients?|to|cc|bcc|emails?)$/;
const REMOVAL = /^(removed?|removing|deleted?)$/;

const keyTokens = (key: string): string[] => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
export const isPeopleKey = (key: string): boolean => {
  const t = keyTokens(key);
  return t.some((x) => TOKENS.test(x)) && !t.some((x) => REMOVAL.test(x));
};

// Something that could be a name or an address: any non-blank string inside (numbers and booleans, like guestsCanModify, name nobody).
const hasText = (v: unknown, depth = 0): boolean =>
  depth > 6 ? false : typeof v === "string" ? v.trim() !== "" : Array.isArray(v) ? v.some((x) => hasText(x, depth + 1)) : v && typeof v === "object" ? Object.values(v).some((x) => hasText(x, depth + 1)) : false;

function walk(v: unknown, depth: number): boolean {
  if (depth > 6) return false;
  if (Array.isArray(v)) return v.some((x) => walk(x, depth + 1));
  if (!v || typeof v !== "object") return false;
  return Object.entries(v).some(([k, x]) => (isPeopleKey(k) ? hasText(x) : walk(x, depth + 1)));
}

export const namesPeople = (input: Record<string, unknown>): boolean => walk(input, 0);

// The people a call names, lower-case: every string under a people key (an address, or a name), e.g. an event's guests.
const texts = (v: unknown, depth = 0): string[] =>
  depth > 6 ? [] : typeof v === "string" ? (v.trim() ? [v.trim().toLowerCase()] : []) : Array.isArray(v) ? v.flatMap((x) => texts(x, depth + 1)) : v && typeof v === "object" ? Object.values(v).flatMap((x) => texts(x, depth + 1)) : [];
export function peopleIn(v: unknown, depth = 0): string[] {
  if (depth > 6) return [];
  if (Array.isArray(v)) return v.flatMap((x) => peopleIn(x, depth + 1));
  if (!v || typeof v !== "object") return [];
  return Object.entries(v).flatMap(([k, x]) => (isPeopleKey(k) ? texts(x) : peopleIn(x, depth + 1)));
}

// The fields of a call that ask the calendar to email people, as "key=value", whatever the connector calls them: notifyAttendees / sendNotifications true, sendUpdates "all" or
// "externalOnly", notificationLevel anything but "NONE". A flag set to false, "none" or "NONE" asks for nothing. ONE reader: the "Notifies:" line and the delete veto use it.
const asks = (k: string, v: unknown): boolean => {
  const t = String(v).trim().toLowerCase();
  return /^(notifyAttendees|sendNotifications)$/i.test(k) ? t === "true" : /^(sendUpdates|send_updates)$/i.test(k) ? t === "all" || t === "externalonly" : /^notificationLevel$/i.test(k) ? t !== "" && t !== "none" && t !== "false" : false;
};
const notifyFields = (input: Record<string, unknown>): string[] => Object.entries(input).filter(([k, v]) => asks(k, v)).map(([k, v]) => `${k}=${String(v).slice(0, 40)}`);
export const asksToNotify = (input: Record<string, unknown>): boolean => notifyFields(input).length > 0;
// Would this call email anyone: it names guests or asks to notify. A delete that does is the person's call (the judge never sees it).
export const reachesPeople = (input: Record<string, unknown>): boolean => namesPeople(input) || asksToNotify(input);

// Pure: for a delete, whether the call names one occurrence of a repeating event (an instance id or time, a scope other than the series). Not knowing whether the event repeats, it says only what the call names.
export function occurrenceLine(input: Record<string, unknown>): string {
  const one = Object.entries(input).some(([k, v]) => (/instance|occurrence/i.test(k) && v) || (/^scope$/i.test(k) && /^(this|instance|occurrence|single|one)/i.test(String(v))));
  return `\nOccurrence: ${one ? "this call names one occurrence" : "this call names no single occurrence (if the event repeats, the whole series goes)"}`;
}

// Pure: for a calendar write, one line for the judge (not the owner) saying whether this call names guests or asks for notifications. It only reads the call's own
// arguments (a flag set to false asks for nothing); whether an existing event has guests is not known here.
export function notifyLine(input: Record<string, unknown>): string {
  const notify = notifyFields(input);
  return `\nNotifies: ${namesPeople(input) ? "this call names guests" : "this call names no guests"}${notify.length ? `; ${notify.join(", ")}` : "; this call asks for no notifications"} (guests already on an existing event are not shown here)`;
}
