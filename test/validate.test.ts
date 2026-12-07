import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { detectLanguage } from "../src/lang";
import { noteSlug } from "../src/log";
import { upgradeSnapshot } from "../src/review";
import { segment } from "../src/segment";
import { clipSummary, dropInvalidRefs, extractJson, looksSimplified, repairJson, validateCurve } from "../src/validate";
import { mockCurve } from "./fixtures/mock-curve";

const here = dirname(fileURLToPath(import.meta.url));
const khiva = readFileSync(join(here, "fixtures", "khiva.md"), "utf8");
const khivaEn = readFileSync(join(here, "fixtures", "khiva-en.md"), "utf8");

test("repairJson: closes the brace qwen3.5 forgets after the summary", () => {
  const cut = '{"paragraphs":[{"p":1,"t":2},{"p":2,"t":3}], "summary":"Rises, then falls."';
  assert.deepEqual(JSON.parse(repairJson(cut)), { paragraphs: [{ p: 1, t: 2 }, { p: 2, t: 3 }], summary: "Rises, then falls." });
});

test("repairJson: closes an open string and nested arrays, ignores brackets inside strings", () => {
  const cut = '{"paragraphs":[{"p":1,"t":2}],"summary":"a ] b } c';
  assert.deepEqual(JSON.parse(repairJson(cut)), { paragraphs: [{ p: 1, t: 2 }], summary: "a ] b } c" });
  const cut2 = '{"paragraphs":[{"p":1,"t":2},{"p":2,"t":3';
  assert.deepEqual(JSON.parse(repairJson(cut2)), { paragraphs: [{ p: 1, t: 2 }, { p: 2, t: 3 }], });
  assert.equal(repairJson('{"a":1}'), '{"a":1}');
});

test("extractJson: strips fences, prose and invisible characters", () => {
  const reply = 'Sure!\n```json\n{"paragraphs":[{"p":1,"t":2}],​"summary":"ok"}\n```\nDone.';
  assert.deepEqual(JSON.parse(extractJson(reply)), { paragraphs: [{ p: 1, t: 2 }], summary: "ok" });
  assert.deepEqual(JSON.parse(extractJson('text before {"paragraphs":[],"summary":"x"}')), { paragraphs: [], summary: "x" });
});

test("extractJson: skips <think> blocks, closed, unclosed or with only the closing tag", () => {
  const body = '{"paragraphs":[{"p":1,"t":2}],"summary":"ok"}';
  const want = { paragraphs: [{ p: 1, t: 2 }], summary: "ok" };
  assert.deepEqual(JSON.parse(extractJson(`<think>use {p,t} pairs</think>\n${body}`)), want);
  assert.deepEqual(JSON.parse(extractJson(`<think>use {p,t} pairs, e.g. {"p":1,"t":3}\n${body}`)), want); // never closed
  assert.deepEqual(JSON.parse(extractJson(`I should use {p,t}.</think>\n${body}`)), want); // opening tag missing
  assert.deepEqual(JSON.parse(extractJson(`<think>maybe {"summary": "draft"} first?</think>\n\`\`\`json\n${body}\n\`\`\``)), want);
});

test("extractJson: cuts at the matching brace, so trailing prose with braces does not break parsing", () => {
  const body = '{"paragraphs":[{"p":1,"t":2}],"summary":"a } in \\"quotes\\" {"}';
  const want = { paragraphs: [{ p: 1, t: 2 }], summary: 'a } in "quotes" {' };
  assert.deepEqual(JSON.parse(extractJson(`${body}\nHope this helps!`)), want);
  assert.deepEqual(JSON.parse(extractJson(`${body}\nNote: {p} is the paragraph.`)), want);
  assert.deepEqual(JSON.parse(extractJson(`Here: ${body} Done {}`)), want);
  // truncated replies are still repaired
  assert.deepEqual(JSON.parse(extractJson('Sure: {"paragraphs":[{"p":1,"t":2}],"summary":"x"')), { paragraphs: [{ p: 1, t: 2 }], summary: "x" });
  // nothing usable: the text from the first brace comes back, so JSON.parse reports why
  assert.throws(() => JSON.parse(extractJson("no json here {oops")));
});

test("validateCurve: a complete reply gives one point per paragraph in order", () => {
  const seg = segment(khiva);
  const v = validateCurve(mockCurve(seg), seg.paragraphs, "zh-Hant");
  assert.equal(v.ok, true);
  assert.equal(v.curve?.points.length, 34);
  assert.deepEqual(v.curve?.points.map((p) => p.p), seg.paragraphs.map((p) => p.p));
  assert.deepEqual(v.curve?.missing, []);
  assert.equal(v.curve?.warnings.length, 0);
});

