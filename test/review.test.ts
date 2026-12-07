import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_INSTANT_CONFIG, DEFAULT_OLLAMA_CONFIG, type HttpFn, type HttpRequest } from "../src/provider";
import { runReview, TooLongError, TooManyParagraphsError } from "../src/review";
import { segment } from "../src/segment";
import { mockCurve } from "./fixtures/mock-curve";

const here = dirname(fileURLToPath(import.meta.url));
const khiva = readFileSync(join(here, "fixtures", "khiva.md"), "utf8");
const khivaEn = readFileSync(join(here, "fixtures", "khiva-en.md"), "utf8");

function ollamaReply(content: string): { status: number; text: string } {
  return { status: 200, text: JSON.stringify({ model: "fake", message: { role: "assistant", content }, done: true, done_reason: "stop", prompt_eval_count: 10, eval_count: 20, total_duration: 1e9 }) };
}
const cfg = { ...DEFAULT_OLLAMA_CONFIG, model: "fake" };

test("runReview: one good answer gives a curve, a summary and a v2 snapshot", async () => {
  const good = JSON.stringify(mockCurve(segment(khiva)));
  const calls: HttpRequest[] = [];
  const http: HttpFn = async (req) => {
    calls.push(req);
    return ollamaReply(good);
  };
  const snap = await runReview({ note: "khiva.md", markdown: khiva, scope: "note", cfg, http });
  assert.equal(snap.version, 2);
  assert.equal(snap.lang, "zh-Hant");
  assert.equal(snap.attempts, 1);
  assert.equal(snap.curve?.points.length, 34);
  assert.ok(snap.curve?.summary.includes("¶1"));
  assert.equal(snap.error, null);
  const body = JSON.parse(calls[0]!.body) as { format?: unknown; messages: { role: string; content: string }[] };
  assert.ok(body.format, "first attempt asks for grammar-constrained output");
  assert.match(body.messages[0]!.content, /張力/);
  assert.match(body.messages[1]!.content, /¶34/);
  assert.ok(snap.num_ctx && snap.num_ctx >= 8192 && snap.num_ctx <= 16384, `num_ctx ${snap.num_ctx} should be sized for a short reply`);
});

test("runReview: an English note gets the English prompt and an English retry message", async () => {
  const good = JSON.stringify({ ...mockCurve(segment(khivaEn)), summary: "Rises to ¶22, then falls. ¶1 needs work." });
  const replies = [ollamaReply("{not json"), ollamaReply(good)];
  const calls: HttpRequest[] = [];
  const http: HttpFn = async (req) => {
    calls.push(req);
    return replies.shift()!;
  };
  const snap = await runReview({ note: "khiva-en.md", markdown: khivaEn, scope: "note", cfg, http });
  assert.equal(snap.lang, "en");
  assert.equal(snap.attempts, 2);
  assert.equal(snap.curve?.points.length, 34);
  const first = JSON.parse(calls[0]!.body) as { messages: { content: string }[] };
  const second = JSON.parse(calls[1]!.body) as { messages: { content: string }[] };
  assert.match(first.messages[0]!.content, /narrative editor/);
  assert.match(second.messages[1]!.content, /Problem with the previous reply/);
  assert.match(second.messages[1]!.content, /not valid JSON/);
  assert.equal(snap.attempt_errors.length, 1);
});

test("runReview: after a 501 the retry goes to prompt mode, and a reply missing its closing brace is repaired", async () => {
  const good = JSON.stringify(mockCurve(segment(khiva)));
  const replies = [
    { status: 501, text: JSON.stringify({ error: "structured output is unavailable" }) },
    ollamaReply(good.slice(0, -1)), // qwen3.5 stops after the summary's closing quote
  ];
  const calls: HttpRequest[] = [];
  const http: HttpFn = async (req) => {
    calls.push(req);
    return replies.shift()!;
  };
  const snap = await runReview({ note: "khiva.md", markdown: khiva, scope: "note", cfg, http });
  assert.equal(calls.length, 2);
  const bodies = calls.map((c) => JSON.parse(c.body) as Record<string, unknown>);
  assert.ok("format" in bodies[0]!);
  assert.ok(!("format" in bodies[1]!));
  assert.equal(snap.schema_mode, "prompt");
  assert.equal(snap.attempts, 1);
  assert.equal(snap.curve?.points.length, 34);
});

