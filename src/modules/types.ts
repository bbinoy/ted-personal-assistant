import type { McpServerConfig } from "@anthropic-ai/claude-agent-sdk";
import type { AgentReply, RunOptions } from "../run/agentrun.ts";
import type { RunKind, Who } from "../core/runkind.ts";
import type { BrowseGuard } from "./browse/browseguard.ts";
import type { DraftView } from "./mailbird/proposals.ts";
import type { Capability } from "../tenants/tenants.ts";
import type { TenantRun } from "../tenants/tenanttools.ts";
import type { ConfirmDelete } from "../policy/neverallowed.ts";
import type { MailInput, MailView } from "../policy/mailview.ts";

// A TOOL MODULE: one file in src/modules/ that says everything the harness needs to know about one tool (or one family of tools): how it connects, which
// tools it has and what they are (the manifest rows), the floor rules only it can state, the skills it brings, the setup it needs. Nothing else in the code
// names its tools. There is no framework: a module is a plain object, the list of modules is a function in index.ts, and you add a tool by adding a file
// there and a line to that list. Modules are local code reviewed like any code; nothing is loaded from outside.
//
// What a module may NOT do: decide policy. Whether a call is allowed, asked or denied, the never-allowed set (neverallowed.ts: a module only names the ACTION of a
// row, or marks itself `never`), the capability sets of groups and tenants, the approval judge and its prompt, payments, the address checks, the browse guard,
// the approvers and the tenant isolation stay central. A module adds rows (what a tool IS) and floor DATA that the central code reads; its floor can only
// restrict (a veto, a deny, an ask), never grant: the one thing it may declare as free is a call of an action (`freeWhen`), which the central code still folds.
//
// Two halves, on purpose. The DECLARATION (this folder's files) is read by nearly everything: the manifest, policy, the judge, skills, notes, connectors,
// the prompts. So it imports almost nothing. The code a module WRAPS (the servers it starts, the mail clients it talks to, its doctor check) is bound in
// runtime.ts by the module's name and imported only by the places that start things (agentrun.ts, main.ts, heartbeat.ts, cli.ts, doctor.ts); without
// that split every low-level file would pull in the whole application through the module list, and the import cycles would break start-up.

// ---- the manifest rows ----

export type ViewKind = "mbSend" | "mbDraft" | "mbReply" | "mbForward" | "gmSend" | "gmReply" | "gmForward" | "gmDraft" | "ggSend" | "ggDraft";

// A row says WHAT a tool is. It carries no approval flag: whether a tool runs free of the judge is the module's `free`, and everything else is judged.
export interface ToolEntry {
  tool: string;
  provider: string; // mailbird, gmail, calendar, notion, drive, docs, builtin, memory, ...: a tag for logs and tests; the module owns the row
  action: string; // read, draft, reply-draft, send, reply, forward, archive, restore, label, select, send-self, calendar-write, ...
  cap: Capability; // what gates it: the capability a conversation needs to be offered the tool
  // Where the tool exists at all, besides its capability. Both absent: in every run of a conversation that has the capability. THE two facts a run is made of (core/runkind.ts):
  attended?: boolean; // true: only where someone waits in the chat (a message turn); false: only in unattended runs (a look). The one list of what attendance changes.
  who?: readonly Who[]; // only for these runs: a friend's own connections (`tenant`), the browse worker's browser (`browse`), the owner's own records
  view?: ViewKind; // a mail tool: how the module's mail view reads its input
}

type RowOpts = { attended?: boolean; who?: readonly Who[]; view?: ViewKind; cap?: Capability };

// Rows for one family of tools: `rowsOf(prefix, provider, cap)` returns a function (action, "name name ...", options) that makes the rows.
export const rowsOf =
  (prefix: string, provider: string, cap: Capability) =>
  (action: string, names: string, o: RowOpts = {}): ToolEntry[] =>
    names.split(" ").map((n) => ({ tool: prefix + n, provider, action, ...o, cap: o.cap ?? cap }));

// ---- how a module connects ----

