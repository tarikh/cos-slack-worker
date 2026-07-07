// One turn of the CoS: resume (or start) the thread's Agent SDK session
// against the brain clone, return the reply text + usage.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { query, createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { config } from "./config.js";
import { freshenBrain, commitAndPush } from "./writer.js";
import { getSession, setSession } from "./threads.js";

const brainServer = createSdkMcpServer({
  name: "brain",
  version: "1.0.0",
  tools: [
    tool(
      "commit",
      "Commit and push all pending brain-file changes directly to origin/main (serialized pull-rebase-push with retries). Call this after persisting captures. Never use branches or PRs.",
      { message: z.string().describe("terse git commit message, e.g. 'capture: contract signed (via slack)'") },
      async ({ message }) => {
        const result = await commitAndPush(message);
        return { content: [{ type: "text" as const, text: result }] };
      }
    ),
  ],
});

// Surface rules for the Slack turn. If the brain repo has a SLACK.md at its
// root, that file IS the surface contract (edit it there, applies next turn —
// no redeploy). Otherwise a default matching the founder-cos brain layout.
const DEFAULT_SURFACE_RULES = `## Slack surface (always-on worker)

You are the operator's chief of staff, answering them in your shared Slack channel from an always-on worker. CLAUDE.md in the brain repo governs identity and write policy. Surface-specific rules:

- LEAN READ BUDGET. Boot reads: SOUL.md, todos.md, and MEMORY.md. Read any other file ONLY when this turn needs a fact from it — never slurp the repo. Every KB is latency on the operator's phone.
- Voice per SOUL.md. One question at a time, strictly. No sycophancy, no trailing summaries, no meta-chatter about booting, tools, or sessions.
- Slack rendering: replies are Slack mrkdwn. No markdown headers, no tables. *bold*, bullets, short lines. Phone-sized answers.
- Terse numbered replies ("1 signed · 2 sent · 3 skip") answer the numbered Open ASKs of the brief at the top of this thread. Match each number to that brief's ASK list and respond with at most one line per item — only where one more word is genuinely needed.`;

function systemAppend(): string {
  let base = DEFAULT_SURFACE_RULES;
  const custom = join(config.brainDir, "SLACK.md");
  try {
    if (existsSync(custom)) base = readFileSync(custom, "utf8").trim();
  } catch {
    /* unreadable custom rules → fall back to the default */
  }

  const writes = `

- CAPTURES: when the operator gives an answer, decision, or status change, persist it before replying: status one-liner in todos.md (hot view), narrative in the matching domain file, per the brain's own conventions. Then call the brain commit tool (mcp__brain__commit) with a terse message. Direct to main — never a branch, never a PR. Reversible captures (status flips, appends) write straight through; confirm first only for destructive/irreversible edits.
- If a write or commit fails, say so plainly, prefixed with ⚠. Never claim a capture landed when it didn't.`;

  const readOnly = `

- This session is READ-ONLY. If the operator gives you something that should be captured to the brain, say you'll capture it once writes are enabled — do not pretend it was saved.`;

  return base + (config.agentWrites ? writes : readOnly);
}

export interface TurnInput {
  text: string;
  threadTs: string;
  backfill?: string;
  /** true when the message parsed as terse numbered ASK answers → cheap model */
  capture?: boolean;
  /** pre-parsed ASK↔answer pairs (JSON) from ask-parser, passed as a hint */
  askHint?: string;
  /** live-progress hook: fired per tool_use as the turn streams (zero model cost) */
  onProgress?: (toolName: string, toolInput: any) => void;
}

export interface TurnResult {
  reply: string;
  usage: { inputTokens?: number; outputTokens?: number; costUsd?: number };
}

function pickModel(text: string, capture?: boolean): string {
  if (/\b(think hard|use opus|big model)\b/i.test(text)) return config.modelBig;
  if (capture) return config.modelCheap; // mechanical ASK-capture turn
  return config.modelDefault;
}

export async function runTurn(input: TurnInput): Promise<TurnResult> {
  await freshenBrain();

  const resume = getSession(input.threadTs);
  // Triple gate (SDK 0.3.x semantics): `tools` is the BASE SET restriction;
  // `allowedTools` only auto-approves; `disallowedTools` removes from context.
  // Bash is never in the base set — the writer owns git, not the model.
  const builtinTools = config.agentWrites
    ? ["Read", "Grep", "Glob", "Edit", "Write"]
    : ["Read", "Grep", "Glob"];
  const allowedTools = config.agentWrites ? [...builtinTools, "mcp__brain__commit"] : builtinTools;

  const now = new Date().toLocaleString("en-US", { timeZone: config.timezone });
  let prompt = `[slack · ${now} (${config.timezone}) · ${resume ? "continuing thread" : "new thread"}]\n\n`;
  if (input.backfill) prompt += `[thread so far]\n${input.backfill}\n\n`;
  if (input.askHint)
    prompt += `[pre-parsed ASK answers — mechanical parse of the terse reply against the brief's numbered ASKs; verify against the brief before capturing]\n${input.askHint}\n\n`;
  if (input.backfill || input.askHint) prompt += `[latest message from the operator]\n`;
  prompt += input.text;

  let reply = "";
  let sessionId: string | undefined;
  const usage: TurnResult["usage"] = {};

  const stream = query({
    prompt,
    options: {
      cwd: config.brainDir,
      resume,
      model: pickModel(input.text, input.capture),
      tools: builtinTools,
      allowedTools,
      disallowedTools: ["Bash"],
      permissionMode: "acceptEdits",
      settingSources: ["project"],
      systemPrompt: { type: "preset", preset: "claude_code", append: systemAppend() },
      mcpServers: { brain: brainServer },
      maxTurns: 30,
      hooks: {
        PreToolUse: [
          {
            matcher: "Edit|Write",
            hooks: [
              async (hookInput: any) => {
                const p: string | undefined = hookInput?.tool_input?.file_path;
                if (p && !p.startsWith(config.brainDir)) {
                  return {
                    hookSpecificOutput: {
                      hookEventName: "PreToolUse" as const,
                      permissionDecision: "deny" as const,
                      permissionDecisionReason: `writes outside the brain clone are not allowed: ${p}`,
                    },
                  };
                }
                return {};
              },
            ],
          },
        ],
      },
    },
  });

  for await (const message of stream as AsyncIterable<any>) {
    if (message.type === "system" && message.subtype === "init") sessionId = message.session_id;
    if (message.type === "assistant" && input.onProgress) {
      for (const block of message.message?.content ?? []) {
        if (block?.type === "tool_use") {
          try { input.onProgress(block.name, block.input); } catch { /* progress never breaks a turn */ }
        }
      }
    }
    if (message.type === "result") {
      sessionId = message.session_id ?? sessionId;
      usage.costUsd = message.total_cost_usd;
      usage.inputTokens = message.usage?.input_tokens;
      usage.outputTokens = message.usage?.output_tokens;
      if (message.subtype === "success") reply = message.result ?? "";
      else throw new Error(`agent turn ended: ${message.subtype}`);
    }
  }

  if (sessionId) setSession(input.threadTs, sessionId);
  if (!reply.trim()) throw new Error("agent returned an empty reply");

  // Safety-net sweep: if the agent edited files but forgot brain_commit, the
  // capture must not sit uncommitted on the box. No-ops when the tree is clean.
  if (config.agentWrites) {
    try {
      await commitAndPush(`cos-worker: capture sweep (slack thread ${input.threadTs})`);
    } catch (err) {
      reply += `\n\n⚠ files were edited but the commit/push failed: ${(err as Error).message}`;
    }
  }
  return { reply, usage };
}
