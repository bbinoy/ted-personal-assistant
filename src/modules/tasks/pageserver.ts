import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { group, owner, tenant } from "../../conversation/conversationmodel.ts";
import { groupIdOfConv, sponsorOf } from "../../conversation/groupstore.ts";
import { liveConvDb } from "../../core/convdb.ts";
import { OWNER_CONV, tenantIdOfConv, type ConvId } from "../../core/convpaths.ts";
import { emitRecord } from "../../core/events.ts";
import { checkPin, ownOrigin, pageLink, passOk, pinProblem, pinState, resolvePageLink, setPin, unlockPass, UNLOCKED_SECONDS } from "../../core/pagelinks.ts";
import { kindOfKey, sourceOfKey } from "../../core/ownerkey.ts";
import { settings } from "../../core/settings.ts";
import { clientIpOf, limitServer, SERVER_OPTIONS, Window } from "../../intake/intakeserver.ts";
import { capabilitiesOf } from "../../policy/capabilities.ts";
import { tenantById, zoneOf, type Capability } from "../../tenants/tenants.ts";
import { parseQuick } from "../../tasks/quickdate.ts";
import { addItem, completeItem, editItem, effectiveStatus, getItem, hasEvent, isFocus, TaskError, type Scope } from "../../tasks/store.ts";
import { lockPage, stepDate, tasksPage, type Dir } from "../../tasks/taskspage.ts";
import { addDays, daysBetween, localOf, parseLocal, todayIn, wallToUtc } from "../../tasks/when.ts";

// The task page's server: every conversation's list (the owner's, a friend's, a group's) under its own secret link, INTAKE_BASE_URL/tasks/<token>, on 127.0.0.1 behind the public tunnel, like the cards
// page. The link alone shows nothing: whoever opens it first chooses a PIN, and each device enters it before it sees a task, again after 30 days (core/pagelinks.ts). Code, no model.
// There is no address without a token, so nothing on this port is worth reaching by accident. A link opens ONE conversation's list; the owner's never shows a friend's or a group's (CLAUDE.md §5).

/** The tab icon: a tick in a rounded square, mid-tone colours that read on light and dark tabs. Served by the page itself; nothing is loaded from outside. */
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#2e7d6b"/><path d="M8 17l5.5 5.5L24 10.5" fill="none" stroke="#fff" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

/** Installable as an app (Android's "Install app", iOS "Add to Home Screen"): each link has its own manifest, so the app opens that list; the icons are the favicon rendered to PNG (a maskable one too). */
const ICONS: Record<string, Buffer> = Object.fromEntries(["icon-192", "icon-512", "icon-maskable"].map((n) => [`/${n}.png`, readFileSync(new URL(`./${n}.png`, import.meta.url))]));
const manifest = (base: string): string => JSON.stringify({
  id: base,
  start_url: base,
  scope: base,
  name: "Tasks",
  short_name: "Tasks",
  display: "standalone",
  background_color: "#2e7d6b",
  theme_color: "#2e7d6b",
  icons: [
    { src: `${base}/icon-192.png`, sizes: "192x192", type: "image/png" },
    { src: `${base}/icon-512.png`, sizes: "512x512", type: "image/png" },
    { src: `${base}/icon-maskable.png`, sizes: "512x512", type: "image/png", purpose: "maskable" },
  ],
});

/**
 * The service worker of ONE link (its scope), so the page opens when the computer is off or out of reach: each GET of a page or its icon and manifest goes to the network first and its answer is kept in the
 * browser's cache on the device; when the network fails, or has not answered in 4 seconds, the last kept copy is shown (and the network answer, if it comes, still replaces it). A 401 (locked) or 404
 * (the link was replaced) is shown and DELETES the kept copies: a device that must enter the PIN keeps nothing to read. A POST always goes to the network (the page's script queues the actions).
 */
