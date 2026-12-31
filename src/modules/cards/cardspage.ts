import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { cardStates, CardError, hasReview, learnerState, pickableIn, resolveLink, reviewCard, statsOf, LIMITS, type CardState } from "../../cards/store.ts";
import { liveConvDb } from "../../core/convdb.ts";
import { isGroupConv, tenantIdOfConv, type ConvId } from "../../core/convpaths.ts";
import { emitRecord } from "../../core/events.ts";
import { fsrs } from "../../core/fsrs.ts";
import { settings } from "../../core/settings.ts";
import { ICONS, UI_CSS } from "../../core/ui.ts";
import { clientIpOf, limitServer, SERVER_OPTIONS, Window } from "../../intake/intakeserver.ts";
import { tenantById, zoneOf } from "../../tenants/tenants.ts";
import { todayIn } from "../../tasks/when.ts";

// The learning cards' practice page (docs/SETUP.md "The learning cards page"): one self-contained page (page.html, inline style and script) and a small JSON API, served on 127.0.0.1 and published at INTAKE_BASE_URL/learn
// by the public tunnel. The link token in the path is the only credential: 128 random bits, found by its sha256 (store.ts resolveLink), and it opens ONE conversation's deck, nothing else. Code, no model.

const BODY_MAX = 2048;
const PAGE = readFileSync(new URL("./page.html", import.meta.url), "utf8").replace("{{ui}}", () => UI_CSS).replace("{{icons}}", () => JSON.stringify(ICONS)).replace("{{fsrs}}", () => fsrs.toString()); // (the page schedules by the very same code while Ted is away; Node has stripped its types)
const WORKER = readFileSync(new URL("./sw.js", import.meta.url), "utf8");
const sha = (s: string): string => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
// The page's one inline style and one inline script are allowed by their hashes (computed once), nothing else is: no other script, no network but this origin.
const CSP = `default-src 'none'; manifest-src 'self'; worker-src 'self'; style-src ${sha(/<style>([\s\S]*?)<\/style>/.exec(PAGE)![1]!)}; script-src ${sha(/<script>([\s\S]*?)<\/script>/.exec(PAGE)![1]!)}; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "cross-origin-resource-policy": "same-origin", "content-security-policy": CSP, "x-robots-tag": "noindex, nofollow" };

const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i;
const ROUTE = /^\/learn\/([A-Za-z0-9_-]{16,64})(\/|\/state|\/review|\/sw\.js|\/manifest\.webmanifest|\/icon-192\.png|\/icon-512\.png|\/icon-maskable\.png)?$/;
// Installable as an app (Android's "Install app", iOS "Add to Home Screen"): each link has its own manifest, so the app opens that deck; its URLs are relative to the manifest's, under the link.
const APP_ICONS: Record<string, Buffer> = Object.fromEntries(["icon-192", "icon-512", "icon-maskable"].map((n) => [`/${n}.png`, readFileSync(new URL(`./${n}.png`, import.meta.url))]));
const MANIFEST = JSON.stringify({
  id: "./",
  start_url: "./",
  scope: "./",
  name: "Cards",
  short_name: "Cards",
  display: "standalone",
  background_color: "#0f6c6c",
  theme_color: "#0f6c6c",
  icons: [
    { src: "icon-192.png", sizes: "192x192", type: "image/png" },
    { src: "icon-512.png", sizes: "512x512", type: "image/png" },
    { src: "icon-maskable.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});
const originOk = (origin: string): boolean => {
  const base = settings.intake.baseUrl;
  return LOOPBACK_ORIGIN.test(origin) || (!!base && origin === new URL(base).origin);
};

export interface CardsPageOptions {
  now?: () => number;
  perIpPerMinute?: number;
  perTokenPerMinute?: number;
}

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

export function cardsPageServer(o: CardsPageOptions = {}): Server {
  const now = () => o.now?.() ?? Date.now();
  const ipWindow = new Window(60_000);
  const tokenWindow = new Window(60_000);
  const perIp = o.perIpPerMinute ?? 120;
  const perToken = o.perTokenPerMinute ?? 120;

  const send = (req: IncomingMessage, res: ServerResponse, status: number, type: string, body: string, extra: Record<string, string> = {}): void => {
    res.writeHead(status, { ...HEADERS, "content-type": `${type}; charset=utf-8`, ...extra });
    res.end(req.method === "HEAD" ? undefined : body);
  };
  const json = (req: IncomingMessage, res: ServerResponse, status: number, v: unknown): void => send(req, res, status, "application/json", JSON.stringify(v));
  const plain = (req: IncomingMessage, res: ServerResponse, status: number, extra?: Record<string, string>): void => send(req, res, status, "text/plain", "", extra);

  function state(req: IncomingMessage, res: ServerResponse, conv: ConvId, asked: string | null, isNew: boolean): void {
    const t = now();
    const zone = zoneOf({ tenantId: tenantIdOfConv(conv) });
    const pick = isGroupConv(conv);
    const learners = pickableIn(conv); // (a group: the names to pick from; a private chat: none, the one person is implicit)
    const learner = resolveLearner(pick, learners, asked, isNew);
    if (learner === undefined) return plain(req, res, 400);
    if (pick && learner === null) return json(req, res, 200, { pick, learners, learner, name: null, today: todayIn(t, zone), topics: [], cards: [], stats: NO_STATS }); // (nobody chosen yet: the page asks, and shows no one's cards)
    const s = learnerState(conv, learner, t, zone);
    json(req, res, 200, { pick, learners, learner, name: nameOf(conv), today: todayIn(t, zone), topics: s.topics, cards: ordered(s.cards), stats: s.stats });
  }

  function review(req: IncomingMessage, res: ServerResponse, conv: ConvId, raw: string): void {
    let b: { learner?: unknown; new?: unknown; card?: unknown; right?: unknown; at?: unknown };
    try {
      b = JSON.parse(raw);
    } catch {
      return plain(req, res, 400);
    }
    if (!b || typeof b !== "object" || (b.learner != null && typeof b.learner !== "string") || !Number.isSafeInteger(b.card) || (b.card as number) < 1 || typeof b.right !== "boolean" || (b.at !== undefined && (!Number.isSafeInteger(b.at) || (b.at as number) < 1))) return plain(req, res, 400);
    const t = now();
    const zone = zoneOf({ tenantId: tenantIdOfConv(conv) });
    const group = isGroupConv(conv);
    const learner = resolveLearner(group, pickableIn(conv), b.learner, b.new === true);
    if (learner === undefined || (group && learner === null)) return plain(req, res, 400); // (a group: the page must say who answered, and never as someone else)
    const at = Math.min(t, (b.at as number | undefined) ?? t); // when it was answered: an answer given while Ted was away arrives later and counts for its own day
    const again = b.at !== undefined && hasReview(conv, b.card as number, learner, at); // (sent before, but the reply was lost)
    try {
      if (!again) reviewCard(conv, b.card as number, learner, b.right, "web", at, zone);
    } catch (e) {
      if (e instanceof CardError) return plain(req, res, 410); // (410, not the 404 of a dead link: the page drops this answer. Not a live card this learner sees: another's personal card, an archived or a missing one)
      throw e;
    }
    if (!again) emitRecord("cards", "review", "chat", { conversation: conv, via: "web", n: 1 }); // ids and counts only: no card text, no name
    const states = cardStates(conv, learner, t, zone);
    json(req, res, 200, { card: ordered(states).find((c) => c.id === b.card), stats: statsOf(conv, learner, t, zone, states) });
  }

  return limitServer(createServer(SERVER_OPTIONS, (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const m = ROUTE.exec(url.pathname);
      if (!m) return plain(req, res, 404);
      const t = now();
      const ip = clientIpOf(req.socket.remoteAddress, req.headers, settings.intake.clientIpHeader);
      const token = m[1]!;
      if (ipWindow.count(ip, t) >= perIp || tokenWindow.count(token, t) >= perToken) return plain(req, res, 429, { "retry-after": "30" });
      ipWindow.add(ip, t);
      tokenWindow.add(token, t);
      const conv = resolveLink(token);
      const kind = m[2] ?? "";
      if (!conv) return plain(req, res, 404);
      if (!liveConvDb(conv)) return plain(req, res, 503); // (its database is being repaired: "away", never an empty deck the page would keep over the real one)
      if (req.method === "POST" && kind === "/review") {
        const origin = req.headers.origin;
        if (origin !== undefined && !originOk(origin)) return plain(req, res, 403);
        if (!/^application\/json\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return plain(req, res, 415);
        const chunks: Buffer[] = [];
        let size = 0;
        let over = false;
        req.on("data", (c: Buffer) => {
          size += c.length;
          if (size > BODY_MAX) over = true;
          else chunks.push(c);
        });
        req.on("end", () => {
          try {
            if (over) return plain(req, res, 413, { connection: "close" });
            review(req, res, conv, Buffer.concat(chunks).toString("utf8"));
          } catch (e) {
            console.error(`cards page: ${(e as Error).message}`);
            plain(req, res, 500);
          }
        });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") return plain(req, res, 405, { allow: "GET, HEAD, POST" });
      if (kind === "/review") return plain(req, res, 405, { allow: "POST" });
      if (kind === "/state") return state(req, res, conv, url.searchParams.get("learner"), url.searchParams.get("new") === "1");
      if (kind === "/manifest.webmanifest") return send(req, res, 200, "application/manifest+json", MANIFEST);
      if (kind === "/sw.js") return send(req, res, 200, "text/javascript", WORKER, { "service-worker-allowed": `/learn/${token}` }); // (the page's own address has no slash at the end)
      const icon = APP_ICONS[kind];
      if (icon) {
        res.writeHead(200, { ...HEADERS, "content-type": "image/png", "content-length": String(icon.length) });
        return void res.end(req.method === "HEAD" ? undefined : icon);
      }
      send(req, res, 200, "text/html", PAGE.replaceAll("{{app}}", `/learn/${token}`)); // (the manifest and icon links are the link's own; outside the style and script, so their CSP hashes hold)
    } catch (e) {
      console.error(`cards page: ${(e as Error).message}`); // (never the path: it holds the token)
      plain(req, res, 500);
    }
  }));
}

/** Start it on 127.0.0.1 and nowhere else; a port in use is logged and the agent carries on. */
export function startCardsPage(port: number): Server {
  const s = cardsPageServer();
  s.on("error", (e) => console.error(`cards page: ${e.message}`));
  s.listen(port, "127.0.0.1");
  return s;
}
