import { createHash, randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { hasConvDb, liveConvDb, peekConvDb } from "../core/convdb.ts";
import { convPaths, isConvId, isGroupConv, type ConvId } from "../core/convpaths.ts";
import { messagesSince } from "../core/messages.ts";
import type { Db } from "../core/db.ts";
import { instanceDb } from "../core/instancedb.ts";
import { clean, oneLine } from "../core/sanitize.ts";
import { settings } from "../core/settings.ts";
import { addDays, daysBetween, localOf, todayIn, wallToUtc } from "../tasks/when.ts";
import { fsrs, type Memory } from "../core/fsrs.ts";

// The learning cards of ONE conversation (docs/ARCHITECTURE.md "Learning cards"): a deck in its assistant.db, a card is any fact (front, back). The model files cards into topics it chooses
// (one level: "Spanish", "Capitals"). Progress is per learner: a card with learner NULL is everyone's in the conversation, each with their own progress; a card with a name is that person's.
// A private chat has one implicit learner, '' (the empty name). The chat tool (modules/cards) and the practice page read and write the same rows, so a drill in chat and one on the page share progress.
// Cards are archived, never deleted (the undo); the review log is append-only and kept two years (a retention rule). Days are LOCAL days of the conversation's zone, passed in by the caller.

export const LIMITS = { front: 500, back: 1000, topic: 80, learner: 80, cards: 5000, batch: 100, list: 200, reviews: 50, person: 40 } as const;
export const REVIEW_KEEP_MS = 2 * 365 * 86_400_000;
const SOURCES = ["chat", "web"] as const;
export type Source = (typeof SOURCES)[number];

export class CardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CardError";
  }
}

export interface Card {
  id: number;
  front: string;
  back: string;
  topic: string; // '' = none
  learner: string | null; // null = everyone in the conversation
  created: number;
  archived?: number;
}
/** A card as one learner sees it: `level` how well they know it (0 = new, never answered by them; to 5), `memory` what that and the schedule come from, `last` the local day of their last answer, `due` the local day it is due (these three undefined while new), `isDue` = due today or earlier, or new. */
export interface CardState extends Card {
  level: number;
  memory?: Memory;
  last?: string;
  due?: string;
  isDue: boolean;
}
export interface Stats {
  dayStreak: number; // consecutive local days, ending today or yesterday, with at least one review
  total: number; // cards this learner can see (not archived)
  wellKnown: number; // of those, at level 3 (good) or better
  rightStreak: number; // the most recent reviews in a row that were right
  today: number; // reviews today
}
export interface TopicCount {
  topic: string;
  n: number;
}

interface Row {
  id: number;
  front: string;
  back: string;
  topic: string;
  learner: string | null;
  created: number;
  archived: number | null;
}
const toCard = (r: Row): Card => ({ id: r.id, front: r.front, back: r.back, topic: r.topic, learner: r.learner, created: r.created, ...(r.archived !== null ? { archived: r.archived } : {}) });

const writeDb = (conv: ConvId): Db => {
  const db = liveConvDb(conv);
  if (!db) throw new CardError("The cards cannot be changed right now: this conversation's database is being repaired.");
  return db;
};
const readDb = (conv: ConvId): Db | undefined => peekConvDb(conv);

// ---- validation, in words the model can act on ----

const text = (label: string, v: string, max: number): string => {
  const t = clean(`card ${label}`, v, { max: 100_000 }).trim();
  if (!t) throw new CardError(`${label} is empty.`);
  if (t.length > max) throw new CardError(`${label} is too long (${max} characters at most): shorten it.`);
  return t;
};

/** A topic as stored: one line, spaces collapsed; '' for none. */
function cleanTopic(v: string | null | undefined): string {
  const t = oneLine("card topic", v ?? "", 100_000).replace(/\s+/g, " ").trim();
  if (t.length > LIMITS.topic) throw new CardError(`topic is too long (${LIMITS.topic} characters at most).`);
  return t;
}
/** A learner's name as stored: one line; null or empty = everyone (shared). */
function cleanLearner(v: string | null | undefined): string | null {
  const t = oneLine("card learner", v ?? "", 100_000).trim();
  if (t.length > LIMITS.learner) throw new CardError(`learner name is too long (${LIMITS.learner} characters at most).`);
  return t || null;
}
const who = (v: string | null | undefined): string => cleanLearner(v) ?? ""; // the learner whose progress it is: '' for the implicit one

// ---- the deck ----

export interface NewCard {
  front: string;
  back: string;
  topic?: string;
  learner?: string | null;
}

