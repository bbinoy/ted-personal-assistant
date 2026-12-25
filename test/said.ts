import { convIdOfKey, convPaths } from "../src/core/convpaths.ts";
import { recordMessage } from "../src/core/messages.ts";
import { scopeOf } from "../src/approvals/turnscope.ts";

// A person's message starts a turn as intake does it: it is in the conversation's log (the approval judge reads the log), then the turn is told what started it.
// Its own file: it loads the settings, so a test that sets its own data folder imports it after that (await import).
export const said = (key: string, text: string, ...rest: [string?, number?, number?]): void => {
  recordMessage("owner", Date.now(), text, new Date(), convPaths(convIdOfKey(key)).messages);
  scopeOf(key).say(text, ...rest);
};
