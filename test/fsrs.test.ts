import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fsrs, type Memory } from "../src/core/fsrs.ts";
import { CONV_SCHEMA } from "../src/core/convdb.ts";
import { openDb } from "../src/core/db.ts";

// How well a card is known (src/core/fsrs.ts), and step 37, which works it out for the cards that were in Leitner boxes.
const { answered, waitDays, level, LEVELS } = fsrs();
const near = (a: number, b: number) => assert.ok(Math.abs(a - b) < 0.0002 * Math.max(1, b), `${a} is not ${b}`);

// Results of ts-fsrs 5.4.2 (request_retention 0.9, enable_short_term false, enable_fuzz false; right = Good, wrong = Again). R2 = right, 2 days after the answer before; then [stability, difficulty].
const ORIGINAL: [string, [number, number][]][] = [
  ["R0 R2 R11 R46 R163", [[2.3065, 2.1181], [10.9643, 2.1112], [46.2802, 2.1043], [162.8622, 2.0975], [497.4472, 2.0906]]],
  ["W0 R1 R2 W6 R1 R3", [[0.212, 6.4133], [1.8868, 6.4021], [6.2692, 6.3909], [1.0634, 8.799], [2.2575, 8.7854], [5.1199, 8.7718]]],
  ["R0 R0 W0 R1 R5 R40", [[2.3065, 2.1181], [2.3065, 2.1112], [0.5235, 7.3922], [2.2604, 7.3801], [8.6919, 7.3679], [37.6522, 7.3558]]],
  ["R0 W9 W1 R1 R30 W200", [[2.3065, 2.1181], [0.7466, 7.3945], [0.253, 9.1288], [0.9818, 9.1149], [5.6535, 9.101], [1.6821, 9.6897]]],
];
test("fsrs: the same numbers as the original library", () => {
  for (const [answers, want] of ORIGINAL) {
    let m: Memory | undefined;
    answers.split(" ").forEach((a, i) => {
      m = answered(m, a[0] === "R", Number(a.slice(1)));
      near(m.s, want[i]![0]);
      near(m.d, want[i]![1]);
    });
  }
});

test("fsrs: waits are 1 to 180 days, the levels go with the days, and an early right answer adds little", () => {
  const at = (s: number) => ({ s, d: 5 });
  assert.deepEqual([0.2, 2.3, 46.3, 497].map((s) => waitDays(at(s))), [1, 2, 46, 180]);
  assert.deepEqual([undefined, null, at(6.9), at(7), at(21), at(60), at(180)].map(level), [0, 0, 1, 2, 3, 4, 5]);
  assert.equal(LEVELS.length, 6);
  assert.equal(answered(at(20), true, 0).s, 20, "the same day again: nothing learned about the 20 days");
  assert.ok(answered(at(20), true, 2).s < answered(at(20), true, 20).s);
});

test("fsrs: its source text alone is a working script (the practice page runs it)", () => {
  const page = new Function(`return (${fsrs.toString()})()`)() as ReturnType<typeof fsrs>;
  assert.deepEqual(page.answered({ s: 11, d: 3 }, true, 12), answered({ s: 11, d: 3 }, true, 12));
});

test("step 37: the boxes become what the review log says, at least the box's days, and the due days follow at once; the log and the other learner stay", () => {
  const path = join(mkdtempSync(join(tmpdir(), "fsrs-test-")), "assistant.db");
  const DAY = 86_400_000;
  const T = Date.parse("2026-05-12T10:00:00Z");
  const old = openDb(path, { migrations: CONV_SCHEMA.filter((s) => s.version <= 36) });
  const put = (id: number, learner: string, box: number, due: string, answers: [number, number][]) => {
    old.run("INSERT OR IGNORE INTO cards (id, front, back, created) VALUES (?, 'q', 'a', 1)", id);
    old.run("INSERT INTO card_progress (card, learner, box, due, last) VALUES (?, ?, ?, ?, ?)", id, learner, box, due, T);
    for (const [day, right] of answers) old.run("INSERT INTO card_reviews (card, learner, at, correct, source) VALUES (?, ?, ?, ?, 'web')", id, learner, T + day * DAY, right);
  };
  put(1, "", 3, "2026-05-19", [[-4, 1], [-3, 1], [0, 1]]); // climbed
  put(1, "Sam", 1, "2026-05-13", [[-1, 1], [0, 0]]); // the same card, wrong today
  put(2, "", 4, "2026-05-20", []); // placed in its box by hand, last practised on the 6th
  put(3, "", 5, "2026-06-11", [[0, 1]]); // placed by hand, then one right answer
  old.close();
  const db = openDb(path, { migrations: CONV_SCHEMA });
  const rows = db.all<{ card: number; learner: string; stability: number; difficulty: number; due: string; last: number }>("SELECT * FROM card_progress ORDER BY card, learner");
  assert.deepEqual(rows.map((r) => [r.card, r.learner, r.due]), [[1, "", "2026-06-01"], [1, "Sam", "2026-05-13"], [2, "", "2026-05-20"], [3, "", "2026-06-11"]]);
  const climbed = answered(answered(answered(null, true, 0), true, 1), true, 3);
  near(rows[0]!.stability, climbed.s);
  near(rows[0]!.difficulty, climbed.d);
  assert.deepEqual(rows.map((r) => Math.round(r.stability)).slice(1), [1, 14, 30]);
  assert.ok(rows[1]!.difficulty > 7, "a wrong answer makes it a harder card");
  assert.deepEqual(rows.map((r) => r.last), [T, T, Date.parse("2026-05-06T12:00:00Z"), T]);
  assert.equal(db.num("SELECT COUNT(*) FROM card_reviews"), 6);
  db.close();
});