/** Adds cards (one transaction). A card whose front is already in the deck, live, for the same learner and topic is skipped (`skipped`), so asking twice adds nothing twice. */
export function addCards(conv: ConvId, cards: readonly NewCard[], now = Date.now()): { added: Card[]; skipped: number } {
  if (!cards.length) throw new CardError("No cards given.");
  if (cards.length > LIMITS.batch) throw new CardError(`At most ${LIMITS.batch} cards in one call: split it.`);
  const db = writeDb(conv);
  return db.tx(() => {
    if (db.num("SELECT COUNT(*) FROM cards WHERE archived IS NULL") + cards.length > LIMITS.cards) throw new CardError(`The deck is full (${LIMITS.cards} cards at most): archive cards that are no longer wanted first.`);
    const added: Card[] = [];
    let skipped = 0;
    for (const c of cards) {
      const front = text("front", c.front, LIMITS.front);
      const back = text("back", c.back, LIMITS.back);
      const topic = cleanTopic(c.topic);
      const learner = cleanLearner(c.learner);
      if (db.get("SELECT 1 FROM cards WHERE archived IS NULL AND front = ? AND topic = ? AND learner IS ?", front, topic, learner)) {
        skipped++;
        continue;
      }
      const id = db.run("INSERT INTO cards (front, back, topic, learner, created) VALUES (?, ?, ?, ?, ?)", front, back, topic, learner, now).lastInsertRowid;
      added.push(toCard(db.get<Row>("SELECT * FROM cards WHERE id = ?", id)!));
    }
    return { added, skipped };
  });
}

export interface CardEdit {
  id: number;
  front?: string;
  back?: string;
  topic?: string | null;
  learner?: string | null; // null or '' = everyone; undefined = unchanged
  archived?: boolean; // true archives, false brings it back
}

/** Edits cards (one transaction); a number that is not a card is reported in `missing` and the rest still applies. */
export function editCards(conv: ConvId, edits: readonly CardEdit[], now = Date.now()): { changed: number; missing: number[] } {
  if (edits.length > LIMITS.batch * 5) throw new CardError(`At most ${LIMITS.batch * 5} edits in one call: split it.`);
  const db = writeDb(conv);
  return db.tx(() => {
    let changed = 0;
    const missing: number[] = [];
    for (const e of edits) {
      const r = db.get<Row>("SELECT * FROM cards WHERE id = ?", e.id);
      if (!r) {
        missing.push(e.id);
        continue;
      }
      const set: Record<string, string | number | null> = {};
      if (e.front !== undefined) set.front = text("front", e.front, LIMITS.front);
      if (e.back !== undefined) set.back = text("back", e.back, LIMITS.back);
      if (e.topic !== undefined) set.topic = cleanTopic(e.topic);
      if (e.learner !== undefined) set.learner = cleanLearner(e.learner);
      if (e.archived !== undefined) set.archived = e.archived ? (r.archived ?? now) : null;
      const diff = Object.entries(set).filter(([k, v]) => r[k as keyof Row] !== v);
      if (!diff.length) continue;
      db.run(`UPDATE cards SET ${diff.map(([k]) => `${k} = ?`).join(", ")} WHERE id = ?`, ...diff.map(([, v]) => v), e.id);
      changed++;
    }
    return { changed, missing };
  });
}

/** Renames a topic, or merges it into another (exact and case-sensitive, like the lists). Archived cards move too. Returns the cards moved. */
export function renameTopic(conv: ConvId, from: string, to: string): number {
  const a = cleanTopic(from);
  if (!a) throw new CardError("from is empty.");
  return writeDb(conv).run("UPDATE cards SET topic = ? WHERE topic = ?", cleanTopic(to), a).changes;
}

export interface Filter {
  topic?: string; // only this topic
  learner?: string | null; // cards this learner sees (their own and the shared ones); absent: every card
  archived?: boolean; // true: archived ones too
  limit?: number;
}

/** The cards, oldest first. */
export function listCards(conv: ConvId, f: Filter = {}): Card[] {
  const db = readDb(conv);
  if (!db) return [];
  const topic = f.topic === undefined ? undefined : cleanTopic(f.topic);
  const cards = db.all<Row>(`SELECT * FROM cards ${f.archived ? "" : "WHERE archived IS NULL"} ORDER BY id`).map(toCard);
  return cards.filter((c) => (topic === undefined || c.topic === topic) && (f.learner === undefined || c.learner === null || c.learner === who(f.learner))).slice(0, f.limit ?? LIMITS.list);
}

