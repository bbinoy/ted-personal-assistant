// Small helpers several test files used to define for themselves.

import type { TestContext } from "node:test";
import { rmSync } from "node:fs";
import { convIdOfKey, convPaths } from "../src/core/convpaths.ts";
import { endTurn } from "../src/modules/send/shots.ts";
import type { RunKind } from "../src/core/runkind.ts";
import { availableFor, isFree, type MailProvider } from "../src/policy/toolmanifest.ts";
import type { JudgeSetup } from "../src/approvals/permissions.ts";
import { scopeOf } from "../src/approvals/turnscope.ts";

// What the manifest says about a tool for a source (what the one path in permissions.ts starts from): undefined = the tool does not exist there
// (denied outright), "free" = runs without the judge (a read, the assistant's own plumbing), "judged" = goes floor -> judge -> approval question.
export const access = (tool: string, run: RunKind, mail?: MailProvider): "free" | "judged" | undefined => (!availableFor(tool, run, mail) ? undefined : isFree(tool, mail) ? "free" : "judged");

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// One short turn of the event loop for queued work (timers, a settled promise chain) to run.
export const tick = () => sleep(5);

// A promise and the function that settles it, for holding a fake step open until the test says go.
export const defer = <T>() => {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
};

// The judge setup of a run started from the owner's own chat (what agentrun.ts gives it): their recent messages are the provenance (turnscope.ts).
export const CHAT: JudgeSetup = { provenance: scopeOf("owner").read, conversation: "owner" };

// The provenance of a job with fixed text (RunOptions.provenance).
export const standing = (task: string): JudgeSetup["provenance"] => () => ({ kind: "standing", task });

// A conversation starts clean: no held files (its folder under the data root) and no count of new files.
export const dropFiles = (key: string): void => {
  rmSync(convPaths(convIdOfKey(key)).files, { recursive: true, force: true });
  endTurn(key);
};

/** Awaits `p` while the test's mocked clock (setTimeout and Date) is moved `ms` on in small steps, so nothing really waits. Fails if `p` is still open then. */
export async function within<T>(t: TestContext, ms: number, p: Promise<T>): Promise<T> {
  let open = true;
  const end = () => void (open = false);
  p.then(end, end);
  const turn = () => new Promise<void>((r) => setImmediate(r));
  await turn();
  for (let at = 0; open && at < ms; at += 10) (t.mock.timers.tick(10), await turn());
  if (open) throw new Error(`still open after ${ms} ms`);
  return p;
}
