import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { FRIEND_CHAT, GROUP_CHAT, GROUP_LOOK, OWNER_CHAT } from "./runkinds.ts";

// Capabilities decide the tools and the skills of every isolated conversation (capabilities.ts, skills.ts): a group has a fixed set, a tenant her
// record's. The tables below are pinned; adding a capability to a record must change exactly its tools and skills and nothing else.
process.env.INTAKE_BASE_URL = "";
const { settings } = await import("../src/core/settings.ts");
const { CAPABILITIES } = await import("../src/tenants/tenants.ts");
type Capability = (typeof CAPABILITIES)[number];
const { groupCapabilities, resolveCapabilities, toolsFor } = await import("../src/policy/capabilities.ts");
const tenantTools = (ctx: { config: any; capabilities: readonly any[] }) => toolsFor(resolveCapabilities(ctx.capabilities, { own: ctx.config }), FRIEND_CHAT);
const { privateSkills, sharedSkills, skillsFor } = await import("../src/modules/skills.ts");
const PRIVATE_SKILLS = privateSkills();
const SHARED_SKILLS = sharedSkills();
const { classify } = await import("../src/policy/policy.ts");
const MANIFEST = (await import("../src/policy/toolmanifest.ts")).allRows();
const { buildOptions } = await import("../src/run/agentrun.ts");
const { ownerSkills } = await import("../src/modules/skills.ts");

// A safety net written out by hand, apart from the manifest: whatever the rows say, none of these is ever a tool of an isolated conversation.
const NEVER_FOR_ISOLATED: readonly RegExp[] = [/^mcp__mailbird__/, /^mcp__claude_ai_/, /^mcp__tenants__/, /^mcp__browser__/, /^Bash/, /^mcp__card__|payment|profile/i];

const P = (s: string) => `ted-personal-assistant:${s}`;
const WEATHER = ["get_distance", "get_forecast", "get_marine_forecast", "get_spot_info", "search_places"].map((t) => `mcp__weather__${t}`);
const TASKS = ["add_task", "complete_task", "drop_task", "list_tasks", "snooze_task", "update_task"].map((t) => `mcp__tasks__${t}`);
const CHAT = ["Edit", "Read", "Skill", "WebFetch", "WebSearch", "Write", "mcp__files__open_file", "mcp__memory__forget_note", "mcp__memory__journal", "mcp__memory__search_logs", "mcp__people__find_person", "mcp__send__send"];
const sorted = (s: Iterable<string>) => [...s].sort();
const tenant = (...capabilities: Capability[]) => ({ config: {}, capabilities });
const caps = (...c: Capability[]) => resolveCapabilities(c);

test("capabilities: what a group, a friend and a person with less have, pinned (tools and skills come from the same set)", () => {
  const full = sorted([...CHAT, "mcp__browse__browse", "mcp__draw__draw", "mcp__memory__undo_dream", "mcp__send__check_again", "mcp__voice__voice", ...WEATHER, ...TASKS, "mcp__cards__cards"]);
  const shared = [P("research-booking"), P("web-research"), P("how-ted-works"), P("surf-conditions"), P("draw"), P("cards")];
  assert.deepEqual(sorted(toolsFor(groupCapabilities())), full);
  assert.deepEqual(skillsFor(groupCapabilities()), shared);
  // its look: the same set (the notes, memory and list tools are every run's)
  assert.deepEqual(sorted(toolsFor(groupCapabilities(), GROUP_LOOK)), full);
  // a new friend's record is the same set as a group's
  const friend = caps("chat", "browse", "voice", "heartbeat", "dream", "wake", "weather", "draw", "tasks", "learn");
  assert.deepEqual(sorted(toolsFor(friend)), full);
  assert.deepEqual(skillsFor(friend), shared);
  // chat alone: the basics and the web-research skill (so the Skill tool)
  assert.deepEqual(sorted(toolsFor(caps("chat"))), CHAT);
  assert.deepEqual(skillsFor(caps("chat")), [P("web-research"), P("how-ted-works")]);
  // no chat: no tools at all, whatever else she has (the basics are the capability chat)
  assert.deepEqual(sorted(toolsFor(caps("weather", "draw"))), sorted([...WEATHER, "mcp__draw__draw"]));
  assert.deepEqual(sorted(toolsFor(caps())), []);
  // weather without draw and browse
  assert.deepEqual(sorted(toolsFor(caps("chat", "weather"))), sorted([...CHAT, ...WEATHER]));
  assert.deepEqual(skillsFor(caps("chat", "weather")), [P("web-research"), P("how-ted-works"), P("surf-conditions")]);
});

