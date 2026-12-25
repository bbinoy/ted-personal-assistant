import { settings } from "../../core/settings.ts";
import { rowsOf, type ToolModule } from "../types.ts";

// browse (browse.ts): the entry tool starts a sandboxed run with the browser; starting one is free (it only opens pages; the steps that commit are judged inside it, browseguard.ts). What it brings back is the web, so reading it
// makes the run's arguments untrusted. The research-booking skill is its skill.
export const browseModule: ToolModule = {
  name: "browse",
  connection: {
    kind: "in-process",
    name: "browse",
    when: (ctx) => settings.browse && ctx.offers("mcp__browse__browse"),
  },
  rows: rowsOf("mcp__browse__", "browse", "browse")("browse", "browse"),
  free: true,
  titles: { "mcp__browse__browse": { icon: "🌐", title: "Start a browser task", labels: { task: "Task" } } },
  untrusted: true,
  skills: [{ name: "research-booking", shared: ["browse"] }],
};

// The browser server's tools (@playwright/mcp, a separate process), in the browse run only (denied everywhere else). Which element a click or a field is,
// and which addresses are fine, is code (browse.ts, browseguard.ts): reads, page addresses and plain clicks run, typed text goes to the approval judge, a
// click that commits (book, buy, send...) is turned into an ask by code, payment and login fields are denied. Any other tool of the server is denied there.
const browser = rowsOf("mcp__browser__browser_", "browse", "browse");
export const browserModule: ToolModule = {
  name: "browser",
  connection: { kind: "external", name: "browser", forBrowse: true, when: (ctx) => ctx.browsing && !!ctx.guard },
  rows: [
    ...browser("browser-read", "snapshot find wait_for tabs hover navigate_back click press_key take_screenshot mouse_click_xy mouse_move_xy mouse_wheel pdf_save", { who: ["browse"] }),
    ...browser("browser-nav", "navigate", { who: ["browse"] }),
    ...browser("browser-input", "type fill_form select_option", { who: ["browse"] }),
    ...browser("browser-dialog", "handle_dialog", { who: ["browse"] }),
  ],
  free: ["browser-read", "browser-nav"],
  untrusted: true,
};
