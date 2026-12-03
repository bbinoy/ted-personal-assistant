import { clip } from "../../core/sanitize.ts";
import { authoredPart, mailText } from "../../approvals/format.ts";
import { addrs, attachmentsNamed as attachmentsOf, type MailView } from "../../policy/mailview.ts";

export { authoredPart };

// The APPROVAL for sending a draft shows the draft read back from the mail client at that moment (permissions.ts), so what the owner approves is what is sent, whatever
// the model said. The draft text is written by a model from an untrusted email, so nothing here trusts the model's words: recipients and text are read back from the client.

export type DraftView = Omit<MailView, "action">;

// Pure: Mailbird's get_message result as what we show and check. Recipients are lower-cased.
export function viewDraft(msg: unknown): DraftView | undefined {
  const m = msg as { to?: unknown; cc?: unknown; bcc?: unknown; subject?: unknown; body?: unknown; attachments?: unknown } | null;
  if (!m || typeof m.body !== "string") return undefined;
  return { to: addrs(m.to), cc: addrs(m.cc), bcc: addrs(m.bcc), subject: String(m.subject ?? ""), body: m.body, hasAttachments: Array.isArray(m.attachments) && m.attachments.length > 0, ...attachmentsOf(m.attachments) };
}

// Pure: get_conversation's result as one line for an approval, “Subject” from Sender: the subject and the sender only, never the body. The first of each found in the first levels of the result.
export function conversationLabel(res: unknown): string | undefined {
  const text = (v: unknown): string | undefined => {
    const o = v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    const t = typeof v === "string" ? v : (o.name ?? o.email ?? o.address);
    return typeof t === "string" ? clip(t.replace(/[“”]/g, '"'), 120) || undefined : undefined; // (one line, hidden characters out, and no quote that could close the label early)
  };
  const find = (v: unknown, key: RegExp, depth: number): string | undefined => {
    if (depth > 3 || !v || typeof v !== "object") return undefined;
    if (Array.isArray(v)) return v.map((x) => find(x, key, depth + 1)).find(Boolean);
    const o = v as Record<string, unknown>;
    return Object.keys(o).filter((k) => key.test(k)).map((k) => text(o[k])).find(Boolean) ?? Object.values(o).map((x) => find(x, key, depth + 1)).find(Boolean);
  };
  const subject = find(res, /^subject$/i, 0);
  const from = find(res, /^(?:last_?)?(?:from|sender)(?:_?name|_?email|_?address)?$/i, 0);
  return subject ? `“${subject}”${from ? ` from ${from}` : ""}` : undefined;
}

// Pure: the approval prompt for sending a draft, from the draft as the mail client holds it right now.
export const sendApprovalText = (d: DraftView): string => mailText({ action: "send", ...d });
