import { addDays } from "../tasks/when.ts";

// The Leitner boxes of the learning cards (pure): five boxes, and the days a card waits in each before it is due again. A right answer moves the card up one box (the top box stays),
// a wrong one back to box 1. A card a learner has never answered has no box (0, "new").

const BOXES = 5;
export const INTERVAL_DAYS: readonly number[] = [1, 3, 7, 14, 30]; // by box 1..5
export const WELL_KNOWN_BOX = 4; // "well known" in the stats: box 4 or 5

export const nextBox = (box: number, correct: boolean): number => (correct ? Math.min(BOXES, box + 1) : 1);

/** The local day a card in `box` is due again when it was answered on local day `today`. */
export const dueAfter = (today: string, box: number): string => addDays(today, INTERVAL_DAYS[box - 1]!);
