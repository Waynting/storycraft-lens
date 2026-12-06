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
  tension: number;
}
export interface Curve {
  /** one per scored paragraph, in paragraph order */
  points: CurvePoint[];
  summary: string;
  /** paragraph numbers the model skipped */
  missing: number[];
  warnings: string[];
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
    } else if (/[.!?][\"'”’)\]]*$/.test(u)) {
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

export function validateCurve(raw: unknown, paragraphs: Paragraph[], lang: Lang, opts: { allowEmptySummary?: boolean } = {}): Validation {
  const parsed = parseCurveReply(raw);
  if (!parsed.success) return { ok: false, error: `${parsed.error.path}: ${parsed.error.message}`, curve: null };
  // an empty summary earns a retry, but on the last attempt good scores are still worth showing
  if (parsed.data.summary.trim() === "" && !opts.allowEmptySummary) {
    const target = lang === "en" ? `${SUMMARY_TARGET.en.min}–${SUMMARY_TARGET.en.max} words` : `${SUMMARY_TARGET.zh.min}–${SUMMARY_TARGET.zh.max} characters`;
    return { ok: false, error: `summary: empty; write a summary of ${target}`, curve: null };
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
  return { ok: true, error: null, curve: { points, summary: clipSummary(parsed.data.summary, lang), missing, warnings } };
}
