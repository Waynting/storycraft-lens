/**
 * Relative scoring: the model compares fixed pairs of paragraphs and a Bradley–Terry fit turns the
 * answers into scores, 3 being the note's own average.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { t } from "../src/i18n";
import { reviewEvent } from "../src/log";
import { relativeSystemPrompt } from "../src/prompt";
import { DEFAULT_ANTHROPIC_CONFIG, DEFAULT_OLLAMA_CONFIG, type HttpFn, type HttpRequest } from "../src/provider";
import { bradleyTerry, comparisonPairs, parseComparisons, RELATIVE_CENTER, scoringFor, toScoring, validateRelative } from "../src/relative";
import { runReview, TooManyParagraphsError } from "../src/review";
import { segment } from "../src/segment";
import { StorycraftView } from "../src/view";
import { makePlugin, markdownLeaf } from "./helpers/app";
import { setRequestUrl, WorkspaceLeaf } from "./stubs/obsidian";

const here = dirname(fileURLToPath(import.meta.url));
const khiva = readFileSync(join(here, "fixtures", "khiva.md"), "utf8");
const khivaEn = readFileSync(join(here, "fixtures", "khiva-en.md"), "utf8");
const paragraphs = segment(khivaEn).paragraphs;

/** answers for every pair, from a hidden "true" tension per paragraph; equal tension -> "=" */
function answers(pairs: [number, number][], truth: (p: number) => number): string[] {
  return pairs.map(([a, b]) => (truth(a) > truth(b) ? `${a}>${b}` : truth(a) < truth(b) ? `${a}<${b}` : `${a}=${b}`));
}

test("comparisonPairs: neighbours, two apart and a long jump; every pair once; both orders about equally often", () => {
  const ps = Array.from({ length: 34 }, (_, i) => i + 1);
  const pairs = comparisonPairs(ps);
  const keys = pairs.map(([a, b]) => `${Math.min(a, b)},${Math.max(a, b)}`);
  assert.equal(new Set(keys).size, pairs.length, "no duplicates");
  assert.equal(pairs.length, 33 + 32 + 23, "34 paragraphs: 33 neighbours, 32 two apart, 23 eleven apart");
  assert.ok(keys.includes("1,2") && keys.includes("1,3") && keys.includes("1,12") && keys.includes("23,34"));
  const laterFirst = pairs.filter(([a, b]) => a > b).length;
  assert.ok(Math.abs(laterFirst - pairs.length / 2) <= 3, `${laterFirst} of ${pairs.length} shown later-first`);
  // each paragraph is shown first about as often as second; inside the note exactly as often
  for (const p of ps) {
    const first = pairs.filter(([a]) => a === p).length;
    const second = pairs.filter(([, b]) => b === p).length;
    assert.ok(Math.abs(first - second) <= (p <= 11 || p >= 24 ? 2 : 1), `¶${p}: first ${first}, second ${second}`);
  }
  // listed by the earlier paragraph, so the list still reads top to bottom
  const earlier = pairs.map(([a, b]) => Math.min(a, b));
  assert.deepEqual(earlier, [...earlier].sort((x, y) => x - y));
  assert.deepEqual(comparisonPairs([5, 9, 12]).map(([a, b]) => [Math.min(a, b), Math.max(a, b)]), [[5, 9], [5, 12], [9, 12]], "small sections compare every pair");
  assert.deepEqual(comparisonPairs([7]), []);
  // paragraph numbers that do not start at 1 (a section) are used as they are
  assert.deepEqual(comparisonPairs([20, 21])[0], [20, 21]);
});

test("parseComparisons: either order, ties, the first answer counts, unknown pairs ignored", () => {
  // as shown: 1 first, then 2 first, then 1 first
  const pairs: [number, number][] = [[1, 2], [2, 3], [1, 3]];
  const r = parseComparisons(["2<1", "2 = 3", "¶1 > ¶3", "1<2", "4>5", "nonsense", 7], pairs);
  assert.deepEqual(r.comparisons, [
    { a: 1, b: 2, s: 1 },
    { a: 2, b: 3, s: 0.5 },
    { a: 1, b: 3, s: 1 },
  ]);
  assert.equal(r.unknown, 3);
  assert.deepEqual(r.missing, []);
  assert.deepEqual(parseComparisons(["1>2"], pairs).missing, [[2, 3], [1, 3]]);
});