test("capabilities: adding one capability to a record changes exactly its tools and its skills", () => {
  const base = caps("chat");
  const adds: Record<Capability, { tools: string[]; skills: string[] }> = {
    chat: { tools: [], skills: [] }, // (its web-research skill and the Skill tool are the base of every record)
    browse: { tools: ["mcp__browse__browse"], skills: [P("research-booking")] },
    voice: { tools: ["mcp__voice__voice"], skills: [] },
    heartbeat: { tools: [], skills: [] }, // a schedule: its looks' note tools are the unattended run's (above)
    dream: { tools: ["mcp__memory__undo_dream"], skills: [] },
    wake: { tools: ["mcp__send__check_again"], skills: [] }, // check_again: pull the next look forward
    weather: { tools: WEATHER, skills: [P("surf-conditions")] },
    draw: { tools: ["mcp__draw__draw"], skills: [P("draw")] },
    tasks: { tools: TASKS, skills: [] }, // the conversation's own list: on for the owner, every friend and every group
    learn: { tools: ["mcp__cards__cards"], skills: [P("cards")] }, // the learning cards: on for the owner, every friend and every group
    shell: { tools: [], skills: [] }, // the workbench: only where her tenant.json grants it (the next test), never by the record alone
    notes: { tools: [], skills: [] },
    intake: { tools: [], skills: [] }, // its tools also need INTAKE_BASE_URL and a purpose (below)
    // the owner's login and the admin's powers: never a tool or a skill of an isolated conversation, whatever a record lists
    mail: { tools: [], skills: [] },
    calendar: { tools: [], skills: [] },
    notion: { tools: [], skills: [] },
    google: { tools: [], skills: [] },
    drive: { tools: [], skills: [] }, // the owner's Drive and Docs connectors, a capability of their own (not a friend's Google)
    groups: { tools: [], skills: [] }, // lets a friend sponsor a group: no tool of its own
    profile: { tools: [], skills: [] },
    card: { tools: [], skills: [] },
    admin: { tools: [], skills: [] },
    login: { tools: [], skills: [] }, // the login itself: connector rows need it too, and a record never gives it
  };
  assert.deepEqual(Object.keys(adds).sort(), [...CAPABILITIES].sort(), "every capability is in the table");
  for (const c of CAPABILITIES) {
    const withIt = caps("chat", c);
    assert.deepEqual(sorted(toolsFor(withIt)).filter((t) => !toolsFor(base).has(t)), sorted(adds[c].tools), `${c}: tools`);
    assert.deepEqual(sorted(toolsFor(base)).filter((t) => !toolsFor(withIt).has(t)), [], `${c}: takes nothing away`);
    assert.deepEqual(skillsFor(withIt).filter((k) => k !== P("web-research") && k !== P("how-ted-works")), adds[c].skills, `${c}: skills`);
  }
  // everything at once is still only the sum of the free ones
  assert.deepEqual(sorted(toolsFor(caps(...CAPABILITIES))), sorted(toolsFor(groupCapabilities())));
  assert.deepEqual(skillsFor(caps(...CAPABILITIES)), skillsFor(groupCapabilities()));
});

test("capabilities: the workbench is the owner's, a friend's only when her tenant.json says shell: true, never a group's, and the instance can switch it off", () => {
  const tools = (...a: Parameters<typeof resolveCapabilities>) => toolsFor(resolveCapabilities(...a));
  const SHELL = "mcp__shell__run";
  assert.ok(tools(CAPABILITIES, { login: true }).has(SHELL) && skillsFor(resolveCapabilities(CAPABILITIES, { login: true })).includes(P("workbench")), "the owner has it");
  assert.ok(!tools(["chat", "shell"]).has(SHELL), "a friend without the grant");
  assert.ok(!tools(["chat", "shell"], { own: { shell: false } }).has(SHELL));
  assert.ok(tools(["chat", "shell"], { own: { shell: true } }).has(SHELL), "with the grant");
  assert.deepEqual(skillsFor(resolveCapabilities(["chat", "shell"], { own: { shell: true } })).filter((s) => s === P("workbench")), [P("workbench")]);
  assert.ok(!toolsFor(groupCapabilities()).has(SHELL), "a group never has it");
  const f = settings as unknown as { workbench: boolean };
  const was = f.workbench;
  try {
    f.workbench = false;
    assert.ok(!tools(CAPABILITIES, { login: true }).has(SHELL) && !skillsFor(resolveCapabilities(CAPABILITIES, { login: true })).includes(P("workbench")), "switched off for everybody");
  } finally {
    f.workbench = was;
  }
});

