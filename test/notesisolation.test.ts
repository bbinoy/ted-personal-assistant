import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// NOTES NEVER LEAVE THE CHAT THEY ARE FOR (CLAUDE.md §2, §5). Four conversations (the owner's chat, a friend's, a group, a friend-sponsored group), each with its own notes folder
// (a temporary one) holding a unique marker in its style page, in an ordinary page, in that page's index line and in its hard-names page. Every prompt and input each conversation's runs
// are handed is built through the real functions with fakes (no model): the system prompts of a chat turn and a look, the expert's, the turn's own blocks, the gate's, the judge's notes
// block, the dream's, the transcriber's names and the search. Each must hold its own markers and none of the others'. A notes reader that defaulted to the owner's folder would fail here.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "notesiso-"));
process.env.INTAKE_BASE_URL = "";

const { settings } = await import("../src/core/settings.ts");
const { owner, group, tenant } = await import("../src/conversation/conversationmodel.ts");
const { runConversation, runLook } = await import("../src/run/agent.ts");
const { runFor } = await import("../src/run/runoptions.ts");
const { forgetShown } = await import("../src/run/turncontext.ts");
const { LOGIN } = await import("../src/tenants/payer.ts");
const T = await import("../src/tenants/tenants.ts");
const { setSponsor } = await import("../src/conversation/groupstore.ts");
const { askGateWith } = await import("../src/conversation/gate.ts");
const { makeCanUseTool } = await import("../src/approvals/permissions.ts");
const { setDraftReader } = await import("../src/modules/mailbird/module.ts");
const { scopeOf } = await import("../src/approvals/turnscope.ts");
const { CHAT } = await import("./util.ts");
const { said } = await import("./said.ts");
const { OWNER_CHAT } = await import("./runkinds.ts");
const { namesPrompt } = await import("../src/memory/notes.ts");
const { dreamPrompt, readNoteFiles } = await import("../src/conversation/dream.ts");
const { dreamScope } = await import("../src/modules/memory/dreamscope.ts");
const { dreamSystem } = await import("../src/run/persona.ts");
const { searchConversation, searchScope } = await import("../src/memory/search.ts");

(settings as unknown as { warm: boolean }).warm = false;

const AT = new Date("2026-10-20T09:00:00Z");
const KEY = "test-instance-key";
const rec = T.addTenant({ aci: "00000000-0000-4000-8000-0000000000dd", name: "Bea" })!;
const payer = { kind: "instance" as const, id: rec.id, apiKey: KEY, ledger: T.tenantContext(rec).ledger };
const noop = async () => ({ approved: false });

// Markers are single plain words (the search tokenises on punctuation), none a part of another.
const KINDS = {
  "owner chat": { tag: "zqowner", conv: owner(), who: "owner" },
  "friend chat": { tag: "zqfriend", conv: tenant(rec.id), who: "friend" },
  "group": { tag: "zqgroup", conv: group("g-iso-plain"), who: "group" },
  "friend-sponsored group": { tag: "zqsponsored", conv: group("g-iso-sponsored"), who: "group" },
};
setSponsor("g-iso-sponsored", rec.id);
const NAMES = Object.keys(KINDS) as (keyof typeof KINDS)[];
const page = (dir: string, file: string, text: string) => (mkdirSync(dir, { recursive: true }), writeFileSync(join(dir, file), text));
for (const { tag, conv } of Object.values(KINDS)) {
  page(conv.notesDir, "style.md", `- ${tag}style\n`);
  page(conv.notesDir, "page.md", `---\ndescription: ${tag}desc\n---\n${tag}body\n`);
  page(conv.notesDir, "hard-names.md", `${tag}name Okoye\n`);
}

const textOf = async (p: any): Promise<string> => (typeof p === "string" ? p : String((await p[Symbol.asyncIterator]().next()).value.message.content));
const fakeQuery = (grab: (p: any) => void | Promise<void>) => ((p: any) => Object.assign((async function* () {
  await grab(p);
  yield { type: "result", subtype: "success", is_error: false, result: "[[silent]]", session_id: "s", total_cost_usd: 0, duration_api_ms: 0, structured_output: { act: false, nextCheckMinutes: 30 } };
})(), { close() {} })) as never;

