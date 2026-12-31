import { rowsOf, type ToolModule } from "../types.ts";

// cards (cardtools.ts): the conversation's learning cards, a deck in its own assistant.db (src/cards/store.ts) that the practice page reads and writes too. All of it is the conversation's OWN data, so nothing is
// asked: a change is an audit record and an archived card comes back with one edit, nothing is deleted. Offered to every conversation with the `learn` capability (the owner, every friend, every group).
export const cardsModule: ToolModule = {
  name: "cards",
  connection: { kind: "in-process", name: "cards", when: (ctx) => !!ctx.key && ctx.offers("mcp__cards__cards") },
  rows: rowsOf("mcp__cards__", "cards", "learn")("cards", "cards"),
  free: true,
  skills: [{ name: "cards", shared: ["learn"] }],
};