// What a run is for, as far as a module's connection can depend on it. The tools of one conversation may be served differently from another's: the owner's
// run gets the claude.ai connector, a tenant's run gets its own server process or connection with her token (the Google and Notion modules), a group's gets
// none. So whether a server exists is decided per run by the connection's `when`, never once for the whole process.
export interface RunContext {
  kind: RunKind; // who the run is for and whether someone waits for it
  browsing: boolean; // the browse sub-run (browse.ts): the browser and nothing else
  key?: string; // the conversation the run is for (the owner's chat, a group id, "tenant:<id>"); none for the browse worker
  groupId?: string;
  tenant?: TenantRun; // a tenant's run (her key, her ledger)
  sponsor?: RunOptions["sponsor"]; // a run of a group a friend sponsors: paid for by her, its words hers
  memory?: RunOptions["memory"];
  guard?: BrowseGuard; // the browse run's guard
  mode: "owner" | "group";
  offers: (tool: string) => boolean; // an isolated conversation: is this tool in the run's tool set? (its capabilities, less what attendance removes: capabilities.ts toolsFor; the browse worker: always)
  browseRun: (prompt: string, guard: BrowseGuard) => Promise<AgentReply>; // starts the browse sub-run for this conversation, asking in its chat (agentrun.ts)
}

// The server runtime.ts builds under `name` when `when` holds for the run: a server made in this process ("in-process": send, draw, memory, ...) or a separate
// server process or URL ("external": the browser, a friend's Google server, a friend's Notion connection). `forBrowse`: it belongs to the browse sub-run, which has the browser and
// nothing else; every other server belongs to the other runs.
type Connection =
  | { kind: "builtin" } // the SDK's own tools (Skill, Read, WebSearch, ...); nothing to connect
  | { kind: "connector"; optional?: true; key?: string; label?: string; skipped?: string; server: RegExp; prefix: string } // `label`: its name to the owner ("Google Calendar"); `skipped`: what the owner loses while it is down, in plain words (a connector with both is reported to the prompts, the brief and the doctor when its last run could not see it; connectors.ts);  the owner's claude.ai connector or user-scope MCP server, inherited from the login; `server` and `prefix` say how to see whether it is up, `key` is its name in connectors.ts (absent: not reported)
  | { kind: "in-process" | "external"; name: string; when: (ctx: RunContext) => boolean; forBrowse?: true };

// For a friend's own connection: she is a tenant and her capability set offers at least one of the module's tools (the capability table decides, as for every tool).
export const tenantOffered =
  (rows: readonly ToolEntry[]) =>
  (ctx: RunContext): boolean =>
    !!ctx.tenant && rows.some((r) => ctx.offers(r.tool));

export type ServerFactory = (ctx: RunContext) => McpServerConfig;

// ---- the floor data ----

export type FloorVerdict = "allow" | "ask" | "deny";

// What a denied call is recorded and answered with when its module has more to say than "blocked by policy": a different audit row and message (`record`,
// `message`), or the ids the call touched in the usual deny row (`withIds`).
export interface Denial {
  record?: { tool: string; decision: string; meta: Record<string, unknown> };
  message?: string;
  withIds?: boolean;
}