/** The topics in use with how many live cards each holds (those the learner sees, when given), by name. Cards with no topic are counted under ''. */
export const topicsIn = (conv: ConvId, learner?: string | null): TopicCount[] => topicsOf(listCards(conv, { learner, limit: LIMITS.cards }));

/** The same from cards already read, so a caller that has them reads once. */
function topicsOf(cards: readonly { topic: string }[]): TopicCount[] {
  const n = new Map<string, number>();
  for (const c of cards) n.set(c.topic, (n.get(c.topic) ?? 0) + 1);
  return [...n].map(([topic, count]) => ({ topic, n: count })).sort((a, b) => a.topic.localeCompare(b.topic));
}

/** The names of the people in a GROUP as the chat log knows them: members write lines that start "Name (a member): ". Facts the code already keeps (core/messages.ts); no roster of its own. A private chat has none. */
const namesSeen = new Map<ConvId, { stamp: string; names: string[] }>(); // (the page asks on every load: the log is read again only when it changed)
function memberNames(conv: ConvId): string[] {
  if (!isGroupConv(conv)) return [];
  const file = convPaths(conv).messages;
  const st = statSync(file, { throwIfNoEntry: false });
  const stamp = st ? `${st.mtimeMs}:${st.size}` : "";
  const seen = namesSeen.get(conv);
  if (seen?.stamp === stamp) return seen.names;
  const names = new Set<string>();
  for (const m of messagesSince(undefined, convPaths(conv).messages)) {
    if (m.kind !== "member") continue;
    const name = (/^([^:\n]{1,40}):\s/.exec(m.text)?.[1] ?? "").replace(/\s*\((?:the owner|a member)\)$/, "").trim();
    if (name && name !== "a member") names.add(name);
  }
  namesSeen.set(conv, { stamp, names: [...names] });
  return [...names];
}

/** Who the page can ask "Who are you?" in a group: the members the chat log knows and the people who already have cards or progress, by name. A private chat (one person) has no one to pick from: []. */
export const pickableIn = (conv: ConvId): string[] => (isGroupConv(conv) ? [...new Set([...memberNames(conv), ...learnersOf(conv)])].sort((a, b) => a.localeCompare(b)).slice(0, 100) : []);

/** The names of the people with cards or progress in this conversation (never ''). */
export function learnersOf(conv: ConvId): string[] {
  const db = readDb(conv);
  if (!db) return [];
  return db.all<{ learner: string }>("SELECT learner FROM cards WHERE learner IS NOT NULL AND learner <> '' UNION SELECT learner FROM card_progress WHERE learner <> '' ORDER BY learner").map((r) => r.learner);
}

// ---- what a learner sees ----

/** Every live card as `learner` sees it (own and shared), with how well they know it and its due day. `opts.archived`: archived ones too. */
export function cardStates(conv: ConvId, learner: string | null | undefined, now: number, zone: string, opts: { archived?: boolean } = {}): CardState[] {
  const db = readDb(conv);
  if (!db) return [];
  const me = who(learner);
  const today = todayIn(now, zone);
  const rows = db.all<Row & Partial<Progress>>(
    `SELECT c.*, p.stability, p.difficulty, p.due, p.last FROM cards c LEFT JOIN card_progress p ON p.card = c.id AND p.learner = ? WHERE (c.learner IS NULL OR c.learner = ?) ${opts.archived ? "" : "AND c.archived IS NULL"} ORDER BY c.id`,
    me,
    me,
  );
  return rows.map((r) => {
    if (!r.due) return { ...toCard(r), level: 0, isDue: true };
    const memory = { s: r.stability!, d: r.difficulty! };
    return { ...toCard(r), level: level(memory), memory, last: localOf(r.last!, zone).date, due: r.due, isDue: r.due <= today };
  });
}

/** The cards to drill now: those due today or before, the most overdue first (the less known first on a tie), then the new ones, oldest first. `n`: at most this many; `topic`: only that one. */
export function dueCards(conv: ConvId, learner: string | null | undefined, now: number, zone: string, n?: number, topic?: string): CardState[] {
  const t = topic === undefined ? undefined : cleanTopic(topic);
  return drillOrder(cardStates(conv, learner, now, zone).filter((c) => t === undefined || c.topic === t), n);
}

