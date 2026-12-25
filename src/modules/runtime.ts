import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import { createBrowseServer } from "./browse/browse.ts";
import { browseStatus, browserServer } from "./browse/browseserver.ts";
import { connected, readConnectors } from "./connectors.ts";
import { createFilesServer, type AttachmentSource } from "./files/filetool.ts";
import { ATTACHMENT_TOOL } from "./files/module.ts";
import { attachmentOf } from "./mailbird/attachments.ts";
import { createDrawServer } from "./draw/drawtool.ts";
import { dreamScope } from "./memory/dreamscope.ts";
import { googleHub, googleProxy, searchContacts, sweepStaleCredentialDirs } from "./google/googlemcp.ts";
import { notionHub, notionProxy } from "./notion/notionmcp.ts";
import { gmailReaders, putBackInInbox } from "./gmail/gmail.ts";
import { createIntakeServer } from "../intake/intaketools.ts";
import { Mailbird } from "./mailbird/mailbird.ts";
import { createMemoryServer } from "./memory/memory-tools.ts";
import { conversationLabel, viewDraft } from "./mailbird/proposals.ts";
import { LIMITS } from "../core/sanitize.ts";
import { createSendServer } from "./send/send.ts";
import { createShellServer, stopBoxesSync } from "./shell/shelltool.ts";
import { ensureService, sweepBoxes } from "./shell/box.ts";
import { auditSource } from "../core/runkind.ts";
import { createPeopleServer } from "./people/peopletool.ts";
import { createCardsServer } from "./cards/cardtools.ts";
import { createTasksServer } from "./tasks/tasktools.ts";
import { createMeetingsServer } from "./meetings/meetingtools.ts";
import { settings } from "../core/settings.ts";
import { createTenantAdminServer } from "../tenants/tenanttools.ts";
import { zoneOf } from "../tenants/tenants.ts";
import { createVoiceServer } from "./voice/voicetool.ts";
import { createWeatherServer } from "./weather/weathertools.ts";
import { loaded, mailModule } from "./index.ts";
import { setGmailReaders } from "./gmail/module.ts";
import { GOOGLE_MAIL_TOOL, GOOGLE_PREFIX, GOOGLE_TOOLS } from "./google/module.ts";
import { NOTION_FRIEND_PREFIX, NOTION_FRIEND_TOOLS } from "./notion/module.ts";
import { setAccountsReader, setFoldersReader, setConversationReader, setDraftReader } from "./mailbird/module.ts";
import { cachedAccounts, cachedFolders } from "./mailbird/accounts.ts";

import type { DoctorLine, MailRuntime, RunContext, ServerFactory } from "./types.ts";

const FOLDERS_TTL_MS = 6 * 3_600_000; // how long the Inbox and Sent folder ids are kept for the runs' facts
const ACCOUNTS_TTL_MS = 10 * 60_000; // how long Mailbird's account list is kept for the recipient floor

// The code the tool modules wrap, bound to them by name. The declarations (this folder's other files) are read by nearly everything, so they import nothing
// of the application; what they start, and the mail clients they talk to, is here, and only the places that start things import this file: agentrun.ts
// (the run's servers), main.ts and cli.ts (the mail client), doctor.ts (the checks).

// ---- the code of each module ----

// What a module's code does that its declaration may not (it would pull the application into every file that reads the module list): the server it builds for a run, and what
// runs between runs. ONE record per module, by the module's `name` (not its connection's: the module `notionhosted` serves the server `notion`), so adding a module that starts a
// server is one entry here. test/modules.test.ts proves that every module that names a server has one here and that nothing here belongs to no module.
export interface ModuleRuntime {
  server?: ServerFactory; // for a module with an in-process or external connection: the module says WHEN a run has the server (`when`); this builds it
  lifecycle?: ModuleLifecycle; // a server that outlives a run (below)
}

// A server that outlives a run (a friend's Google process with her token in a private folder, her Notion connection) is stopped by the application, not left to the
// idle timer: `start` once when the application starts (clearing what a process that died left behind), `stop` when it exits, `drop` for one person who is suspended or
// removed. A module whose servers keep nothing between runs has no lifecycle.
export interface ModuleLifecycle {
  start?: () => void;
  stop: () => void;
  drop: (tenantId: string) => void;
}

