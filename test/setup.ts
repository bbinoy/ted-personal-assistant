// Preloaded into every test process (`node --import ./test/setup.ts`, see "test" in package.json): each test file gets its own data
// directory. Files run in parallel processes; with one shared directory they all append to the same audit log and write the same state
// files, so a test that reads the log back could see another file's rows. A file that needs a particular directory still sets
// HARNESS_DATA_DIR itself before it imports the settings. Running a single file by hand no longer writes into the repository either.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import cp from "node:child_process";
import { enableCompileCache, syncBuiltinESMExports } from "node:module";

// Every test file is its own process and imports much of src/ again; most of that time is stripping the types and compiling. Node keeps both
// on disk (in the temp folder, keyed by the file's contents), so an unchanged file is not done again by the next process or run. Exported, so
// a child the tests start (a script, a fake server) uses it too.
process.env.NODE_COMPILE_CACHE ??= enableCompileCache().directory;

// One time zone for every test process, whatever the machine's (a laptop in London, a CI runner in UTC): run options carry the
// conversation's zone and the snapshots must not depend on where they run. A file that tests another zone still sets TZ itself.
process.env.TZ = "Europe/London";

const dir = mkdtempSync(join(tmpdir(), "harness-test-"));
process.env.HARNESS_DATA_DIR = dir;
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

// No test starts the real Claude Code. A warm spare (the approval judge's, the gate's, a chat's) would start one in the background whenever a
// question is asked, and a judge call that a test forgot to fake would run a real query on the developer's login: slow (each one keeps its file's
// process alive for seconds) and not hermetic. Warm spares are off by default (a test of them turns them on itself), and a spawn of the binary
// throws and fails the file, so a test that needs the model fakes it (an injected judge, `io.query`, `start`).
process.env.WARM = "off";
const reached: string[] = [];
const spawn = cp.spawn;
const guarded = function (this: unknown, ...a: Parameters<typeof cp.spawn>) {
  if (/^claude(\.exe)?$/.test(basename(String(a[0])))) {
    const where = new Error().stack?.split("\n").find((l) => /\/(src|test)\//.test(l) && !l.includes("setup.ts"))?.trim() ?? "?";
    reached.push(where);
    throw new Error(`a test started the real Claude Code (${where}): fake the model instead`);
  }
  return spawn.apply(this, a as never);
};
cp.spawn = guarded as typeof cp.spawn;
syncBuiltinESMExports();
process.on("exit", () => {
  if (!reached.length) return;
  console.error(`\n${reached.length} attempt(s) to start the real Claude Code:\n  ${[...new Set(reached)].join("\n  ")}`);
  process.exitCode = 1;
});

// The owner's own way of logging in (src/tenants/payer.ts OWN_LOGIN) must not leak from the developer's shell into the tests: the run-options
// snapshot is built from the process environment, and it differs when e.g. ANTHROPIC_BASE_URL is set. Removed before anything is imported.
for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_BEDROCK_BASE_URL", "ANTHROPIC_VERTEX_BASE_URL", "CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY", "CLAUDE_CODE_API_KEY_HELPER", "ANTHROPIC_API_KEY"]) delete process.env[k];