test("bradleyTerry: recovers the order, centres on 0, and all-ties stay flat", () => {
  const ids = [1, 2, 3, 4, 5, 6];
  const truth = (p: number): number => [0, 1, 1, 2, 3, 5, 2][p] ?? 0;
  const pairs = comparisonPairs(ids);
  const { comparisons } = parseComparisons(answers(pairs, truth), pairs);
  const { theta } = bradleyTerry(ids, comparisons);
  const v = ids.map((id) => theta.get(id) as number);
  assert.ok(Math.abs(v.reduce((a, b) => a + b, 0)) < 1e-9, "centred");
  assert.ok(v[4]! > v[3]! && v[3]! > v[0]!, "¶5 > ¶4 > ¶1");
  assert.ok(Math.abs(v[0]! - v[1]!) < 0.6, "¶1 and ¶2, judged equal, end close");
  const ties = parseComparisons(pairs.map(([a, b]) => `${a}=${b}`), pairs).comparisons;
  const flat = bradleyTerry(ids, ties).theta;
  assert.ok(ids.every((id) => Math.abs(flat.get(id) as number) < 1e-9));
});

test("bradleyTerry: a model that always picks the second paragraph shown gives a flat curve, not a slope", () => {
  const ps = Array.from({ length: 34 }, (_, i) => i + 1);
  const pairs = comparisonPairs(ps);
  // pure position bias: "the second one has more tension", whatever the paragraphs
  const { comparisons } = parseComparisons(pairs.map(([a, b]) => `${a}<${b}`), pairs);
  const { theta, order } = bradleyTerry(ps, comparisons);
  assert.ok(order < -1, `order term ${order}`);
  const spread = Math.max(...ps.map((p) => theta.get(p)!)) - Math.min(...ps.map((p) => theta.get(p)!));
  assert.ok(spread < 0.5, `spread ${spread}`);

  // a real peak plus the same lean: the peak is still found
  const truth = (p: number): number => (p === 21 ? 5 : 2);
  const biased = pairs.map(([a, b]) => (truth(a) > truth(b) ? `${a}>${b}` : `${a}<${b}`));
  const fit = bradleyTerry(ps, parseComparisons(biased, pairs).comparisons).theta;
  const top = ps.reduce((best, p) => (fit.get(p)! > fit.get(best)! ? p : best), 1);
  assert.equal(top, 21);
});

test("validateRelative: a full answer gives a curve around 3 with the peak where the comparisons put it", () => {
  const pairs = comparisonPairs(paragraphs.map((p) => p.p));
  const truth = (p: number): number => (p === 21 || p === 31 ? 5 : p > 20 ? 3 : 1);
  const v = validateRelative({ comparisons: answers(pairs, truth), summary: "Rises to ¶21 and ¶31. ¶99 needs work, and ¶4 too." }, paragraphs, pairs, "en");
  assert.ok(v.ok && v.curve, v.error ?? "");
  assert.equal(v.curve.points.length, paragraphs.length);
  const at = (p: number): number => v.curve!.points.find((x) => x.p === p)!.tension;
  assert.ok(at(21) > at(25) && at(25) > at(5), `${at(21)} ${at(25)} ${at(5)}`);
  const mean = v.curve.points.reduce((s, x) => s + x.tension, 0) / v.curve.points.length;
  assert.ok(Math.abs(mean - RELATIVE_CENTER) < 0.3, `mean ${mean}`);
  assert.ok(v.curve.points.every((x) => x.tension >= 1 && x.tension <= 5));
  assert.ok(!v.curve.summary.includes("¶99"), "a reference to a paragraph that does not exist is dropped");
});

test("validateRelative: too few answers is an error that lists missing pairs; the summary rules are the absolute ones", () => {
  const pairs = comparisonPairs(paragraphs.map((p) => p.p));
  const half = answers(pairs, () => 1).slice(0, Math.floor(pairs.length / 2));
  const v = validateRelative({ comparisons: half, summary: "Flat." }, paragraphs, pairs, "en");
  assert.equal(v.ok, false);
  assert.match(v.error!, /pairs answered/);
  assert.match(v.error!, /vs/);
  const empty = validateRelative({ comparisons: answers(pairs, () => 1), summary: "" }, paragraphs, pairs, "en");
  assert.match(empty.error!, /summary: empty/);
  assert.equal(validateRelative({ comparisons: answers(pairs, () => 1), summary: "" }, paragraphs, pairs, "en", { lastAttempt: true }).ok, true);
  assert.match(validateRelative({ comparisons: "1>2", summary: "x" }, paragraphs, pairs, "en").error!, /comparisons/);
});

