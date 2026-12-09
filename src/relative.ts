/**
 * Relative scoring. Instead of rating every paragraph on its own 1–5 scale, the model compares
 * pairs of paragraphs ("which one makes the reader want to know what happens next more?"), and a
 * Bradley–Terry fit turns those comparisons into one score per paragraph.
 *
 * The pairs are fixed by position: each paragraph against its neighbour, against the paragraph two
 * further on, and against one about a third of the piece away, so distant parts of the note are
 * compared too. That is about three comparisons per paragraph, one request, a few hundred output
 * tokens. Ties count as half a win each.
 *
 * Models lean towards one position in a pair: qwen3.5:9b called the second paragraph more tense
 * so often that, with every pair shown earlier-first, the fitted curve climbed steadily from the
 * first paragraph to the last. So each paragraph is shown first about as often as second (see
 * comparisonPairs), and the fit carries an order term (how much being shown first helps) that
 * absorbs the lean instead of the scores.
 *
 * The scores are relative to the note itself: 3 is the note's own average, and a paragraph that
 * wins all its comparisons ends near 5. A note the model finds even throughout stays near 3.
 */
import type { Lang } from "./lang";
import type { ProviderKind } from "./provider";
import { SUMMARY_TARGET } from "./prompt";
import type { Paragraph } from "./segment";
import { clipSummary, type Curve, type CurvePoint, dropInvalidRefs, looksSimplified, type Validation } from "./validate";

export type Scoring = "absolute" | "relative";

/**
 * Engines the settings let compare paragraphs: the API and Claude Code. qwen3.5:9b on Ollama gave a
 * relative curve with no relation to the stronger model's (Spearman 0.01 / -0.04, docs/DEVELOPMENT.md),
 * and Instant has no model. The Node scripts can still run any model engine relative, to measure it.
 */
export const RELATIVE_ENGINES: readonly ProviderKind[] = ["anthropic", "claude_cli"];

/** a scoring choice from a control or saved data; anything unknown is the default, absolute */
export function toScoring(value: unknown): Scoring {
  return value === "relative" ? "relative" : "absolute";
}

/** the scoring a run on this engine uses, given the setting: engines outside RELATIVE_ENGINES always score absolutely */
export function scoringFor(kind: ProviderKind, chosen: Scoring): Scoring {
  return chosen === "relative" && RELATIVE_ENGINES.includes(kind) ? "relative" : "absolute";
}
/** two paragraph numbers in the order they are shown to the model */
export type Pair = [number, number];

/** one judged pair, `a` the paragraph shown first: `s` is 1 when `a` has more tension, 0 when `b` has, 0.5 for about the same */
export interface Comparison {
  a: number;
  b: number;
  s: number;
}

/** where a relative score sits when the paragraph is level with the note's average */
export const RELATIVE_CENTER = 3;
/** share of the requested pairs that must be answered before the curve is drawn */
export const MIN_PAIR_COVERAGE = 0.9;
/** prior standard deviation of a paragraph's strength (log-odds); keeps a paragraph that wins every comparison finite */
const PRIOR_SD = 1.5;
/** prior standard deviation of the order term */
const ORDER_PRIOR_SD = 1;

/**
 * The pairs to compare, listed by their earlier paragraph: neighbours, paragraphs two apart, and a
 * long jump of about a third of the piece (at least 3). For four paragraphs or fewer that is every
 * pair.
 *
 * The order each pair is shown in is chosen so that every paragraph is shown first about as often
 * as second: neighbours earlier-first, paragraphs two apart later-first, and each chain of long
 * jumps (i, i+L, i+2L…) one way or the other, alternating between chains. Then a model that simply
 * prefers one position learns nothing about any paragraph, and the order term takes up the lean.
 */
