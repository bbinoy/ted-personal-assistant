import type { Server } from "node:http";
import { linkedPageServer, startLinkedPage, type LinkedPage, type LinkedPageOptions } from "../../conversation/linkedpage.ts";
import { tenantIdOfConv } from "../../core/convpaths.ts";
import { emitRecord } from "../../core/events.ts";
import { sourceOfKey } from "../../core/ownerkey.ts";
import { settings } from "../../core/settings.ts";
import { dayIn } from "../../core/timezone.ts";
import { esc, pageStart } from "../../core/ui.ts";
import { baseUrlProblem, connectionState, LinkStore, linkUrl, purposesFor } from "../../intake/intakelinks.ts";
import { purposeOf } from "../../intake/intakepurposes.ts";
import { dueLabel, todayIn } from "../../tasks/when.ts";

// The connections page of a friend's chat, served by conversation/linkedpage.ts under its own secret link, INTAKE_BASE_URL/connect/<token>, and behind its PIN: what can be connected (Google, Notion) and whether it is.
// It takes no secret and holds none. A button makes a one-time link (intake/intakelinks.ts) and goes there: the intake page, a process of its own with a write-only token, does the rest. Code, no model.

const LINK_MS = 15 * 60_000; // how long a one-time step stays open
const CSS = ".list{padding:4px 8px 4px 16px;margin-bottom:18px}.list form{margin:0}.go{min-height:44px;padding:0 12px;border:0;border-radius:12px;background:none;color:var(--accent);font-weight:700;cursor:pointer}.go:hover{background:var(--sheet-hover)}";

export const connectPageServer = (o: LinkedPageOptions = {}, links = new LinkStore()): Server => linkedPageServer(connectApp(links), o);
export const startConnectPage = (port: number): Server => startLinkedPage(connectApp(new LinkStore()), port);

/** Under the link: GET "" (the list); POST "/<purpose>" goes to a new one-time link for it. */
const connectApp = (links: LinkStore): LinkedPage => ({
  page: "connect",
  name: "Connections",
  colour: "#2e7d6b",
  ask: "the connections page",
  dir: new URL("./", import.meta.url),
  keep: [""],
  needs: "intake",
  pin: true,
  posts: /^\/[a-z]+$/,
  get(v) {
    const tenant = tenantIdOfConv(v.conv);
    if (v.path !== "" || !tenant) return false;
    const row = (id: string): string => {
      const c = connectionState(tenant, id);
      const said = c.state === "connected" ? `Connected · ${dueLabel(dayIn(new Date(c.at!), v.zone), todayIn(v.now, v.zone))}` : c.state === "reconnect" ? "No longer works" : "Not connected";
      const name = purposeOf(id)!.title.replace(/^(Connect|Save) /, "");
      const verb = c.state === "none" ? "Connect" : "Reconnect";
      return `<li><div class="w">${esc(name)}<div class="soon">${said}</div></div><form method="post" action="${v.base}/${id}"><input type="hidden" name="token" value="${v.token}"><button class="go" aria-label="${verb} ${esc(name)}">${verb}</button></form></li>`;
    };
    const rows = purposesFor([...v.caps]).map(row).join("");
    v.send(200, "text/html", `${pageStart("Connections", CSS, { base: v.base, ask: true })}<h1>Connections</h1><p>What your assistant can use for you. You sign in on the service's own page.</p>${rows ? `<ul class="sheet list">${rows}</ul>` : '<p class="n">There is nothing to connect yet.</p>'}<p class="n">Each button opens a step that works once, for 15 minutes. To take access away, use the service's own settings.</p></main></body></html>`);
  },
  post(v) {
    const tenant = tenantIdOfConv(v.conv);
    const purpose = v.path.slice(1);
    if (!tenant || !purposesFor([...v.caps]).includes(purpose)) return v.plain(410, "not there any more");
    if (baseUrlProblem()) return v.plain(503, "that cannot be done right now");
    const code = links.mint({ tenant, purpose }, LINK_MS);
    if (!code) return v.plain(503, "too many steps are open: try again in a few minutes");
    emitRecord("intake_link", "minted", sourceOfKey(v.key), { tenant, purpose });
    v.plain(303, "go on", { location: linkUrl(settings.intake.baseUrl!, code) });
  },
});