test("runReview relative: one request with the pairs listed, a relative snapshot, and a retry that names the missing pairs", async () => {
  const pairs = comparisonPairs(paragraphs.map((p) => p.p));
  const truth = (p: number): number => (p === 22 ? 4 : 2);
  const good = JSON.stringify({ comparisons: answers(pairs, truth), summary: "Flat with a bump at ¶22. ¶3 needs work." });
  const bad = JSON.stringify({ comparisons: answers(pairs, truth).slice(0, 10), summary: "x" });
  const replies = [bad, good];
  const calls: HttpRequest[] = [];
  const http: HttpFn = async (req) => {
    calls.push(req);
    const content = replies.shift()!;
    return { status: 200, text: JSON.stringify({ model: "fake", message: { role: "assistant", content }, done: true, done_reason: "stop" }) };
  };
  const snap = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: { ...DEFAULT_OLLAMA_CONFIG, model: "fake" }, http, scoring: "relative" });
  assert.equal(snap.scoring, "relative");
  assert.equal(snap.attempts, 2);
  assert.ok(snap.curve);
  const first = JSON.parse(calls[0]!.body) as { messages: { content: string }[]; format: { properties: Record<string, unknown> }; options: { num_predict: number } };
  assert.equal(first.messages[0]!.content, relativeSystemPrompt("en"));
  assert.match(first.messages[1]!.content, /## Pairs to compare \(88\)\n1 vs 2\n3 vs 1\n1 vs 12/);
  assert.ok("comparisons" in first.format.properties);
  assert.ok(first.options.num_predict >= Math.ceil((88 * 8 + 400) * 1.3), "the output cap is sized for the pair answers");
  const second = JSON.parse(calls[1]!.body) as { messages: { content: string }[] };
  assert.match(second.messages[1]!.content, /one answer per listed pair/);
  assert.match(second.messages[1]!.content, /pairs answered/);
  const top = [...snap.curve.points].sort((a, b) => b.tension - a.tension)[0]!;
  assert.equal(top.p, 22);
  const event = reviewEvent(snap);
  assert.ok(event.type === "review" && event.scoring === "relative");
});

test("runReview relative: Chinese prompt; absolute stays the default; Instant ignores the setting", async () => {
  const zhPairs = comparisonPairs(segment(khiva).paragraphs.map((p) => p.p));
  const calls: HttpRequest[] = [];
  const http: HttpFn = async (req) => {
    calls.push(req);
    const content = JSON.stringify({ comparisons: answers(zhPairs, () => 1), summary: "張力從頭到尾都很平，沒有明顯的高點，最該修的是 ¶1 的開場介紹，太長也太靜。" });
    return { status: 200, text: JSON.stringify({ model: "fake", message: { role: "assistant", content }, done: true, done_reason: "stop" }) };
  };
  const zh = await runReview({ note: "zh.md", markdown: khiva, scope: "note", cfg: { ...DEFAULT_OLLAMA_CONFIG, model: "fake" }, http, scoring: "relative" });
  assert.match((JSON.parse(calls[0]!.body) as { messages: { content: string }[] }).messages[1]!.content, /## 要比較的段落（共 \d+ 組）/);
  assert.ok(zh.curve?.warnings.includes("every pair was judged equal"));
  assert.ok(zh.curve?.points.every((x) => x.tension === RELATIVE_CENTER), "all ties: a flat line at 3");

  const instant = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: { kind: "instant" }, http: () => Promise.reject(new Error("no network")), scoring: "relative" });
  assert.equal(instant.scoring, undefined);
  assert.ok(instant.curve?.points.every((x) => Number.isInteger(x.tension)));
});

test("runReview relative: the paragraph limit is lower, because a relative reply is longer", async () => {
  // 500 paragraphs: within the absolute limit (about 690 on the API), over the relative one (about 1,500 pairs)
  const many = Array.from({ length: 500 }, (_, i) => `Paragraph ${i + 1} has a few words in it.`).join("\n\n");
  const cfg = { ...DEFAULT_ANTHROPIC_CONFIG, apiKey: "k" };
  const http: HttpFn = async () => ({ status: 401, text: JSON.stringify({ error: { message: "stop here" } }) });
  await assert.rejects(runReview({ note: "long.md", markdown: many, scope: "note", cfg, http, scoring: "relative", force: true }), TooManyParagraphsError);
  await assert.rejects(runReview({ note: "long.md", markdown: many, scope: "note", cfg, http, force: true }), /stop here/, "absolute gets as far as the request");
});

