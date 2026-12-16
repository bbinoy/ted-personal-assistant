// A wall-clock ceiling for one model run. Nothing else bounds a turn in time (turns and budget count work, not hours), so a
// hung process or a stuck tool would block its conversation's queue until a restart. The run is abandoned at the ceiling: the
// caller's promise rejects at once (the conversation's queue moves on) and the abort signal tells the query to stop.
// Time spent waiting for the owner can be paused (pause), so a background approval wait is not counted against the run.
// A second, shorter clock catches a run that is stuck rather than busy: it is cut when nothing has happened for `idleMs` (no message in its stream, touch), whatever the ceiling.
// Runs of one scope keep each other alive: a browse run working inside a chat turn's tool call counts as the turn's progress.

export class RunTimeout extends Error {
  readonly minutes: number;
  readonly idle: boolean; // cut for making no progress, not for the total time
  constructor(maxMs: number, idle = false) {
    const minutes = Math.round((maxMs / 60_000) * 10_000) / 10_000;
    super(`run timed out after ${minutes} minutes${idle ? " without progress" : ""}`);
    this.minutes = minutes;
    this.idle = idle;
  }
}

// The Mac slept while an attended run was in flight: its connections died (core/sleep.ts), so it is called off like a timeout (tenants/errors.ts causeOf treats both alike).
export class RunSlept extends Error {
  constructor() {
    super("run stopped: the Mac slept");
  }
}

// The owner stopped the run ("/stop", conversation/ownercommands.ts): not a failure, so nobody is told "something broke".
export class RunStopped extends Error {
  constructor() {
    super("run stopped by the owner");
  }
}

// The runs in flight by scope (a conversation's session file): what "/stop" aborts. Only runs that name a scope are listed.
const live = new Map<string, Set<(e: Error) => void>>();
// Abort every run of this scope: the query's abort signal fires and the caller's promise rejects at once with RunStopped. Returns how many were running.
export function stopRuns(scope: string): number {
  const stops = [...(live.get(scope) ?? [])];
  for (const stop of stops) stop(new RunStopped());
  return stops.length;
}

// Be told when "/stop" names this scope (a run that is not under its ceiling yet, e.g. still waiting for a place in the run gate). Returns how to stop listening.
export function onStop(scope: string, stop: (e: Error) => void): () => void {
  (live.get(scope) ?? live.set(scope, new Set()).get(scope)!).add(stop);
  return () => void live.get(scope)?.delete(stop);
}

export interface Ceiling {
  readonly controller: AbortController;
  readonly signal: AbortSignal;
  pause(): () => void; // stops the clock until the returned function is called (nestable)
  touch(): void; // the run made progress: the idle clock of every run of its scope starts over
}

const touches = new Map<string, Set<() => void>>(); // the idle clocks of the runs in flight, by scope
const held = new Map<string, number>(); // scopes with a run paused (an approval wait, also in a nested browse run): no idle clock of the scope runs meanwhile

export async function withCeiling<T>(maxMs: number, run: (c: Ceiling) => Promise<T>, scope?: string, asleep?: AbortSignal, idleMs?: number): Promise<T> {
  const controller = new AbortController();
  const total = maxMs;
  let left = maxMs;
  let paused = 0;
  let finished = false;
  let startedAt = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let idleTimer: ReturnType<typeof setTimeout> | undefined;
  let fire!: (e: Error) => void;
  const timedOut = new Promise<never>((_, reject) => (fire = reject));
  timedOut.catch(() => {}); // rejected only if the timer fires; never an unhandled rejection when the run ends first
  const arm = () => {
    startedAt = Date.now();
    timer = setTimeout(() => {
      controller.abort();
      fire(new RunTimeout(total));
    }, Math.max(1, left));
    timer.unref();
    rest();
  };
  // The idle clock: restarted on every sign of progress, stopped while paused.
  const rest = () => {
    clearTimeout(idleTimer);
    if (!idleMs || paused || (scope && held.get(scope)) || finished || controller.signal.aborted) return;
    idleTimer = setTimeout(() => {
      controller.abort();
      fire(new RunTimeout(idleMs, true));
    }, Math.max(1, idleMs));
    idleTimer.unref();
  };
  let holding = 0; // this run's share of the scope's hold (released when it ends, even mid-wait)
  const hold = (n: number) => {
    if (!scope) return;
    holding += n;
    const h = (held.get(scope) ?? 0) + n;
    if (h > 0) held.set(scope, h);
    else held.delete(scope);
  };
  const pause = () => {
    if (paused++ === 0) (clearTimeout(timer), (left -= Date.now() - startedAt));
    hold(1);
    touch(); // (with the hold set, this stops the scope's idle clocks)
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      if (!finished) hold(-1); // (a run that ended released its holds)
      if (--paused === 0 && !finished && !controller.signal.aborted) arm();
      touch(); // the scope's other runs start their idle clocks afresh
    };
  };
  arm();
  if (scope) (touches.get(scope) ?? touches.set(scope, new Set()).get(scope)!).add(rest);
  const touch = () => (scope ? touches.get(scope)?.forEach((r) => r()) : rest());
  const stop = (e: Error) => {
    controller.abort();
    fire(e);
  };
  if (scope) (live.get(scope) ?? live.set(scope, new Set()).get(scope)!).add(stop);
  const slept = () => stop(new RunSlept());
  if (asleep?.aborted) slept();
  else asleep?.addEventListener("abort", slept, { once: true });
  const running = run({ controller, signal: controller.signal, pause, touch });
  running.catch(() => {}); // after a timeout the abandoned run may still fail; that is not news
  try {
    return await Promise.race([running, timedOut]);
  } finally {
    finished = true;
    clearTimeout(timer);
    clearTimeout(idleTimer);
    if (scope) live.get(scope)?.delete(stop);
    if (scope) touches.get(scope)?.delete(rest);
    hold(-holding);
    asleep?.removeEventListener("abort", slept);
  }
}

// `fn` with the clock paused while it runs (an approval waiting for the owner).
export const pausing = <A extends unknown[], R>(c: Ceiling, fn: (...a: A) => Promise<R>) => async (...a: A): Promise<R> => {
  const resume = c.pause();
  try {
    return await fn(...a);
  } finally {
    resume();
  }
};
