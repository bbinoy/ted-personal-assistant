import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { AuthError, causeOf, failure, FIXES, InstanceKeyError, noticeFor, RateLimitError, type Cause } from "../src/tenants/errors.ts";
import { RunTimeout } from "../src/run/ceiling.ts";
import { KEY_FACTS } from "../src/tenants/keynotice.ts";

process.env.HARNESS_DATA_DIR = mkdtempSync(join(tmpdir(), "fixes-test-"));

const CAUSES = Object.keys(FIXES) as Cause[];
const SAMPLES: Record<Cause, unknown> = {
  login: new AuthError("x"),
  limit: new RateLimitError("x"),
  billing: new InstanceKeyError("billing"),
  refused: new InstanceKeyError("refused"),
  timeout: new RunTimeout(60_000),
  connector: new Error("MCP server notion failed to connect"),
  reconnect: new Error("her Google permission expired or was withdrawn"),
  other: new Error("agent turn ended with error_during_execution"),
};
// A next step names a command in backticks, a setting in .env, or a place in the Claude app, or says plainly that it needs none.
const STEP = /`[^`]+`|\b[A-Z][A-Z_]{5,}\b|Settings > Connectors|lifts by itself|message me/;
const SECRETS = /sk-ant|Bearer|token=|password|https?:\/\/|\/i\/[A-Za-z0-9_-]{8,}/i;

test("every cause maps to one fix, and each cause is recognised from its error", () => {
  assert.deepEqual(CAUSES.slice().sort(), ["billing", "connector", "limit", "login", "other", "reconnect", "refused", "timeout"]);
  for (const c of CAUSES) {
    assert.equal(causeOf(SAMPLES[c]), c, c);
    assert.match(FIXES[c].fix, STEP, `${c} names its step`);
    assert.match(FIXES[c].fix, /[.)]$/, `${c} is one finished sentence`);
    assert.doesNotMatch(FIXES[c].what + FIXES[c].fix, SECRETS, `${c} holds no secret or link`);
  }
  assert.match(FIXES.timeout.fix, /RUN_MAX_MINUTES_CHAT/, "the one ceiling of every run");
  assert.match(FIXES.login.fix, /claude auth login/);
  assert.match(FIXES.connector.fix, /Settings > Connectors/);
  assert.match(FIXES.reconnect.fix, /reconnect Google/);
  assert.equal(causeOf(new Error("she has not connected Notion yet")), "reconnect");
});

test("the owner's chat failure notices end with the step for their cause; friends and groups are sent to no terminal", () => {
  for (const c of CAUSES) {
    if (c === "timeout") continue; // (a chat turn's own ceiling: the one short failure line, replay.test.ts)
    if (c === "reconnect") continue; // (a friend's broken connection is a fact for her next look, systemstatus.test.ts)
    const text = noticeFor("owner")(SAMPLES[c])!;
    if (c === "other") assert.ok(text.endsWith(FIXES.other.fix), text);
    else assert.ok(text.endsWith(FIXES[c].fix), `${c}: ${text}`);
    assert.doesNotMatch(text, SECRETS);
    for (const a of ["friend", "group"] as const) assert.doesNotMatch(noticeFor(a)(SAMPLES[c]) ?? "", /npm run|claude auth|\.env|Settings > Connectors/, `${c} for ${a}`);
  }
});

test("the shared-key facts each end with the exact setting", () => {
  const told = [KEY_FACTS.refused, KEY_FACTS.missing];
  assert.match(told[0]!, /check TENANT_ANTHROPIC_API_KEY in \.env, then restart\.$/);
  assert.match(told[1]!, /and restart\.$/);
  for (const t of told) assert.doesNotMatch(t, SECRETS);
});

test("authentication_failed on the login payer is the login cause", () => {
  assert.equal(causeOf(failure("authentication_failed", "error_during_execution")), "login");
});
