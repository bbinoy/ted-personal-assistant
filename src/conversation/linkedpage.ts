import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { liveConvDb } from "../core/convdb.ts";
import { OWNER_CONV, tenantIdOfConv, type ConvId } from "../core/convpaths.ts";
import { emitRecord } from "../core/events.ts";
import { sourceOfKey } from "../core/ownerkey.ts";
import { appFiles, lockPage, type PageApp } from "../core/pageapp.ts";
import { checkPin, ownOrigin, passOk, pinProblem, pinState, resolvePageLink, setPin, unlockPass, UNLOCKED_SECONDS } from "../core/pagelinks.ts";
import { settings } from "../core/settings.ts";
import { clientIpOf, limitServer, SERVER_OPTIONS, Window } from "../intake/intakeserver.ts";
import { capabilitiesOf } from "../policy/capabilities.ts";
import { tenantById, zoneOf, type Capability } from "../tenants/tenants.ts";
import { group, owner, tenant } from "./conversationmodel.ts";
import { groupIdOfConv, sponsorOf } from "./groupstore.ts";

// The server of a conversation's web pages, one for all of them (the cards: modules/cards/cardspage.ts, the tasks: modules/tasks/pageserver.ts): each page under its own secret link, INTAKE_BASE_URL/<page>/<token>,
// on 127.0.0.1 behind the public tunnel. Here is what must be the same everywhere: whom a link opens for, the PIN where the page wants one, the headers, the limits, what a POST must bring, and the app's
// files (core/pageapp.ts). A page adds only what it shows and what it does. A link opens ONE conversation's page; the owner's never shows a friend's or a group's (CLAUDE.md §5). Code, no model.
//
// The answers the browser's side relies on (core/pageoutbox.js): 404 the link is dead, 401 the PIN is due, 410 (400, 409, 413) this can never be done, anything else: try again later.

/** One request of somebody who may see the page. */
export interface Visit {
  conv: ConvId;
  key: string;
  zone: string;
  caps: ReadonlySet<Capability>;
  base: string; // the link's path; every address in a page starts with it
  path: string; // what comes after it ("" is the page itself)
  query: URLSearchParams;
  now: number;
  moment(at: number | undefined): number; // when something was done, from what the page says (epoch ms); the same answer for the same `at`, so what is sent twice can be known by it
  token: string; // the CSRF token of a page with a PIN: its forms carry it
  send(status: number, type: string, body: string, headers?: Record<string, string>): void;
  plain(status: number, body: string, headers?: Record<string, string>): void;
}

export interface LinkedPage extends PageApp {
  needs: Capability;
  pin: boolean; // asks for a PIN. Such a page has a cookie, so its POSTs are forms with the CSRF token; one without posts JSON, and the link is all it takes.
  posts: RegExp; // the paths that take a POST
  get(v: Visit): unknown; // false: there is no such page
  post(v: Visit, body: string): unknown;
}

export interface LinkedPageOptions {
  now?: () => number; // the clock of the page, its locks and its rate limits
  perIpPerMinute?: number;
  perTokenPerMinute?: number;
}

