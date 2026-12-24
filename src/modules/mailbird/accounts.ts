import { addrs } from "../../policy/mailview.ts";

// The person's own mail addresses as Mailbird reports them (list_accounts), read by code over its own connection: the recipient floor counts them as known (autojudge.ts).

// Pure: every plain address in the account rows' address fields (email, emailAddress, address, ...), lower case. Anything else in a row is ignored.
export function accountAddresses(list: unknown): string[] {
  const rows = Array.isArray(list) ? list : [];
  const found = rows.flatMap((r) => (r && typeof r === "object" ? Object.entries(r).filter(([k, v]) => /mail|address/i.test(k) && typeof v === "string").flatMap(([, v]) => addrs(v)) : []));
  return [...new Set(found.map((a) => a.toLowerCase()))];
}

// The accounts change rarely: a non-empty answer is kept for `ttlMs`. An empty or failed read gives none (the floor then treats the address as outside) and is not
// kept; after a failure the next `retryMs` give none at once, so a hung client does not hold up every send.
export function cachedAccounts(read: () => Promise<unknown>, ttlMs: number, now: () => number = Date.now, retryMs = 60_000): () => Promise<readonly string[]> {
  let kept: { at: number; list: string[] } | undefined;
  let failedAt: number | undefined;
  return async () => {
    if (kept && now() - kept.at < ttlMs) return kept.list;
    if (failedAt !== undefined && now() - failedAt < retryMs) return [];
    try {
      const list = accountAddresses(await read());
      kept = list.length ? { at: now(), list } : undefined;
      failedAt = list.length ? undefined : now();
      return list;
    } catch {
      kept = undefined;
      failedAt = now();
      return [];
    }
  };
}

// Per account, the Inbox and Sent folder ids (list_folders rows carry `identity`, "Inbox" / "Sent"): the ids do not change, so a run is handed them instead of walking
// list_accounts and list_folders every time. An account with neither is left out.
export interface AccountFolders { id: string; address: string; inbox?: string; sent?: string }

export function pickFolders(account: unknown, folders: unknown): AccountFolders | undefined {
  const row = (account && typeof account === "object" ? account : {}) as Record<string, unknown>;
  const rows = (Array.isArray(folders) ? folders : []).filter((f): f is Record<string, unknown> => !!f && typeof f === "object");
  const of = (re: RegExp) => rows.find((f) => typeof f.identity === "string" && re.test(f.identity) && f.id !== undefined)?.id;
  const [inbox, sent] = [of(/^inbox$/i), of(/^sent/i)];
  if (row.id === undefined || (inbox === undefined && sent === undefined)) return undefined;
  return { id: String(row.id), address: accountAddresses([row])[0] ?? "", ...(inbox !== undefined && { inbox: String(inbox) }), ...(sent !== undefined && { sent: String(sent) }) };
}

// The fact block for every run with mail; "" when nothing is known.
export function foldersBlock(list: readonly AccountFolders[]): string {
  if (!list.length) return "";
  const line = (a: AccountFolders) => `${a.id}${a.address && ` ${a.address}`}: ${[a.inbox && `Inbox ${a.inbox}`, a.sent && `Sent ${a.sent}`].filter(Boolean).join(", ")}`;
  return `Mail accounts (from Mailbird, may be stale; account id, address: folder ids):\n${list.map(line).join("\n")}`;
}

// Read in the background and kept for `ttlMs`; the getter never waits (a run is built synchronously): it gives the kept block (the ids rarely change, so an old one is still handed on when
// a refresh fails), or "" before the first read, and starts a new read when the block is old or missing. After any try it waits `retryMs`.
export function cachedFolders(call: (tool: string, args?: Record<string, unknown>) => Promise<unknown>, ttlMs: number, now: () => number = Date.now, retryMs = 60_000): () => string {
  let kept: { at: number; block: string } | undefined;
  let tried: number | undefined;
  let reading = false;
  const read = async () => {
    try {
      const accounts = await call("list_accounts");
      const found = await Promise.all((Array.isArray(accounts) ? accounts : []).map(async (a) => pickFolders(a, await call("list_folders", { accountId: (a as { id?: unknown })?.id }))));
      const block = foldersBlock(found.filter((f): f is AccountFolders => !!f));
      if (block) kept = { at: now(), block };
    } catch {
      /* the model walks the folders itself */
    } finally {
      reading = false;
    }
  };
  return () => {
    if (!reading && !(kept && now() - kept.at < ttlMs) && !(tried !== undefined && now() - tried < retryMs)) (reading = true, tried = now(), void read());
    return kept?.block ?? "";
  };
}
