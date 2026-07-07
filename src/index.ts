// cos-slack-worker — always-on Slack worker for your chief-of-staff brain.
// Socket Mode in, CoS out.
import bolt from "@slack/bolt";
import { config } from "./config.js";
import { runTurn } from "./agent.js";
import { getSession } from "./threads.js";
import { checkBudget, recordTurn, costToday } from "./budget.js";
import { toMrkdwn, progressLine } from "./slack-fmt.js";
import { parseAskReply } from "./ask-parser.js";

const { App } = bolt;

const app = new App({
  token: config.slackBotToken,
  appToken: config.slackAppToken,
  socketMode: true,
});

// Global turn queue: one agent turn at a time. Single user, and it caps RAM
// (at most one CLI subprocess alive on the box).
let turnTail: Promise<unknown> = Promise.resolve();
function enqueue(fn: () => Promise<void>): void {
  turnTail = turnTail.then(fn, fn).catch((err) => console.error("turn error escaped handler:", err));
}

// Dedup guard: Slack redelivers events it thinks weren't handled (and a mention
// fires both app_mention and message if both are subscribed). Keyed channel:ts.
const seen = new Map<string, number>();
function alreadySeen(key: string): boolean {
  const now = Date.now();
  for (const [k, v] of seen) if (now - v > 10 * 60 * 1000) seen.delete(k);
  if (seen.has(key)) return true;
  seen.set(key, now);
  return false;
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`turn timed out after ${Math.round(ms / 1000)}s`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}

async function fetchThreadBackfill(
  client: any,
  channel: string,
  threadTs: string,
  excludeTs: string
): Promise<string | undefined> {
  try {
    const res = await client.conversations.replies({ channel, ts: threadTs, limit: 30 });
    const messages: any[] = res.messages ?? [];
    const lines = messages
      .filter((m) => m.ts !== excludeTs)
      .map((m) => {
        const who = m.user === config.operatorUserId ? "operator" : m.bot_id ? "bot" : "other";
        const text = (m.text ?? "").slice(0, 2000);
        return `[${who}] ${text}`;
      });
    const joined = lines.join("\n---\n");
    return joined ? joined.slice(0, 14000) : undefined;
  } catch (err) {
    console.error("thread backfill failed (continuing without):", err);
    return undefined;
  }
}

// Parent message of a thread (usually a scheduled brief) — for ASK parsing.
async function fetchParent(client: any, channel: string, threadTs: string): Promise<string> {
  try {
    const res = await client.conversations.replies({ channel, ts: threadTs, limit: 1 });
    return res.messages?.[0]?.text ?? "";
  } catch {
    return "";
  }
}