test("capabilities: the intake tools need the capability, a purpose and a usable INTAKE_BASE_URL; nothing else changes", () => {
  const was = settings.intake.baseUrl;
  try {
    (settings.intake as { baseUrl: string }).baseUrl = "https://intake.example.test";
    const has = (...c: Capability[]) => sorted(tenantTools(tenant(...c))).filter((t) => t.startsWith("mcp__intake__"));
    assert.deepEqual(has("chat", "intake", "profile"), ["mcp__intake__get_setup_link", "mcp__intake__setup_status"]);
    assert.deepEqual(has("chat", "intake"), [], "no purpose");
    assert.deepEqual(has("chat", "profile"), [], "no intake capability");
    assert.deepEqual(sorted(tenantTools(tenant("chat", "intake", "profile"))).filter((t) => !t.startsWith("mcp__intake__")), CHAT, "and nothing of the profile itself");
    assert.deepEqual(toolsFor(groupCapabilities()).has("mcp__intake__get_setup_link"), false, "never a group's");
  } finally {
    (settings.intake as { baseUrl?: string }).baseUrl = was;
  }
});

test("capabilities: a feature switched off in .env, or by her own settings, takes its tools and skills away", () => {
  const f = settings as unknown as { weather: boolean; draw: boolean; browse: boolean };
  const was = { weather: f.weather, draw: f.draw, browse: f.browse };
  try {
    f.weather = false;
    assert.ok(![...toolsFor(groupCapabilities())].some((t) => t.startsWith("mcp__weather__")));
    assert.ok(!skillsFor(groupCapabilities()).includes(P("surf-conditions")));
    f.weather = was.weather;
    f.draw = false;
    assert.ok(!toolsFor(groupCapabilities()).has("mcp__draw__draw") && !skillsFor(groupCapabilities()).includes(P("draw")));
    f.draw = was.draw;
    f.browse = false;
    assert.ok(!toolsFor(groupCapabilities()).has("mcp__browse__browse") && !skillsFor(groupCapabilities()).includes(P("research-booking")));
    assert.equal(classify("mcp__browse__browse", {}, GROUP_CHAT), "deny");
    f.browse = was.browse;
    const mine = { config: { browse: false, voice: false }, capabilities: ["chat", "browse", "voice"] as Capability[] };
    assert.deepEqual(sorted(tenantTools(mine)), CHAT, "her own settings only take away");
  } finally {
    Object.assign(f, was);
  }
});

test("capabilities: classify follows the set: the same probes for the owner, a group, a friend and a person with chat only", () => {
  const notes = "/nonexistent-notes";
  const probes: [string, Record<string, unknown>][] = [
    ["WebSearch", { query: "x" }],
    ["WebFetch", { url: "https://example.com" }],
    ["Skill", {}],
    ["Read", { file_path: `${notes}/x.md` }],
    ["mcp__memory__forget_note", {}],
    ["mcp__memory__undo_dream", {}],
    ["mcp__send__send", {}],
    ["mcp__voice__voice", {}],
    ["mcp__draw__draw", {}],
    ["mcp__weather__get_forecast", {}],
    ["mcp__weather__set_alert", {}],
    ["mcp__browse__browse", {}],
    ["mcp__browser__browser_click", {}],
    ["mcp__mailbird__get_message", {}],
    ["mcp__mailbird__send_message_now", {}],
    ["mcp__mailbird__list_calendar_events", {}],
    ["mcp__claude_ai_Notion__notion-fetch", {}],
    ["mcp__claude_ai_Google_Drive__search_files", {}],
    ["mcp__claude_ai_Interactive_Brokers__create_order_instruction", {}],
    ["mcp__tenants__list_tenants", {}],
    ["mcp__intake__get_setup_link", {}],
    ["mcp__card__pay", {}],
    ["Bash", {}],
    ["mcp__something__unknown", {}],
  ];
  const owner = (t: string, i: Record<string, unknown>) => classify(t, i, OWNER_CHAT);
  const group = (t: string, i: Record<string, unknown>) => classify(t, i, GROUP_CHAT, notes);
  const friend = (t: string, i: Record<string, unknown>) => classify(t, i, GROUP_CHAT, notes, tenantTools(tenant("chat", "browse", "voice", "heartbeat", "dream", "weather", "draw")));
  const bare = (t: string, i: Record<string, unknown>) => classify(t, i, GROUP_CHAT, notes, tenantTools(tenant("chat")));
  const all = (t: string, i: Record<string, unknown>) => classify(t, i, GROUP_CHAT, notes, tenantTools(tenant(...CAPABILITIES)));
  const row = (who: typeof owner) => probes.map(([t, i]) => who(t, i));
  const A = "allow";
  const D = "deny";
  assert.deepEqual(row(owner), [A, "ask", A, D, A, A, A, A, A, A, "ask", "ask", D, A, "ask", A, A, A, D, A, D, "ask", "ask", "ask"], "owner");
  const g = [A, "ask", A, A, A, A, A, A, A, A, D, "ask", D, D, D, D, D, D, D, D, D, D, D, D]; // (browse is judged in a group like in the owner's chat, with the member's words as provenance)
  assert.deepEqual(row(group), g, "group");
  assert.deepEqual(row(friend), g, "friend (the default record)");
  assert.deepEqual(row(bare), [A, "ask", A, A, A, D, A, D, D, D, D, D, D, D, D, D, D, D, D, D, D, D, D, D], "chat only");
  assert.deepEqual(row(all), g, "every capability at once is still a group's set, not the owner's");
});

