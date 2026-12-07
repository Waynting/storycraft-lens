/**
 * Validation of the model's curve reply. Tolerant where a local model is sloppy (a missing
 * closing brace, a duplicated paragraph, a score out of range), strict where it matters: the
 * curve is only usable when nearly every paragraph has a score.
 */
import { type Lang } from "./lang";
import { SUMMARY_TARGET } from "./prompt";
import { parseCurveReply } from "./schema";
import type { Paragraph } from "./segment";

export interface CurvePoint {
  p: number;
  /** 1–5; the mean, with decimals, when several runs were averaged */
  tension: number;
  /** lowest and highest score of the averaged runs (absent for a single run) */
  lo?: number;
  hi?: number;
}
export interface Curve {
  /** one per scored paragraph, in paragraph order */
  points: CurvePoint[];
  summary: string;
  /** paragraph numbers the model skipped */
  missing: number[];
  warnings: string[];
  /** number of runs averaged into this curve; absent (one run) for a single request */
  runs?: number;
}
export interface Validation {
  ok: boolean;
  error: string | null;
  curve: Curve | null;
}

/** share of paragraphs that must have a score before the curve is shown */
export const MIN_COVERAGE = 0.9;

/**
 * Close whatever the model left open. qwen3.5 in prompt mode sometimes stops right after the
 * summary's closing quote and never writes the final `}`; grammar-constrained runs never do this.
 */
export function repairJson(text: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  let out = text.replace(/,\s*$/, "");
  if (inString) out += '"';
  while (stack.length) out += stack.pop();
  return out;
}

/**
 * End index (inclusive) of the JSON value that opens with the `{` at `start`, or -1 when it never
 * closes. Brackets inside strings and escaped quotes are skipped.
 */
function matchingBrace(text: string, start: number): number {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") depth++;
    else if (ch === "}" || ch === "]") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parsesAsObject(candidate: string): Record<string, unknown> | null {
  try {
    const v: unknown = JSON.parse(candidate);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/**
 * Pull the JSON object out of a reply that may carry thinking, fences, prose or invisible
 * characters around it. Returns the best candidate text; when nothing parses, the (repaired) text
 * from the first `{`, so JSON.parse reports a useful error for the retry.
 */
export function extractJson(text: string): string {
  let t = text.replace(/\p{Cf}/gu, "");
  // reasoning models: drop <think>…</think>; a stray closing tag means everything before it was thinking
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, "");
  const strayClose = t.toLowerCase().lastIndexOf("</think>");
  if (strayClose !== -1) t = t.slice(strayClose + "</think>".length);
  t = t.replace(/<think>/gi, "").trim(); // unclosed: keep the text, the search below skips non-JSON braces
  const fence = /```(?:json)?\s*([\s\S]*?)(?:```|$)/i.exec(t);
  if (fence?.[1]?.includes("{")) t = fence[1].trim();

  let firstObject: string | null = null;
  for (let start = t.indexOf("{"); start !== -1; start = t.indexOf("{", start + 1)) {
    const end = matchingBrace(t, start);
    const candidate = end === -1 ? repairJson(t.slice(start)) : t.slice(start, end + 1);
    const obj = parsesAsObject(candidate);
    if (!obj) continue;
    if ("paragraphs" in obj || "summary" in obj) return candidate;
    firstObject ??= candidate;
  }
  if (firstObject !== null) return firstObject;
  const first = t.indexOf("{");
  return repairJson(first > 0 ? t.slice(first) : t);
}

/** how far over the upper bound a summary may run when that is the only way to end on a sentence */
const SUMMARY_TOLERANCE = 1.2;
const CLOSERS = "\"'”’」』）)]";

/**
 * Bring an over-long summary back to the length the prompt asked for (50–100 characters for
 * Chinese, 30–60 words for English). Cuts at the last sentence end at or under the upper bound;
 * if that would leave less than the lower bound, at the last sentence end within a small
 * tolerance; failing both, hard at the bound with an ellipsis. Short summaries are left alone.
 */
export function clipSummary(summary: string, lang: Lang): string {
  const s = summary.replace(/\s+/g, " ").trim();
  const zh = lang !== "en";
  const target = zh ? SUMMARY_TARGET.zh : SUMMARY_TARGET.en;
  // units: code points for Chinese, words for English
  const units = zh ? Array.from(s) : s.split(" ");
  if (units.length <= target.max) return s;
  // ends[k] = number of units up to and including a sentence end
  const ends: number[] = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i] as string;
    if (zh) {
      if (!/[。！？；!?]/.test(u)) continue;
      let j = i + 1;
      while (j < units.length && CLOSERS.includes(units[j] as string)) j++;
      ends.push(j);
    } else if (/[.!?]["'”’)\]]*$/.test(u)) {
      ends.push(i + 1);
    }
  }
  const join = (n: number): string => units.slice(0, n).join(zh ? "" : " ");
  const within = ends.filter((n) => n <= target.max);
  const best = within[within.length - 1];
  if (best !== undefined && best >= target.min) return join(best);
  const tolerated = ends.filter((n) => n > target.max && n <= Math.round(target.max * SUMMARY_TOLERANCE));
  if (tolerated.length) return join(tolerated[tolerated.length - 1] as number);
  return `${join(target.max - 1).replace(/[\s，、,;；:：]+$/, "")}…`;
}

/**
 * Common characters that exist only in Simplified Chinese: each has a different Traditional form
 * (這個們說時會對過還沒發現開關問題車門見長東為從書買賣樂習親認讓論設證該邊進遠運連選讀誰調資) and none is
 * in Big5. 与 and 么 are left out on purpose: both are also valid Traditional characters.
 */
