import { readFileSync } from "node:fs";
import { startup, type SDKMessage, type WarmQuery } from "@anthropic-ai/claude-agent-sdk";
import { RunStopped, RunTimeout } from "./ceiling.ts";
import { forgetUnresumable, type Resume } from "./chatsession.ts";
import type { Conversation } from "../conversation/conversationmodel.ts";
import { userInput } from "./image.ts";
import { approveIn } from "../approvals/permissions.ts";
import { buildOptions, consume, underCeiling, type AgentReply, type RunOptions } from "./agentrun.ts";
import { settings, WARM_IDLE_MINUTES } from "../core/settings.ts";
import { auditSource } from "../core/runkind.ts";
import { firstWarm, SpareSlot } from "../core/warmslot.ts";
import { afterConnectors } from "./connectorwait.ts";

// --- warm processes for the next message ---
// Starting Claude Code (process, config, skills, connectors) takes ~3s before the model is even asked. After a reply the
// next process is started in the background, so the next message only waits for the model. It is used only if nothing it
// was built from has changed (session, prompt, memory index, a tenant's key), and only while fresh; otherwise a normal start.
// One mechanism (SpareSlot, warmslot.ts), one keyed pool (WarmPool: the key is the conversation's key), one idle setting (WARM_IDLE_MINUTES), one
// switch (WARM): the owner's chat, the few groups and tenants most recently active (GROUP_WARM_SLOTS, TENANT_WARM_MAX), plus the gate's Haiku spare (gate.ts).
// A process is built from its conversation's own options only (a group's: its notes folder, session, memory server, no connectors; a tenant's: also
// her key, which is in no other conversation's environment) and is handed to nobody else; the owner's has the owner's connectors and is never
// handed to a group or a tenant. Options (system prompt, tools, MCP servers, output schema) are fixed when a process starts, which is why a slot
// is keyed by them.
const idleMs = () => WARM_IDLE_MINUTES * 60_000;
// Every held warm process is renewed this often (main.ts), so it is still fresh after a quiet hour.
export const WARM_REFRESH_MS = 25 * 60_000;
const slotOptions = { maxAgeMs: idleMs(), idleMs }; // fresh while not idle-expired: a process that died meanwhile is detected on use (firstWarm) and replaced

type Kind = Conversation["kind"];
type Who = Pick<Conversation, "key" | "kind">;

// How many processes of a kind are kept, the ONE row per kind of what is warmed: the owner's one, the GROUP_WARM_SLOTS most recently active groups', the TENANT_WARM_MAX most
// recently active tenants' (0: none). A conversation of a kind that is full replaces the least recently used one of that kind, which is closed.
const CAPACITY: Record<Kind, () => number> = { owner: () => 1, group: () => settings.groupWarmSlots, tenant: () => settings.tenantWarmMax };
export const capacity = (kind: Kind): number => CAPACITY[kind]();

export class WarmPool {
  readonly #slots = new Map<string, { kind: Kind; slot: SpareSlot<WarmQuery> }>(); // least recently used first
  readonly #o: ConstructorParameters<typeof SpareSlot>[0];

  constructor(o: ConstructorParameters<typeof SpareSlot>[0]) {
    this.#o = o;
  }