// What a module may say about its own tools to the central code. All of it restricts or describes; none of it grants more than the manifest.
export interface ModuleFloor {
  // policy.ts classify, one step of the fold: a hard rule for this module's tools that a row cannot say (attachment content, a Gmail archive under another provider). It may only
  // restrict: "ask" or "deny", never "allow" (the verdict is the minimum of deny < ask < allow over the manifest and every floor).
  verdict?: (tool: string, input: Record<string, unknown>, run: RunKind) => Exclude<FloorVerdict, "allow"> | undefined;
  // permissions.ts, once per run: makes the run's own gate (it may keep a count). Asked before every call that is not already denied; a message is a refusal, said to the model
  // as it is. For a limit that is about the run, not the call (the archive cap, archivecap.ts); it only restricts.
  perRun?: () => (tool: string, input: Record<string, unknown>) => string | undefined;
  // permissions.ts, when classify denied the call: what to record and tell the model instead of the plain "blocked by policy".
  onDeny?: (tool: string, input: Record<string, unknown>) => Denial | undefined;
  // autojudge.ts isJudgeable: actions that are never judged (always asked), and a per-action veto on the call's own arguments (false: not judged).
  judgeNever?: readonly string[];
  judgeVeto?: Readonly<Record<string, (input: Record<string, unknown>, view?: MailView) => boolean>>;
  // autojudge.ts mayFix: actions whose `fix` verdict is always `ask` (a send, answering an invite). An action in judgeNever needs no entry: it is never judged.
  noFix?: readonly string[];
  // autojudge.ts: per action, a code-built line for the judge about the call (not shown to the owner).
  judgeNote?: Readonly<Record<string, (input: Record<string, unknown>) => string>>;
  // neverallowed.ts ConfirmDelete: tools of this module that delete only through an argument (Notion's in_trash, a friend's manage_event with action delete). The call is then
  // a delete to confirm like a row of action delete-confirm, not a denied one; the same arguments on any other tool stay denied.
  confirmDelete?: ConfirmDelete;
  // created.ts: the calls (by the name after the server's, and their arguments) whose result holds the id of something the assistant just made (a draft, an event, a page);
  // a later question or journal line about that id names it by the title it was given.
  creates?: (name: string, input: Record<string, unknown>) => boolean;
  // autojudge.ts notifyNote, journalrender.ts: this module's deletes go to a bin the person can restore from (about 30 days), not gone for good. Only what the connector is known
  // to do: unset means permanent, as far as the judge is told.
  deleteToBin?: boolean;
  // policy.ts isModifiable: actions where "yes, but make it 16:00" may edit the call.
  editable?: readonly string[];
}

// ---- skills, setup ----

// How an approval question titles a call of a tool that is shown generically (format.ts); a mail call that mailView can read is shown from the view instead.
export interface CallTitle {
  icon: string;
  title: string;
  labels?: Record<string, string>; // argument name -> the label it is shown under
  whenDeleting?: string; // the title when the call is a delete the person confirms (toolmanifest.ts confirmsDelete): "Move Notion page to the bin"
}

export interface ModuleSkill {
  name: string; // the folder in plugin/skills
  shared?: readonly Capability[]; // a group or a tenant holding all of these may load it; absent: private to the owner
  when?: () => boolean; // offered to the owner only while this holds (the weather and draw switches)
  required?: boolean; // the doctor checks the folder is there
}

export type DoctorLine = (ok: boolean | "warn", what: string, detail?: string) => void;

// A question the setup skill asks that this module needs answered: the note it is saved under and what it is called.
export interface SetupNeed {
  file: string;
  label: string;
  needs?: string; // the connector whose absence makes the question moot (connectors.ts key)
  mailOnly?: true;
}

// ---- the mail slot ----

// What a module with mail-SENDING tools tells the approval about them, whether or not it is a mail provider: how each row's `view` reads its call, and how the
// mail client is asked what a send really holds (the read-back). A mail provider (MailSlot) has these; so does a friend's Google module, which is not a provider.
export interface MailTools {
  // The mail as the mail client holds it, for the approval of a send (permissions.ts): a send of a draft, or the original of a reply. `conversation`: the key of the
  // conversation whose tools these are ("tenant:<id>"), for a module whose client is per conversation.
  readBack: (kind: ViewKind | undefined, input: Record<string, unknown>, conversation?: string) => Promise<DraftView | undefined>;
  views: Partial<Record<ViewKind, (i: MailInput, draft?: Omit<MailView, "action">) => MailView | undefined>>; // how each row's `view` reads its call
  // The person's own mail addresses, as the provider itself reports them (never from a mail or the model): the recipient floor (autojudge.ts recipientsOutside) counts them as known.
  // Lower case. It fails closed: an address that cannot be confirmed is left out (an empty list).
  ownAddresses?: (conversation?: string) => Promise<readonly string[]>;
}

// What the rest of the code needs from the mail provider, so that it never asks for the provider by name. One module of slot "mail" is loaded (settings.mailProvider);
// MAIL_PROVIDER=none loads none and every mail path asks `settings.mail` before it asks for the slot.
export interface MailSlot extends MailTools {
  // How the daily brief reaches the owner with this provider's tools, as a sentence for the heartbeat instruction (the daily-brief skill's delivery step).
  brief: { how: () => string; tool: () => string | undefined }; // how the daily brief reaches the owner (the provider's own words; BRIEF_EMAIL decides whether it is also mailed); `tool`: the tool whose success is the email going out, when the email is required (code checks it: heartbeat/facts.ts)
  folders?: () => string; // a fact block with the account and folder ids the provider's tools need, "" when unknown (never waits); handed to every run with mail
  chat: { skill: string; name: string; find: string; send: string; edit: string }; // the chat prompt (capabilities.md): the mail skill it names, and the provider's words for the one draft-and-send sentence (how to find a draft, send it, edit it)
}

