import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { friendConvId } from "../core/convpaths.ts";
import { emitRecord } from "../core/events.ts";
import { baseUrlProblem, connectionState, connectPageUrl, INTAKE_LINK_TOOL, INTAKE_STATUS_TOOL, LinkStore, purposesFor, readDone } from "./intakelinks.ts";
import { purposeOf } from "./intakepurposes.ts";
import { capabilitiesOfRecord } from "../tenants/capabilityset.ts";
import { tenantById, type Capability, type TenantRecord } from "../tenants/tenants.ts";

// A tenant's two tools for the intake page (intakeserver.ts), in her run only (agentrun.ts) and only when her tool set has them (capabilities.ts):
//   get_setup_link   the link of her connections page (modules/intake/pageserver.ts), bound to her; the assistant puts it in her chat
//   setup_status     what the page stored, as names and lengths ("stored (N characters)"), never a value
// The model never sees what she types: it goes from her browser to the page to OpenBao. Scope is closed over (her id), never a parameter.

const reply = (text: string, isError = false) => ({ content: [{ type: "text" as const, text }], ...(isError ? { isError: true } : {}) });

export function createIntakeServer(t: { id: string }, links: LinkStore = new LinkStore(), capabilities: (rec: TenantRecord) => ReadonlySet<Capability> = capabilitiesOfRecord) {
  const purposeArg = { purpose: z.string().max(20).describe("What she wants to set up: profile (a saved detail like an address), card, google (connect her own Gmail and Calendar by signing in on Google's page) or notion (connect her own Notion by signing in on Notion's page)") };
  // Her record is read at each call: a purpose that is no longer set up, or a suspension, takes effect at once.
  const mayUse = (purpose: string): string | undefined => {
    const rec = tenantById(t.id);
    if (!rec || rec.status !== "active") return "She cannot use this.";
    const offered = purposesFor([...capabilities(rec)]);
    if (!purposeOf(purpose) || !offered.includes(purpose)) return `She cannot set up "${purpose.slice(0, 20)}" (available: ${offered.join(", ") || "nothing"}).`;
    return undefined;
  };
  return createSdkMcpServer({
    name: "intake",
    version: "1.0.0",
    tools: [
      tool(
        INTAKE_LINK_TOOL.split("__")[2]!,
        "The private link of her connections page, where she connects her Google or Notion account by signing in on that service's own page, in her browser. Put the link in your reply. The first visit chooses a PIN, on the page only: never ask for it, and never ask her to type a password or a key in this chat. Afterwards setup_status tells you whether it worked.",
        { renew: z.boolean().optional().describe("true: replace the link and its PIN (she forgot the PIN, or the link may have leaked); the old one stops working") },
        async ({ renew }) => {
          const rec = tenantById(t.id);
          if (!rec || rec.status !== "active") return reply("She cannot use this.", true);
          const offered = purposesFor([...capabilities(rec)]);
          if (!offered.length) return reply("There is nothing she can set up.", true);
          const problem = baseUrlProblem();
          if (problem) return reply(problem[0]!.toUpperCase() + problem.slice(1) + ".", true);
          const url = connectPageUrl(friendConvId(t.id), { renew });
          if (!url) return reply("The connections page is not available right now.", true);
          emitRecord("connect_page", renew ? "link-renewed" : "link", "group", { tenant: t.id }); // (never the link)
          return reply(`${url}\nOn it she can set up: ${offered.map((p) => purposeOf(p)!.title).join(", ")}. Send it to her in your reply as it is.`);
        },
      ),
      tool(
        INTAKE_STATUS_TOOL.split("__")[2]!,
        "Whether she has finished a setup form: what was saved, as names and lengths, never a value. Call it after she says she is done.",
        purposeArg,
        async ({ purpose }) => {
          const no = mayUse(purpose);
          if (no) return reply(no, true);
          const done = readDone(t.id, purpose);
          const open = links.isOpen({ tenant: t.id, purpose });
          // A sign-in purpose (Google, Notion): connected or not, never what the connection holds.
          if (purposeOf(purpose)?.oauth) {
            const name = purposeOf(purpose)!.title.replace(/^Connect /, "");
            const c = connectionState(t.id, purpose);
            if (c.state === "connected") return reply(`${name} is connected (since ${c.at}).${open ? " She has started it again." : ""} Nothing else about it is visible to you.`);
            if (c.state === "reconnect") return reply(`${name} was connected but no longer works (her permission expired or was withdrawn). She has to connect again: send her the link of her connections page.${open ? " She has started already." : ""}`);
            return reply(open ? "Not yet: she has started, and the step is still open." : "Nothing saved yet.");
          }
          if (!done) return reply(open ? "Not yet: she has started, and the step is still open." : "Nothing saved yet.");
          return reply(`Stored at ${done.at}: ${done.stored.map((s) => `${s.name} (${s.chars} characters)`).join(", ")}.${open ? " She has started it again." : ""}`);
        },
      ),
    ],
  });
}
