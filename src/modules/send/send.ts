import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { emitRecord } from "../../core/events.ts";
import { isOneEmoji } from "../../core/reaction.ts";
import { stopBox } from "../shell/shelltool.ts";
import { endTurn, loadFile, type HeldFile } from "./shots.ts";
import { setAsking, type Asking } from "../voice/voicenote.ts";
import { sourceOfKey } from "../../core/ownerkey.ts";
import { pullLook } from "../../conversation/ledger.ts";

// send: the model's way to put something in the conversation NOW while it keeps working: a message ("On it, researching now"), a voice note,
// a file (one the conversation holds: file1..., a jpeg or png goes out as a picture: a screenshot a browse run listed, a drawing from the draw tool), or an emoji reaction. Text the model writes before a tool call stays internal; only this tool
// sends. Every conversation's chat turn has it, and so does its heartbeat run (and the expert that run calls, which inherits the run's tools): the SAME tool, the same
// delivery and the same floor (free: it reaches only the conversation the run belongs to, never a recipient of the model's choosing). The browse worker, the dream and
// compaction do not (agentrun.ts, toolmanifest.ts). The final reply stays the default last message and needs no tool call.
// ONE kind of content per call (text, optionally spoken; a file, optionally with a caption; or a reaction), any number of calls in any order.
// Delivery is the conversation's own (conversation.ts runTurn, the same function as the final reply): sanitiser, target, quote and thread rules,
// the voice language check, group rules, typing, logging. How often to send is the model's call; the run's turn, budget and time limits bound a runaway loop.

export type Content =
  | { kind: "text"; text: string; voice: boolean } // voice: speak it (the delivery falls back to text when it cannot)
  | { kind: "file"; held: HeldFile; caption: string; id: string; size: number } // a file the conversation holds (a mail attachment, a saved page, a screenshot), sent as a document or, if a jpeg or png, as a picture
  | { kind: "reaction"; emoji: string }; // on the message being answered

// Delivers one piece of content of the running turn; returns what the model is told.
export type SendSink = (c: Content) => Promise<string>;

// A sink belongs to a RUN, not to a conversation: a chat turn and a background look of one conversation may overlap, and each one's sends must reach its own delivery (the look's counter and quiet-hours gate,
// the chat turn's quote and threading). The tool says which it is from the run's own kind (attended or not), known when its server is built, before any turn exists.
const sinks = new Map<string, SendSink>();
const slot = (key: string, unattended: boolean): string => (unattended ? `${key}\u0000look` : key);

// An unattended run's sink may have a GATE (heartbeat/look.ts): asked with each text before it is delivered, it returns what the model is told when the text is HELD instead (quiet hours:
// heartbeat/notices.ts), or undefined to let it go. Tied to the run's own sink, so a chat turn of the same conversation (another sink) is never held.
export type SendGate = (text: string, urgent: boolean) => string | undefined;
const gates = new WeakMap<SendSink, SendGate>();
export function gateSink(key: string, gate: SendGate): void {
  const sink = sinks.get(slot(key, true)); // (only an unattended run is gated)
  if (sink) gates.set(sink, gate);
}

// Around a conversation's turn: the sink is found by key while it runs (a warm process is built before its turn exists); afterwards the
// turn's count of new files starts again (its files stay: they belong to the conversation).
// A look (`unattended`) and a chat turn of one conversation keep separate sinks; a run that starts while another of its own kind is under way takes the sink over and gives it back when it ends.
export async function withSend<T>(key: string, sink: SendSink | undefined, run: () => Promise<T>, asking?: Asking, unattended = false): Promise<T> {
  const at = slot(key, unattended);
  const before = sinks.get(at);
  if (sink) sinks.set(at, sink);
  if (asking) setAsking(key, asking); // who is asking in this turn (the voice tool records the requester)
  try {
    return await run();
  } finally {
    if (sink && sinks.get(at) === sink) (before ? sinks.set(at, before) : sinks.delete(at));
    await stopBox(key); // (the workbench's box, if the turn used one; its output files were already kept as the conversation's)
    endTurn(key);
    if (asking) setAsking(key, undefined);
  }
}

