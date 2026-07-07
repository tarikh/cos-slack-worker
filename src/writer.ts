// The one serialized brain writer. Every git operation on the clone goes
// through one queue so concurrent turns, a laptop's auto-sync, and any
// scheduled jobs' commits never fight over origin/main.
//
// createWriter() is the testable factory (see test/writer.test.js, which runs
// it against a throwaway repo + file:// bare remote); the app uses the
// config-bound default via freshenBrain()/commitAndPush().
import { execFile } from "node:child_process";
import { statSync, rmSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";
import { config } from "./config.js";

const run = promisify(execFile);

const STALE_LOCK_MS = 10 * 60 * 1000;

// Conservative: if pgrep is unavailable or errors, report true ("maybe running")
// so we never delete a lock a live git process might hold.
function anyGitProcessRunning(): Promise<boolean> {
  return new Promise((resolve) => {
    execFile("pgrep", ["-x", "git"], (err) => {
      if (!err) return resolve(true);
      resolve((err as NodeJS.ErrnoException & { code?: number }).code !== 1);
    });
  });
}

export interface WriterOpts {
  retries?: number;
  backoffMs?: number;
  log?: (line: string) => void;
}

export function createWriter(repoDir: string, opts: WriterOpts = {}) {
  const { retries = 3, backoffMs = 2_000, log = (l: string) => console.error(l) } = opts;

  let tail: Promise<unknown> = Promise.resolve();
  function serialize<T>(fn: () => Promise<T>): Promise<T> {
    const p = tail.then(fn, fn);
    tail = p.catch(() => {});
    return p;
  }

  async function git(...args: string[]): Promise<string> {
    const { stdout } = await run("git", args, {
      cwd: repoDir,
      timeout: 60_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return stdout.trim();
  }

  // A crashed clone/sync/job leaves .git/index.lock behind and bricks every
  // later write. Remove it only if it's old AND no git process is running.
  async function clearStaleLock(maxAgeMs = STALE_LOCK_MS): Promise<boolean> {
    const lock = join(repoDir, ".git", "index.lock");
    let mtimeMs: number;
    try {
      mtimeMs = statSync(lock).mtimeMs;
    } catch {
      return false; // no lock file
    }
    if (Date.now() - mtimeMs < maxAgeMs) return false;
    if (await anyGitProcessRunning()) return false;
    rmSync(lock, { force: true });
    log(`removed stale ${lock}`);
    return true;
  }

  // Pull with rebase; on failure abort the rebase so the clone stays usable.
  async function pullRebase(): Promise<void> {
    try {
      await git("pull", "--rebase", "--autostash");
    } catch (err) {
      await git("rebase", "--abort").catch(() => {});
      throw err;
    }
  }

  let lastPull = 0;

  /** Pull-rebase the clone. Throttled to once per 30s unless forced. */
  function freshen(force = false): Promise<void> {
    return serialize(async () => {
      if (!force && Date.now() - lastPull < 30_000) return;
      await clearStaleLock();
      await pullRebase();
      lastPull = Date.now();
    });
  }

  /**
   * Stage everything, commit, push to origin/main. On a non-fast-forward,
   * pull-rebase and retry with backoff. Direct to main — never a branch,
   * never a PR.
   */
  function commitAndPush(message: string): Promise<string> {
    return serialize(async () => {
      await clearStaleLock();
      await git("add", "-A");
      const status = await git("status", "--porcelain");
      if (!status) return "nothing to commit — working tree clean";
      await git("commit", "-m", message);
      for (let attempt = 1; ; attempt++) {
        try {
          await git("push", "origin", "HEAD:main");
          lastPull = 0; // force a fresh pull next turn
          return "committed and pushed to origin/main";
        } catch (err) {
          log(`push attempt ${attempt}/${retries} failed: ${(err as Error).message}`);
          if (attempt >= retries)
            throw new Error(`push failed after ${attempt} attempts: ${(err as Error).message}`);
          await new Promise((r) => setTimeout(r, backoffMs * attempt));
          // Absorbs non-fast-forward (remote advanced). If the pull itself fails
          // (remote unreachable), let the next push attempt produce the loud error.
          await pullRebase().catch(() => {});
        }
      }
    });
  }

  return { freshen, commitAndPush, clearStaleLock };
}

// Config-bound default writer used by the app.
let def: ReturnType<typeof createWriter> | undefined;
function writer() {
  return (def ??= createWriter(config.brainDir));
}

export const freshenBrain = (force = false): Promise<void> => writer().freshen(force);
export const commitAndPush = (message: string): Promise<string> => writer().commitAndPush(message);