test("runReview: two bad answers end with no curve and the last error recorded", async () => {
  const http: HttpFn = async () => ollamaReply(JSON.stringify({ paragraphs: [{ p: 1, t: 2 }], summary: "only one" }));
  const snap = await runReview({ note: "khiva.md", markdown: khiva, scope: "note", cfg, http });
  assert.equal(snap.attempts, 2);
  assert.equal(snap.curve, null);
  assert.match(snap.error ?? "", /1 of 34/);
  assert.equal(snap.attempt_errors.length, 2);
});

test("runReview: section scope sends only that section's paragraphs with their original numbers", async () => {
  const seg = segment(khiva);
  const calls: HttpRequest[] = [];
  const http: HttpFn = async (req) => {
    calls.push(req);
    const user = (JSON.parse(req.body) as { messages: { content: string }[] }).messages[1]!.content;
    const ps = [...user.matchAll(/^¶(\d+)$/gm)].map((m) => Number(m[1]));
    return ollamaReply(JSON.stringify({ paragraphs: ps.map((p) => ({ p, t: 3 })), summary: "節。" }));
  };
  const line = seg.headings.find((h) => h.text === "正文")!.line + 1;
  const snap = await runReview({ note: "khiva.md", markdown: khiva, scope: "section", cursorLine: line, cfg, http });
  assert.equal(snap.scope.kind, "section");
  assert.equal(snap.scope.heading, "正文");
  assert.equal(snap.paragraphs[0]?.p, 7);
  assert.equal(snap.curve?.points.length, 28);
});

test("runReview: a note over the word limit is refused before any request", async () => {
  const http: HttpFn = async () => {
    throw new Error("must not be called");
  };
  await assert.rejects(runReview({ note: "big.md", markdown: "字".repeat(9000), scope: "note", cfg, http }), /9000/);
});

test("runReview: a format-mode reply with prose around the JSON is still parsed (extractJson on every path)", async () => {
  const good = JSON.stringify(mockCurve(segment(khiva)));
  const http: HttpFn = async () => ollamaReply(`Here is the curve:\n${good}`);
  const snap = await runReview({ note: "khiva.md", markdown: khiva, scope: "note", cfg, http });
  assert.equal(snap.schema_mode, "format");
  assert.equal(snap.attempts, 1);
  assert.equal(snap.curve?.points.length, 34);
});

test("runReview: more paragraphs than one reply can score is refused with a clear error, even with force", async () => {
  const many = Array.from({ length: 2000 }, (_, i) => `Short line ${i + 1}.`).join("\n\n");
  let calls = 0;
  const http: HttpFn = async () => {
    calls++;
    return ollamaReply("{}");
  };
  await assert.rejects(
    runReview({ note: "many.md", markdown: many, scope: "note", cfg, http, force: true }),
    (e: unknown) => e instanceof TooManyParagraphsError && e instanceof TooLongError && e.paragraphs === 2000 && /2000/.test(e.message) && e.message.includes(String(e.maxParagraphs)),
  );
  assert.equal(calls, 0);
});

test("runReview: the word limit applies to section scope too, with section-specific advice", async () => {
  const body = Array.from({ length: 50 }, () => "word ".repeat(200).trim()).join("\n\n");
  const md = `# Title\n\n## Long section\n\n${body}\n`;
  const http: HttpFn = async () => ollamaReply("{}");
  await assert.rejects(runReview({ note: "long.md", markdown: md, scope: "section", cursorLine: 3, cfg, http }), (e: unknown) => e instanceof TooLongError && !(e instanceof TooManyParagraphsError) && !/one section instead/.test(e.message));
});

test("runReview: the word limit does not apply to the instant engine", async () => {
  const body = Array.from({ length: 50 }, (_, i) => `Paragraph ${i + 1}. ${"word ".repeat(200).trim()}`).join("\n\n");
  const http: HttpFn = async () => {
    throw new Error("must not be called");
  };
  // the same piece is refused for a model engine…
  await assert.rejects(runReview({ note: "long.md", markdown: body, scope: "note", cfg, http }), (e: unknown) => e instanceof TooLongError);
  // …but the instant engine scores it without force
  const snap = await runReview({ note: "long.md", markdown: body, scope: "note", cfg: DEFAULT_INSTANT_CONFIG, http });
  assert.ok(snap.words > 8000);
  assert.equal(snap.curve?.points.length, 50);
});
