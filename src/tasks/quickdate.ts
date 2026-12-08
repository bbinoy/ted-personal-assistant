/**
 * The quick-add date reader (the tasks page palette): "Fix bike tomorrow at 3pm" is the title "Fix bike" due "YYYY-MM-DDTHH:MM"; "morgen Steuer abgeben" the title "Steuer abgeben" due tomorrow.
 * Pure and self-contained (no imports, no template strings): the page script is built from this function's own source (`${parseQuick}`), so the live preview and the server's POST /tasks/add read
 * the same way. `today` is the owner's local "YYYY-MM-DD". The first day phrase and the first time phrase anywhere in the text are taken, with a lead-in word (due, on, by, until, bis, am, fällig, ab,
 * at, um) in front of them, and cut out of the title. Whole words only ("tomorrow's", "Morgenroutine" are not dates); a German two-letter weekday (mo di mi do fr sa so) or sun, sat, wed counts only with a
 * dot or a lead-in. A weekday means the next one from today (today when it is today), "next <weekday>" the first one after today, "next week" the next Monday, a date without a year the next one from today.
 * A time alone means today. When nothing is left of the title the text is kept whole.
 */
export function parseQuick(text: string, today: string): { title: string; due?: string } {
  const L = "(?:(?:due|fällig|on|by|until|bis|am|ab|at|um)\\s+){0,2}";
  const MON = "jan(?:uary|uar)?|feb(?:ruary|ruar)?|mar(?:ch)?|märz|maerz|apr(?:il)?|may|mai|june?|juni|july?|juli|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|okt(?:ober)?|nov(?:ember)?|dec(?:ember)?|dez(?:ember)?";
  const WD = "monday|tuesday|wednesday|thursday|friday|saturday|sunday|montag|dienstag|mittwoch|donnerstag|freitag|samstag|sonntag|mon|tues?|wed|thu(?:rs?)?|fri|sat|sun|mo|di|mi|do|fr|sa|so";
  const ep = (s: string): number => Date.parse(s) / 864e5;
  const fe = (n: number): string => new Date(n * 864e5).toISOString().slice(0, 10);
  const add = (n: number): string => fe(ep(today) + n);
  const wd = (s: string): number => new Date(ep(s) * 864e5).getUTCDay();
  const mk = (y: number, m: number, d: number): string | undefined => {
    const t = new Date(Date.UTC(y, m - 1, d));
    return t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? t.toISOString().slice(0, 10) : undefined;
  };
  const num = (mo: string): number =>
    ({ jan: 1, feb: 2, mar: 3, mär: 3, mae: 3, apr: 4, may: 5, mai: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, okt: 10, nov: 11, dec: 12, dez: 12 })[mo.slice(0, 3).toLowerCase()] as number;
  const dm = (d: string, m: number, y?: string): string | undefined => {
    if (y) return mk(Number(y), m, Number(d));
    const ty = Number(today.slice(0, 4));
    return [ty, ty + 1].map((yy) => mk(yy, m, Number(d))).find((s) => s && s >= today);
  };
  const days: Record<string, number> = { today: 0, heute: 0, tomorrow: 1, morgen: 1, "day after tomorrow": 2, übermorgen: 2, uebermorgen: 2 };
  const dayRules: [string, (m: RegExpMatchArray) => string | undefined][] = [
    ["(today|tomorrow|day\\s+after\\s+tomorrow|heute|morgen|übermorgen|uebermorgen)", (m) => add(days[m[2]!.toLowerCase().replace(/\s+/g, " ")])],
    [
      "(?:(next|nächsten|nächster|nächste|kommenden)\\s+)?(" + WD + ")(\\.?)",
      (m) => {
        const w = m[3].toLowerCase();
        if (/^(..|sun|sat|wed)$/.test(w) && !m[4] && !m[1].trim()) return undefined; // "so viel", "Do it", "sun cream", "sat nav": a common word, not a day
        const diff = (({ mo: 1, tu: 2, di: 2, we: 3, mi: 3, th: 4, do: 4, fr: 5, sa: 6, su: 0, so: 0 } as Record<string, number>)[w.slice(0, 2)]! - wd(today) + 7) % 7;
        return add(m[2] ? diff || 7 : diff);
      },
    ],
    ["in\\s+(\\d{1,3})\\s+(days?|weeks?|tage?n?|wochen?)", (m) => add(Number(m[2]) * (/^w/i.test(m[3]) ? 7 : 1))],
    ["(?:next\\s+week|nächste\\s+woche)", () => add(((1 - wd(today) + 7) % 7) || 7)],
    ["(\\d{4})-(\\d{2})-(\\d{2})", (m) => mk(Number(m[2]), Number(m[3]), Number(m[4]))],
    ["(\\d{1,2})\\.\\s?(\\d{1,2})\\.(\\d{4})?", (m) => dm(m[2], Number(m[3]), m[4])],
    ["(\\d{1,2})(?:st|nd|rd|th)?\\.?\\s*(" + MON + ")\\.?(?:\\s+(\\d{4}))?", (m) => dm(m[2], num(m[3]), m[4])],
    ["(" + MON + ")\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(\\d{4}))?(?!\\d)", (m) => dm(m[3], num(m[2]), m[4])],
  ];
  const timeRule = "(?:(\\d{1,2}):(\\d{2})(?:\\s*uhr)?|(\\d{1,2})(?::(\\d{2}))?\\s*uhr|(\\d{1,2})(?::(\\d{2}))?(am|pm))";
  const re = (core: string): RegExp => new RegExp("(?<![\\p{L}\\p{N}'’])(" + L + ")" + core + "(?![\\p{L}\\p{N}'’])", "giu");
  const first = <T extends { i: number; n: number }>(hits: T[]): T | undefined => hits.sort((a, b) => a.i - b.i || b.n - a.n)[0];
  const day = first(dayRules.flatMap(([core, f]) => [...text.matchAll(re(core))].map((m) => ({ i: m.index, n: m[0].length, v: f(m) })).filter((h) => h.v)));
  const tm = first(
    [...text.matchAll(re(timeRule))]
      .map((m) => {
        const [h, mi, ap] = m[2] ? [m[2], m[3]] : m[4] ? [m[4], m[5]] : [m[6], m[7], m[8]];
        let hh = Number(h);
        if (ap && (hh < 1 || hh > 12)) return { i: 0, n: 0, v: undefined };
        if (ap) hh = (hh % 12) + (ap.toLowerCase() === "pm" ? 12 : 0);
        return { i: m.index, n: m[0].length, v: hh <= 23 && Number(mi ?? 0) <= 59 ? String(hh).padStart(2, "0") + ":" + (mi ?? "00") : undefined };
      })
      .filter((h) => h.v),
  );
  if (!day && !tm) return { title: text.trim() };
  let t = text;
  for (const h of [day, tm].flatMap((x) => (x ? [x] : [])).sort((a, b) => b.i - a.i)) t = t.slice(0, h.i) + " " + t.slice(h.i + h.n);
  t = t.replace(/\(\s*\)/g, "").replace(/\s+/g, " ").replace(/\s+([,;:.!?])/g, "$1").replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, "");
  if (!t) return { title: text.trim() };
  return { title: t, due: (day ? day.v : today) + (tm ? "T" + tm.v : "") };
}