/** default-src 'none' stays: nothing loads from outside. `script`: the source of the page's one script (a nonce, a hash; without it none runs), which may fetch only from the page's own origin. */
export const csp = (script?: string, style = "'unsafe-inline'"): string => `default-src 'none'; ${script ? `script-src ${script}; connect-src 'self'; worker-src 'self'; ` : ""}img-src 'self'; manifest-src 'self'; style-src ${style}; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

const HEADERS = {
  "content-security-policy": csp(),
  "cache-control": "no-store",
  "referrer-policy": "same-origin", // (the link never leaves in a Referer; "no-referrer" would make a form's Origin "null")
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "cross-origin-resource-policy": "same-origin",
  "x-robots-tag": "noindex, nofollow, noarchive",
};
const BODY_MAX = 4096; // (a title of 200 characters, percent-encoded)
const same = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());
export const newNonce = (): string => randomBytes(16).toString("base64"); // (one per response)

/** The conversation a link opens, while it may use what the page shows: not a suspended or removed friend's, not a group nobody sponsors. */
function openLink(p: LinkedPage, token: string): Pick<Visit, "conv" | "key" | "zone" | "caps"> | undefined {
  const conv = resolvePageLink(p.page, token);
  if (!conv) return undefined;
  const friend = tenantIdOfConv(conv);
  const groupId = conv === OWNER_CONV || friend ? undefined : groupIdOfConv(conv);
  const c = conv === OWNER_CONV ? owner() : friend ? (tenantById(friend) ? tenant(friend) : undefined) : groupId && sponsorOf(groupId) ? group(groupId) : undefined;
  if (!c) return undefined;
  const caps = capabilitiesOf(c);
  return caps.has(p.needs) ? { conv, key: c.key, zone: zoneOf(c), caps } : undefined;
}

/**
 * Under /<page>/<token>: the app's files, "/token" (the CSRF token) and POST "/pin" where there is a PIN, and what the page itself has. A dead link, and every other path, is a 404; a page that needs the PIN is 401.
 * A POST needs the page's own Origin, the right content type and a small body; with a PIN also the unlocked device's cookie and the CSRF token.
 */
export function linkedPageServer(p: LinkedPage, o: LinkedPageOptions = {}): Server {
  const route = new RegExp(`^/${p.page}/([A-Za-z0-9_-]{16,64})(/.*)?$`);
  const cookieName = `ted_${p.page}`;
  const file = appFiles(p);
  const secret = randomBytes(32); // per process: a page from before a restart asks for the new CSRF token before it posts
  const ahead = new Map<string, number>(); // (what a device whose clock is ahead said, and the moment it was given)
  const ipWindow = new Window(60_000);
  const linkWindow = new Window(60_000);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const now = o.now?.() ?? Date.now();
    const url = new URL(`http://x${(req.url ?? "/").replace(/^\/+/, "/")}`);
    const answer = (status: number, type: string, body: string | Buffer, extra: Record<string, string> = {}): void => {
      res.writeHead(status, { ...HEADERS, "content-type": type, ...extra });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    const send: Visit["send"] = (status, type, body, extra) => answer(status, `${type}; charset=utf-8`, body, extra);
    const plain: Visit["plain"] = (status, body, extra) => send(status, "text/plain", body, extra);
    if (url.pathname === "/healthz") return plain(200, "ok");
    const m = route.exec(url.pathname);
    if (!m) return plain(404, "not found");
    const link = m[1]!;
    const ip = clientIpOf(req.socket.remoteAddress, req.headers, settings.intake.clientIpHeader);
    if (ipWindow.count(ip, now) >= (o.perIpPerMinute ?? 120) || linkWindow.count(link, now) >= (o.perTokenPerMinute ?? 240)) return plain(429, "too many requests", { "retry-after": "30" });
    ipWindow.add(ip, now);
    linkWindow.add(link, now);
    const base = `/${p.page}/${link}`;
    const who = openLink(p, link);
    if (!who) {
      const nonce = newNonce();
      return send(404, "text/html", lockPage(p, base, "gone", { nonce }), { "content-security-policy": csp(`'nonce-${nonce}'`) }); // (replaced, never there, or a suspended friend's: all the same)
    }
    if (!liveConvDb(who.conv)) return plain(503, "that cannot be done right now"); // (its database is being repaired: "away", so the page keeps its copy and what waits to be sent)

    const path = m[2] === "/" ? "" : (m[2] ?? "");
    const v: Visit = { ...who, base, path, query: url.searchParams, now, moment: (at) => momentOf(link, at, now), token: createHmac("sha256", secret).update(link).digest("hex"), send, plain };
    const locked = (status: number, problem?: string): void => send(status, "text/html", lockPage(p, base, pinState(who.conv, p.page), { problem }));
    const cookie = new RegExp(`(?:^|;\\s*)${cookieName}=([^;]*)`).exec(req.headers.cookie ?? "")?.[1];
    const unlocked = !p.pin || passOk(who.conv, p.page, cookie, now);

    if (req.method === "POST") {
      const isPin = p.pin && path === "/pin";
      if (!isPin && !p.posts.test(path)) return plain(405, "method not allowed", { allow: "GET, HEAD" });
      if (!ownOrigin(req.headers.origin ?? "")) return plain(403, "forbidden"); // (another website's POST carries its own Origin; none at all is refused too)
      if ((req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase() !== (p.pin ? "application/x-www-form-urlencoded" : "application/json")) return plain(415, "unsupported media type");
      const body = await readBody(req);
      if (body === undefined) return plain(413, "too large", { connection: "close" });
      if (isPin) return enterPin(req, v, link, new URLSearchParams(body), locked);
      if (!unlocked) return plain(401, "locked");
      if (p.pin && !same(new URLSearchParams(body).get("token") ?? "", v.token)) return plain(403, "forbidden");
      return void (await p.post(v, body));
    }
    if (req.method !== "GET" && req.method !== "HEAD") return plain(405, "method not allowed", { allow: "GET, HEAD, POST" });
    const f = file(path, base);
    if (f) return answer(200, f.type, f.body, path === "/sw.js" ? { "content-security-policy": "default-src 'none'; connect-src 'self'", "service-worker-allowed": base } : {}); // (the worker's own CSP: it fetches only this origin; the page's own address has no slash at the end)
    if (p.pin && path === "/token") return unlocked ? plain(200, v.token) : plain(401, "locked"); // (as readable as the page that carries it: no other origin can read an answer)
    if (!unlocked && p.keep.includes(path)) return locked(401);
    if (!unlocked || p.get(v) === false) return plain(404, "not found");
  }

  /** A device's clock may be a minute ahead. One further ahead is not believed: what it did counts as done now, and still so when it is sent again, also once the clock here has caught up with it. */
  function momentOf(link: string, at: number | undefined, now: number): number {
    if (at === undefined) return now;
    const said = `${link} ${at}`;
    const given = ahead.get(said);
    if (given !== undefined || at <= now + 60_000) return given ?? at;
    if (ahead.size >= 10_000) ahead.delete(ahead.keys().next().value!);
    ahead.set(said, now);
    return now;
  }

  /** The PIN: chosen on the first visit, entered on every other device. The right one gives the device its cookie. */
  async function enterPin(req: IncomingMessage, v: Visit, link: string, form: URLSearchParams, locked: (status: number, problem?: string) => void): Promise<void> {
    const pin = form.get("pin")?.trim() ?? "";
    const state = pinState(v.conv, p.page);
    const record = (decision: string): void => emitRecord("page_pin", decision, sourceOfKey(v.key), { conversation: v.conv, page: p.page }); // (never the PIN, never the link)
    if (state === "dead") return locked(401);
    if (state === "unset") {
      const problem = pinProblem(pin) ?? (pin === form.get("again")?.trim() ? undefined : "The two PINs are not the same.");
      if (problem) return locked(400, problem);
      if (!(await setPin(v.conv, p.page, link, pin))) return locked(401, "Someone has just set a PIN for this page. Enter that one, or ask in the chat for a new link.");
      record("pin-set");
    } else {
      if (!(await checkPin(v.conv, p.page, link, pin))) {
        record("pin-wrong");
        return locked(401, "That is not the PIN.");
      }
      record("unlocked");
    }
    const secure = /^(127\.0\.0\.1|localhost)(:|$)/i.test(req.headers.host ?? "") ? "" : "; Secure"; // (plain http only on this machine)
    v.plain(303, "unlocked", { location: v.base, "set-cookie": `${cookieName}=${unlockPass(v.conv, p.page, v.now)}; Path=${v.base}; Max-Age=${UNLOCKED_SECONDS}; HttpOnly; SameSite=Lax${secure}` });
  }

  return limitServer(createServer(SERVER_OPTIONS, (req, res) => {
    handle(req, res).catch((e) => {
      console.error(`${p.page} page: ${(e as Error).message}`); // (never the path: it holds the link token)
      if (!res.headersSent) res.writeHead(500, { ...HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end();
    });
  }));
}

/** The posted body, or undefined when it is over BODY_MAX. */
function readBody(req: IncomingMessage): Promise<string | undefined> {
  return new Promise((ok, bad) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= BODY_MAX) chunks.push(c);
    });
    req.on("end", () => ok(size > BODY_MAX ? undefined : Buffer.concat(chunks).toString("utf8")));
    req.on("error", bad);
  });
}

/** Start a page on 127.0.0.1 and nowhere else; a port in use is logged and the agent carries on. */
export function startLinkedPage(p: LinkedPage, port: number): Server {
  const s = linkedPageServer(p);
  s.on("error", (e) => console.error(`${p.page} page: ${e.message}`));
  s.listen(port, "127.0.0.1");
  return s;
}