  // The conversation's slot; made when `create` (and WARM is on and the kind has room at all). Asking for it makes it the most recently used.
  slot(conv: Who, create: boolean): SpareSlot<WarmQuery> | undefined {
    if (!settings.warm || capacity(conv.kind) <= 0) return undefined;
    let entry = this.#slots.get(conv.key);
    if (entry) this.#slots.delete(conv.key); // re-inserted last: the oldest entries are the ones to close
    else if (create) entry = { kind: conv.kind, slot: new SpareSlot<WarmQuery>(this.#o) };
    if (!entry) return undefined;
    this.#slots.set(conv.key, entry);
    const same = [...this.#slots].filter(([, e]) => e.kind === conv.kind);
    for (const [key, old] of same.slice(0, Math.max(0, same.length - capacity(conv.kind)))) {
      old.slot.drop();
      this.#slots.delete(key);
    }
    return entry.slot;
  }

  // Is there a fresh process for this conversation already? Is a renewal of it worth it (it has one, not idle-expired)?
  has = (conv: Pick<Who, "key">): boolean => this.#slots.get(conv.key)?.slot.has(conv.key) ?? false;
  wants = (conv: Pick<Who, "key">): boolean => this.#slots.get(conv.key)?.slot.wants(conv.key) ?? false;
  // The conversation is still active: its idle period starts over.
  touch = (conv: Pick<Who, "key">): void => this.#slots.get(conv.key)?.slot.touch(conv.key);

  // Close the conversation's process (it was removed or suspended).
  drop(key: string): void {
    this.#slots.get(key)?.slot.drop();
    this.#slots.delete(key);
  }

  holders = (): string[] => [...this.#slots].filter(([, e]) => e.slot.holder).map(([key]) => key); // (tests)
}
export const pool = new WarmPool(slotOptions);

const memoryIndex = (dir: string) => {
  try {
    return readFileSync(`${dir}/MEMORY.md`, "utf8");
  } catch {
    return "";
  }
};
const spareKey = (id: string, o: RunOptions, r: Resume) => JSON.stringify([id, r.resume ?? "", o.systemPrompt, o.memory?.dir ?? "", o.memory?.dir ? memoryIndex(o.memory.dir) : "", ...((o.tenant ?? o.sponsor) ? [(o.tenant ?? o.sponsor)!.keyTag] : [])]); // a tenant's (or her group's) process is also tied to her key (changed: not reused)
const labelOf = (conv: Who) => (conv.kind === "owner" ? "chat" : conv.kind); // (for the log lines)

// Each warm process's own abort controller: the turn it serves aborts it, and with it the browse child (the process is built before that turn exists).
const controllers = new WeakMap<WarmQuery, AbortController>();

// Starts the next process for a conversation and keeps it as its spare (replacing, and closing, the previous one).
export function warmUp(conv: Who, o: RunOptions, r: Resume, start: typeof startup = startup, refresh = false): void {
  const slot = pool.slot(conv, true);
  if (!slot) return;
  const key = spareKey(conv.key, o, r);
  // A renewal of a spare that is built from exactly this and stays fresh until the next renewal changes nothing: no new process.
  if (refresh && slot.has(conv.key, key, WARM_REFRESH_MS)) return;
  const abort = new AbortController();
  const warm = start({ options: { ...buildOptions(approveIn(conv.key), o, r.resume, abort.signal), abortController: abort } }).then((w) => (controllers.set(w, abort), w));
  warm.catch((e) => console.error(`${labelOf(conv)} warm-up failed:`, (e as Error).message));
  slot.put(conv.key, key, warm, { refresh });
}

// One turn: on the conversation's warm process when it still fits, else a cold start. A warm process serves one query; one that no
// longer fits is closed. Fall back to a cold start if the warm process is dead or never came up (an idle process can die
// silently): once the turn has produced a message, an error is the turn's error, and running it again could repeat what it did.
export async function runWarmOrCold(conv: Who, o: RunOptions, r: Resume, input: ReturnType<typeof userInput>, cold: (abort: AbortController) => AsyncIterable<SDKMessage>): Promise<AgentReply> {
  const slot = pool.slot(conv, false);
  slot?.touch(conv.key); // in use: the idle period starts over
  const label = labelOf(conv);
  try {
    return await underCeiling(o.kind, async (c) => {
      const warm = await slot?.take(conv.key, spareKey(conv.key, o, r))?.catch((e: Error) => console.error(`${label}: warm process unavailable, starting normally:`, e.message));
      // A warm process is stopped through its query and its own abort controller (fixed when it started).
      const onWarm = () => {
        const gate = afterConnectors(input, o.kind); // (a connector that failed while the process idled is mended before the model is asked)
        const q = gate.bind(warm!.query(gate.prompt));
        const off = () => (controllers.get(warm!)?.abort(), q.close());
        if (c.signal.aborted) off(); // (aborted while the process was still starting)
        else c.signal.addEventListener("abort", off, { once: true });
        return q;
      };
      return consume(warm ? firstWarm(onWarm, () => cold(c.controller), (e) => console.error(`${label}: warm process failed, starting normally:`, e.message)) : cold(c.controller), o, r.previousCost, c.touch);
    }, undefined, o.sessionConv);
  } catch (e) {
    if ((e instanceof RunTimeout || e instanceof RunStopped) && slot?.holder === conv.key) slot.drop(); // after an abort the conversation gets no spare built meanwhile
    if (o.sessionConv) forgetUnresumable(o.sessionConv, e, auditSource(o.kind));
    throw e;
  }
}
