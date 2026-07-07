// Runs against the compiled module (npm test builds first).
import { test } from "node:test";
import assert from "node:assert/strict";
import { extractAsks, parseReply, parseAskReply } from "../dist/ask-parser.js";

const BRIEF = `Morning brief — 2026-07-06 (W28)

Delta since Friday: vendor follow-ups drafted, investor deck v3 out.

## Open ASKs needing your answer
1. Vendor contract — signed off? (open since 07-03, 2 briefs)
2. Investor deck — sent to the group?
3. Dentist appointment — schedule this week or park?
`;

test("extractAsks pulls the numbered list under the Open ASKs header", () => {
  const asks = extractAsks(BRIEF);
  assert.equal(asks.length, 3);
  assert.deepEqual(asks.map((a) => a.n), [1, 2, 3]);
  assert.match(asks[0].text, /Vendor contract/);
  assert.match(asks[2].text, /Dentist appointment/);
});

test("extractAsks handles wrapped continuation lines", () => {
  const asks = extractAsks(`## Open ASKs
1. A long ask that
   wraps onto a second line
2. Short ask`);
  assert.equal(asks.length, 2);
  assert.match(asks[0].text, /wraps onto a second line/);
});

test("dot-separator with comma mix: '1 signed · 2 sent, 3: skip'", () => {
  const out = parseAskReply(BRIEF, "1 signed · 2 sent, 3: skip");
  assert.equal(out.length, 3);
  assert.deepEqual(
    out.map((o) => [o.n, o.answer]),
    [
      [1, "signed"],
      [2, "sent"],
      [3, "skip"],
    ]
  );
  assert.match(out[0].askText, /Vendor/);
  assert.match(out[2].askText, /Dentist/);
});

test("multiline reply: '1 signed\\n2 no'", () => {
  const out = parseAskReply(BRIEF, "1 signed\n2 no");
  assert.equal(out.length, 2);
  assert.deepEqual(out.map((o) => [o.n, o.answer]), [[1, "signed"], [2, "no"]]);
});

test("colon and dash forms: '1: done; 2 - waiting on legal'", () => {
  const out = parseAskReply(BRIEF, "1: done; 2 - waiting on legal");
  assert.deepEqual(out.map((o) => [o.n, o.answer]), [[1, "done"], [2, "waiting on legal"]]);
});

test("pipe separator: '1 yes | 2 no | 3 later'", () => {
  const out = parseAskReply(BRIEF, "1 yes | 2 no | 3 later");
  assert.deepEqual(out.map((o) => [o.n, o.answer]), [[1, "yes"], [2, "no"], [3, "later"]]);
});

test("single 'N answer' maps to the right ask", () => {
  const out = parseAskReply(BRIEF, "2 yes");
  assert.equal(out.length, 1);
  assert.equal(out[0].n, 2);
  assert.match(out[0].askText, /Investor deck/);
  assert.equal(out[0].answer, "yes");
});

test("out-of-range number is flagged, not dropped", () => {
  const out = parseAskReply(BRIEF, "7 done");
  assert.equal(out.length, 1);
  assert.equal(out[0].n, 7);
  assert.equal(out[0].askText, null);
  assert.equal(out[0].outOfRange, true);
});

test("no-numbers fallback: whole message treated as freeform", () => {
  const out = parseAskReply(BRIEF, "all done, tell the team it shipped");
  assert.equal(out.length, 1);
  assert.equal(out[0].freeform, true);
  assert.equal(out[0].n, null);
  assert.equal(out[0].answer, "all done, tell the team it shipped");
});

test("comma inside an answer is NOT a separator", () => {
  const out = parseAskReply(BRIEF, "1 sent the deck, waiting on reply");
  assert.equal(out.length, 1);
  assert.equal(out[0].answer, "sent the deck, waiting on reply");
});

test("comma IS a separator before a new numbered clause", () => {
  const out = parseAskReply(BRIEF, "1 signed, 2 sent");
  assert.deepEqual(out.map((o) => [o.n, o.answer]), [[1, "signed"], [2, "sent"]]);
});

test("a 4-digit year does not start a new clause", () => {
  const out = parseAskReply(BRIEF, "1 shipped, 2026 planning next");
  assert.equal(out.length, 1);
  assert.equal(out[0].answer, "shipped, 2026 planning next");
});

test("en/em-dash item form: '2 — pushed to friday'", () => {
  const out = parseAskReply(BRIEF, "2 — pushed to friday");
  assert.deepEqual(out.map((o) => [o.n, o.answer]), [[2, "pushed to friday"]]);
});

test("un-numbered trailing segment appends to the previous answer", () => {
  const out = parseAskReply(BRIEF, "1 signed · but double-check with legal");
  assert.equal(out.length, 1);
  assert.equal(out[0].answer, "signed; but double-check with legal");
});

test("brief without an Open ASKs header falls back to the last numbered list", () => {
  const brief = `Weekly recap

Things that happened:
1. shipped the essay
2. coaching session ran

Next actions:
1. send follow-up email
2. book dentist slot`;
  const asks = extractAsks(brief);
  assert.equal(asks.length, 2);
  assert.match(asks[0].text, /follow-up email/);
});

test("empty reply is freeform with empty answer", () => {
  const out = parseAskReply(BRIEF, "");
  assert.equal(out.length, 1);
  assert.equal(out[0].freeform, true);
  assert.equal(out[0].answer, "");
});

test("parseReply tolerates bare acknowledgement numbers", () => {
  const out = parseReply("1\n2 done");
  assert.deepEqual(out, [
    { n: 1, answer: "" },
    { n: 2, answer: "done" },
  ]);
});
