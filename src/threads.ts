// thread_ts → Agent SDK session id, persisted so continuity survives
// restarts. A session older than the resume window is dropped and the
// thread starts a fresh session (brain state comes from disk anyway).
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { config } from "./config.js";

type Entry = { sessionId: string; lastActive: number };

const file = join(config.dataDir, "threads.json");
let map: Record<string, Entry> = {};
try {
  if (existsSync(file)) map = JSON.parse(readFileSync(file, "utf8"));
} catch {
  map = {};
}

function save(): void {
  mkdirSync(config.dataDir, { recursive: true });
  writeFileSync(file, JSON.stringify(map, null, 2));
}

export function getSession(threadTs: string): string | undefined {
  const e = map[threadTs];
  if (!e) return undefined;
  if (Date.now() - e.lastActive > config.threadResumeHours * 3_600_000) return undefined;
  return e.sessionId;
}

export function setSession(threadTs: string, sessionId: string): void {
  map[threadTs] = { sessionId, lastActive: Date.now() };
  const cutoff = Date.now() - 14 * 86_400_000;
  for (const [k, v] of Object.entries(map)) if (v.lastActive < cutoff) delete map[k];
  save();
}