export function comparisonPairs(ps: number[]): Pair[] {
  const n = ps.length;
  const long = Math.max(3, Math.round(n / 3));
  const seen = new Set<string>();
  const out: { pair: Pair; first: number; second: number }[] = [];
  const add = (i: number, j: number, earlierFirst: boolean): void => {
    if (j >= n) return;
    const a = ps[i] as number;
    const b = ps[j] as number;
    const key = `${a},${b}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ pair: earlierFirst ? [a, b] : [b, a], first: a, second: b });
  };
  for (let i = 0; i < n; i++) add(i, i + 1, true);
  for (let i = 0; i < n; i++) add(i, i + 2, false);
  for (let i = 0; i < n; i++) add(i, i + long, (i % long) % 2 === 0);
  return out.sort((x, y) => x.first - y.first || x.second - y.second).map((x) => x.pair);
}

const pairKey = (x: number, y: number): string => `${Math.min(x, y)},${Math.max(x, y)}`;

const ANSWER_RE = /^\s*¶?\s*(\d+)\s*([<>=])\s*¶?\s*(\d+)\s*$/;

/**
 * Read the model's answers ("12>13", "13<12", "12=13"; either order) against the requested pairs.
 * The first answer to a pair counts; answers to pairs that were not asked are counted and ignored.
 */
export function parseComparisons(items: unknown[], pairs: Pair[]): { comparisons: Comparison[]; unknown: number; missing: Pair[] } {
  const wanted = new Map(pairs.map((p) => [pairKey(p[0], p[1]), p]));
  const done = new Map<string, Comparison>();
  let unknown = 0;
  for (const item of items) {
    const m = typeof item === "string" ? ANSWER_RE.exec(item) : null;
    if (!m) {
      unknown++;
      continue;
    }
    const x = Number(m[1]);
    const y = Number(m[3]);
    const key = pairKey(x, y);
    const pair = wanted.get(key);
    if (!pair || x === y) {
      unknown++;
      continue;
    }
    if (done.has(key)) continue;
    const winner = m[2] === ">" ? x : m[2] === "<" ? y : null;
    done.set(key, { a: pair[0], b: pair[1], s: winner === null ? 0.5 : winner === pair[0] ? 1 : 0 });
  }
  const missing = pairs.filter((p) => !done.has(pairKey(p[0], p[1])));
  return { comparisons: [...done.values()], unknown, missing };
}

/**
 * Bradley–Terry strengths (log-odds) with a Gaussian prior and an order term: the chance that the
 * paragraph shown first wins is σ(θa − θb + order). Fitted by Newton steps per parameter (each step
 * uses an upper bound on the curvature, count/4 + 1/sd², so it never overshoots). Strengths are
 * centred on 0; `order` > 0 means the model favours whichever paragraph it is shown first.
 */
export function bradleyTerry(ids: number[], comparisons: Comparison[]): { theta: Map<number, number>; order: number } {
  const theta = new Map(ids.map((id) => [id, 0]));
  const degree = new Map(ids.map((id) => [id, 0]));
  for (const c of comparisons) {
    degree.set(c.a, (degree.get(c.a) ?? 0) + 1);
    degree.set(c.b, (degree.get(c.b) ?? 0) + 1);
  }
  const prior = 1 / (PRIOR_SD * PRIOR_SD);
  const orderPrior = 1 / (ORDER_PRIOR_SD * ORDER_PRIOR_SD);
  let order = 0;
  for (let iter = 0; iter < 1000; iter++) {
    const grad = new Map(ids.map((id) => [id, -prior * (theta.get(id) ?? 0)]));
    let orderGrad = -orderPrior * order;
    for (const c of comparisons) {
      const p = 1 / (1 + Math.exp((theta.get(c.b) ?? 0) - (theta.get(c.a) ?? 0) - order));
      grad.set(c.a, (grad.get(c.a) ?? 0) + (c.s - p));
      grad.set(c.b, (grad.get(c.b) ?? 0) - (c.s - p));
      orderGrad += c.s - p;
    }
    let moved = 0;
    for (const id of ids) {
      const step = (grad.get(id) ?? 0) / ((degree.get(id) ?? 0) / 4 + prior);
      theta.set(id, (theta.get(id) ?? 0) + step);
      moved = Math.max(moved, Math.abs(step));
    }
    const orderStep = orderGrad / (comparisons.length / 4 + orderPrior);
    order += orderStep;
    moved = Math.max(moved, Math.abs(orderStep));
    if (moved < 1e-7) break;
  }
  const mean = ids.reduce((sum, id) => sum + (theta.get(id) ?? 0), 0) / Math.max(1, ids.length);
  for (const id of ids) theta.set(id, (theta.get(id) ?? 0) - mean);
  return { theta, order };
}

/** One score per compared paragraph: RELATIVE_CENTER + strength, clamped to 1–5 and rounded to 0.01. */
export function relativePoints(paragraphs: Paragraph[], comparisons: Comparison[]): { points: CurvePoint[]; missing: number[]; order: number } {
  const seen = new Set(comparisons.flatMap((c) => [c.a, c.b]));
  const ids = paragraphs.map((p) => p.p).filter((p) => seen.has(p));
  const { theta, order } = bradleyTerry(ids, comparisons);
  const points = ids.map((p) => ({ p, tension: Math.round(Math.min(5, Math.max(1, RELATIVE_CENTER + (theta.get(p) ?? 0))) * 100) / 100 }));
  return { points, missing: paragraphs.map((p) => p.p).filter((p) => !seen.has(p)), order };
}

export const RELATIVE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    comparisons: { type: "array", items: { type: "string" } },
    summary: { type: "string" },
  },
  required: ["comparisons", "summary"],
  additionalProperties: false,
};

/**
 * Check a relative reply and build its curve. Strict where it matters (at least 90% of the pairs
 * answered), otherwise the same summary rules as the absolute reply: an empty or Simplified
 * summary of a Traditional note earns a retry, references to paragraphs that do not exist go.
 */
export function validateRelative(raw: unknown, paragraphs: Paragraph[], pairs: Pair[], lang: Lang, opts: { lastAttempt?: boolean } = {}): Validation {
  const fail = (error: string): Validation => ({ ok: false, error, curve: null });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("root: expected an object");
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.comparisons)) return fail("comparisons: expected an array of strings such as \"3>4\"");
  if (typeof obj.summary !== "string") return fail("summary: expected a string");
  const summary = obj.summary;
  const last = opts.lastAttempt ?? false;
  if (summary.trim() === "" && !last) {
    const target = lang === "en" ? `${SUMMARY_TARGET.en.min}–${SUMMARY_TARGET.en.max} words` : `${SUMMARY_TARGET.zh.min}–${SUMMARY_TARGET.zh.max} characters`;
    return fail(`summary: empty; write a summary of ${target}`);
  }
  const simplified = lang === "zh-Hant" && looksSimplified(summary);
  if (simplified && !last) return fail("summary: written in Simplified Chinese; write it in Traditional Chinese (繁體中文)");

  const { comparisons, unknown, missing } = parseComparisons(obj.comparisons, pairs);
  if (pairs.length > 0 && comparisons.length / pairs.length < MIN_PAIR_COVERAGE) {
    const list = missing.slice(0, 10).map(([a, b]) => `${a} vs ${b}`).join(", ");
    return fail(`only ${comparisons.length} of ${pairs.length} pairs answered (missing ${list}${missing.length > 10 ? "…" : ""}); answer every pair as "a>b", "a<b" or "a=b"`);
  }
  const warnings: string[] = [];
  if (unknown) warnings.push(`${unknown} answers were not one of the requested pairs and were ignored`);
  if (missing.length) warnings.push(`${missing.length} pairs had no answer`);
  if (comparisons.length >= 6 && comparisons.every((c) => c.s === 0.5)) warnings.push("every pair was judged equal");
  if (summary.trim() === "") warnings.push("the summary was empty");
  if (simplified) warnings.push("the summary is in Simplified Chinese");
  const { points, missing: unscored, order } = relativePoints(paragraphs, comparisons);
  // a strong lean is worth knowing about when reading the snapshot: it is fitted out of the scores, not ignored
  if (Math.abs(order) >= 1) warnings.push(`the model favoured the paragraph shown ${order > 0 ? "first" : "second"} (order term ${order.toFixed(2)})`);
  const known = new Set(paragraphs.map((p) => p.p));
  const refs = dropInvalidRefs(summary, known);
  if (refs.invalid.length) warnings.push(`the summary cited ¶${refs.invalid.join(", ¶")}, which do not exist; removed`);
  const curve: Curve = { points, summary: clipSummary(refs.text, lang), missing: unscored, warnings };
  return { ok: true, error: null, curve };
}