const SW = String.raw`const B=new URL(self.registration.scope).pathname,C="tasks:"+B,KEEP=["","/done","/favicon.svg","/manifest.webmanifest","/icon-192.png","/icon-512.png","/icon-maskable.png"].map((x)=>B+x),shut=(s)=>s===401||s===404;
self.addEventListener("install",()=>self.skipWaiting());
self.addEventListener("activate",(e)=>e.waitUntil(clients.claim()));
self.addEventListener("fetch",(e)=>{const r=e.request,u=new URL(r.url);if(r.method!=="GET"||u.origin!==location.origin||!KEEP.includes(u.pathname))return;
const net=fetch(r).then(async(res)=>{try{if(shut(res.status))await caches.delete(C);else if(res.ok&&res.type==="basic")await(await caches.open(C)).put(u.pathname,res.clone())}catch(x){}return res});
e.waitUntil(net.catch(()=>{}));
e.respondWith(caches.open(C).then((c)=>c.match(u.pathname)).then((old)=>old?Promise.race([net,new Promise((ok)=>setTimeout(()=>ok(old),4000))]).then((res)=>res.ok||shut(res.status)?res:old,()=>old):net))});`;

/** default-src 'none' stays. The one script runs only with this response's nonce (no 'unsafe-inline' for scripts, nothing external) and may fetch only from the page's own origin; a response without a nonce runs no script. */
const csp = (nonce?: string): string => `default-src 'none'; ${nonce ? `script-src 'nonce-${nonce}'; connect-src 'self'; worker-src 'self'; ` : ""}img-src 'self'; manifest-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'`;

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
const ROUTE = /^\/tasks\/([A-Za-z0-9_-]{16,64})(\/.*)?$/;
const COOKIE = "ted_tasks";
const same = (a: string, b: string): boolean => timingSafeEqual(createHash("sha256").update(a).digest(), createHash("sha256").update(b).digest());

// ---- whose list ----

interface Opened {
  conv: ConvId;
  key: string;
  zone: string;
  caps: ReadonlySet<Capability>;
}

/** The conversation a link opens, while it may use tasks: not a suspended or removed friend's, not a group nobody sponsors. */
function openLink(token: string): Opened | undefined {
  const conv = resolvePageLink("tasks", token);
  if (!conv) return undefined;
  const friend = tenantIdOfConv(conv);
  const groupId = conv === OWNER_CONV || friend ? undefined : groupIdOfConv(conv);
  const c = conv === OWNER_CONV ? owner() : friend ? (tenantById(friend) ? tenant(friend) : undefined) : groupId && sponsorOf(groupId) ? group(groupId) : undefined;
  if (!c) return undefined;
  const caps = capabilitiesOf(c);
  return caps.has("tasks") ? { conv, key: c.key, zone: zoneOf(c), caps } : undefined;
}

/** The public address of a conversation's task page; without INTAKE_BASE_URL one that works on this computer only. `renew` replaces the link and its PIN. Undefined: the page is off, or the database is being repaired. */
export function taskPageUrl(conv: ConvId, o: { renew?: boolean } = {}): string | undefined {
  const token = settings.tasksPagePort ? pageLink(conv, "tasks", o) : undefined;
  return token && `${settings.intake.baseUrl ?? `http://127.0.0.1:${settings.tasksPagePort}`}/tasks/${token}`;
}

/** Who the history names for a change made on the page: a group's page does not know which member it is. */
const ACTOR: Record<ReturnType<typeof kindOfKey>, Pick<Scope, "by" | "origin">> = { owner: { by: "owner", origin: "owner" }, tenant: { by: "friend", origin: "friend" }, group: { by: "a member", origin: "member" } };

// ---- the actions, through the store functions the task tools use; false when the id is not an open task of this conversation ----

const isOpen = (key: string, id: number, now: number): boolean => {
  const it = getItem(key, id);
  return !!it && effectiveStatus(it, now) === "open";
};

function tickOff(s: Scope, id: number): boolean {
  const it = getItem(s.key, id);
  if (it?.doneAt !== undefined && it.doneAt >= s.now!) return true; // (ticked while the computer was off, and done since in another way: a repeating task must not skip a date)
  if (!isOpen(s.key, id, s.now!)) return false;
  completeItem({ ...s, why: { text: "ticked off on the task page" } }, id);
  return true;
}