// The code behind a mail slot (runtime.ts): the client, putting a mail back, what to start while the app runs, the doctor check.
export interface MailRuntime {
  restore: (id: string) => Promise<number>; // `npm run restore <id>`: put an archived mail back in the inbox; prints what happened, returns the exit code
  start: () => void; // what the approval of a send reads a draft back with: Mailbird's connection, Gmail's read-backs
  check: (line: DoctorLine) => void | Promise<void>;
}

// ---- the module ----

export interface ToolModule {
  name: string; // the module's name, also the key of its code in runtime.ts; for the mail slot, the value of MAIL_PROVIDER
  slot?: "mail"; // one module per slot is loaded, the one settings names; every module without a slot is always loaded
  withMail?: readonly string[]; // loaded only while MAIL_PROVIDER is one of these: the calendar of a mail client that has one (Mailbird's), else the owner's Google Calendar
  connection: Connection;
  rows: readonly ToolEntry[];
  free?: true | readonly string[]; // rows that run without the judge: all of the module's, or those with these actions (a read, the assistant's own plumbing)
  freeWhen?: Readonly<Record<string, (input: Record<string, unknown>, run: RunKind) => boolean>>; // a call of this action that is free though the action is not (the Gmail brief to the owner's own address)
  untrusted?: true | readonly string[]; // reading these shows the run text a third party wrote (mail, a web page): after one, the run's arguments may be steered. Default: the module's `read` rows (every data kind is someone's text) unless `trusted`
  trusted?: true; // opt OUT of the default: its reads show nothing a third party wrote (public weather data)
  untrustedWhen?: (action: string, conversation: string) => boolean; // a trusted module's read that shows a third party's words only sometimes (a task list holding a task made from a mail): looked at per call, in the run's conversation
  untrustedPrefix?: string; // an unlisted tool with a read verb under this prefix counts as untrusted too
  never?: true; // every tool of the connector (its prefix) is never allowed, for everyone (the trading connector)
  floor?: ModuleFloor;
  titles?: Readonly<Record<string, CallTitle>>; // by tool name
  skills?: readonly ModuleSkill[];
  setup?: readonly SetupNeed[];
  hide?: ModuleHide; // what the model sees of a connector: tools beyond the visible ones are hidden (policy.ts hiddenTools)
  known?: readonly string[]; // the connector's full tool names as of writing (toolsseen.ts seeds the hiding with them, so even the very first run is trimmed)
  mail?: MailSlot; // slot "mail" only
  // approvals/describe.ts: what one of this module's tools that acts on an object by its id (a delete, an update) is about, found by CODE before the question is written, with a read-only
  // lookup the module itself has (a draft's subject, an event's title): a short label like "Coffee, Wed 21 Oct 09:00", or nothing. It is asked only when the assistant made no record of
  // creating the object (created.ts), and it fails quietly (an error or no answer is no label). Reads are free, so it needs no approval; it may only read.
  describe?: (tool: string, input: Record<string, unknown>) => Promise<string | undefined>;
  mailTools?: MailTools; // a module that is no mail provider but has tools that send mail (a friend's Google): how its sends are shown and read back
}

// The tools of a module's connector the model sees. `visible`: the default list, the module's own data; the setting <MODULE>_TOOLS (the module's name in capitals) replaces it
// (settings.ts visibleTools), checked against `valid`. Every other tool of the connector is hidden by name, and the whole connector while the module is not loaded.
interface ModuleHide {
  prefix: string; // the connector's tool-name prefix: mcp__<server>__
  visible: readonly string[]; // tool names without the prefix
  valid: RegExp; // what a tool name of this connector looks like (the setting is checked against it)
  hint: string; // for the message when it does not
}

// The visible-tools overrides by module name (settings.visibleTools): a module not named here uses its own default.
export type HideConfig = Readonly<Record<string, readonly string[]>>;
