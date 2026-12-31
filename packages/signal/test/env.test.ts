import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureSignalDaemon } from "../src/daemon.ts";

test("daemon: signal-cli is started without the app's credentials", { skip: process.platform === "win32" && "needs a shell script" }, async () => {
  const bin = mkdtempSync(join(tmpdir(), "fake-signal-cli-"));
  const seen = join(bin, "env.txt");
  writeFileSync(join(bin, "signal-cli"), `#!/bin/sh\nenv > "${seen}"\nexit 3\n`);
  chmodSync(join(bin, "signal-cli"), 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  process.env.FAKE_APP_TOKEN = "must-not-leak";
  try {
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    await assert.rejects(ensureSignalDaemon({ account: "+10000000000", host: "127.0.0.1", port }), /exited before it opened its port/);
    const dumped = readFileSync(seen, "utf8");
    assert.ok(!dumped.includes("must-not-leak"), "the credential reached signal-cli");
    assert.match(dumped, /^PATH=/m, "the rest of the environment is kept");
  } finally {
    process.env.PATH = oldPath;
    delete process.env.FAKE_APP_TOKEN;
    rmSync(bin, { recursive: true, force: true });
  }
});
