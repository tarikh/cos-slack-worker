// Budget + threads behavior. Env is faked before import (config validates at
// load; both modules are config-bound singletons, so caps are set here).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "cos-budget-"));
process.env.SLACK_BOT_TOKEN = "xoxb-test";
process.env.SLACK_APP_TOKEN = "xapp-test";
process.env.OPERATOR_SLACK_USER_ID = "U000TEST";
process.env.CHANNEL_ID = "C000TEST";
process.env.BRAIN_DIR = dataDir;
process.env.DATA_DIR = dataDir;
process.env.DAILY_TURN_CAP = "2";
process.env.DAILY_USD_CAP = "1";
process.env.ANTHROPIC_API_KEY = "sk-ant-test"; // arms the $ hard stop
process.env.THREAD_RESUME_HOURS = "24";

const { checkBudget, recordTurn, costToday } = await import("../dist/budget.js");
const { getSession, setSession } = await import("../dist/threads.js");

test("budget: under caps -> ok; ledger accumulates; summary line reads", () => {
  assert.equal(checkBudget().ok, true);
  recordTurn({ inputTokens: 10_000, outputTokens: 1_000, costUsd: 0.05 });
  const line = costToday();
  assert.match(line, /1\/2 turns/);
  assert.match(line, /10\.0k in \/ 1\.0k out/);
  assert.match(line, /API key/); // ANTHROPIC_API_KEY set -> API mode reported
});

test("budget: turn cap trips at the limit with a hard-stop reason", () => {
  recordTurn({ inputTokens: 1, outputTokens: 1, costUsd: 0 });
  const res = checkBudget();
  assert.equal(res.ok, false);
  assert.match(res.reason, /turn cap hit \(2\/2\)/);
});

test("budget: $ cap message appears when cost exceeds cap in API mode", () => {
  recordTurn({ inputTokens: 0, outputTokens: 0, costUsd: 2 });
  const res = checkBudget();
  assert.equal(res.ok, false); // turn cap already tripped, but never ok either way
  const line = costToday();
  assert.match(line, /\$2\.05/);
});

test("threads: set/get round-trip and persistence file exists", () => {
  setSession("111.222", "sess-aaa");
  assert.equal(getSession("111.222"), "sess-aaa");
  assert.ok(fs.existsSync(path.join(dataDir, "threads.json")));
});

test("threads: unknown thread has no session", () => {
  assert.equal(getSession("999.000"), undefined);
});

test("threads: entries beyond the resume window are not resumed", () => {
  setSession("333.444", "sess-bbb");
  assert.equal(getSession("333.444"), "sess-bbb");
  const realNow = Date.now;
  Date.now = () => realNow() + 25 * 3_600_000; // jump 25h > 24h window
  try {
    assert.equal(getSession("333.444"), undefined);
  } finally {
    Date.now = realNow;
  }
});
