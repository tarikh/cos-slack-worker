// Writer tests against a throwaway repo + file:// bare remote.
// Env is faked before import because config.ts validates at load.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.SLACK_BOT_TOKEN ??= "xoxb-test";
process.env.SLACK_APP_TOKEN ??= "xapp-test";
process.env.OPERATOR_SLACK_USER_ID ??= "U000TEST";
process.env.CHANNEL_ID ??= "C000TEST";
process.env.DATA_DIR ??= fs.mkdtempSync(path.join(os.tmpdir(), "cos-data-"));
process.env.BRAIN_DIR ??= process.env.DATA_DIR;

const { createWriter } = await import("../dist/writer.js");

const sh = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" });

// Fixture: bare remote (file://) + one working clone with an initial commit on main.
function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "cos-git-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remote = path.join(root, "remote.git");
  fs.mkdirSync(remote);
  sh(remote, "init", "--bare", "-b", "main");
  const remoteUrl = `file://${remote}`;
  const work = path.join(root, "work");
  sh(root, "clone", remoteUrl, "work");
  sh(work, "checkout", "-B", "main");
  sh(work, "config", "user.email", "test@example.com");
  sh(work, "config", "user.name", "cos test");
  sh(work, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(work, "seed.txt"), "seed\n");
  sh(work, "add", "-A");
  sh(work, "commit", "-m", "seed");
  sh(work, "push", "origin", "HEAD:main");
  return { root, remote, remoteUrl, work };
}

const remoteLog = (remote) => sh(remote, "log", "--format=%s", "main");
const remoteFiles = (remote) => sh(remote, "ls-tree", "--name-only", "-r", "main");

test("happy path: commit + push lands on remote main", async (t) => {
  const { remote, work } = fixture(t);
  const writer = createWriter(work, { backoffMs: 10 });
  fs.writeFileSync(path.join(work, "todos.md"), "- [x] ship the worker\n");
  const res = await writer.commitAndPush("capture: worker shipped");
  assert.match(res, /pushed to origin\/main/);
  assert.match(remoteLog(remote), /capture: worker shipped/);
  assert.match(remoteFiles(remote), /todos\.md/);
});

test("no staged changes -> no commit, no push, no error", async (t) => {
  const { work } = fixture(t);
  const writer = createWriter(work, { backoffMs: 10 });
  const res = await writer.commitAndPush("nothing to do");
  assert.match(res, /nothing to commit/);
});

test("concurrent commitAndPush calls serialize — no index.lock collision, all files land", async (t) => {
  const { remote, work } = fixture(t);
  const writer = createWriter(work, { backoffMs: 10 });
  const jobs = [];
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(work, `note-${i}.md`), `note ${i}\n`);
    jobs.push(writer.commitAndPush(`capture ${i}`));
  }
  const results = await Promise.all(jobs); // a lock collision would reject one
  assert.equal(results.length, 5);
  assert.ok(results.some((r) => /pushed/.test(r)));
  const files = remoteFiles(remote);
  for (let i = 0; i < 5; i++) assert.match(files, new RegExp(`note-${i}\\.md`));
});

test("stale-lock guard: old index.lock removed, fresh one respected", async (t) => {
  const { work } = fixture(t);
  const writer = createWriter(work, { backoffMs: 10, log: () => {} });
  const lock = path.join(work, ".git", "index.lock");

  // Fresh lock: left alone.
  fs.writeFileSync(lock, "");
  assert.equal(await writer.clearStaleLock(), false);
  assert.ok(fs.existsSync(lock));

  // Backdate 11 minutes: removed (assuming no live git process — pgrep guard).
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  assert.equal(await writer.clearStaleLock(), true);
  assert.equal(fs.existsSync(lock), false);
});

test("commitAndPush recovers from a stale lock left by a crashed git", async (t) => {
  const { remote, work } = fixture(t);
  const lock = path.join(work, ".git", "index.lock");
  fs.writeFileSync(lock, "");
  const old = new Date(Date.now() - 11 * 60 * 1000);
  fs.utimesSync(lock, old, old);
  fs.writeFileSync(path.join(work, "after-crash.md"), "recovered\n");
  const writer = createWriter(work, { backoffMs: 10, log: () => {} });
  const res = await writer.commitAndPush("recovered after stale lock");
  assert.match(res, /pushed/);
  assert.match(remoteFiles(remote), /after-crash\.md/);
});

test("non-fast-forward: remote advanced by another clone -> rebase + push succeeds", async (t) => {
  const { root, remote, remoteUrl, work } = fixture(t);
  // Second clone advances the remote (a scheduled job or laptop sync pushing to main).
  const other = path.join(root, "other");
  sh(root, "clone", remoteUrl, "other");
  sh(other, "checkout", "-B", "main");
  sh(other, "config", "user.email", "other@example.com");
  sh(other, "config", "user.name", "other");
  sh(other, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(other, "routine.md"), "routine wrote this\n");
  sh(other, "add", "-A");
  sh(other, "commit", "-m", "routine: advance main");
  sh(other, "push", "origin", "HEAD:main");

  // Our clone is now behind. commitAndPush must pull --rebase and land cleanly.
  fs.writeFileSync(path.join(work, "capture.md"), "slack capture\n");
  const writer = createWriter(work, { backoffMs: 10, log: () => {} });
  const res = await writer.commitAndPush("capture behind remote");
  assert.match(res, /pushed/);
  const logText = remoteLog(remote);
  assert.match(logText, /routine: advance main/);
  assert.match(logText, /capture behind remote/);
  const files = remoteFiles(remote);
  assert.match(files, /routine\.md/);
  assert.match(files, /capture\.md/);
});

test("push failure retries with backoff, then throws (never silent)", async (t) => {
  const { work } = fixture(t);
  sh(work, "remote", "set-url", "origin", `file://${path.join(work, "does-not-exist.git")}`);
  fs.writeFileSync(path.join(work, "doomed.md"), "doomed\n");
  const attempts = [];
  const writer = createWriter(work, {
    retries: 2,
    backoffMs: 5,
    log: (line) => attempts.push(line),
  });
  await assert.rejects(() => writer.commitAndPush("doomed"), /failed after 2 attempts/);
  assert.equal(attempts.filter((l) => l.includes("push attempt")).length, 2);
});