// open_file's source: Mailbird's get_attachment_content over code's own connection (made when first needed), so the bytes never pass through the model.
let attachmentClient: Mailbird | undefined;
const mailbirdAttachments: AttachmentSource = async (a) => {
  const res = await (attachmentClient ??= new Mailbird()).content("get_attachment_content", { messageId: a.messageId, attachmentId: a.attachmentId });
  const got = attachmentOf(res);
  if (!got) throw new Error("get_attachment_content returned no file content");
  return got;
};

export const RUNTIME: Readonly<Record<string, ModuleRuntime>> = {
  send: { server: (ctx) => createSendServer(ctx.key!, ctx.offers("mcp__send__check_again"), !ctx.kind.attended) },
  files: { server: (ctx) => createFilesServer(ctx.key!, ctx.offers(ATTACHMENT_TOOL) ? mailbirdAttachments : undefined) }, // (mail attachments only where the conversation has Mailbird)
  weather: { server: () => createWeatherServer() },
  draw: { server: (ctx) => createDrawServer(ctx.key!) },
  voice: { server: (ctx) => createVoiceServer(ctx.key!) },
  memory: { server: (ctx) => createMemoryServer({ notesDir: ctx.memory!.dir, source: auditSource(ctx.kind), groupId: ctx.groupId, tenantLog: ctx.tenant?.logFile, zone: ctx.tenant ? () => zoneOf({ tenantId: ctx.tenant!.id }) : undefined, dream: ctx.tenant ? dreamScope({ kind: "tenant", tenantId: ctx.tenant.id }) : ctx.groupId ? dreamScope({ kind: "group", groupId: ctx.groupId }) : undefined, offers: ctx.offers }) },
  // find_person: this conversation's people notes and, for a friend whose set has Google, her own Contacts through her own session; a group or the owner has notes only (the owner's Google connectors have no contacts tool).
  people: {
    server: (ctx) =>
      createPeopleServer({
        notesDir: ctx.memory!.dir,
        source: auditSource(ctx.kind),
        zone: ctx.tenant ? () => zoneOf({ tenantId: ctx.tenant!.id }) : undefined,
        contacts: ctx.tenant && ctx.offers(GOOGLE_MAIL_TOOL) ? (query) => searchContacts(ctx.tenant!.id, query) : undefined,
        contactsWhy: ctx.tenant ? "she has not connected Google" : ctx.groupId ? "a group has no contacts of its own" : "the Google connectors on the owner's login have no contacts tool",
      }),
  },
  // The conversation's task list. A look has the same task tools as a chat turn (tasktools.ts).
  tasks: {
    server: (ctx) =>
      createTasksServer({
        key: ctx.key!,
        source: auditSource(ctx.kind),
        unattended: !ctx.kind.attended,
        zone: () => zoneOf({ tenantId: ctx.tenant?.id }),
      }),
  },
  // The conversation's learning cards (cardtools.ts), the same deck the practice page reads.
  cards: { server: (ctx) => createCardsServer({ key: ctx.key!, source: auditSource(ctx.kind), zone: () => zoneOf({ tenantId: ctx.tenant?.id }) }) },
  // note_upcoming_meetings: any run with the calendar, writing that conversation's own meetings table (meetingtools.ts).
  meetings: { server: (ctx) => createMeetingsServer({ key: ctx.key!, source: auditSource(ctx.kind) }) },
  // The workbench: a throwaway VM per run, made by its first command and stopped when the turn ends (send.ts), at exit (here) or, after a crash, by the sweep at the next start (box.ts).
  shell: {
    server: (ctx) => createShellServer(ctx.key!),
    lifecycle: { start: () => void ensureService().then(() => sweepBoxes()).then((n) => n && console.log(`shell: removed ${n} workbench container(s) a stopped process left behind`), () => undefined), stop: stopBoxesSync, drop: () => undefined },
  },
  browse: { server: (ctx) => createBrowseServer({ mode: ctx.mode, groupId: ctx.groupId, key: ctx.key, attended: ctx.kind.attended, tenant: !!(ctx.tenant ?? ctx.sponsor), run: ctx.browseRun }) },
  // The browse run's browser: a separate @playwright/mcp process under the guard's directory (browseserver.ts).
  browser: {
    server: (ctx) => {
      const status = browseStatus();
      if (!status.ok) throw new Error(`browsing is not set up: ${status.reason}`);
      return browserServer(status, ctx.guard!.outDir, undefined, { cdpPort: ctx.guard!.cdpPort!, proxyPort: ctx.guard!.proxyPort });
    },
  },
  intake: { server: (ctx) => createIntakeServer(ctx.tenant!) },
  // A friend's Google tools: her own server process, started by this process with her token (googlemcp.ts), forwarded to the run through a proxy that has no command line and no environment.
  google: {
    server: (ctx) => googleProxy(ctx.tenant!.id, (name) => ctx.offers(GOOGLE_PREFIX + name), undefined, GOOGLE_TOOLS),
    lifecycle: {
      start: () => {
        const n = sweepStaleCredentialDirs();
        if (n) console.log(`google: removed ${n} credentials folder(s) a stopped process left behind`);
      },
      stop: () => googleHub.closeAll(),
      drop: (id) => googleHub.drop(id),
    },
  },
  // A friend's Notion tools: Notion's hosted server, called by this process with her token (notionmcp.ts), through the same kind of proxy: no header for the CLI to carry.
  notionhosted: {
    server: (ctx) =>
      notionProxy(
        ctx.tenant!.id,
        (name) => ctx.offers(NOTION_FRIEND_PREFIX + name),
        NOTION_FRIEND_TOOLS.map((t) => t.slice(NOTION_FRIEND_PREFIX.length)),
      ),
    lifecycle: { stop: () => notionHub.closeAll(), drop: (id) => notionHub.drop(id) },
  },
  tenants: { server: () => createTenantAdminServer() },
};

