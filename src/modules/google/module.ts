import { notifyLine, reachesPeople } from "../../policy/guests.ts";
import { DELETE_CONFIRM } from "../../policy/neverallowed.ts";
import { nativeView } from "../../policy/mailview.ts";
import { archiveGate } from "../archivecap.ts";
import { named } from "../gmail/module.ts";
import { rowsOf, tenantOffered, type FloorVerdict, type ToolModule } from "../types.ts";

// Google for friends (capability `google`, with `mail` and `calendar` for the tools): a friend's own Gmail and Calendar, served by a third-party MCP server that
// runs as one process per friend with her own token (src/modules/google/googlemcp.ts). The owner never has these tools (her mail and calendar are the connectors above); a friend
// never has the owner's. The tools are those of taylorwilsdon/google_workspace_mcp at the pinned version (docs/SETUP.md); the names, arguments and scopes
// were checked against that version running with a made-up grant. What a real account answers is not checked yet: the first live run is.
//
// Everything about HOW a call is treated is the same as for the owner's mail and calendar and is not written here: the rows say what a tool is (read, draft, send,
// label, calendar-write), the floor below only restricts (never grants), and the unified judge, the approvers and the audit are the central ones. A friend's calls are
// asked in HER chat, judged against HER words, and her audit rows carry no words (permissions.ts).
export const GOOGLE_PREFIX = "mcp__google__";

const gm = rowsOf(GOOGLE_PREFIX, "google", "mail");
const gc = rowsOf(GOOGLE_PREFIX, "google", "calendar");
const gd = rowsOf(GOOGLE_PREFIX, "google", "google"); // her Drive: behind the `google` capability alone (the owner's `drive` capability is owner-only: drive.ts)
const only = { who: ["tenant"] } as const; // a friend's own connection; the owner's runs have no such tool

// A friend's mail tool: whether her set has it says whether she has Google mail at all (the system prompt names it, runoptions.ts).
export const GOOGLE_MAIL_TOOL = `${GOOGLE_PREFIX}search_gmail_messages`;

const given = (v: unknown): boolean => v !== undefined && v !== null && v !== "" && v !== false && !(Array.isArray(v) && v.length === 0);

// The floor, in addition to the central one: what these tools can do that the manifest cannot say. A send or draft with attachments (the server reads local files
// and URLs for them), a "Send As" alias, a `reply_all` (the server adds
// people from the thread whom the approval would not show), or a message exported to a file or as raw MIME (attachments inside, files written) are refused. (TRASH and SPAM as a label, and a delete, are never allowed for anyone: neverallowed.ts.)
function verdict(tool: string, input: Record<string, unknown>): Exclude<FloorVerdict, "allow"> | undefined {
  if (!tool.startsWith(GOOGLE_PREFIX)) return undefined;
  const name = tool.slice(GOOGLE_PREFIX.length);
  if ((name === "send_gmail_message" || name === "draft_gmail_message") && (given(input.attachments) || given(input.from_email) || given(input.reply_all))) return "deny";
  if (/^get_gmail_(message|messages_content_batch|thread|threads_content_batch)/.test(name) && (input.full === true || /^raw$/i.test(String(input.body_format ?? "")))) return "deny";
  return undefined;
}

const calendarAction = (input: Record<string, unknown>): string => String(input.action ?? "").toLowerCase();

const rows = [
    ...gm("read", "search_gmail_messages get_gmail_message_content get_gmail_messages_content_batch get_gmail_thread_content get_gmail_threads_content_batch list_gmail_labels", only),
    ...gm("draft", "draft_gmail_message", { ...only, view: "ggDraft" }),
    ...gm("send", "send_gmail_message", { ...only, view: "ggSend" }), // a new mail, a reply (thread_id, in_reply_to) and a forward (forward_message_id) are one tool: all are sends
    ...gm("label", "modify_gmail_message_labels", only), // removing INBOX is an archive; TRASH and SPAM are refused by the floor
    ...gc("read", "list_calendars get_events query_freebusy", only),
    // Her Drive is READ-ONLY: search, read a file, list a folder (the default scopes ask drive.readonly only). The server also has Drive tools that write and share; they are not rows, so they
    // are in no capability set and her run cannot call them. Her contacts have no row either: only find_person (modules/people) reads them, through her own session, fenced.
    ...gd("read", "search_drive_files get_drive_file_content list_drive_items", only),
    ...gc("calendar-write", "manage_event", only), // create, update, delete and rsvp by its `action`; only create and update without guests are ever judged (below)
];

// The tool names a friend's run is shown for her Google when her connection needs her again (googlemcp.ts placeholders): the module's rows, without the prefix.
export const GOOGLE_TOOLS: readonly string[] = rows.map((r) => r.tool.slice(GOOGLE_PREFIX.length));

export const googleModule: ToolModule = {
  name: "google",
  // Her server exists for a friend's run whose capability set offers any of its tools; the owner's run never has it (his are the connectors), nor does a group's.
  connection: { kind: "external", name: "google", when: tenantOffered(rows) },
  rows,
  free: ["read"],
  titles: {
    [`${GOOGLE_PREFIX}send_gmail_message`]: { icon: "✉️", title: "Send email" },
    [`${GOOGLE_PREFIX}draft_gmail_message`]: { icon: "✉️", title: "Save email draft" },
    [`${GOOGLE_PREFIX}modify_gmail_message_labels`]: { icon: "🏷️", title: "Change email labels", labels: { message_id: "Message", add_label_ids: "Add", remove_label_ids: "Remove" } },
    [`${GOOGLE_PREFIX}manage_event`]: { icon: "📅", title: "Calendar event", whenDeleting: "Delete calendar event", labels: { action: "Action", event_id: "Event", calendar_id: "Calendar" } },
  },
  floor: {
    verdict,
    perRun: archiveGate, // a friend's INBOX removal is an archive too (archivecap.ts)
    confirmDelete: { tools: ["manage_event"], actions: ["delete"] }, // her calendar delete: a destructive action the judge handles with care, asked in HER chat (neverallowed.ts ConfirmDelete)
    onDeny: (tool) => (tool.startsWith(GOOGLE_PREFIX) ? { withIds: true } : undefined),
    // A mail nobody can be named for is not judged; a calendar event is judged when it is created or changed, guests included, like a send (every answer to an
    // invite is the person's call; a delete that names guests is asked, never judged: judgeVeto below).
    judgeVeto: { send: named, "calendar-write": (input) => ["create", "update"].includes(calendarAction(input)), [DELETE_CONFIRM]: (input) => !reachesPeople(input) },
    creates: (name, input) => (name === "manage_event" && calendarAction(input) === "create") || name === "draft_gmail_message",
    noFix: ["send"],
    deleteToBin: true, // her deleted event lands in the calendar's bin (restorable)
    // The server emails the guests unless the call says send_updates "none": the judge is told so when the call leaves it out.
    judgeNote: { "calendar-write": (input) => notifyLine({ ...input, send_updates: input.send_updates ?? "all" }) },
    editable: ["calendar-write"],
  },
  mailTools: {
    // Every send names its recipients in its own arguments (the model is told to; a reply that names none cannot be shown, so it is refused): there is nothing to read back.
    readBack: async () => undefined,
    views: {
      ggSend: (i) => nativeView(given(i.forward_message_id) ? "forward" : given(i.thread_id) || given(i.in_reply_to) ? "reply" : "send", i),
      ggDraft: (i) => nativeView("draft", i),
    },
  },
};