test("validateCurve: clamps scores, keeps the first duplicate, drops unknown paragraphs, reports gaps", () => {
  const seg = segment(khiva);
  const reply = mockCurve(seg);
  reply.paragraphs[0] = { p: 1, t: 9 };
  reply.paragraphs.push({ p: 2, t: 5 }); // duplicate: ignored, the first score stays
  reply.paragraphs.push({ p: 99, t: 3 }); // unknown: dropped
  reply.paragraphs.splice(10, 1); // ¶11 missing
  const v = validateCurve(reply, seg.paragraphs, "zh-Hant");
  assert.equal(v.ok, true);
  assert.equal(v.curve?.points[0]?.tension, 5);
  assert.equal(v.curve?.points.find((p) => p.p === 2)?.tension, reply.paragraphs[1]?.t);
  assert.deepEqual(v.curve?.missing, [11]);
  assert.equal(v.curve?.points.length, 33);
  assert.ok(v.curve?.warnings.some((w) => /clamped/.test(w)));
  assert.ok(v.curve?.warnings.some((w) => /duplicate/.test(w)));
  assert.ok(v.curve?.warnings.some((w) => /do not exist/.test(w)));
});

test("validateCurve: too many missing paragraphs is a failure (so the review retries)", () => {
  const seg = segment(khiva);
  const reply = mockCurve(seg);
  reply.paragraphs = reply.paragraphs.slice(0, 20);
  const v = validateCurve(reply, seg.paragraphs, "zh-Hant");
  assert.equal(v.ok, false);
  assert.match(v.error ?? "", /20 of 34/);
  assert.equal(validateCurve({ summary: "x" }, seg.paragraphs, "zh-Hant").ok, false);
  assert.equal(validateCurve({ paragraphs: "no", summary: "x" }, seg.paragraphs, "zh-Hant").ok, false);
});

test("validateCurve: a flat curve is kept but flagged", () => {
  const seg = segment(khiva);
  const reply = { paragraphs: seg.paragraphs.map((p) => ({ p: p.p, t: 2 })), summary: "平。" };
  const v = validateCurve(reply, seg.paragraphs, "zh-Hant");
  assert.equal(v.ok, true);
  assert.ok(v.curve?.warnings.some((w) => /same score/.test(w)));
});

test("clipSummary: cuts an over-long summary at a sentence boundary, in both languages", () => {
  const boundary = clipSummary("句".repeat(70) + "。" + "長".repeat(80) + "。", "zh-Hant");
  assert.equal(Array.from(boundary).length, 71);
  assert.ok(boundary.endsWith("。"));
  const noBoundary = clipSummary("長".repeat(150), "zh-Hant");
  assert.equal(Array.from(noBoundary).length, 100);
  assert.ok(noBoundary.endsWith("…"));
  assert.equal(clipSummary("短。", "zh-Hant"), "短。");
  const en = clipSummary(`${"word ".repeat(70)}end. ${"more ".repeat(40)}tail.`, "en");
  assert.equal(en.split(" ").length, 71); // the only sentence end within the 20% tolerance
  assert.ok(en.endsWith("end."));
  assert.equal(clipSummary("Short.  Two   sentences.", "en"), "Short. Two sentences.");
});

test("clipSummary: acts above the spec's upper bound (100 字 / 60 words) and keeps every sentence that fits", () => {
  // 3 sentences of 40 字: the first two fit under 100, the clip keeps both rather than only the first
  const s40 = (c: string) => c.repeat(39) + "。";
  const three = clipSummary(s40("甲") + s40("乙") + s40("丙"), "zh-Hant");
  assert.equal(three, s40("甲") + s40("乙"));
  // 101–120 字 used to pass untouched; now it is clipped to the last sentence end ≤ 100
  const over = clipSummary("句".repeat(59) + "。" + "長".repeat(49) + "。", "zh-Hant"); // 110 字
  assert.equal(Array.from(over).length, 60);
  // closing quote after the full stop stays with its sentence
  const quoted = clipSummary("他說「" + "好".repeat(60) + "。」" + "長".repeat(60) + "。", "zh-Hant");
  assert.ok(quoted.endsWith("。」"), quoted);
  // first sentence too short to stand alone and the second ends a little over 100: keep both
  const shortFirst = clipSummary("短句。" + "長".repeat(105) + "。", "zh-Hant");
  assert.equal(Array.from(shortFirst).length, 109);
  // within the spec nothing changes
  const ok = "張".repeat(99) + "。";
  assert.equal(clipSummary(ok, "zh-Hant"), ok);
  const enThree = clipSummary(`${"a ".repeat(24)}one. ${"b ".repeat(24)}two. ${"c ".repeat(24)}three.`, "en");
  assert.equal(enThree.split(" ").length, 50);
  assert.ok(enThree.endsWith("two."));
});

