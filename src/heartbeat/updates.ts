import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Conversation } from "../conversation/conversationmodel.ts";
import { convDb } from "../core/convdb.ts";
import { ledgerEntries } from "../core/messages.ts";
import { ROOT } from "../core/paths.ts";
import { told } from "../core/told.ts";
import { dayIn } from "../core/timezone.ts";
import { adoptFile } from "../modules/send/shots.ts";
import { capabilitiesOf } from "../policy/capabilities.ts";
import { CAPABILITIES, zoneOf, type Capability } from "../tenants/tenants.ts";
import { holdingNow } from "./notices.ts";

// PRODUCT UPDATES: a bigger new feature is told once in every chat that has it. An update is a file of the repository, updates/<YYYY-MM-DD>-<name>.md (what it is, why it is useful, how to try it), with an optional
// picture next to it. Code decides the facts (who has the feature, who was told, one a day, not while the chat is quiet) and hands the text to a look (facts.ts); the run writes the message in its own voice.

export interface Update {
  name: string; // the file name without .md: the key of the "told" mark
  date: string; // from the file name: a chat that began on that day or later is not told (to it the feature is not new)
  needs: Capability; // only a chat that has this capability is told
  groups: boolean; // groups are told too, not only private chats
  image?: string; // the picture's full path
  text: string;
}

const NAME = /^(\d{4}-\d{2}-\d{2})-[a-z0-9-]+\.md$/;
const FRESH_DAYS = 30; // an update nobody could be told by then is old news
const DAY = 86_400_000;

/** Pure: one update file. A mistake throws (an update is code: test/updates.test.ts reads the real ones). */
export function parseUpdate(file: string, text: string, dir: string): Update {
  const date = NAME.exec(file)?.[1];
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]+)$/.exec(text);
  if (!date || !m) throw new Error(`updates/${file}: want <YYYY-MM-DD>-<name>.md with a header between --- lines and a text`);
  const field = (key: string) => new RegExp(`^${key}:[ \\t]*(.*)$`, "m").exec(m[1]!)?.[1]?.trim();
  const needs = CAPABILITIES.find((c) => c === field("needs"));
  const groups = field("groups");
  const image = field("image");
  if (!needs) throw new Error(`updates/${file}: needs must be a capability (got "${field("needs")}")`);
  if (groups !== "yes" && groups !== "no") throw new Error(`updates/${file}: groups must be yes or no`);
  if (image && !existsSync(join(dir, image))) throw new Error(`updates/${file}: there is no picture ${image}`);
  return { name: file.slice(0, -3), date, needs, groups: groups === "yes", ...(image ? { image: join(dir, image) } : {}), text: m[2]!.trim() };
}

/** The updates in a folder, oldest first. */
export function readUpdates(dir = join(ROOT, "updates")): Update[] {
  return readdirSync(dir).filter((f) => NAME.test(f)).sort().map((f) => parseUpdate(f, readFileSync(join(dir, f), "utf8"), dir));
}

// Read once, when the process starts: an update pulled into the checkout before the restart describes a feature that is not running yet.
const updates = readUpdates();

/** The oldest update this chat should hear of now, or undefined. */
export function nextUpdate(conv: Conversation, now: Date, all: readonly Update[] = updates): Update | undefined {
  const zone = zoneOf(conv);
  const from = dayIn(new Date(now.getTime() - FRESH_DAYS * DAY), zone);
  const today = dayIn(now, zone);
  const caps = capabilitiesOf(conv);
  const fits = all.filter((u) => u.date >= from && u.date <= today && caps.has(u.needs) && (u.groups || conv.kind !== "group"));
  if (!fits.length || holdingNow(conv, now)) return undefined;
  const began = ledgerEntries(conv.logFile)[0]?.at;
  if (!began) return undefined; // (nobody has talked here yet)
  const db = convDb(conv.convId);
  if (now.getTime() - db.num("SELECT COALESCE(MAX(at), 0) FROM told WHERE key LIKE 'update:%'") < DAY) return undefined; // one a day
  return fits.find((u) => dayIn(new Date(began), zone) < u.date && !db.get("SELECT 1 FROM told WHERE key = ?", `update:${u.name}`));
}

/** The update as a fact for a look. The picture becomes a file of the conversation (the same bytes are kept once), which the send tool takes by its id. */
export function updateFact(conv: Conversation, u: Update): string {
  const picture = u.image ? adoptFile(conv.key, readFileSync(u.image), `${u.name.slice(11)}.png`)?.id : undefined;
  return [
    `A product update about yourself that nobody in this chat was told yet:\n${u.text}`,
    `Tell it in this check, although it is not urgent: they are meant to hear of it. Only if people are in the middle of a conversation leave it, a later check gets it again. Write it in your own voice and their language: what is new, what it could do for them (from what you know of this chat), and how to try it with one example. Keep it short, two or three sentences: pick the one or two points that matter most to them, never retell all of the above; if they use it already, say only what they may not know.${picture ? ` Send ${picture}, a picture of it with made-up content, with your message as its caption (300 characters at most); what does not fit, and a link, go in a message after it.` : ""} It is told once: do not come back to it.`,
  ].join("\n");
}

/** The look that was handed it sent its message. */
export const updateTold = (conv: Conversation, u: Update, now: number): void => void told(convDb(conv.convId), `update:${u.name}`, { once: true }, now);
