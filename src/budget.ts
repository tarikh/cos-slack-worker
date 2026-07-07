// Daily usage ledger + guardrails. On subscription (OAuth token) auth the cap
// is runaway protection (turns), not billing; in API-key mode a $ hard stop
// applies too. Day boundary = midnight in the configured timezone.
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

type Day = { turns: number; inputTokens: number; outputTokens: number; costUsd: number };

const apiKeyMode = Boolean(process.env.ANTHROPIC_API_KEY);

function todayKey(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: config.timezone });
}

function fileFor(key: string): string {
  return join(config.dataDir, `usage-${key}.json`);
}

function load(): Day {
  try {
    const f = fileFor(todayKey());
    if (existsSync(f)) return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    /* corrupted ledger → start fresh, never block a turn on it */
  }
  return { turns: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
}

function save(d: Day): void {
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(fileFor(todayKey()), JSON.stringify(d, null, 2));
}

export function checkBudget(): { ok: true } | { ok: false; reason: string } {
  const d = load();
  if (d.turns >= config.dailyTurnCap)
    return { ok: false, reason: `daily turn cap hit (${d.turns}/${config.dailyTurnCap}) — hard stop until midnight` };
  if (apiKeyMode && d.costUsd >= config.dailyUsdCap)
    return { ok: false, reason: `daily budget hit ($${d.costUsd.toFixed(2)} of $${config.dailyUsdCap}) — hard stop until midnight` };
  return { ok: true };
}

export function recordTurn(usage: { inputTokens?: number; outputTokens?: number; costUsd?: number }): void {
  const d = load();
  d.turns += 1;
  d.inputTokens += usage.inputTokens ?? 0;
  d.outputTokens += usage.outputTokens ?? 0;
  d.costUsd += usage.costUsd ?? 0;
  save(d);
}

export function costToday(): string {
  const d = load();
  const auth = apiKeyMode
    ? `API key (hard cap $${config.dailyUsdCap}/day)`
    : "subscription OAuth token ($0 marginal)";
  return [
    `today: ${d.turns}/${config.dailyTurnCap} turns`,
    `${(d.inputTokens / 1000).toFixed(1)}k in / ${(d.outputTokens / 1000).toFixed(1)}k out`,
    `~$${d.costUsd.toFixed(2)} API-equivalent`,
    `auth: ${auth}`,
  ].join(" · ");
}
