// Markdown → Slack mrkdwn. Slack has no headers or tables; **bold** is
// *bold*; links are <url|text>.
export function toMrkdwn(md: string): string {
  let s = md;
  s = s.replace(/^#{1,6}\s+(.+)$/gm, "*$1*");
  s = s.replace(/\*\*(.+?)\*\*/g, "*$1*");
  s = s.replace(/__(.+?)__/g, "*$1*");
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "<$2|$1>");
  s = s.replace(/^(\s*)[-*]\s+/gm, "$1• ");
  return s;
}

// A rolling one-liner describing the tool the agent is running right now.
// Zero model cost: this only reads the tool_use blocks already streaming from
// the SDK. Fed to a live-updated Slack message while the operator waits.
export function progressLine(name: string, input: any): string {
  const base = (p?: string) => (p ? String(p).split("/").pop() : "");
  switch (name) {
    case "Read":
      return `📖 reading ${base(input?.file_path) || "the brain"}…`;
    case "Edit":
    case "Write":
      return `✍️ editing ${base(input?.file_path) || "the brain"}…`;
    case "Grep":
      return `🔎 searching ${input?.pattern ? `"${String(input.pattern).slice(0, 40)}"` : "the brain"}…`;
    case "Glob":
      return `🔎 scanning ${input?.pattern ?? "files"}…`;
    case "mcp__brain__commit":
      return "💾 committing to the brain…";
    default:
      return `🧠 ${name.replace(/^mcp__[^_]+__/, "")}…`;
  }
}