/** an Ollama reply function that answers every pair from `truth` */
function ollamaRelative(truth: (p: number) => number): HttpFn {
  const pairs = comparisonPairs(paragraphs.map((p) => p.p));
  const content = JSON.stringify({ comparisons: answers(pairs, truth), summary: "Flat with a bump at ¶22. ¶3 needs work." });
  return async () => ({ status: 200, text: JSON.stringify({ model: "fake", message: { role: "assistant", content }, done: true, done_reason: "stop" }) });
}

test("scoringFor and toScoring: comparing is for the API and Claude Code; anything unknown is absolute", () => {
  assert.equal(scoringFor("anthropic", "relative"), "relative");
  assert.equal(scoringFor("claude_cli", "relative"), "relative");
  assert.equal(scoringFor("ollama", "relative"), "absolute");
  assert.equal(scoringFor("instant", "relative"), "absolute");
  assert.equal(scoringFor("anthropic", "absolute"), "absolute");
  assert.equal(toScoring("relative"), "relative");
  assert.equal(toScoring("loud"), "absolute");
  assert.equal(toScoring(undefined), "absolute");
});

test("plugin: the scoring setting reaches the API, and Ollama keeps scoring each paragraph", async () => {
  const pairs = comparisonPairs(paragraphs.map((p) => p.p));
  const relativeReply = JSON.stringify({ comparisons: answers(pairs, (p) => (p === 22 ? 4 : 2)), summary: "Flat with a bump at ¶22. ¶3 needs work." });
  const apiBodies: string[] = [];
  setRequestUrl(async (req) => {
    apiBodies.push(String(req.body));
    const reply = { model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text: relativeReply }], usage: { input_tokens: 10, output_tokens: 10 } };
    return { status: 200, text: JSON.stringify(reply), headers: {} };
  });
  const cloud = makePlugin({ provider: "anthropic", scoring: "relative", apiKeySecret: "anthropic", dataVersion: 2 });
  cloud.app.secretStorage.secrets.set("anthropic", "sk-ant-test");
  await cloud.plugin.onload();
  const a = markdownLeaf("en.md", khivaEn);
  await cloud.plugin.review("note", a.view.editor as never, { file: a.file } as never);
  assert.equal(apiBodies.length, 1);
  assert.match(apiBodies[0]!, /Pairs to compare \(88\)/);

  const absolute = JSON.stringify({ paragraphs: paragraphs.map((p) => ({ p: p.p, t: 2 })), summary: "Flat." });
  const ollamaBodies: string[] = [];
  setRequestUrl(async (req) => {
    ollamaBodies.push(String(req.body));
    return { status: 200, text: JSON.stringify({ model: "fake", message: { role: "assistant", content: absolute }, done: true, done_reason: "stop" }) };
  });
  const local = makePlugin({ provider: "ollama", scoring: "relative", dataVersion: 2 });
  await local.plugin.onload();
  const b = markdownLeaf("en.md", khivaEn);
  await local.plugin.review("note", b.view.editor as never, { file: b.file } as never);
  assert.equal(ollamaBodies.length, 1);
  assert.doesNotMatch(ollamaBodies[0]!, /Pairs to compare/);
});

test("panel: a compared curve says on the meta line that 3 is the note's average; a rated one does not", async () => {
  const cfg = { ...DEFAULT_OLLAMA_CONFIG, model: "fake" };
  const compared = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg, http: ollamaRelative((p) => (p === 22 ? 4 : 2)), scoring: "relative" });
  const { plugin } = makePlugin({ provider: "anthropic" });
  await plugin.onload();
  const view = new StorycraftView(new WorkspaceLeaf() as never, plugin);
  view.setSnapshot(compared);
  assert.ok(view.contentEl.querySelector(".sc-meta")?.textContent?.includes(t("metaRelative")));

  const absolute = JSON.stringify({ paragraphs: paragraphs.map((p) => ({ p: p.p, t: 2 })), summary: "Flat." });
  const rated = await runReview({
    note: "en.md",
    markdown: khivaEn,
    scope: "note",
    cfg,
    http: async () => ({ status: 200, text: JSON.stringify({ model: "fake", message: { role: "assistant", content: absolute }, done: true, done_reason: "stop" }) }),
  });
  view.setSnapshot(rated);
  assert.ok(!view.contentEl.querySelector(".sc-meta")?.textContent?.includes(t("metaRelative")));
});