test("validateCurve: an empty summary fails so the review retries; a long one is clipped, not failed", () => {
  const seg = segment(khiva);
  const empty = validateCurve({ ...mockCurve(seg), summary: "  \n " }, seg.paragraphs, "zh-Hant");
  assert.equal(empty.ok, false);
  assert.match(empty.error ?? "", /^summary: empty/);
  assert.match(empty.error ?? "", /50–100/);
  const enEmpty = validateCurve({ ...mockCurve(segment(khivaEn)), summary: "" }, segment(khivaEn).paragraphs, "en");
  assert.match(enEmpty.error ?? "", /30–60 words/);
  const long = validateCurve({ ...mockCurve(seg), summary: "句".repeat(70) + "。" + "長".repeat(80) + "。" }, seg.paragraphs, "zh-Hant");
  assert.equal(long.ok, true);
  assert.equal(Array.from(long.curve?.summary ?? "").length, 71);
});

test("validateCurve: numbers sent as strings are accepted, non-numeric strings are not", () => {
  const seg = segment(khiva);
  const reply = mockCurve(seg);
  const quoted = { ...reply, paragraphs: reply.paragraphs.map((x) => ({ p: String(x.p), t: ` ${x.t} ` })) };
  const v = validateCurve(quoted, seg.paragraphs, "zh-Hant");
  assert.equal(v.ok, true, v.error ?? "");
  assert.deepEqual(v.curve?.points.map((x) => x.tension), reply.paragraphs.map((x) => x.t));
  const bad = validateCurve({ ...reply, paragraphs: [{ p: "one", t: 2 }, ...reply.paragraphs.slice(1)] }, seg.paragraphs, "zh-Hant");
  assert.equal(bad.ok, false);
  assert.match(bad.error ?? "", /^paragraphs\.0\.p: expected a number/);
  const badT = validateCurve({ ...reply, paragraphs: [{ p: 1, t: "high" }] }, seg.paragraphs, "zh-Hant");
  assert.match(badT.error ?? "", /^paragraphs\.0\.t: /);
  const frac = validateCurve({ ...reply, paragraphs: [{ p: "1.5", t: 2 }] }, seg.paragraphs, "zh-Hant");
  assert.match(frac.error ?? "", /^paragraphs\.0\.p: expected an integer/);
  assert.match(validateCurve(null, seg.paragraphs, "zh-Hant").error ?? "", /^root: /);
  assert.match(validateCurve({ paragraphs: [] }, seg.paragraphs, "zh-Hant").error ?? "", /^summary: expected a string/);
});

test("detectLanguage: Traditional, Simplified and English notes", () => {
  assert.equal(detectLanguage(khiva), "zh-Hant");
  assert.equal(detectLanguage(khivaEn), "en");
  assert.equal(detectLanguage("这个说法对我们来说还会有时间问题，开发经过几个月。"), "zh-Hans");
  assert.equal(detectLanguage("Mostly English with one name, 希瓦, in it."), "en");
  assert.equal(detectLanguage(""), "en");
});

test("detectLanguage: short Chinese with Latin names or a URL stays Chinese", () => {
  assert.equal(detectLanguage("今天在 Khiva 遇到一群小孩，參考 https://en.wikipedia.org/wiki/Itchan_Kala_fortress_walls 這頁。"), "zh-Hant");
  assert.equal(detectLanguage("我用 Obsidian 寫 Storycraft Lens 的設定。"), "zh-Hant");
  assert.equal(detectLanguage("見 [維基百科](https://en.wikipedia.org/wiki/Khiva_and_the_old_town) 與 ![[IMG_20260622_114251_original.jpg]]。"), "zh-Hant");
  assert.equal(detectLanguage("联系 someone.long.name@example-domain.com 说明。"), "zh-Hans");
  assert.equal(detectLanguage("We met the kids by the west gate of Itchan Kala, 希瓦."), "en");
});

test("noteSlug: folder names keep CJK and drop path separators and punctuation", () => {
  assert.equal(noteSlug("烏茲別克軼事之二：在希瓦遇到的小孩們.md"), "烏茲別克軼事之二-在希瓦遇到的小孩們");
  assert.equal(noteSlug("Drafts/My Note? v2.md"), "my-note-v2");
});