/** Moves a task by `stepDate`'s rule. Its time stays, its reminder moves by the same days (not into the past, where it would fire at once), and a date after today drops the focus mark. */
function moveTask(s: Scope, id: number, dir: Dir): boolean {
  if (!isOpen(s.key, id, s.now!)) return false;
  const it = getItem(s.key, id)!;
  const today = todayIn(s.now!, s.zone);
  const date = stepDate(it.due, dir, today);
  if (!date) return true;
  const old = it.due ? parseLocal(it.due) : undefined;
  const at = it.remindAt !== undefined && old ? localOf(it.remindAt, s.zone) : undefined; // (a dateless task's reminder has no due to move with)
  const remindAt = at && wallToUtc(s.zone, addDays(at.date, daysBetween(old!.date, date)), at.time);
  editItem({ ...s, why: { text: "moved on the task page" } }, id, { due: old?.time ? `${date}T${old.time}` : date, ...(remindAt !== undefined && remindAt > Date.now() ? { remindAt } : {}), ...(date > today ? { focus: false } : {}) });
  return true;
}

/** Renames a task (a title over the store's limit is refused there). */
function renameTask(s: Scope, id: number, title: string): boolean {
  if (!isOpen(s.key, id, s.now!)) return false;
  if (getItem(s.key, id)!.title !== title) editItem({ ...s, why: { text: "renamed on the task page" } }, id, { title });
  return true;
}

/** Pins or unpins a task (the date stays). Nothing is written, and nothing journalled, when it is already as wanted. */
function focusTask(s: Scope, id: number, on: boolean): boolean {
  if (!isOpen(s.key, id, s.now!)) return false;
  if (isFocus(getItem(s.key, id)!, todayIn(s.now!, s.zone)) === on) return true;
  try {
    editItem({ ...s, why: { text: on ? "pinned on the task page" : "unpinned on the task page" } }, id, { focus: on });
  } catch (e) {
    if (!(e instanceof TaskError)) throw e;
  }
  return true;
}

// ---- the server ----

/** The second page, what was done on its own (conversation/donepage.ts): `read` renders it for the CSRF token, the nonce and the link's path; `undo` reverses the journal line made at that time, true when it did. */
export interface DonePage {
  read: (token: string, nonce: string, base: string) => string;
  undo: (at: number) => Promise<boolean>;
}

export interface TasksPageOptions {
  done?: DonePage; // offered where /today is: a conversation with the `admin` capability, the owner's
  now?: () => number; // the clock of the page, its locks and its rate limits
  perIpPerMinute?: number;
  perTokenPerMinute?: number;
}

/**
 * Under /tasks/<link token>: GET "" (the list), "/done" (what was done), "/token" (the CSRF token), and without the PIN only the app's files ("/manifest.webmanifest", "/sw.js", the icons) and the page that asks for
 * it; POST "/pin", "/add" (title), "/<id>/done", "/<id>/move" (dir=earlier|later), "/<id>/edit" (title), "/<id>/focus" (on=1|0) and "/done/<at>/undo", each answered with a redirect. A dead link, and
 * every other path, is the same 404; a page that needs the PIN is 401.
 * An action may say when it was made (`at`, epoch ms): one made while the computer was off counts for its own day, and one sent again because its answer was lost is not done twice (the history has it).
 * A POST needs the page's own Origin, a form content type and a tiny body; an action also the unlocked device's cookie and the CSRF token.
 */
