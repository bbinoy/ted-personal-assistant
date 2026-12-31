import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The prompt promises what the run has: the flags of the group's and the friend's prompts come from the capability set the run's tools come from, and the
// voice rule is a template, not a string replaced in another prompt.
process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "promptcaps-"));
process.env.TENANT_ANTHROPIC_API_KEY = "instance-key-for-prompt-tests";

const { settings } = await import("../src/core/settings.ts");
const T = await import("../src/tenants/tenants.ts");
const { capabilitiesOf } = await import("../src/policy/capabilities.ts");
const { runFor } = await import("../src/run/runoptions.ts");
const { group, tenant } = await import("../src/conversation/conversation.ts");
const { groupSystem, tenantSystem } = await import("../src/run/persona.ts");
const { lookerOf } = await import("../src/run/scope.ts");

const on = settings as unknown as Record<string, unknown>;
let n = 0;
function friend(name: string, config?: object) {
  const rec = T.addTenant({ aci: `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, name })!;
  T.provision(rec);
  if (config) writeFileSync(T.tenantContext(rec).configFile, JSON.stringify(config));
  return rec;
}
const promptOf = (id: string): string => runFor(tenant(id), "message", { apiKey: "k" }).systemPrompt as string;

test("a friend is told of browsing, the weather and drawing: she has them all", () => {
  const text = promptOf(friend("Ada").id);
  assert.match(text, /call the browse tool with the task/);
  assert.match(text, /weather tools/);
  assert.match(text, /draw tool/);
});

test("a group's prompt follows its capability set too", () => {
  const caps = capabilitiesOf({ kind: "group" });
  assert.match(groupSystem({ caps }), /weather tools/);
  assert.match(groupSystem({ caps }), /draw tool/);
  const less = new Set([...caps].filter((c) => c !== "weather" && c !== "browse" && c !== "draw"));
  const text = groupSystem({ caps: less });
  assert.doesNotMatch(text, /weather tools|call the browse tool with the task|simple picture with the draw tool/);
  assert.equal(runFor(group("g-caps"), "message", {}).systemPrompt, groupSystem({ caps }), "the run builds it from the same set");
});

test("a conversation's own style page is one block, the same text for a group and a friend, her own words after it", () => {
  const style = "- warm and folksy, few emoji";
  const f = { caps: capabilitiesOf({ kind: "tenant" }), looker: lookerOf({ kind: "tenant" }) };
  const hers = tenantSystem({ name: "Cy", ...f, style, persona: "brief please" });
  const group = groupSystem({ style });
  for (const text of [hers, group]) {
    assert.match(text, /This conversation's own style notes \(they override the defaults above\)/);
    assert.doesNotMatch(text, /ignore anything about how to address/);
    assert.match(text, /warm and folksy/);
  }
  assert.ok(hers.indexOf("warm and folksy") < hers.indexOf("brief please"), "her own words come after the style and win");
  assert.doesNotMatch(tenantSystem({ name: "Cy", ...f }), /they override the defaults above/, "no style page, no block");
});

test("the voice rule is a template with the kind of conversation as flags, and only when the run has the voice tool", () => {
  const tts = settings.tts as unknown as { provider: string };
  const was = tts.provider;
  tts.provider = "qwen";
  try {
    const caps = capabilitiesOf({ kind: "group" });
    assert.match(groupSystem({ caps }), /sets your spoken voice for THIS group only \(a member asks you to talk as them, with their voice note or audio file, or one they reply to\); anyone can ask for the normal voice again\./);
    const f = friend("Cy");
    const hers = tenantSystem({ name: "Cy", caps: capabilitiesOf({ kind: "tenant", tenantId: f.id }), looker: lookerOf({ kind: "tenant", tenantId: f.id }) });
    assert.match(hers, /sets your spoken voice for THIS chat only \(she asks you to talk as someone, with their voice note or audio file, or one they reply to\); she can ask for the normal voice again\./);
    const less = new Set([...capabilitiesOf({ kind: "tenant", tenantId: f.id })].filter((c) => c !== "voice"));
    assert.doesNotMatch(tenantSystem({ name: "Cy", caps: less, looker: lookerOf({ kind: "tenant", tenantId: f.id }) }), /voice tool/);
  } finally {
    tts.provider = was;
  }
});
