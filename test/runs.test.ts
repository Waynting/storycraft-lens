/**
 * Several runs averaged into one curve: the API takes no temperature, so a paragraph's score can
 * move by a point between two runs. The curve is the mean, each point carries the lowest and
 * highest score, and the panel draws that spread as a band.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { t } from "../src/i18n";
import { reviewEvent, runSpread } from "../src/log";
import { DEFAULT_ANTHROPIC_CONFIG, DEFAULT_OLLAMA_CONFIG, type HttpFn, type HttpRequest } from "../src/provider";
import { combineCurves, runReview } from "../src/review";
import { segment } from "../src/segment";
import type { Curve } from "../src/validate";
import { StorycraftView } from "../src/view";
import { makePlugin, markdownLeaf } from "./helpers/app";
import { type RequestUrlParam, setRequestUrl, WorkspaceLeaf } from "./stubs/obsidian";

const here = dirname(fileURLToPath(import.meta.url));
const khivaEn = readFileSync(join(here, "fixtures", "khiva-en.md"), "utf8");
const paragraphs = segment(khivaEn).paragraphs;
const n = paragraphs.length;

/** a reply scoring every paragraph `base`, except the paragraphs in `bump`, which get base + 1 */
function scores(base: number, bump: number[] = []): { p: number; t: number }[] {
  return paragraphs.map((p) => ({ p: p.p, t: bump.includes(p.p) ? base + 1 : base }));
}

function anthropicHttp(replies: unknown[], calls: HttpRequest[] = []): HttpFn {
  return async (req) => {
    calls.push(req);
    const reply = replies.shift();
    if (reply instanceof Error) throw reply;
    if (typeof reply === "number") return { status: reply, text: JSON.stringify({ error: { message: "overloaded" } }) };
    return {
      status: 200,
      text: JSON.stringify({ model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(reply) }], usage: { input_tokens: 1000, output_tokens: 100 } }),
    };
  };
}
const api = { ...DEFAULT_ANTHROPIC_CONFIG, apiKey: "k" };

function curve(points: [number, number][], summary: string): Curve {
  return { points: points.map(([p, tension]) => ({ p, tension })), summary, missing: [], warnings: [] };
}

test("combineCurves: mean with lo/hi per paragraph, missing only when no run scored it, summary from the closest run", () => {
  const paras = [1, 2, 3, 4].map((p) => ({ p })) as never;
  const a = curve([[1, 1], [2, 3], [3, 4]], "A");
  const b = curve([[1, 1], [2, 2], [3, 5]], "B");
  const c = curve([[1, 2], [2, 3], [3, 4]], "C");
  const { curve: out, chosen } = combineCurves([a, b, c], paras);
  assert.deepEqual(out.points, [
    { p: 1, tension: 1.33, lo: 1, hi: 2 },
    { p: 2, tension: 2.67, lo: 2, hi: 3 },
    { p: 3, tension: 4.33, lo: 4, hi: 5 },
  ]);
  assert.deepEqual(out.missing, [4]);
  assert.equal(out.runs, 3);
  // A is 0.33 + 0.33 + 0.33 off the mean on average; B 0.33 + 0.67 + 0.67; C 0.67 + 0.33 + 0.33
  assert.equal(chosen, 0);
  assert.equal(out.summary, "A");
});

test("runReview with 3 runs on the API: three requests at once, an averaged curve, costs added up", async () => {
  const calls: HttpRequest[] = [];
  const replies = [
    { paragraphs: scores(2), summary: "Flat at two. ¶3 needs work." },
    { paragraphs: scores(2, [5]), summary: "Mostly two. ¶5 needs work." },
    { paragraphs: scores(2, [5, 9]), summary: "Two, rising at ¶9." },
  ];
  const statuses: string[] = [];
  const snap = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: api, http: anthropicHttp(replies, calls), runs: 3, onStatus: (m) => statuses.push(m) });
  assert.equal(calls.length, 3);
  assert.equal(snap.curve?.runs, 3);
  assert.equal(snap.curve?.points.length, n);
  const p5 = snap.curve?.points.find((x) => x.p === 5);
  assert.deepEqual(p5, { p: 5, tension: 2.67, lo: 2, hi: 3 });
  const p1 = snap.curve?.points.find((x) => x.p === 1);
  assert.deepEqual(p1, { p: 1, tension: 2, lo: 2, hi: 2 });
  assert.equal(snap.curve?.summary, "Mostly two. ¶5 needs work.", "the run closest to the average");
  assert.equal(snap.run_details?.length, 3);
  assert.equal(snap.usage.input_tokens, 3000);
  assert.ok(Math.abs(snap.cost_usd - 3 * (1000 * 0.1 + 100 * 0.5) / 1e6) < 1e-9);
  assert.equal(snap.attempts, 3);
  assert.ok(statuses.some((m) => m.includes("3")), statuses.join(" | "));

  const event = reviewEvent(snap);
  assert.ok(event.type === "review");
  assert.equal(event.runs, 3);
  assert.equal(event.run_spread, runSpread(snap));
  assert.ok(event.run_spread > 0 && event.run_spread < 0.1);
});