export function tasksPageServer(o: TasksPageOptions = {}): Server {
  const clock = (): number => o.now?.() ?? Date.now();
  const secret = randomBytes(32); // per process: a page from before a restart asks for the new CSRF token before it posts
  const csrf = (link: string): string => createHmac("sha256", secret).update(link).digest("hex");
  const ipWindow = new Window(60_000);
  const linkWindow = new Window(60_000);

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = (req.url ?? "").split("?")[0]!;
    const send = (status: number, type: string, body: string, extra: Record<string, string> = {}): void => {
      res.writeHead(status, { ...HEADERS, "content-type": `${type}; charset=utf-8`, ...extra });
      res.end(req.method === "HEAD" ? undefined : body);
    };
    const plain = (status: number, body: string, extra?: Record<string, string>): void => send(status, "text/plain", body, extra);
    if (path === "/healthz") return plain(200, "ok");
    const m = ROUTE.exec(path);
    if (!m) return plain(404, "not found");
    const t = clock();
    const link = m[1]!;
    const ip = clientIpOf(req.socket.remoteAddress, req.headers, settings.intake.clientIpHeader);
    if (ipWindow.count(ip, t) >= (o.perIpPerMinute ?? 120) || linkWindow.count(link, t) >= (o.perTokenPerMinute ?? 240)) return plain(429, "too many requests", { "retry-after": "30" });
    ipWindow.add(ip, t);
    linkWindow.add(link, t);
    const who = openLink(link);
    if (!who) return send(404, "text/html", lockPage(`/tasks/${link}`, "gone")); // (replaced, never there, or a suspended friend's: all the same)
    if (!liveConvDb(who.conv)) return plain(503, "that cannot be done right now"); // (its database is being repaired: "away", so the page keeps its copy and its waiting changes)

    const base = `/tasks/${link}`;
    const rest = m[2] === "/" ? "" : (m[2] ?? "");
    const token = csrf(link);
    const done = who.caps.has("admin") ? o.done : undefined;
    const locked = (status: number, problem?: string): void => send(status, "text/html", lockPage(base, pinState(who.conv, "tasks"), problem));
    const cookie = new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]*)`).exec(req.headers.cookie ?? "")?.[1];
    const unlocked = passOk(who.conv, "tasks", cookie, t);

    if (req.method === "POST") {
      const task = /^\/(\d{1,9})\/(done|move|focus|edit)$/.exec(rest);
      const undo = done ? /^\/done\/(\d{1,16})\/undo$/.exec(rest) : null;
      if (!task && !undo && rest !== "/add" && rest !== "/pin") return plain(405, "method not allowed", { allow: "GET, HEAD" });
      if (!ownOrigin(req.headers.origin ?? "")) return plain(403, "forbidden"); // (another website's POST carries its own Origin; none at all is refused too)
      if (!/^application\/x-www-form-urlencoded\s*(;|$)/i.test(req.headers["content-type"] ?? "")) return plain(415, "unsupported media type");
      const body = await readForm(req);
      if (!body) return plain(413, "too large", { connection: "close" });
      if (rest === "/pin") {
        const pin = body.get("pin")?.trim() ?? "";
        const state = pinState(who.conv, "tasks");
        const record = (decision: string): void => emitRecord("task_page", decision, sourceOfKey(who.key), { conversation: who.conv }); // (never the PIN, never the link)
        if (state === "dead") return locked(401);
        if (state === "unset") {
          const problem = pinProblem(pin) ?? (pin === body.get("again")?.trim() ? undefined : "The two PINs are not the same.");
          if (problem) return locked(400, problem);
          if (!(await setPin(who.conv, "tasks", link, pin))) return locked(401, "Someone has just set a PIN for this page. Enter that one, or ask in the chat for a new link.");
          record("pin-set");
        } else {
          if (!(await checkPin(who.conv, "tasks", link, pin))) {
            record("pin-wrong");
            return locked(401, "That is not the PIN.");
          }
          record("unlocked");
        }
        const secure = /^(127\.0\.0\.1|localhost)(:|$)/i.test(req.headers.host ?? "") ? "" : "; Secure"; // (plain http only on this machine)
        return plain(303, "unlocked", { location: base, "set-cookie": `${COOKIE}=${unlockPass(who.conv, "tasks", t)}; Path=${base}; Max-Age=${UNLOCKED_SECONDS}; HttpOnly; SameSite=Lax${secure}` });
      }
      if (!unlocked) return plain(401, "locked");
      if (!same(body.get("token") ?? "", token)) return plain(403, "forbidden");
      const at = body.get("at");
      if (at !== null && !/^[1-9]\d{11,12}$/.test(at)) return plain(400, "bad request");
      const now = at === null || Number(at) > Date.now() + 60_000 ? Date.now() : Number(at); // (a phone's clock may be a little ahead)
      const scope: Scope = { key: who.key, zone: who.zone, source: sourceOfKey(who.key), now, ...ACTOR[kindOfKey(who.key)] };
      try {
        const id = Number(task?.[1]);
        if (at !== null && !undo && hasEvent(who.key, now, scope.by)) {
          // sent before, and the answer was lost
        } else if (rest === "/add") {
          const raw = body.get("title")?.trim();
          if (!raw) return plain(400, "bad request");
          const { title, due } = parseQuick(raw, todayIn(now, who.zone)); // (the same reader as the palette's preview)
          addItem({ ...scope, why: { text: "added on the task page" } }, { kind: "task", title, due });
        } else if (task?.[2] === "move") {
          const dir = body.get("dir");
          if (dir !== "earlier" && dir !== "later") return plain(400, "bad request");
          if (!moveTask(scope, id, dir)) return plain(404, "not found");
        } else if (task?.[2] === "edit") {
          const title = body.get("title")?.trim();
          if (!title) return plain(400, "bad request");
          if (!renameTask(scope, id, title)) return plain(404, "not found");
        } else if (task?.[2] === "focus") {
          const on = body.get("on");
          if (on !== "1" && on !== "0") return plain(400, "bad request");
          if (!focusTask(scope, id, on === "1")) return plain(404, "not found");
        } else if (!(task ? tickOff(scope, id) : await done!.undo(Number(undo![1])))) return plain(404, "not found");
      } catch (e) {
        console.error(`tasks page: ${(e as Error).message}`);
        if (e instanceof TaskError) return plain(409, "that cannot be done"); // (refused for good: the page drops it and says so)
        return plain(500, "that cannot be done right now");
      }
      return plain(303, "done", { location: undo ? `${base}/done` : base });
    }

    if (req.method !== "GET" && req.method !== "HEAD") return plain(405, "method not allowed", { allow: "GET, HEAD, POST" });
    // the app's own files: nothing of the conversation's in them, and the browser asks for the manifest without the cookie
    if (rest === "/favicon.svg") return send(200, "image/svg+xml", FAVICON);
    if (rest === "/manifest.webmanifest") return send(200, "application/manifest+json", manifest(base));
    if (rest === "/sw.js") return send(200, "text/javascript", SW, { "content-security-policy": "default-src 'none'; connect-src 'self'", "service-worker-allowed": base }); // (the worker's own CSP: it fetches only this origin; the page's own address has no slash at the end)
    const icon = ICONS[rest];
    if (icon) {
      res.writeHead(200, { ...HEADERS, "content-type": "image/png" });
      return void res.end(req.method === "HEAD" ? undefined : icon);
    }
    if (rest !== "" && rest !== "/token" && !(done && rest === "/done")) return plain(404, "not found");
    if (!unlocked) return rest === "/token" ? plain(401, "locked") : locked(401);
    if (rest === "/token") return plain(200, token); // (as readable as the page that carries it: no other origin can read an answer)
    const nonce = randomBytes(16).toString("base64"); // per response
    send(200, "text/html", rest === "/done" ? done!.read(token, nonce, base) : tasksPage(who.key, t, who.zone, token, nonce, base, !!done), { "content-security-policy": csp(nonce) });
  }

  return limitServer(createServer(SERVER_OPTIONS, (req, res) => {
    handle(req, res).catch((e) => {
      console.error(`tasks page: ${(e as Error).message}`); // (never the path: it holds the link token)
      if (!res.headersSent) res.writeHead(500, { ...HEADERS, "content-type": "text/plain; charset=utf-8" });
      res.end();
    });
  }));
}

/** The posted form, or undefined when it is over BODY_MAX. */
function readForm(req: IncomingMessage): Promise<URLSearchParams | undefined> {
  return new Promise((ok, bad) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size <= BODY_MAX) chunks.push(c);
    });
    req.on("end", () => ok(size > BODY_MAX ? undefined : new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", bad);
  });
}

/** Start it on 127.0.0.1 and nowhere else; a port in use is logged and the agent carries on. */
export function startTasksPage(port: number, done?: DonePage): Server {
  const s = tasksPageServer({ done });
  s.on("error", (e) => console.error(`tasks page: ${e.message}`));
  s.listen(port, "127.0.0.1");
  return s;
}