// ---- what runs between runs ----

const lifecycles = (): ModuleLifecycle[] => Object.values(RUNTIME).flatMap((r) => (r.lifecycle ? [r.lifecycle] : []));
export const startAll = (): void => void lifecycles().forEach((l) => l.start?.());
export const stopAll = (): void => void lifecycles().forEach((l) => l.stop());
export const dropAll = (tenantId: string): void => void lifecycles().forEach((l) => l.drop(tenantId));

// The MCP servers of a run, by the name the run knows them under: every loaded module's in-process or external server for this conversation, in module order.
// The browse sub-run has only the servers marked `forBrowse` (the browser); every other run has all the others. A connector is not here: it comes with the login.
export function serversFor(ctx: RunContext): Record<string, McpServerConfig> {
  const servers: Record<string, McpServerConfig> = {};
  for (const m of loaded()) {
    const c = m.connection;
    if ((c.kind !== "in-process" && c.kind !== "external") || !!c.forBrowse !== ctx.browsing || !c.when(ctx)) continue;
    const make = RUNTIME[m.name]?.server;
    if (!make) throw new Error(`module ${m.name}: no server is built for it in runtime.ts (RUNTIME.${m.name}.server)`);
    servers[c.name] = make(ctx);
  }
  return servers;
}

// ---- the mail providers ----

// `npm run restore <id>` for Mailbird: an archived conversation back in the inbox. The id is the one in the audit log (`npm run report` lists it), which is the id the archive
// call named; Mailbird may have given the conversation another id since, in which case the archive has to be searched by subject by hand. Returns the exit code.
async function restoreMailbird(id: string): Promise<number> {
  const client = new Mailbird();
  try {
    await client.connect();
    await client.call("move_conversation_to_inbox", { conversationId: id });
    console.log(`Restored to the inbox (conversation ${id}).`);
    return 0;
  } catch (e) {
    console.error(`Could not restore it (${(e as Error).message.slice(0, LIMITS.reason)}). Find it in Mailbird's archive by subject.`);
    return 1;
  } finally {
    await client.close().catch(() => {});
  }
}

// Right after an agent restart the agent's own Mailbird connection races the probe's, so a first connect that fails is retried once, later and with more time.
const PROBE_RETRY_MS = 3_000;
const PROBE_RETRY_CONNECT_MS = 25_000;

