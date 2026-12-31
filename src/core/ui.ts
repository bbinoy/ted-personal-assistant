import { readFileSync } from "node:fs";

// The design system of Ted's web pages, shared by the learning cards (modules/cards/page.html), the task list (tasks/taskspage.ts), what was done (conversation/donepage.ts), the PIN page (core/pageapp.ts) and the setup links (intake/intakeserver.ts): one stylesheet (ui.css), one icon set and one pup.
// A page inlines them, since its CSP loads nothing from outside.

export const UI_CSS = readFileSync(new URL("./ui.css", import.meta.url), "utf8");

/** The pup: its drawing, inline in the body, and its moves (`PUP`), inline in the script. PUP.el() makes one, PUP.react("cheer") lets it cheer. */
export const PUP_ART = readFileSync(new URL("./pup.svg", import.meta.url), "utf8");
export const PUP_JS = readFileSync(new URL("./pup.js", import.meta.url), "utf8");

/** The inside of each icon: a 24 by 24 line drawing in the current colour. Static markup only. */
export const ICONS = {
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  back: '<path d="M15 5l-7 7 7 7"/>',
  chev: '<path d="M9 5l7 7-7 7"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  minus: '<path d="M5 12h14"/>',
  play: '<path d="M7 5l12 7-12 7z" fill="currentColor"/>',
  grid: '<rect x="4" y="4" width="7" height="7" rx="2"/><rect x="13" y="4" width="7" height="7" rx="2"/><rect x="4" y="13" width="7" height="7" rx="2"/><rect x="13" y="13" width="7" height="7" rx="2"/>',
  home: '<path d="M4 11l8-7 8 7"/><path d="M6 10v10h12V10"/>',
  swap: '<path d="M6 9h13l-4-4M18 15H5l4 4"/>',
  check: '<path d="M6.5 12.5l4 4 7.5-8.5"/>',
  dots: '<path d="M5 12h.01M12 12h.01M19 12h.01"/>',
  pin: '<path d="M9 4h6l-1 6 3 3H7l3-3zM12 13v7"/>',
  pen: '<path d="M5 19l1-4L16 5l3 3L9 18z"/>',
};

/** One icon as markup, for the pages the server renders (the cards page builds its own from ICONS). */
export const icon = (name: keyof typeof ICONS): string => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

export const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** The start of every page the server renders: the shared look and the page's own `css`. Search engines are told not to list it (the server says so in a header too). `base`: the link's path, for a page that is installed as an app (its icon and manifest); `live`: without script it refreshes itself; `nonce`: for a CSP that wants one on the style; `ask`: a page that asks for one thing (.ask in ui.css). */
export const pageStart = (title: string, css: string, o: { base?: string; live?: boolean; nonce?: string; ask?: boolean }): string => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><meta name="color-scheme" content="light dark">${o.live ? '<noscript><meta http-equiv="refresh" content="60"></noscript>' : ""}<meta name="robots" content="noindex, nofollow, noarchive"><title>${esc(title)}</title>${o.base === undefined ? "" : `<link rel="icon" href="${esc(o.base)}/favicon.svg" type="image/svg+xml"><link rel="manifest" href="${esc(o.base)}/manifest.webmanifest"><link rel="apple-touch-icon" href="${esc(o.base)}/icon-192.png">`}<meta name="theme-color" content="#0f6c6c" media="(prefers-color-scheme: light)"><meta name="theme-color" content="#062224" media="(prefers-color-scheme: dark)"><style${o.nonce ? ` nonce="${o.nonce}"` : ""}>
${UI_CSS}${css}</style></head><body${o.base === undefined ? "" : ` data-base="${esc(o.base)}"`}><main id="app"${o.ask ? ' class="ask"' : ""}>`;
