import type { AddressInfo } from "node:net";
import type { TasksPageOptions } from "../src/modules/tasks/pageserver.ts";

// A running task page server (src/modules/tasks/pageserver.ts) and an unlocked device on one conversation's link, for the tests of the pages behind it.
// (Imported dynamically by its users, after they have set HARNESS_DATA_DIR.)
const { tasksPageServer } = await import("../src/modules/tasks/pageserver.ts");
const { pageLink, pinState, setPin, unlockPass } = await import("../src/core/pagelinks.ts");

export const PIN = "483920";

/** The path of a conversation's page and the cookie of a device that has entered its PIN. */
export async function unlocked(conv: string): Promise<{ base: string; cookie: string }> {
  const link = pageLink(conv, "tasks")!;
  if (pinState(conv, "tasks") === "unset") await setPin(conv, "tasks", link, PIN);
  return { base: `/tasks/${link}`, cookie: `ted_tasks=${unlockPass(conv, "tasks")}` };
}

export async function listening(o: TasksPageOptions = {}): Promise<{ port: number; close: () => void }> {
  const server = tasksPageServer(o);
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { port: (server.address() as AddressInfo).port, close: () => void server.close() };
}
