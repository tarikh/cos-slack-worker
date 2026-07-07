import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

function env(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined) throw new Error(`Missing required env var: ${name}`);
  return v;
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const config = {
  slackBotToken: env("SLACK_BOT_TOKEN"),
  slackAppToken: env("SLACK_APP_TOKEN"),
  operatorUserId: env("OPERATOR_SLACK_USER_ID"),
  channelId: env("CHANNEL_ID"),

  brainDir: env("BRAIN_DIR"),
  dataDir: env("DATA_DIR", join(repoRoot, "data")),

  // echo: plumbing test, no model calls. agent: the real thing.
  mode: env("WORKER_MODE", "echo") as "echo" | "agent",
  // 0 = read-only agent. 1 = captures enabled (worker commits to the brain).
  agentWrites: env("AGENT_WRITES", "0") === "1",

  modelCheap: env("MODEL_CHEAP", "haiku"),
  modelDefault: env("MODEL_DEFAULT", "sonnet"),
  modelBig: env("MODEL_BIG", "opus"),

  // Day boundary for the usage ledger and the timestamp shown to the agent.
  timezone: env("TIMEZONE", "America/New_York"),

  dailyTurnCap: Number(env("DAILY_TURN_CAP", "100")),
  dailyUsdCap: Number(env("DAILY_USD_CAP", "1")),
  threadResumeHours: Number(env("THREAD_RESUME_HOURS", "24")),
  turnTimeoutMs: Number(env("TURN_TIMEOUT_MS", String(4 * 60 * 1000))),
};