// Everything the conversation's runs, gate, judge, dream, transcriber and search are handed, one text per source.
async function handedTo(name: keyof typeof KINDS): Promise<Record<string, string>> {
  const { conv, who } = KINDS[name];
  const inputs = { now: AT, ...(who === "friend" || conv.sponsor ? { apiKey: KEY } : {}) };
  const out: Record<string, string> = {};
  for (const trigger of ["message", "look"] as const) {
    let prompt = "";
    let options: any;
    const query = fakeQuery(async (p) => ((prompt = await textOf(p.prompt)), (options = p.options)));
    forgetShown(conv.convId);
    if (trigger === "message") await runConversation(conv, inputs, () => ({ prompt: "hello" }), undefined, { query });
    else await runLook(conv, who === "friend" || conv.sponsor ? payer : LOGIN, () => ({ prompt: "hello" }), noop, { facts: { blocks: [], status: [], untrusted: false, done: () => {} } as never }, { now: AT, io: { query } });
    out[`${trigger} system`] = JSON.stringify(options.systemPrompt);
    out[`${trigger} turn`] = prompt;
    out[`${trigger} expert`] = String(options.agents.expert.prompt);
  }
  const built = runFor(conv, "message", inputs);
  out["runFor system"] = built.systemPrompt;
  // The judge's notes block through the real path (permissions.ts reads the run's own folder at its start): a send reaches a fake judge, which keeps what it was shown.
  setDraftReader((async () => ({ to: ["claims@example.org"], cc: [], bcc: [], subject: "s", body: "b", hasAttachments: false })) as never);
  const shown: string[] = [];
  const judge = async (i: { notes?: string }) => (shown.push(i.notes ?? ""), { decision: "ask" as const, reason: "x" });
  said(conv.key, "send it");
  const canUse = makeCanUseTool(async () => ({ approved: false }), OWNER_CHAT, built.memory!.dir, judge as never, undefined, undefined, false, { ...CHAT, provenance: scopeOf(conv.key).read, conversation: conv.key, untrusted: true });
  await canUse("mcp__mailbird__send_message_now", { messageId: 1, confirm: true }, { signal: new AbortController().signal } as never);
  assert.equal(shown.length, 1, `${name}: the judge was asked`);
  out["judge notes"] = shown[0]!;
  out["dream"] = dreamPrompt(AT, "someone", readNoteFiles(dreamScope(conv).notesDir), []) + dreamSystem({ subject: "someone", kind: conv.kind });
  out["names"] = namesPrompt(conv.notesDir) ?? "";
  out["search"] = await searchConversation(searchScope(conv.convId), { query: NAMES.map((n) => KINDS[n].tag + "body").join(" ") });
  if (conv.kind === "group") {
    const seen: string[] = [];
    await askGateWith({ conv, now: AT, tail: [], payer: conv.sponsor ? payer : undefined }, { query: fakeQuery((p) => void seen.push(String(p.prompt) + String(p.options.systemPrompt))) });
    out["gate"] = seen.join("\n");
  }
  return out;
}

test("every input a conversation's runs are handed holds its own notes and no other conversation's", async () => {
  for (const name of NAMES) {
    const mine = KINDS[name].tag;
    const handed = await handedTo(name);
    for (const [source, text] of Object.entries(handed)) {
      for (const other of NAMES) {
        if (other === name) continue;
        assert.ok(!text.includes(KINDS[other].tag), `${name}: ${source} holds the markers of ${other}`);
      }
    }
    for (const source of ["message system", "look system", "runFor system"]) assert.ok(handed[source]!.includes(`${mine}style`), `${name}: ${source} holds its own style page`);
    assert.ok(handed["message turn"]!.includes(`${mine}desc`), `${name}: the turn is told its own notes index`);
    assert.ok(handed["judge notes"]!.includes(`${mine}desc`), `${name}: the judge reads its own notes index`);
    assert.ok(handed["dream"]!.includes(`${mine}body`), `${name}: the dream reads its own pages`);
    assert.ok(handed["names"]!.includes(`${mine}name`), `${name}: the transcriber is told its own names`);
    assert.ok(handed["search"]!.includes(`${mine}body`), `${name}: the search finds its own page`);
    if (handed["gate"] !== undefined) assert.ok(handed["gate"].includes(`${mine}style`), `${name}: the gate is told its own style page`);
  }
});

test("the spare gate process carries no conversation's page", async () => {
  const { gateSystem } = await import("../src/conversation/gate.ts");
  for (const { tag } of Object.values(KINDS)) assert.ok(!gateSystem().includes(tag));
});