app.event("message", async ({ event, client }) => {
  const ev = event as any;

  // Only the operator, only the configured channel, only plain new messages.
  if (ev.channel !== config.channelId) return;
  if (ev.bot_id || (ev.subtype && ev.subtype !== "thread_broadcast")) return;
  if (ev.user !== config.operatorUserId) return;

  const raw: string = (ev.text ?? "").trim();
  if (!raw) return;
  if (raw.startsWith(".")) return; // mute escape hatch: leading '.' = not for the CoS

  const text = raw.replace(/<@[A-Z0-9]+>\s*/g, "").trim(); // strip @-mentions
  if (!text) return;
  if (alreadySeen(`${ev.channel}:${ev.ts}`)) return; // Slack redelivery guard
  const threadTs: string = ev.thread_ts ?? ev.ts;

  // Ack within ~2s; swapped for ✅ / ⚠ when the turn resolves.
  const react = (name: string) =>
    client.reactions.add({ channel: ev.channel, timestamp: ev.ts, name }).catch(() => {});
  const unreact = (name: string) =>
    client.reactions.remove({ channel: ev.channel, timestamp: ev.ts, name }).catch(() => {});
  react("eyes");

  const post = (msg: string) =>
    client.chat.postMessage({ channel: ev.channel, thread_ts: threadTs, text: msg });

  // Service commands: answered from code, zero model calls.
  if (/^(cost|usage) today\??$/i.test(text)) {
    await post(costToday()).catch((e) => console.error("post failed:", e));
    await unreact("eyes");
    await react("white_check_mark");
    return;
  }

  enqueue(async () => {
    try {
      if (config.mode === "echo") {
        await post(`echo: ${text}`);
        await unreact("eyes");
        await react("white_check_mark");
        return;
      }

      const budget = checkBudget();
      if (!budget.ok) {
        await unreact("eyes");
        await react("warning");
        await post(`⚠ ${budget.reason}`);
        return;
      }

      // Replying into a thread we have no live session for → pull the thread
      // history (e.g. the scheduled brief this reply sits under).
      let backfill: string | undefined;
      if (ev.thread_ts && !getSession(threadTs)) {
        backfill = await fetchThreadBackfill(client, ev.channel, ev.thread_ts, ev.ts);
      }

      // Terse-ASK detection: in a thread whose parent has numbered ASKs, a reply
      // like "1 signed · 2 sent" is a mechanical capture → cheap model + a
      // structured hint the agent verifies against the brief.
      let capture = false;
      let askHint: string | undefined;
      if (ev.thread_ts && /^\s*\d{1,2}\b/.test(text)) {
        const parent = await fetchParent(client, ev.channel, ev.thread_ts);
        const parsed = parseAskReply(parent, text);
        if (parsed.length && !parsed[0].freeform) {
          capture = true;
          askHint = JSON.stringify(parsed, null, 2);
        }
      }

      // --- live rolling progress (zero model cost: reads streamed tool_use) ---
      // A single status message is posted ONLY if the turn is still running
      // after 4s, so fast capture turns look exactly as before. It rolls with
      // the current tool line (throttled), then morphs into the final reply so
      // the thread keeps one clean bot message.
      let progressTs: string | undefined;
      let latestLine = "🧠 working…";
      let lastEdit = 0;
      let closed = false;
      const revealTimer = setTimeout(async () => {
        if (closed) return;
        try {
          const res: any = await client.chat.postMessage({ channel: ev.channel, thread_ts: threadTs, text: latestLine });
          if (closed) client.chat.delete({ channel: ev.channel, ts: res.ts }).catch(() => {});
          else progressTs = res.ts;
        } catch { /* progress is best-effort */ }
      }, 4000);
      const onProgress = (name: string, tinput: any) => {
        latestLine = progressLine(name, tinput);
        const nowMs = Date.now();
        if (progressTs && nowMs - lastEdit > 1200) {
          lastEdit = nowMs;
          client.chat.update({ channel: ev.channel, ts: progressTs, text: latestLine }).catch(() => {});
        }
      };

      const result = await withTimeout(
        runTurn({ text, threadTs, backfill, capture, askHint, onProgress }),
        config.turnTimeoutMs
      );
      closed = true;
      clearTimeout(revealTimer);
      recordTurn(result.usage);

      const finalText = toMrkdwn(result.reply);
      if (progressTs) {
        // Morph the status message into the answer (fallback to a fresh post).
        await client.chat
          .update({ channel: ev.channel, ts: progressTs, text: finalText })
          .catch(() => post(finalText));
      } else {
        await post(finalText);
      }
      await unreact("eyes");
      await react(result.reply.includes("⚠") ? "warning" : "white_check_mark");
    } catch (err) {
      // Never silent: any failure surfaces in-thread.
      const reason = err instanceof Error ? err.message : String(err);
      await unreact("eyes");
      await react("warning");
      await post(`⚠ ${reason}`).catch((e) => console.error("failed to post ⚠ message:", e, "original:", reason));
    }
  });
});

// Hourly health line in the journal: RSS + spend, cheap dead-man's evidence.
const health = setInterval(() => {
  console.log(`healthz rss=${(process.memoryUsage().rss / 1048576).toFixed(1)}MB · ${costToday()}`);
}, 60 * 60 * 1000);
health.unref();

// Graceful shutdown: let an in-flight turn's post/commit finish where possible.
let stopping = false;
async function shutdown(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  console.log(`${signal} received — shutting down`);
  clearInterval(health);
  try {
    await app.stop();
  } catch {}
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

(async () => {
  await app.start();
  console.log(
    `cos-slack-worker up · mode=${config.mode} · writes=${config.agentWrites} · channel=${config.channelId} · brain=${config.brainDir} · models=${config.modelCheap}|${config.modelDefault}|${config.modelBig}`
  );
})();
