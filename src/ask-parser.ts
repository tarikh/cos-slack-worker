// Pure, zero-dep parser: maps a terse reply ("1 signed · 2 sent, 3: skip") onto
// the numbered "Open ASKs" list in the parent brief. Used as a routing signal
// (capture turns → cheap model) and as a structured hint for the agent — the
// agent still verifies against the brief before capturing.

export interface Ask {
  n: number;
  text: string;
}

export interface ParsedAnswer {
  n: number | null;
  askText: string | null;
  answer: string;
  freeform?: boolean;
  outOfRange?: boolean;
}

// Numbered item: optional bullet/bold, 1-2 digits, optional punctuation, text.
const ITEM_RE = /^\s*(?:[-*]\s+)?\**(\d{1,2})\**[.):–—-]?\**\s+(.+)$/;
const HEADER_RE = /open asks/i;

// Segment separators: newline, ·, ;, | always; comma ONLY when what follows looks
// like the start of a new "N answer" clause ("1 signed, 2 sent" splits;
// "1 sent the deck, waiting on reply" does not; "1 shipped, 2026 planning" does
// not — 2026 isn't 1-2 digits).
const SEG_SPLIT = /\r?\n|[·;|]/;
const COMMA_SPLIT = /,(?=\s*\d{1,2}(?:[.):–—-]|:)?\s)/;
// Answer clause: "N answer", "N: answer", "N - answer", "N) answer", bare "N".
const ANSWER_RE = /^\s*(\d{1,2})\s*(?:[.):–—-]+|:)?\s*(.*)$/;

// Extract the numbered Open ASKs from a brief. Header-first; if no "Open ASKs"
// header exists, fall back to the LAST numbered list in the text (briefs footer
// their ASKs).
export function extractAsks(briefText: string): Ask[] {
  const lines = (briefText || "").split(/\r?\n/);
  const headerIdx = lines.findIndex((l) => HEADER_RE.test(l));

  if (headerIdx >= 0) {
    const asks: Ask[] = [];
    let sawBlankAfterItems = false;
    for (let i = headerIdx + 1; i < lines.length; i++) {
      const line = lines[i];
      if (!line.trim()) {
        if (asks.length) sawBlankAfterItems = true;
        continue;
      }
      const m = line.match(ITEM_RE);
      if (m) {
        asks.push({ n: Number(m[1]), text: m[2].trim() });
        sawBlankAfterItems = false;
      } else if (asks.length && !sawBlankAfterItems && !/^#/.test(line)) {
        asks[asks.length - 1].text += ` ${line.trim()}`; // wrapped continuation line
      } else if (asks.length) {
        break; // blank then non-item, or a new section header: list is over
      }
    }
    if (asks.length) return asks;
  }

  // Fallback: last run of consecutive numbered lines anywhere in the text.
  let run: Ask[] = [];
  let last: Ask[] = [];
  for (const line of lines) {
    const m = line.match(ITEM_RE);
    if (m) run.push({ n: Number(m[1]), text: m[2].trim() });
    else if (line.trim()) {
      if (run.length) last = run;
      run = [];
    }
  }
  if (run.length) last = run;
  return last;
}

// Parse the terse reply into [{n, answer}]. Un-numbered trailing segments are
// appended to the previous answer ("1 signed · but check with nick" → one answer).
export function parseReply(replyText: string): Array<{ n: number; answer: string }> {
  const segs = (replyText || "")
    .split(SEG_SPLIT)
    .flatMap((s) => s.split(COMMA_SPLIT))
    .map((s) => s.trim())
    .filter(Boolean);
  const answers: Array<{ n: number; answer: string }> = [];
  for (const seg of segs) {
    const m = seg.match(ANSWER_RE);
    if (m) {
      answers.push({ n: Number(m[1]), answer: m[2].trim() });
    } else if (answers.length) {
      const prev = answers[answers.length - 1];
      prev.answer = prev.answer ? `${prev.answer}; ${seg}` : seg;
    }
    // segments before any numbered clause are ignored; if NOTHING numbered
    // parses, parseAskReply treats the whole message as freeform.
  }
  return answers;
}

// Main entry. freeform: reply had no numbered clauses; outOfRange: numbered
// answer with no matching ASK in the brief.
export function parseAskReply(briefText: string, replyText: string): ParsedAnswer[] {
  const asks = extractAsks(briefText);
  const answers = parseReply(replyText);
  if (answers.length === 0) {
    return [{ n: null, askText: null, answer: (replyText || "").trim(), freeform: true }];
  }
  return answers.map(({ n, answer }) => {
    const ask = asks.find((a) => a.n === n);
    return ask ? { n, askText: ask.text, answer } : { n, askText: null, answer, outOfRange: true };
  });
}