test("runReview with 3 runs: one run failing at the provider still gives a curve of the other two", async () => {
  const replies = [{ paragraphs: scores(2), summary: "A." }, new Error("socket hang up"), new Error("socket hang up"), { paragraphs: scores(3), summary: "B." }];
  const snap = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: api, http: anthropicHttp(replies), runs: 3 });
  assert.ok(snap.curve);
  assert.ok((snap.curve.runs ?? 1) <= 3);
  assert.equal(snap.run_details?.length, 3);
});

test("runReview with 3 runs: when every run fails at the provider, the first error is thrown", async () => {
  const http: HttpFn = async () => ({ status: 401, text: JSON.stringify({ error: { message: "invalid x-api-key" } }) });
  await assert.rejects(runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: api, http, runs: 3 }), /401/);
});

test("runReview: runs is clamped to 1–5, and one run leaves the snapshot as before", async () => {
  const calls: HttpRequest[] = [];
  const many = Array.from({ length: 10 }, () => ({ paragraphs: scores(2), summary: "Flat." }));
  const five = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: api, http: anthropicHttp(many, calls), runs: 50 });
  assert.equal(calls.length, 5);
  assert.equal(five.curve?.runs, 5);
  const one = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: api, http: anthropicHttp([{ paragraphs: scores(2), summary: "Flat." }]) });
  assert.equal(one.curve?.runs, undefined);
  assert.equal(one.run_details, undefined);
  assert.equal(one.curve?.points[0]?.lo, undefined);
});

test("runReview with 2 runs on Ollama: one after the other", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const content = JSON.stringify({ paragraphs: scores(2), summary: "Flat." });
  const http: HttpFn = async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await new Promise((r) => setImmediate(r));
    inFlight--;
    return { status: 200, text: JSON.stringify({ model: "fake", message: { role: "assistant", content }, done: true, done_reason: "stop" }) };
  };
  const snap = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: { ...DEFAULT_OLLAMA_CONFIG, model: "fake" }, http, runs: 2 });
  assert.equal(maxInFlight, 1);
  assert.equal(snap.curve?.runs, 2);
});

test("panel: an averaged curve draws the spread band instead of the area, with the range in the tooltip", async () => {
  const replies = [
    { paragraphs: scores(2), summary: "A." },
    { paragraphs: scores(2, [5]), summary: "B." },
    { paragraphs: scores(2, [5]), summary: "C." },
  ];
  const snap = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: api, http: anthropicHttp(replies), runs: 3 });
  const { plugin } = makePlugin({ provider: "anthropic" });
  await plugin.onload();
  const view = new StorycraftView(new WorkspaceLeaf() as never, plugin);
  view.setSnapshot(snap);
  const el = view.contentEl;
  assert.equal(el.querySelectorAll(".sc-band").length, 1);
  assert.equal(el.querySelectorAll(".sc-area").length, 0);
  const titles = Array.from(el.querySelectorAll(".sc-hit title")).map((x) => x.textContent);
  assert.equal(titles[4], t("tooltipRuns", { p: 5, t: "2.7", lo: 2, hi: 3 }));
  assert.equal(titles[0], t("tooltipRuns", { p: 1, t: "2", lo: 2, hi: 2 }));
  assert.ok(el.querySelector(".sc-meta")?.textContent?.includes(t("metaRuns", { n: 3 })));

  // a single run keeps the area and the plain tooltip
  const single = await runReview({ note: "en.md", markdown: khivaEn, scope: "note", cfg: api, http: anthropicHttp([{ paragraphs: scores(2), summary: "A." }]) });
  view.setSnapshot(single);
  assert.equal(el.querySelectorAll(".sc-band").length, 0);
  assert.ok(el.querySelectorAll(".sc-area").length >= 1);
  assert.equal(el.querySelector(".sc-hit title")?.textContent, t("tooltip", { p: 1, t: "2" }));
});

test("plugin: the runs setting applies to the API engine only", async () => {
  const content = JSON.stringify({ paragraphs: scores(2), summary: "Flat." });
  const ollamaCalls: RequestUrlParam[] = [];
  setRequestUrl(async (req) => {
    ollamaCalls.push(req);
    return { status: 200, text: JSON.stringify({ model: "fake", message: { role: "assistant", content }, done: true, done_reason: "stop" }) };
  });
  const local = makePlugin({ provider: "ollama", runs: 3, dataVersion: 2 });
  await local.plugin.onload();
  const a = markdownLeaf("en.md", khivaEn);
  await local.plugin.review("note", a.view.editor as never, { file: a.file } as never);
  assert.equal(ollamaCalls.length, 1, "Ollama runs once at temperature 0");

  const apiCalls: RequestUrlParam[] = [];
  const reply = { model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text: content }], usage: { input_tokens: 10, output_tokens: 10 } };
  setRequestUrl(async (req) => {
    apiCalls.push(req);
    return { status: 200, text: JSON.stringify(reply), headers: {} };
  });
  const cloud = makePlugin({ provider: "anthropic", runs: 3, apiKeySecret: "anthropic", dataVersion: 2 });
  cloud.app.secretStorage.secrets.set("anthropic", "sk-ant-test");
  await cloud.plugin.onload();
  const b = markdownLeaf("en.md", khivaEn);
  await cloud.plugin.review("note", b.view.editor as never, { file: b.file } as never);
  assert.equal(apiCalls.length, 3);
  assert.equal(apiCalls[0]!.headers?.["x-api-key"], "sk-ant-test", "the key comes from the keychain");
});
