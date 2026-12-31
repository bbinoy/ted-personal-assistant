import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { cardStates, CardError, hasReview, learnerState, pickableIn, reviewCard, statsOf, LIMITS, type CardState } from "../../cards/store.ts";
import { csp, linkedPageServer, startLinkedPage, type LinkedPage, type LinkedPageOptions, type Visit } from "../../conversation/linkedpage.ts";
import { isGroupConv, tenantIdOfConv, type ConvId } from "../../core/convpaths.ts";
import { emitRecord } from "../../core/events.ts";
import { fsrs } from "../../core/fsrs.ts";
import { OUTBOX } from "../../core/pageapp.ts";
import { settings } from "../../core/settings.ts";
import { ICONS, PUP_ART, PUP_JS, UI_CSS } from "../../core/ui.ts";
import { tenantById } from "../../tenants/tenants.ts";
import { todayIn } from "../../tasks/when.ts";

// The learning cards' practice page (docs/SETUP.md "The learning cards page"): one self-contained page (page.html, inline style and script) and a small JSON API, served by conversation/linkedpage.ts under the
// conversation's own secret link, INTAKE_BASE_URL/learn/<token>. It asks for no PIN: a deck is nothing private, and the link opens nothing else. Code, no model.

const PAGE = readFileSync(new URL("./page.html", import.meta.url), "utf8").replace("{{ui}}", () => UI_CSS).replace("{{pup}}", () => PUP_ART).replace("{{pupjs}}", () => PUP_JS).replace("{{icons}}", () => JSON.stringify(ICONS)).replace("{{outbox}}", () => OUTBOX).replace("{{fsrs}}", () => fsrs.toString()); // (the page schedules by the very same code while Ted is away; Node has stripped its types)
const sha = (s: string): string => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
// The page's one inline style and one inline script are allowed by their hashes (computed once), nothing else is.
const CSP = csp(sha(/<script>([\s\S]*?)<\/script>/.exec(PAGE)![1]!), sha(/<style>([\s\S]*?)<\/style>/.exec(PAGE)![1]!));

/**
 * The learner a request means. A private chat has one person, the implicit learner: null (a name there is refused). A group has several: the page asks "Who are you?", so a request names someone from `known`
 * (the members and learners the conversation has), or a new name the person typed (`isNew`, one line, 40 characters at most). Never another person's progress in place of the one asked for: an unknown or
 * missing name is `undefined` (400), except that a group's page that has not asked yet is `null`.
 */
function resolveLearner(group: boolean, known: readonly string[], asked: unknown, isNew: boolean): string | null | undefined {
  if (asked == null || asked === "") return null;
  if (typeof asked !== "string" || !group) return undefined;
  const name = asked.replace(/\s+/g, " ").trim();
  if (known.includes(name)) return name;
  return isNew && name.length > 0 && name.length <= LIMITS.person && !/\p{C}/u.test(name) ? name : undefined;
}

/** A private chat's one person, by first name, for the page's greeting: the friend's name, or the owner's when OWNER_NAME is set; null in a group (the page shows the picked learner) or when unknown. */
function nameOf(conv: ConvId): string | null {
  if (isGroupConv(conv)) return null;
  const id = tenantIdOfConv(conv);
  const full = id ? tenantById(id)?.name : settings.owner === "the owner" ? undefined : settings.owner; // ("the owner" is the neutral default, no name)
  return full?.trim().split(/\s+/)[0] || null;
}

const NO_STATS = { dayStreak: 0, total: 0, wellKnown: 0, rightStreak: 0, today: 0 };

/** By due day, new ones last: the order of a topic's cards on the page. What is practised, and in which order, the page draws itself. */
function ordered(cards: readonly CardState[]) {
  return cards.toSorted((a, b) => ((a.due ?? "~") < (b.due ?? "~") ? -1 : (a.due ?? "~") > (b.due ?? "~") ? 1 : a.id - b.id)).map((c) => ({ id: c.id, front: c.front, back: c.back, topic: c.topic, shared: c.learner === null, memory: c.memory ?? null, last: c.last ?? null, isDue: c.isDue, due: c.due ?? null }));
}

const json = (v: Visit, body: unknown): void => v.send(200, "application/json", JSON.stringify(body));

function state(v: Visit): void {
  const { conv, zone, now } = v;
  const pick = isGroupConv(conv);
  const learners = pickableIn(conv); // (a group: the names to pick from; a private chat: none, the one person is implicit)
  const learner = resolveLearner(pick, learners, v.query.get("learner"), v.query.get("new") === "1");
  if (learner === undefined) return v.plain(400, "bad request");
  const today = todayIn(now, zone);
  if (pick && learner === null) return json(v, { pick, learners, learner, name: null, today, topics: [], cards: [], stats: NO_STATS }); // (nobody chosen yet: the page asks, and shows no one's cards)
  const s = learnerState(conv, learner, now, zone);
  json(v, { pick, learners, learner, name: nameOf(conv), today, topics: s.topics, cards: ordered(s.cards), stats: s.stats });
}

function review(v: Visit, raw: string): void {
  const { conv, zone, now } = v;
  let b: { learner?: unknown; new?: unknown; card?: unknown; right?: unknown; at?: unknown };
  try {
    b = JSON.parse(raw);
  } catch {
    return v.plain(400, "bad request");
  }
  if (!b || typeof b !== "object" || (b.learner != null && typeof b.learner !== "string") || !Number.isSafeInteger(b.card) || (b.card as number) < 1 || typeof b.right !== "boolean" || (b.at !== undefined && (!Number.isSafeInteger(b.at) || (b.at as number) < 1))) return v.plain(400, "bad request");
  const group = isGroupConv(conv);
  const learner = resolveLearner(group, pickableIn(conv), b.learner, b.new === true);
  if (learner === undefined || (group && learner === null)) return v.plain(400, "bad request"); // (a group: the page must say who answered, and never as someone else)
  const at = v.moment(b.at as number | undefined); // when it was answered: an answer given while Ted was away arrives later and counts for its own day
  const again = b.at !== undefined && hasReview(conv, b.card as number, learner, at); // (sent before, but the reply was lost)
  try {
    if (!again) reviewCard(conv, b.card as number, learner, b.right, "web", at, zone);
  } catch (e) {
    if (e instanceof CardError) return v.plain(410, "not there any more"); // (not a live card this learner sees: another's personal card, an archived or a missing one)
    throw e;
  }
  if (!again) emitRecord("cards", "review", "chat", { conversation: conv, via: "web", n: 1 }); // ids and counts only: no card text, no name
  const states = cardStates(conv, learner, now, zone);
  json(v, { card: ordered(states).find((c) => c.id === b.card), stats: statsOf(conv, learner, now, zone, states) });
}

const CARDS_APP: LinkedPage = {
  page: "learn",
  name: "Cards",
  colour: "#0f6c6c",
  ask: "the cards page",
  dir: new URL("./", import.meta.url),
  keep: [""],
  needs: "learn",
  pin: false,
  posts: /^\/review$/,
  get(v) {
    if (v.path === "/state") return state(v);
    if (v.path !== "") return false;
    v.send(200, "text/html", PAGE.replaceAll("{{app}}", v.base), { "content-security-policy": CSP }); // (the manifest and icon links are the link's own; outside the style and script, so their hashes hold)
  },
  post: review,
};

export const cardsPageServer = (o?: LinkedPageOptions): Server => linkedPageServer(CARDS_APP, o);
export const startCardsPage = (port: number): Server => startLinkedPage(CARDS_APP, port);
