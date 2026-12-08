import assert from "node:assert/strict";
import { test } from "node:test";
import { parseQuick } from "../src/tasks/quickdate.ts";

const TODAY = "2026-12-08"; // a Tuesday
const rows: [string, string, string?][] = [
  ["task XYZ due today", "task XYZ", "2026-12-08"],
  ["Fix bike tomorrow at 3pm", "Fix bike", "2026-12-09T15:00"],
  ["morgen Steuer abgeben", "Steuer abgeben", "2026-12-09"],
  ["Call plumber tomorrow about taxes", "Call plumber about taxes", "2026-12-09"],
  ["Tomorrow, call plumber", "call plumber", "2026-12-09"],
  ["Pay rent day after tomorrow", "Pay rent", "2026-12-10"],
  ["Müll übermorgen raus", "Müll raus", "2026-12-10"],
  ["Report by friday", "Report", "2026-12-11"],
  ["Report on tuesday", "Report", "2026-12-08"],
  ["Report next tuesday", "Report", "2026-12-15"],
  ["Report fri", "Report", "2026-12-11"],
  ["Bericht bis Montag", "Bericht", "2026-12-14"],
  ["Zahnarzt am Mi um 15 Uhr", "Zahnarzt", "2026-12-09T15:00"],
  ["Zahnarzt Do. anrufen", "Zahnarzt anrufen", "2026-12-10"],
  ["Putzen nächsten Samstag", "Putzen", "2026-12-12"],
  ["Plan in 3 days", "Plan", "2026-12-11"],
  ["Plan in 2 weeks", "Plan", "2026-12-22"],
  ["Plan in 2 Wochen", "Plan", "2026-12-22"],
  ["Plan next week", "Plan", "2026-12-14"],
  ["Plan nächste Woche", "Plan", "2026-12-14"],
  ["Gift 12 dec", "Gift", "2026-12-12"],
  ["Gift dec 24th", "Gift", "2026-12-24"],
  ["Geschenk 24. Dezember", "Geschenk", "2026-12-24"],
  ["Geschenk 24.12.", "Geschenk", "2026-12-24"],
  ["Geschenk 24.12.2027", "Geschenk", "2027-12-24"],
  ["Geschenk 2026-12-30", "Geschenk", "2026-12-30"],
  ["Renew passport 3 jan", "Renew passport", "2027-01-03"],
  ["Renew passport 8 dec", "Renew passport", "2026-12-08"],
  ["Renew passport 7 dec", "Renew passport", "2027-12-07"],
  ["Meeting 15:30 prep", "Meeting prep", "2026-12-08T15:30"],
  ["Call Bob at 9am", "Call Bob", "2026-12-08T09:00"],
  ["Call Bob 12am", "Call Bob", "2026-12-08T00:00"],
  ["Anruf um 15:30", "Anruf", "2026-12-08T15:30"],
  ["Anruf morgen um 8 Uhr", "Anruf", "2026-12-09T08:00"],
  ["Lunch due on friday at 12:30", "Lunch", "2026-12-11T12:30"],
  ["Fix bike tomorrow or friday", "Fix bike or friday", "2026-12-09"],
  ["Plan 30 feb", "Plan 30 feb"],
  ["tomorrow", "tomorrow"],
  ["due today", "due today"],
  ["tomorrow's agenda", "tomorrow's agenda"],
  ["Morgenroutine planen", "Morgenroutine planen"],
  ["Treffen am Ende der Woche", "Treffen am Ende der Woche"],
  ["so viel zu tun", "so viel zu tun"],
  ["Do it", "Do it"],
  ["Buy sun cream", "Buy sun cream"],
  ["Fix the sat nav", "Fix the sat nav"],
  ["Lunch on sat", "Lunch", "2026-12-12"],
  ["Ich mag mich am Do ausruhen", "Ich mag mich ausruhen", "2026-12-10"],
  ["Buy a marathon ticket", "Buy a marathon ticket"],
  ["Version 3 of the plan", "Version 3 of the plan"],
  ["Call at 25:00", "Call at 25:00"],
];

test("parseQuick reads dates and times anywhere in the text", () => {
  for (const [text, title, due] of rows) assert.deepEqual(parseQuick(text, TODAY), due ? { title, due } : { title }, text);
});

test("the page script's copy of the parser is its own source and reads the same", () => {
  const copy = new Function(`return (${parseQuick})`)() as typeof parseQuick;
  for (const [text] of rows) assert.deepEqual(copy(text, TODAY), parseQuick(text, TODAY), text);
});
