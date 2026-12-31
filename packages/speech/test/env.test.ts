import { test } from "node:test";
import assert from "node:assert/strict";
import { toolEnv } from "../src/internal/exec.ts";

test("toolEnv: no credentials from this process reach ffmpeg, whisper or Qwen, and the Homebrew directories are on PATH", () => {
  process.env.FAKE_SPEECH_API_KEY = "must-not-leak";
  try {
    const env = toolEnv();
    assert.equal(env.FAKE_SPEECH_API_KEY, undefined);
    assert.match(env.PATH ?? "", /\/opt\/homebrew\/bin/);
  } finally {
    delete process.env.FAKE_SPEECH_API_KEY;
  }
});