const SIMPLIFIED_ONLY = new Set(Array.from("这个们说时会对过还没发现开关问题车门见长东为从书买卖乐习亲认让论设证该边进远运连选读谁调资"));
/** a single stray character could be a quote; two or more means the summary was written in Simplified */
const SIMPLIFIED_MIN_HITS = 2;

/** True when a summary meant to be Traditional Chinese is (mostly) written in Simplified characters. */
export function looksSimplified(text: string): boolean {
  let hits = 0;
  for (const ch of text) if (SIMPLIFIED_ONLY.has(ch) && ++hits >= SIMPLIFIED_MIN_HITS) return true;
  return false;
}

/** `¶12`, `¶ 12`, or a range `¶21–22` / `¶21-22` */
const PARA_REF_RE = /(\s?)¶\s*(\d+)(?:\s*[–—~-]\s*(\d+))?/g;

/**
 * Drop summary references to paragraphs that do not exist (the reader would click or look for a
 * ¶ that is not there). A range is kept only when both ends exist. Returns the cleaned text and
 * the bad numbers, for a warning; a retry is not worth its cost for this.
 */
export function dropInvalidRefs(summary: string, known: Set<number>): { text: string; invalid: number[] } {
  const invalid: number[] = [];
  const text = summary.replace(PARA_REF_RE, (whole, _space: string, a: string, b: string | undefined) => {
    const bad = [Number(a), ...(b === undefined ? [] : [Number(b)])].filter((n) => !known.has(n));
    if (bad.length === 0) return whole;
    invalid.push(...bad);
    return "";
  });
  if (invalid.length === 0) return { text: summary, invalid };
  const tidy = text
    .replace(/[（(]\s*[)）]/g, "") // "(¶99)" left as "()"
    .replace(/\s+([,.;:!?，。；：！？、])/g, "$1")
    .replace(/([，。；：！？、（「])\s+/g, "$1")
    .replace(/、([，。；！？])/g, "$1")
    .replace(/\s{2,}/g, " ")
    .trim();
  return { text: tidy, invalid };
}

export function validateCurve(raw: unknown, paragraphs: Paragraph[], lang: Lang, opts: { allowEmptySummary?: boolean; lastAttempt?: boolean } = {}): Validation {
  const parsed = parseCurveReply(raw);
  if (!parsed.success) return { ok: false, error: `${parsed.error.path}: ${parsed.error.message}`, curve: null };
  const lastAttempt = opts.lastAttempt ?? opts.allowEmptySummary ?? false;
  // an empty summary earns a retry, but on the last attempt good scores are still worth showing
  if (parsed.data.summary.trim() === "" && !lastAttempt) {
    const target = lang === "en" ? `${SUMMARY_TARGET.en.min}–${SUMMARY_TARGET.en.max} words` : `${SUMMARY_TARGET.zh.min}–${SUMMARY_TARGET.zh.max} characters`;
    return { ok: false, error: `summary: empty; write a summary of ${target}`, curve: null };
  }
  // same for a Traditional Chinese piece summarised in Simplified (small local models do this)
  const simplified = lang === "zh-Hant" && looksSimplified(parsed.data.summary);
  if (simplified && !lastAttempt) {
    return { ok: false, error: "summary: written in Simplified Chinese; write it in Traditional Chinese (繁體中文)", curve: null };
  }
  const known = new Set(paragraphs.map((p) => p.p));
  const seen = new Map<number, number>();
  const warnings: string[] = [];
  let unknown = 0;
  let clamped = 0;
  for (const pt of parsed.data.paragraphs) {
    if (!known.has(pt.p)) {
      unknown++;
      continue;
    }
    if (seen.has(pt.p)) continue;
    const t = Math.round(pt.t);
    const bounded = Math.min(5, Math.max(1, t));
    if (bounded !== t) clamped++;
    seen.set(pt.p, bounded);
  }
  if (unknown) warnings.push(`${unknown} entries pointed at paragraphs that do not exist`);
  if (clamped) warnings.push(`${clamped} scores were outside 1–5 and were clamped`);
  if (seen.size < parsed.data.paragraphs.length - unknown) warnings.push("duplicate paragraph numbers; the first score was kept");
  const missing = paragraphs.map((p) => p.p).filter((p) => !seen.has(p));
  const coverage = paragraphs.length ? seen.size / paragraphs.length : 0;
  if (coverage < MIN_COVERAGE) {
    return { ok: false, error: `only ${seen.size} of ${paragraphs.length} paragraphs have a score (missing ¶${missing.slice(0, 10).join(", ¶")}${missing.length > 10 ? "…" : ""})`, curve: null };
  }
  const points = paragraphs.filter((p) => seen.has(p.p)).map((p) => ({ p: p.p, tension: seen.get(p.p) as number }));
  const distinct = new Set(points.map((x) => x.tension)).size;
  if (points.length >= 6 && distinct === 1) warnings.push("every paragraph got the same score");
  if (parsed.data.summary.trim() === "") warnings.push("the summary was empty");
  if (simplified) warnings.push("the summary is in Simplified Chinese");
  const refs = dropInvalidRefs(parsed.data.summary, known);
  if (refs.invalid.length) warnings.push(`the summary cited ¶${refs.invalid.join(", ¶")}, which do not exist; removed`);
  return { ok: true, error: null, curve: { points, summary: clipSummary(refs.text, lang), missing, warnings } };
}
