import { test } from "node:test";
import assert from "node:assert/strict";
import { accountAddresses, cachedAccounts, cachedFolders, foldersBlock, pickFolders } from "../src/modules/mailbird/accounts.ts";

test("accountAddresses reads the address fields of the account rows, lower case, and nothing else", () => {
  assert.deepEqual(accountAddresses([{ id: 1, name: "Work", email: "Me@Work.example.com" }, { id: 2, emailAddress: "me@home.example.net", displayName: "not an address" }, null]), ["me@work.example.com", "me@home.example.net"]);
  assert.deepEqual(accountAddresses("oops"), []);
  assert.deepEqual(accountAddresses(undefined), []);
});

test("cachedAccounts keeps a non-empty answer for the ttl; an empty or failed read gives none, is not kept, and waits before the next try", async () => {
  let t = 0;
  let calls = 0;
  let mode: "ok" | "fail" | "empty" = "ok";
  const get = cachedAccounts(async () => (calls++, mode === "fail" ? Promise.reject(new Error("down")) : mode === "empty" ? "error text" : [{ email: "me@work.example.com" }]), 1000, () => t, 100);
  assert.deepEqual(await get(), ["me@work.example.com"]);
  t = 999;
  await get();
  assert.equal(calls, 1);
  t = 1000;
  mode = "fail";
  assert.deepEqual(await get(), [], "an unconfirmed address stays outside");
  t = 1050;
  mode = "ok";
  assert.deepEqual(await get(), [], "within the retry wait: none, and no call");
  assert.equal(calls, 2);
  t = 1100;
  assert.deepEqual(await get(), ["me@work.example.com"], "tried again after the wait");
  t = 2200;
  mode = "empty";
  assert.deepEqual(await get(), [], "a reply with no addresses gives none");
  t = 2300;
  mode = "ok";
  assert.deepEqual(await get(), ["me@work.example.com"], "and is not kept for the ttl");
});

const FOLDERS = [{ id: 11, identity: "Drafts" }, { id: 12, identity: "Inbox" }, { id: 13, identity: "Sent" }];

test("pickFolders finds Inbox and Sent by identity; an account with neither is skipped", () => {
  assert.deepEqual(pickFolders({ id: 1, email: "Me@Work.example.com" }, FOLDERS), { id: "1", address: "me@work.example.com", inbox: "12", sent: "13" });
  assert.deepEqual(pickFolders({ id: 2, email: "me@home.example.net" }, [{ id: 5, identity: "inbox" }]), { id: "2", address: "me@home.example.net", inbox: "5" });
  assert.equal(pickFolders({ id: 3 }, [{ id: 7, identity: "Drafts" }]), undefined);
  assert.equal(pickFolders({ id: 3 }, "oops"), undefined);
});

test("foldersBlock is one line per account, and empty with none", () => {
  assert.equal(foldersBlock([{ id: "1", address: "me@work.example.com", inbox: "12", sent: "13" }, { id: "2", address: "", inbox: "5" }]), "Mail accounts (from Mailbird, may be stale; account id, address: folder ids):\n1 me@work.example.com: Inbox 12, Sent 13\n2: Inbox 5");
  assert.equal(foldersBlock([]), "");
});

test("cachedFolders reads in the background: empty at first, then the block for the ttl, and retries after a failure", async () => {
  let t = 0;
  let calls = 0;
  let down = false;
  const call = async (tool: string) => (calls++, down ? Promise.reject(new Error("down")) : tool === "list_accounts" ? [{ id: 1, email: "me@work.example.com" }] : FOLDERS);
  const get = cachedFolders(call, 1000, () => t, 100);
  assert.equal(get(), "", "never waits");
  await new Promise((r) => setImmediate(r));
  assert.match(get(), /^Mail accounts .*\n1 me@work\.example\.com: Inbox 12, Sent 13$/s);
  const n = calls;
  t = 999;
  get();
  assert.equal(calls, n, "kept within the ttl");
  t = 1000;
  down = true;
  get();
  await new Promise((r) => setImmediate(r));
  assert.match(get(), /Inbox 12/, "an old block stays when a refresh fails");
  down = false;
  t = 1200;
  get();
  await new Promise((r) => setImmediate(r));
  assert.match(get(), /Inbox 12/);
});
