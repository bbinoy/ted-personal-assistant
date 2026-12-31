import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { hasConvDb, liveConvDb, peekConvDb } from "./convdb.ts";
import { isConvId, type ConvId } from "./convpaths.ts";
import type { Db } from "./db.ts";
import { instanceDb } from "./instancedb.ts";
import { settings } from "./settings.ts";

// The secret links of a conversation's web pages ("learn": the cards page, "tasks": the task page, "connect": the connections page), and the PIN of a page that asks for one. A link is 128 random bits and opens ONE page of ONE
// conversation. The token is kept in the conversation's own database (so the same link can be posted again) and only its sha256 in the instance's, to find the conversation from a token.
// The PIN is chosen on the page by whoever opens it first and is kept as a salted scrypt hash next to the token. It is never seen by a model. A new link starts over: no PIN, no unlocked device.

export type Page = "learn" | "tasks" | "connect";

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

/** The conversation's link token for a page: the one it has, or a new one. `renew` revokes the old one, its PIN and every unlocked device. Undefined: the database cannot be written now (it is being repaired). */
export function pageLink(conv: ConvId, page: Page, o: { renew?: boolean } = {}, now = Date.now()): string | undefined {
  const db = liveConvDb(conv);
  if (!db) return undefined;
  const inst = instanceDb();
  const old = db.get<{ token: string }>("SELECT token FROM page_link WHERE page = ?", page)?.token;
  if (old && !o.renew) {
    inst.run("INSERT OR IGNORE INTO page_links (hash, page, conv, created) VALUES (?, ?, ?, ?)", hashOf(old), page, conv, now); // (two databases, no shared transaction: a half-done earlier call heals here)
    return old;
  }
  const token = randomBytes(16).toString("base64url");
  if (old) inst.run("DELETE FROM page_links WHERE hash = ?", hashOf(old));
  db.run("INSERT OR REPLACE INTO page_link (page, token, created) VALUES (?, ?, ?)", page, token, now); // (REPLACE: the PIN, its key and the count of wrong tries go with the old row)
  inst.run("INSERT INTO page_links (hash, page, conv, created) VALUES (?, ?, ?, ?)", hashOf(token), page, conv, now);
  return token;
}

/** The conversation whose `page` a link token opens, or undefined (unknown, revoked, another page's, or not a token). */
export function resolvePageLink(page: Page, token: string): ConvId | undefined {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return undefined;
  const conv = instanceDb().get<{ conv: string }>("SELECT conv FROM page_links WHERE hash = ? AND page = ?", hashOf(token), page)?.conv;
  return conv !== undefined && isConvId(conv) && hasConvDb(conv) ? conv : undefined; // (a forgotten conversation's stale hash opens nothing)
}

const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i;
/** Whether an Origin header is a page's own: the public address, or this machine. */
export const ownOrigin = (origin: string): boolean => LOOPBACK_ORIGIN.test(origin) || (!!settings.intake.baseUrl && origin === new URL(settings.intake.baseUrl).origin);

// ---- the PIN ----

export const PIN_TRIES = 10; // wrong PINs in a row, over any time, before the link is dead: a guesser gets 10 of ten thousand (4 digits) or a million (6), and a new link is one message away
const UNLOCKED_MS = 30 * 86_400_000; // how long a device stays unlocked, counted from the PIN
export const UNLOCKED_SECONDS = UNLOCKED_MS / 1000;

const derive = promisify(scrypt) as (pin: string, salt: Buffer, length: number) => Promise<Buffer>;
const row = (db: Db | undefined, page: Page) => db?.get<{ pin: string | null; key: string | null; tries: number }>("SELECT pin, key, tries FROM page_link WHERE page = ?", page);

/** What the page must ask: "unset" (nobody chose a PIN yet), "set", or "dead" (too many wrong tries: only a new link helps; unlocked devices stay so). */
export function pinState(conv: ConvId, page: Page): "unset" | "set" | "dead" {
  const r = row(peekConvDb(conv), page);
  return !r?.pin ? "unset" : r.tries >= PIN_TRIES ? "dead" : "set";
}

/** Why a PIN cannot be chosen, in words for the page, or undefined when it can. The first ones a guesser tries (1234, 1111, 1212, a year) are refused: they are what 10 tries would find. */
export function pinProblem(pin: string): string | undefined {
  if (!/^\d{4,6}$/.test(pin)) return "Use 4 to 6 digits.";
  const step = pin.charCodeAt(1) - pin.charCodeAt(0);
  const run = Math.abs(step) <= 1 && [...pin].every((_, i) => i === 0 || pin.charCodeAt(i) - pin.charCodeAt(i - 1) === step);
  const plain = new Set(pin).size < (pin.length === 4 ? 3 : 4) || /^(19|20)\d\d$/.test(pin);
  return run || plain ? "That one is too easy to guess. Use no year, no digits in a row and few repeats." : undefined;
}

/** Sets the first PIN. False when somebody was faster: a PIN is only ever set once per link. */
export async function setPin(conv: ConvId, page: Page, token: string, pin: string): Promise<boolean> {
  const salt = randomBytes(16);
  const hash = await derive(pin, salt, 32);
  return !!liveConvDb(conv)?.run("UPDATE page_link SET pin = ?, key = ?, tries = 0 WHERE page = ? AND token = ? AND pin IS NULL", `${salt.toString("hex")}:${hash.toString("hex")}`, randomBytes(32).toString("hex"), page, token).changes; // (the token: a link renewed meanwhile is not this one)
}

/** Whether this is the PIN. Every try is counted BEFORE it is checked, so tries sent at once cannot pass the limit; the right one resets the count. */
export async function checkPin(conv: ConvId, page: Page, token: string, pin: string): Promise<boolean> {
  const db = liveConvDb(conv);
  if (!db?.run("UPDATE page_link SET tries = tries + 1 WHERE page = ? AND token = ? AND pin IS NOT NULL AND tries < ?", page, token, PIN_TRIES).changes) return false;
  const [salt, want] = row(db, page)!.pin!.split(":").map((x) => Buffer.from(x, "hex")) as [Buffer, Buffer];
  if (!timingSafeEqual(await derive(pin, salt, want.length), want)) return false;
  return !!liveConvDb(conv)?.run("UPDATE page_link SET tries = 0 WHERE page = ? AND token = ?", page, token).changes;
}

const sign = (key: string, until: string): string => createHmac("sha256", key).update(until).digest("base64url");

/** What an unlocked device carries (a cookie): until when, signed with the link's own key, so nothing is stored per device and a new link ends them all. */
export function unlockPass(conv: ConvId, page: Page, now = Date.now()): string {
  const until = String(now + UNLOCKED_MS);
  return `${until}.${sign(row(peekConvDb(conv), page)!.key!, until)}`;
}

export function passOk(conv: ConvId, page: Page, pass: string | undefined, now = Date.now()): boolean {
  const [, until, mac] = /^(\d{13})\.([A-Za-z0-9_-]{43})$/.exec(pass ?? "") ?? [];
  const key = row(peekConvDb(conv), page)?.key;
  return !!until && !!mac && !!key && Number(until) > now && timingSafeEqual(Buffer.from(sign(key, until)), Buffer.from(mac));
}