/** The same from cards already read (`cardStates`), so a caller that has them reads once. Cards of the same due day and level, and the new cards, come in a fresh random order each time, so the same ones do not always come first. */
export function drillOrder(states: readonly CardState[], n?: number, random: () => number = Math.random): CardState[] {
  const all = states.filter((c) => c.isDue).map((c) => ({ c, r: random() }));
  const old = all.filter((x) => x.c.due !== undefined).sort((a, b) => (a.c.due! < b.c.due! ? -1 : a.c.due! > b.c.due! ? 1 : a.c.level - b.c.level || a.r - b.r));
  const fresh = all.filter((x) => x.c.due === undefined).sort((a, b) => a.r - b.r);
  return [...old, ...fresh].slice(0, n ?? LIMITS.list).map((x) => x.c);
}

export interface Review {
  level: number;
  due: string;
}

/** A learner's row of a card. */
interface Progress {
  stability: number;
  difficulty: number;
  due: string;
  last: number;
}
const { answered, waitDays, level } = fsrs();

function saveProgress(db: Db, card: number, me: string, m: Memory, day: string, last: number): Review {
  const due = addDays(day, waitDays(m));
  db.run("INSERT INTO card_progress (card, learner, stability, difficulty, due, last) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (card, learner) DO UPDATE SET stability = excluded.stability, difficulty = excluded.difficulty, due = excluded.due, last = excluded.last", card, me, m.s, m.d, due, last);
  return { level: level(m), due };
}

/** Carries over a learner's progress from another system, without an answer: `days` is the wait the card had reached there (0 makes it new again), counted from `last` (the local day it was last practised, today when omitted). No review row, so the streaks are not touched. */
export function placeCard(conv: ConvId, card: number, learner: string | null | undefined, days: number, last: string | undefined, now: number, zone: string): Review | null {
  const me = who(learner);
  if (!Number.isInteger(days) || days < 0 || days > 36500) throw new CardError("days is a whole number, 0 (new) or more.");
  const today = todayIn(now, zone);
  if (last !== undefined && (!/^\d{4}-\d{2}-\d{2}$/.test(last) || addDays(last, 0) !== last || last > today)) throw new CardError(`last must be a day like ${today}, not in the future.`);
  const db = writeDb(conv);
  return db.tx(() => {
    const c = db.get<Row>("SELECT * FROM cards WHERE id = ?", card);
    if (!c || c.archived !== null) throw new CardError(`There is no live card #${card}.`);
    if (c.learner !== null && c.learner !== me) throw new CardError(`Card #${card} is ${c.learner}'s own card.`);
    if (days === 0) {
      db.run("DELETE FROM card_progress WHERE card = ? AND learner = ?", card, me);
      return null;
    }
    const day = last ?? today;
    return saveProgress(db, card, me, { s: days, d: answered(undefined, true, 0).d }, day, day === today ? now : wallToUtc(zone, day, "12:00"));
  });
}

/** Whether this very answer (one card, one learner, one moment) is in the log: the page sends an answer again when it never heard that it arrived. */
export const hasReview = (conv: ConvId, card: number, learner: string | null | undefined, at: number): boolean => !!readDb(conv)?.get("SELECT 1 FROM card_reviews WHERE at = ? AND card = ? AND learner = ?", at, card, who(learner));

/** Records one answer (the review log and the learner's progress in one transaction) and says how well the card is known now and the local day the card is due again. `now` is when it was answered: the page may deliver it later. */
export function reviewCard(conv: ConvId, card: number, learner: string | null | undefined, correct: boolean, source: Source, now: number, zone: string): Review {
  const me = who(learner);
  const db = writeDb(conv);
  return db.tx(() => {
    const c = db.get<Row>("SELECT * FROM cards WHERE id = ?", card);
    if (!c || c.archived !== null) throw new CardError(`There is no live card #${card}.`);
    if (c.learner !== null && c.learner !== me) throw new CardError(`Card #${card} is ${c.learner}'s own card.`);
    const was = db.get<Progress>("SELECT stability, difficulty, due, last FROM card_progress WHERE card = ? AND learner = ?", card, me);
    const today = todayIn(now, zone);
    db.run("INSERT INTO card_reviews (card, learner, at, correct, source) VALUES (?, ?, ?, ?, ?)", card, me, now, correct ? 1 : 0, source);
    const memory = was && { s: was.stability, d: was.difficulty };
    if (was && was.last > now) return { level: level(memory), due: was.due }; // (delivered late, and the card was answered since: the newer answer stands)
    return saveProgress(db, card, me, answered(memory, correct, was ? daysBetween(localOf(was.last, zone).date, today) : 0), today, now); // (practice ahead of time needs no rule: the sooner it is asked again, the less a right answer adds)
  });
}

