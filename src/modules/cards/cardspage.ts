import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { cardStates, CardError, dueCards, learnerState, resolveLink, reviewCard, statsOf, LIMITS, type CardState } from "../../cards/store.ts";
import { tenantIdOfConv, type ConvId } from "../../core/convpaths.ts";
import { emitRecord } from "../../core/events.ts";
import { settings } from "../../core/settings.ts";
import { clientIpOf, Window } from "../../intake/intakeserver.ts";
import { zoneOf } from "../../tenants/tenants.ts";
import { todayIn } from "../../tasks/when.ts";

// The learning cards' practice page (docs/SETUP.md "The learning cards page"): one self-contained page (page.html, inline style and script) and a small JSON API, served on 127.0.0.1 and published at INTAKE_BASE_URL/learn
// by the public tunnel. The link token in the path is the only credential: 128 random bits, found by its sha256 (store.ts resolveLink), and it opens ONE conversation's deck, nothing else. Code, no model.

const BODY_MAX = 2048;
const PAGE = readFileSync(new URL("./page.html", import.meta.url), "utf8");
const sha = (s: string): string => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
// The page's one inline style and one inline script are allowed by their hashes (computed once), nothing else is: no other script, no network but this origin.
const CSP = `default-src 'none'; style-src ${sha(/<style>([\s\S]*?)<\/style>/.exec(PAGE)![1]!)}; script-src ${sha(/<script>([\s\S]*?)<\/script>/.exec(PAGE)![1]!)}; connect-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const HEADERS = { "cache-control": "no-store", "referrer-policy": "no-referrer", "x-content-type-options": "nosniff", "x-frame-options": "DENY", "cross-origin-resource-policy": "same-origin", "content-security-policy": CSP, "x-robots-tag": "noindex, nofollow" };

const LOOPBACK_ORIGIN = /^http:\/\/(?:127\.0\.0\.1|localhost)(?::\d{1,5})?$/i;
const ROUTE = /^\/learn\/([A-Za-z0-9_-]{16,64})(\/|\/state|\/review)?$/;
const originOk = (origin: string): boolean => {
  const base = settings.intake.baseUrl;
  return LOOPBACK_ORIGIN.test(origin) || (!!base && origin === new URL(base).origin);
};

export interface CardsPageOptions {
  now?: () => number;
  perIpPerMinute?: number;
  perTokenPerMinute?: number;
}

/** The learner a request means: the named one when they are among the conversation's learners; the only one when there is exactly one; else none (the page asks). No learners at all: the implicit one. */
function resolveLearner(learners: readonly string[], asked: string | null | undefined): string | null {
  if (asked && learners.includes(asked)) return asked;
  return learners.length === 1 ? learners[0]! : null;
}

/** Due cards first (most overdue first, new ones after the dated ones), then the rest by their due day. */
function ordered(conv: ConvId, learner: string | null, cards: readonly CardState[], now: number, zone: string) {
  const due = dueCards(conv, learner, now, zone, LIMITS.cards);
  const ids = new Set(due.map((c) => c.id));
  const rest = cards.filter((c) => !ids.has(c.id)).sort((a, b) => (a.due! < b.due! ? -1 : a.due! > b.due! ? 1 : a.id - b.id));
  return [...due, ...rest].map((c) => ({ id: c.id, front: c.front, back: c.back, topic: c.topic, shared: c.learner === null, box: c.box, isDue: c.isDue, due: c.due ?? null }));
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

  function state(req: IncomingMessage, res: ServerResponse, conv: ConvId, asked: string | null): void {
    const t = now();
    const zone = zoneOf({ tenantId: tenantIdOfConv(conv) });
    const learners = learnerState(conv, null, t, zone).learners;
    const learner = resolveLearner(learners, asked);
    const s = learnerState(conv, learner, t, zone);
    json(req, res, 200, { learners, learner, today: todayIn(t, zone), topics: s.topics, cards: ordered(conv, learner, s.cards, t, zone), stats: s.stats });
  }

  function review(req: IncomingMessage, res: ServerResponse, conv: ConvId, raw: string): void {
    let b: { learner?: unknown; card?: unknown; right?: unknown };
    try {
      b = JSON.parse(raw);
    } catch {
      return plain(req, res, 400);
    }
    if (!b || typeof b !== "object" || (b.learner != null && typeof b.learner !== "string") || !Number.isSafeInteger(b.card) || (b.card as number) < 1 || typeof b.right !== "boolean") return plain(req, res, 400);
    const t = now();
    const zone = zoneOf({ tenantId: tenantIdOfConv(conv) });
    const learners = learnerState(conv, null, t, zone).learners;
    const learner = resolveLearner(learners, b.learner as string | null | undefined);
    if (learners.length && learner === null) return plain(req, res, 400); // (two or more people: the page must say who answered)
    if (!cardStates(conv, learner, t, zone).some((c) => c.id === b.card)) return plain(req, res, 404); // (not a live card this learner sees: another's personal card, an archived or a missing one)
    try {
      reviewCard(conv, b.card as number, learner, b.right, "web", t, zone);
    } catch (e) {
      if (e instanceof CardError) return plain(req, res, 404);
      throw e;
    }
    emitRecord("cards", "review", "chat", { conversation: conv, via: "web", n: 1 }); // ids and counts only: no card text, no name
    json(req, res, 200, { card: ordered(conv, learner, cardStates(conv, learner, t, zone), t, zone).find((c) => c.id === b.card), stats: statsOf(conv, learner, t, zone) });
  }

  return createServer((req, res) => {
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
      if (kind === "/state") return state(req, res, conv, url.searchParams.get("learner"));
      send(req, res, 200, "text/html", PAGE);
    } catch (e) {
      console.error(`cards page: ${(e as Error).message}`); // (never the path: it holds the token)
      plain(req, res, 500);
    }
  });
}

/** Start it on 127.0.0.1 and nowhere else; a port in use is logged and the agent carries on. */
export function startCardsPage(port: number): Server {
  const s = cardsPageServer();
  s.on("error", (e) => console.error(`cards page: ${e.message}`));
  s.listen(port, "127.0.0.1");
  return s;
}