type Probe = { connect(): Promise<void>; call<T>(name: string): Promise<T>; close(): Promise<void> };

// The doctor's Mailbird check. Reachable means the local server answers and lists its accounts. Only a failed connect is tried again; a tool error is reported at once.
export async function mailbirdCheck(line: DoctorLine, make: (connectMs?: number) => Probe, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<void> {
  const what = "Mailbird MCP reachable";
  const msg = (e: unknown) => (e as Error).message.slice(0, LIMITS.reason);
  const attempt = async (connectMs?: number): Promise<{ n?: number; err?: unknown; connectFailed?: boolean }> => {
    const client = make(connectMs);
    try {
      try {
        await client.connect();
      } catch (err) {
        return { err, connectFailed: true };
      }
      return { n: (await client.call<unknown[]>("list_accounts")).length };
    } catch (err) {
      return { err };
    } finally {
      await client.close().catch(() => {});
    }
  };
  const first = await attempt();
  if (first.err === undefined) return line(true, what, `${first.n} account(s)`);
  if (!first.connectFailed) return line(false, what, msg(first.err));
  await wait(PROBE_RETRY_MS);
  const second = await attempt(PROBE_RETRY_CONNECT_MS);
  if (second.err === undefined) return line(true, what, `${second.n} account(s), slow to connect (needed a second try)`);
  line(false, what, `failed twice (${msg(first.err)}; then ${msg(second.err)})`);
}

// The Gmail checks (MAIL_PROVIDER=gmail): the owner's own address is set, the claude.ai connector was available in the last run.
// The connector comes with the Claude login; whether it is there is only known from a run's start-up message (connectors.ts), so before the first run it is a warning.
export function gmailChecks(line: DoctorLine, o: { self: string | undefined; connector: boolean | undefined; briefEmail: boolean }): void {
  line(!!o.self, "MAIL_SELF_ADDRESS set", o.self ? "" : "your own Gmail address, the only address the brief may be emailed to (.env.example)");
  line(o.connector === undefined ? "warn" : o.connector, "Gmail connector available", o.connector === undefined ? "no run yet: start the agent, then run doctor again" : o.connector ? "" : "not available in the last run: connect Gmail in your Claude account (Settings, Connectors)");
  line(o.briefEmail && !o.self ? false : true, "brief by email", o.briefEmail ? "on: emailed to MAIL_SELF_ADDRESS only, plus the chat summary" : "off (BRIEF_EMAIL=off): the brief goes to the chat only");
}

// By the name of the mail module (the value of MAIL_PROVIDER).
export const MAIL: Readonly<Record<string, MailRuntime>> = {
  mailbird: {
    restore: restoreMailbird,
    // The approval of any send shows the draft read back from Mailbird (get_message), over a connection of its own.
    start: () => {
      const client = new Mailbird();
      setDraftReader(async (id) => viewDraft(await client.call("get_message", { messageId: id })));
      setConversationReader(async (id) => conversationLabel(await client.call("get_conversation", { conversationId: id })));
      setAccountsReader(cachedAccounts(() => client.call("list_accounts"), ACCOUNTS_TTL_MS));
      setFoldersReader(cachedFolders((tool, args) => client.call(tool, args), FOLDERS_TTL_MS));
    },
    check: (line) =>
      mailbirdCheck(line, (ms) => new Mailbird(undefined, ms)),
  },
  gmail: {
    // Gmail: an archive is only the INBOX label removed, so undoing it is adding INBOX back to the thread (the audit id is the thread id).
    restore: async (id) => {
      await putBackInInbox(id);
      console.log(`Put back in the inbox (thread ${id}).`);
      return 0;
    },
    // The approval of a send reads the draft (or the message being replied to) back through the connector (gmail.ts).
    start: () => setGmailReaders(gmailReaders()),
    check: (line) => gmailChecks(line, { self: settings.mailSelfAddress, connector: connected(readConnectors(), "gmail"), briefEmail: settings.briefEmail }),
  },
};

// The loaded mail module's code, or undefined when there is no mail (MAIL_PROVIDER=none).
export const mailRuntime = (provider?: string): MailRuntime | undefined => {
  const m = mailModule(provider);
  return m && MAIL[m.name];
};
