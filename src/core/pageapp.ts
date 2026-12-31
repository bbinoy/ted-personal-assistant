import { readFileSync } from "node:fs";
import type { Page } from "./pagelinks.ts";
import { esc, pageStart } from "./ui.ts";

// The browser's side of a conversation's web pages, one for all of them (the cards, the tasks): installed as an app per link, opened from a kept copy while Ted is away (pageworker.js), what is done meanwhile
// kept and sent later (pageoutbox.js), and the page that stands before a locked or replaced link. conversation/linkedpage.ts serves it.

/** What the browser is told about one of the pages. */
export interface PageApp {
  page: Page; // the kind of link, and the first part of its path: /<page>/<token>
  name: string; // of the installed app
  colour: string;
  ask: string; // what to ask for in the chat when the link is dead ("the task page")
  dir: URL; // its icons: favicon.svg, icon-192.png, icon-512.png, icon-maskable.png
  keep: readonly string[]; // its pages under the link that open while Ted is away ("" is the page itself)
}

const read = (file: string): string => readFileSync(new URL(file, import.meta.url), "utf8");
const WORKER = read("./pageworker.js");
/** The outbox, as the source of a function: a page's script calls `(${OUTBOX})({...})`. */
export const OUTBOX = read("./pageoutbox.js").trim();

export interface AppFile {
  type: string;
  body: string | Buffer;
}

/** The files of a page's app, by their path under the link `base`. There is nothing of the conversation's in them, so they need no PIN (the browser asks for the manifest without the cookie). */
export function appFiles(app: PageApp): (path: string, base: string) => AppFile | undefined {
  const png = (n: string): AppFile => ({ type: "image/png", body: readFileSync(new URL(n, app.dir)) });
  const fixed: Record<string, AppFile> = {
    "/favicon.svg": { type: "image/svg+xml; charset=utf-8", body: readFileSync(new URL("favicon.svg", app.dir)) },
    ...Object.fromEntries(["icon-192.png", "icon-512.png", "icon-maskable.png"].map((n) => [`/${n}`, png(n)])),
  };
  const worker = `const NAME = ${JSON.stringify(app.name.toLowerCase())}, KEEP = ${JSON.stringify([...app.keep, "/manifest.webmanifest", ...Object.keys(fixed)])};\n${WORKER}`;
  const icon = (base: string, n: string, purpose?: string) => ({ src: `${base}/icon-${n}.png`, sizes: n === "192" ? "192x192" : "512x512", type: "image/png", ...(purpose ? { purpose } : {}) });
  return (path, base) => {
    if (path === "/sw.js") return { type: "text/javascript; charset=utf-8", body: worker };
    if (path !== "/manifest.webmanifest") return Object.hasOwn(fixed, path) ? fixed[path] : undefined;
    const manifest = { id: base, start_url: base, scope: base, name: app.name, short_name: app.name, display: "standalone", background_color: app.colour, theme_color: app.colour, icons: [icon(base, "192"), icon(base, "512"), icon(base, "maskable", "maskable")] };
    return { type: "application/manifest+json; charset=utf-8", body: JSON.stringify(manifest) }; // (the link is the app's id: two chats' pages are two apps)
  };
}

// What only the page before a link has.
const LOCK_CSS = `#app{max-width:400px;padding-top:calc(var(--st) + 14vh)}h1{font-size:28px;margin-bottom:8px}p{margin:0 0 18px;color:var(--on)}label{display:block;margin-bottom:14px;font-size:14px;font-weight:600}.field{margin-top:6px;font-size:22px;letter-spacing:.25em}.btn{margin-top:6px}.err{padding:12px 16px;border-radius:14px;background:var(--sheet);color:var(--warn);font-weight:600}.n{margin-top:20px;font-size:14px}`;
// A dead link's page removes what its page kept in this browser (a deck, a filter), but not what waits to be sent: a suspended friend may be back.
const FORGET = (base: string): string => `try{for(const k of Object.keys(localStorage))if(k.includes(${JSON.stringify(base)})&&!/(queue|answers)$/.test(k))localStorage.removeItem(k)}catch(e){}`;

/** The page that asks for the PIN: chosen by whoever opens the link first ("unset"), asked for after that ("set"); "dead" after too many wrong ones; "gone": the link opens nothing (any more), the one with a script (`nonce`). It holds nothing of the conversation's. */
export function lockPage(app: Pick<PageApp, "name" | "ask">, base: string, state: "unset" | "set" | "dead" | "gone", o: { problem?: string; nonce?: string } = {}): string {
  const field = (name: string, label: string, auto: string): string => `<label>${label}<input class="field" name="${name}" type="password" inputmode="numeric" pattern="[0-9]{4,6}" minlength="4" maxlength="6" required autocomplete="${auto}"${name === "pin" ? " autofocus" : ""}></label>`;
  const form = (fields: string, button: string): string => `${o.problem ? `<p class="err" role="alert">${esc(o.problem)}</p>` : ""}<form method="post" action="${esc(base)}/pin">${fields}<button class="btn primary wide">${button}</button></form>`;
  const body = {
    unset: `<h1>Choose a PIN</h1><p>This page needs a PIN of 4 to 6 digits. It is asked for on every new device, and again after 30 days. In a group, everyone uses the same one.</p>${form(field("pin", "PIN", "new-password") + field("again", "PIN again", "new-password"), "Set PIN")}<p class="n">Do not send the PIN in the chat this link was posted in. If you forget it, ask there for a new link.</p>`,
    set: `<h1>Enter the PIN</h1>${form(field("pin", "PIN", "current-password"), "Unlock")}<p class="n">Never set one, or forgot it? Ask in the chat for a new link: the old one stops working and you choose a new PIN.</p>`,
    dead: "<h1>Locked</h1><p>There were too many wrong PINs, so this link takes no more. Ask in the chat for a new link and choose a new PIN there.</p>",
    gone: `<h1>This link does not work</h1><p>It may have been replaced. Ask in the chat for ${app.ask}.</p>`,
  }[state];
  return `${pageStart(app.name, LOCK_CSS, base, false)}${body}</main>${o.nonce ? `<script nonce="${o.nonce}">${FORGET(base)}</script>` : ""}</body></html>`;
}
