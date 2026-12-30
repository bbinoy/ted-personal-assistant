// How well a learning card is remembered, and when to show it again: FSRS-6 (Free Spaced Repetition Scheduler), reduced to two answers (right, wrong) and whole days, with its standard weights.
// It matches the long-term scheduler of github.com/open-spaced-repetition/ts-fsrs (test/fsrs.test.ts holds results of the original), whose licence follows.
//
// MIT License
//
// Copyright (c) 2026 Open Spaced Repetition
//
// Permission is hereby granted, free of charge, to any person obtaining a copy
// of this software and associated documentation files (the "Software"), to deal
// in the Software without restriction, including without limitation the rights
// to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
// copies of the Software, and to permit persons to whom the Software is
// furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all
// copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
// IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
// FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
// AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
// LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
// OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
// SOFTWARE.

export interface Memory {
  s: number; // stability: the days until the chance to remember the card has dropped to 90%
  d: number; // difficulty, 1 (easy) to 10 (hard)
}

/** One self-contained function (nothing from outside it): the practice page gets its source text (cardspage.ts), so the page schedules exactly like the server while Ted is away. */
export function fsrs() {
  const W = [0.212, 1.2931, 2.3065, 8.2956, 6.4133, 0.8334, 3.0194, 0.001, 1.8722, 0.1666, 0.796, 1.4835, 0.0614, 0.2629, 1.6483, 0.6014, 1.8729, 0.5425, 0.0912, 0.0658, 0.1542] as const;
  const FACTOR = 0.9 ** (-1 / W[20]) - 1;
  const clamp = (x: number, min: number, max: number): number => Math.min(max, Math.max(min, x));
  const firstDifficulty = (grade: number): number => W[4] - Math.exp((grade - 1) * W[5]) + 1;
  return {
    /** The memory of a card after an answer. `was`: before it (nothing for a new card); `days`: since the last answer. */
    answered(was: Memory | null | undefined, right: boolean, days: number): Memory {
      const grade = right ? 3 : 1; // (FSRS has four: again, hard, good, easy)
      if (!was) return { s: W[grade - 1]!, d: clamp(firstDifficulty(grade), 1, 10) };
      const { s, d } = was;
      const chance = (1 + (FACTOR * Math.max(0, days)) / s) ** -W[20]; // that it was still remembered
      const next = right
        ? s * (1 + Math.exp(W[8]) * (11 - d) * s ** -W[9] * (Math.exp((1 - chance) * W[10]) - 1))
        : Math.min(s, W[11] * d ** -W[12] * ((s + 1) ** W[13] - 1) * Math.exp((1 - chance) * W[14]));
      const moved = d - (W[6] * (grade - 3) * (10 - d)) / 9;
      return { s: clamp(next, 0.001, 36500), d: clamp(W[7] * firstDifficulty(4) + (1 - W[7]) * moved, 1, 10) };
    },
    /** The days to wait before showing it again: when the chance has dropped to 90%, half a year at most. */
    waitDays: (m: Memory): number => clamp(Math.round(m.s), 1, 180),
    /** How well it is known, in five steps (the dots on the page); 0 is a new card. */
    level: (m: Memory | null | undefined): number => (m ? 1 + [7, 21, 60, 180].filter((days) => m.s >= days).length : 0),
    LEVELS: ["new", "shaky", "learning", "good", "strong", "mastered"],
  };
}