export interface SendArgs {
  text?: string;
  voice?: boolean;
  file?: string;
  caption?: string;
  react?: string;
  urgent?: boolean; // a background look only: time-critical, goes out at once also in quiet hours
}

// The tool body, apart from the server so tests can call it. Checks which combination makes sense, then hands the content to the turn's sink.
export async function sendNow(key: string, a: SendArgs, unattended = false): Promise<string> {
  const source = sourceOfKey(key);
  const kinds = [a.text !== undefined, a.file !== undefined, a.react !== undefined].filter(Boolean).length;
  if (kinds !== 1) return "Send exactly one thing per call: text (add voice: true to speak it), a file (id, optional caption), or react (one emoji). Call send again for more.";
  if (a.voice !== undefined && a.text === undefined) return "voice only goes with text.";
  if (a.caption !== undefined && a.file === undefined) return "caption only goes with a file.";
  const sink = sinks.get(slot(key, unattended));
  if (!sink) return "Nobody to send it to right now.";
  let content: Content;
  if (a.text !== undefined) {
    content = { kind: "text", text: a.text, voice: !!a.voice };
  } else if (a.react !== undefined) {
    if (!isOneEmoji(a.react.trim())) return "react takes exactly one emoji.";
    content = { kind: "reaction", emoji: a.react.trim() };
  } else {
    const r = loadFile(key, a.file!);
    if ("problem" in r) {
      emitRecord("send", "refused", source, { kind: "file", id: a.file!.slice(0, 20), conversation: source });
      return r.problem;
    }
    content = { kind: "file", held: r.file, caption: a.caption ?? "", id: r.file.id, size: r.file.bytes.length };
  }
  if (content.kind === "text") {
    const held = gates.get(sink)?.(content.text, !!a.urgent);
    if (held) return held;
  }
  try {
    const told = await sink(content);
    emitRecord("send", "sent", source, { kind: content.kind, conversation: source, ...(content.kind === "file" ? { id: content.id, size: content.size } : {}) });
    return told;
  } catch (e) {
    emitRecord("send", "failed", source, { kind: content.kind, conversation: source, ...(content.kind === "file" ? { id: content.id, size: content.size } : {}) });
    console.error(`${source}: send ${content.kind} failed:`, (e as Error).message);
    return "Could not send it; carry on.";
  }
}

export function createSendServer(key: string, checkAgain = false, unattended = false) {
  return createSdkMcpServer({
    name: "send",
    version: "1.0.0",
    tools: [
      tool(
        "send",
        "Put one thing in the conversation right now while you keep working: text (add voice: true to speak it), file (the id of a file the conversation holds, like file1, with an optional caption: a picture, a screenshot or a drawing goes out as a picture, anything else as a document) or react (one emoji on the message you are answering). One thing per call. When to use it is in your instructions.",
        {
          text: z.string().min(1).max(2000).optional().describe("The message, as you would write it in the chat."),
          voice: z.boolean().optional().describe("With text: speak it as a voice note instead (only the voice languages; otherwise it goes out as text)."),
          file: z.string().min(1).max(20).optional().describe("A held file id (file1), also a screenshot from the browse result or a drawing from the draw tool: the file is sent as it is."),
          caption: z.string().max(300).optional().describe("With a file: one short line."),
          react: z.string().min(1).max(16).optional().describe("One emoji, on the message you are answering."),
          urgent: z.boolean().optional().describe("Only in your own periodic look: true if the text is truly time-critical and cannot wait; otherwise at night or past the day's limit it is held and delivered later. Default false."),
        },
        async (a) => ({ content: [{ type: "text" as const, text: await sendNow(key, a, unattended) }] }),
      ),
      ...(checkAgain ? [
        tool(
          "check_again",
          "Pull this conversation's next background check forward: it runs in `minutes` (2 to 120) and is told your reason. Use it when you expect something soon (a reply, a confirmation, an event ending) instead of promising to look later. It never postpones a check already booked sooner; at most 4 a hour.",
          {
            minutes: z.number().int().min(1).max(1000).describe("From now; clamped to 2..120."),
            why: z.string().min(1).max(300).describe("What to look at then, one short line."),
          },
          async (a) => ({ content: [{ type: "text" as const, text: pullLook(key, a.minutes, a.why) }] }),
        ),
      ] : []),
    ],
  });
}