test("upgradeSnapshot: a v0.1 full-report snapshot still yields a curve and a summary", () => {
  const seg = segment(khiva);
  const v1 = {
    version: 1,
    ts: "2026-11-22T13:54:05.418Z",
    note: "khiva.md",
    scope: { kind: "note", heading: null },
    provider: "ollama",
    schema_mode: "prompt",
    model: "qwen3.5:9b",
    effort: null,
    sections: seg.sections,
    paragraphs: seg.paragraphs,
    words: seg.words,
    prompt: { system: "", user: "" },
    response_text: "{}",
    attempts: 1,
    attempt_errors: [],
    validation: { ok: true, report: { overview: "總評。", paragraphs: seg.paragraphs.map((p) => ({ p: p.p, tension: 2 })) } },
    usage: { input_tokens: 1, output_tokens: 1 },
    cost_usd: 0,
    duration_ms: 1,
  };
  const up = upgradeSnapshot(v1);
  assert.equal(up?.version, 2);
  assert.equal(up?.lang, "zh-Hant");
  assert.equal(up?.curve?.points.length, 34);
  assert.equal(up?.curve?.summary, "總評。");
  assert.equal(upgradeSnapshot({ version: 7 }), null);
  assert.equal(upgradeSnapshot(null), null);
});

test("validateCurve: on the last attempt an empty summary keeps the curve and leaves a warning", () => {
  const seg = segment(khiva);
  const v = validateCurve({ ...mockCurve(seg), summary: " " }, seg.paragraphs, "zh-Hant", { allowEmptySummary: true });
  assert.equal(v.ok, true);
  assert.equal(v.curve?.points.length, seg.paragraphs.length);
  assert.equal(v.curve?.summary, "");
  assert.ok(v.curve?.warnings.includes("the summary was empty"));
});

test("validateCurve: summary references to paragraphs that do not exist are dropped with a warning", () => {
  const seg = segment(khiva); // 34 paragraphs
  const v = validateCurve({ ...mockCurve(seg), summary: "張力在 ¶21–22 升到最高，¶99 之後落回。最該修的是 ¶31（¶40）。" }, seg.paragraphs, "zh-Hant");
  assert.equal(v.ok, true);
  assert.equal(v.curve?.summary, "張力在 ¶21–22 升到最高，之後落回。最該修的是 ¶31。");
  assert.ok(v.curve?.warnings.some((w) => /¶99, ¶40/.test(w) && /do not exist/.test(w)), v.curve?.warnings.join(" | "));
  // valid references leave the summary and the warnings untouched
  const ok = validateCurve(mockCurve(seg), seg.paragraphs, "zh-Hant");
  assert.equal(ok.curve?.summary, mockCurve(seg).summary);
  assert.ok(!ok.curve?.warnings.some((w) => /cited/.test(w)));
});

test("dropInvalidRefs: ranges need both ends; English punctuation is tidied", () => {
  const known = new Set([1, 2, 3, 4, 5]);
  assert.deepEqual(dropInvalidRefs("Peaks at ¶3, then fix ¶9.", known), { text: "Peaks at ¶3, then fix.", invalid: [9] });
  assert.deepEqual(dropInvalidRefs("Rises over ¶4-7 and ¶2–3.", known), { text: "Rises over and ¶2–3.", invalid: [7] });
  assert.deepEqual(dropInvalidRefs("All fine at ¶ 5.", known), { text: "All fine at ¶ 5.", invalid: [] });
});

test("looksSimplified: two or more Simplified-only characters", () => {
  assert.equal(looksSimplified("张力在这个段落升到最高，还没发现问题。"), true);
  assert.equal(looksSimplified("張力在這個段落升到最高，還沒發現問題。"), false);
  assert.equal(looksSimplified("張力在這個段落升到最高，只有一个字是簡體。"), false); // one stray character
  assert.equal(looksSimplified("與其說是衝突，不如說是什麼也沒說。"), false); // 與/麼 forms; 与 and 么 are not in the list
  assert.equal(looksSimplified("The tension rises at ¶21."), false);
});

test("validateCurve: a Simplified Chinese summary for a zh-Hant piece earns a retry; on the last attempt it is kept with a warning", () => {
  const seg = segment(khiva);
  const reply = { ...mockCurve(seg), summary: "张力从平缓的开场逐步升到高点，再快速落回。最该修的是 ¶1 的静态介绍，这里没有冲突。" };
  const first = validateCurve(reply, seg.paragraphs, "zh-Hant");
  assert.equal(first.ok, false);
  assert.match(first.error ?? "", /Simplified Chinese/);
  const last = validateCurve(reply, seg.paragraphs, "zh-Hant", { lastAttempt: true });
  assert.equal(last.ok, true);
  assert.ok(last.curve?.warnings.includes("the summary is in Simplified Chinese"));
  // a zh-Hans piece may of course be summarised in Simplified
  assert.equal(validateCurve(reply, seg.paragraphs, "zh-Hans").ok, true);
});