test("capabilities: no private skill and no tool of the owner's login is ever offered, by any set or any name", () => {
  const everything = resolveCapabilities([...CAPABILITIES], { own: { shell: true } }); // (the workbench is a shared skill once granted)
  for (const set of [everything, groupCapabilities(), caps("chat")]) {
    const skills = skillsFor(set).map((s) => s.slice(s.indexOf(":") + 1));
    assert.deepEqual(skills.filter((s) => PRIVATE_SKILLS.includes(s)), []);
    for (const t of toolsFor(set)) assert.ok(!NEVER_FOR_ISOLATED.some((re) => re.test(t)), t);
  }
  // every folder of plugin/skills is one or the other: a new skill must be placed on purpose
  const folders = readdirSync(join(settings.pluginDir, "skills")).sort();
  assert.deepEqual([...Object.keys(SHARED_SKILLS), ...PRIVATE_SKILLS].sort(), folders);
  // the owner's list is the whole plugin; the private skills are only there
  assert.deepEqual(ownerSkills(true).filter((s) => !skillsFor(everything).includes(s)).map((s) => s.slice(s.indexOf(":") + 1)).sort(), PRIVATE_SKILLS.filter((s) => ownerSkills(true).includes(P(s))).sort());
  // the run's own options carry exactly the shared list, whatever a caller passes in the skills of a run it did not build
  const run = buildOptions(async () => ({ approved: false }), { kind: GROUP_CHAT, systemPrompt: "x", maxTurns: 1, maxBudgetUsd: 1, memory: { dir: "/nonexistent-notes" } }, undefined);
  assert.deepEqual(run.skills, skillsFor(groupCapabilities()));
  assert.deepEqual([run.settingSources, run.strictMcpConfig], [[], true]);
  assert.ok(!(run.skills ?? []).some((s) => PRIVATE_SKILLS.some((p) => s.endsWith(`:${p}`))));
});

test("capabilities: every manifest row names its capability, and a group never has a row of a connector or of the admin", () => {
  for (const e of MANIFEST) assert.ok((CAPABILITIES as readonly string[]).includes(e.cap), e.tool);
  const GROUP_ONLY_CAPS = new Set<string>(groupCapabilities());
  for (const e of MANIFEST.filter((x) => ["mail", "calendar", "notion", "google", "drive", "admin", "profile", "card"].includes(x.cap))) {
    assert.ok(!GROUP_ONLY_CAPS.has(e.cap), e.tool);
    assert.ok(!toolsFor(groupCapabilities()).has(e.tool), e.tool);
    assert.equal(classify(e.tool, {}, GROUP_CHAT), "deny", e.tool);
  }
});

test("capabilities: opening a page is every conversation's (judged by the floor), the owner's connectors and the admin's tools are the login's alone", () => {
  const friend = toolsFor(resolveCapabilities(["chat", "mail", "calendar", "notion", "drive", "admin", "login"], { own: {} }), FRIEND_CHAT);
  for (const set of [toolsFor(groupCapabilities()), friend, toolsFor(groupCapabilities(), GROUP_LOOK)]) {
    assert.ok(set.has("WebFetch") && set.has("WebSearch"));
    assert.ok(![...set].some((t) => t.startsWith("mcp__claude_ai_") || t.startsWith("mcp__mailbird__") || t.startsWith("mcp__tenants__")));
  }
  assert.equal(classify("WebFetch", { url: "https://example.com/" }, GROUP_CHAT, undefined, toolsFor(groupCapabilities())), "ask", "a plain address is judged");
  assert.equal(classify("WebFetch", { url: "file:///etc/passwd" }, GROUP_CHAT, undefined, toolsFor(groupCapabilities())), "deny", "the floor still holds");
  // the login is what adds the connectors, and nothing else does
  const withLogin = toolsFor(resolveCapabilities(CAPABILITIES, { login: true }), OWNER_CHAT);
  assert.ok([...withLogin].some((t) => t.startsWith("mcp__claude_ai_")) && withLogin.has("WebFetch"));
  assert.ok(skillsFor(resolveCapabilities(CAPABILITIES, { login: true })).length > skillsFor(groupCapabilities()).length);
});