/** The learner's numbers: chat and page reviews both count. `states`: the learner's cards when the caller has read them. */
export function statsOf(conv: ConvId, learner: string | null | undefined, now: number, zone: string, states?: readonly CardState[]): Stats {
  const db = readDb(conv);
  const me = who(learner);
  if (!db) return { dayStreak: 0, total: 0, wellKnown: 0, rightStreak: 0, today: 0 };
  states ??= cardStates(conv, me, now, zone);
  const today = todayIn(now, zone);
  // The days with a review, from the first and last review of each 12-hour slice: a local day is at least 23 hours, so a slice touches at most two, and these two name them.
  const days = new Set(db.all<{ a: number; b: number }>("SELECT MIN(at) AS a, MAX(at) AS b FROM card_reviews WHERE learner = ? GROUP BY at / 43200000 ORDER BY a DESC LIMIT 1000", me).flatMap((r) => [localOf(r.a, zone).date, localOf(r.b, zone).date]));
  let day = days.has(today) ? today : addDays(today, -1);
  let dayStreak = 0;
  while (days.has(day)) {
    dayStreak++;
    day = addDays(day, -1);
  }
  let rightStreak = 0;
  for (const r of db.all<{ correct: number }>("SELECT correct FROM card_reviews WHERE learner = ? ORDER BY at DESC, id DESC LIMIT 1000", me)) {
    if (!r.correct) break;
    rightStreak++;
  }
  return {
    dayStreak,
    total: states.length,
    wellKnown: states.filter((c) => c.level >= 3).length,
    rightStreak,
    today: db.all<{ at: number }>("SELECT at FROM card_reviews WHERE learner = ? AND at >= ?", me, now - 2 * 86_400_000).filter((r) => localOf(r.at, zone).date === today).length, // (a local day is under 2 days of UTC)
  };
}

/** Everything the practice page shows one learner: the topics (with the counts of the cards they see), the cards with how well they are known and their due day, and the numbers. */
export function learnerState(conv: ConvId, learner: string | null | undefined, now: number, zone: string): { topics: TopicCount[]; cards: CardState[]; stats: Stats } {
  const cards = cardStates(conv, learner, now, zone);
  return { topics: topicsOf(cards), cards, stats: statsOf(conv, learner, now, zone, cards) };
}

// ---- the practice page's link ----

const hashOf = (token: string): string => createHash("sha256").update(token).digest("hex");

/** The conversation's link token: the one it has, or a new one (128 random bits). `renew` revokes the old one first. The token is kept in the conversation's own database (so the same link can be posted again) and its sha256 in the instance's, to find the conversation from a token. */
export function cardLink(conv: ConvId, o: { renew?: boolean } = {}, now = Date.now()): string {
  const db = writeDb(conv);
  const inst = instanceDb();
  const old = db.get<{ token: string }>("SELECT token FROM card_link WHERE id = 1")?.token;
  if (old && !o.renew) {
    inst.run("INSERT OR IGNORE INTO card_links (hash, conv, created) VALUES (?, ?, ?)", hashOf(old), conv, now); // (two databases, no shared transaction: a half-done earlier call heals here)
    return old;
  }
  const token = randomBytes(16).toString("base64url");
  if (old) inst.run("DELETE FROM card_links WHERE hash = ?", hashOf(old));
  db.run("INSERT INTO card_link (id, token, created) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET token = excluded.token, created = excluded.created", token, now);
  inst.run("INSERT INTO card_links (hash, conv, created) VALUES (?, ?, ?)", hashOf(token), conv, now);
  return token;
}

/** The conversation a link token opens, or undefined (unknown, revoked or not a token). */
export function resolveLink(token: string): ConvId | undefined {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return undefined;
  const conv = instanceDb().get<{ conv: string }>("SELECT conv FROM card_links WHERE hash = ?", hashOf(token))?.conv;
  return conv !== undefined && isConvId(conv) && hasConvDb(conv) ? conv : undefined; // (a forgotten conversation's stale hash opens nothing)
}

/** Whether the page has a public address to be linked on (INTAKE_BASE_URL); `linkUrl` is that address for a token. */
export const pageReady = (): boolean => !!settings.intake.baseUrl;
export const linkUrl = (token: string): string => `${settings.intake.baseUrl}/learn/${token}`;

// ---- retention ----

/** Review rows older than two years (the nightly rule, heartbeat/convretention.ts); cards, progress and the link stay. Returns how many. */
export function pruneReviews(db: Db, now: number, dry: boolean): number {
  const cut = now - REVIEW_KEEP_MS;
  return dry ? db.num("SELECT COUNT(*) FROM card_reviews WHERE at < ?", cut) : db.run("DELETE FROM card_reviews WHERE at < ?", cut).changes;
}
