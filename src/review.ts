/**
 * The pipeline shared by the Node script and the Obsidian command:
 *   segment -> prompt -> provider -> validate (retry once with the error fed back)
 * One request, a few hundred output tokens: on a local 9B model this is 20–40 s, not minutes.
 */
import { t } from "./i18n";
import { detectLanguage, type Lang } from "./lang";
import { buildRelativeUserMessage, buildUserMessage, relativeSystemPrompt, retryFeedback, systemPrompt } from "./prompt";
import { comparisonPairs, type Pair, RELATIVE_JSON_SCHEMA, type Scoring, validateRelative } from "./relative";
import { INSTANT_MODEL, instantCurve } from "./instant";
import { type CliRunner, describeProvider, type Effort, type HttpFn, maxParagraphs, outputUnits, type ProviderConfig, ProviderError, type ProviderKind, requestReport, type SchemaMode, translateOr, type Usage } from "./provider";
import { CURVE_JSON_SCHEMA } from "./schema";
import { LONG_PIECE_WORDS, type Paragraph, segment, selectSection, wordsOf } from "./segment";
import { clipSummary, type Curve, type CurvePoint, extractJson, type Validation, validateCurve } from "./validate";

export type ScopeKind = "note" | "section";

export interface ReviewScope {
  kind: ScopeKind;
  /** heading text when kind === "section" */
  heading: string | null;
}

export interface ReviewSnapshot {
  version: 2;
  ts: string;
  note: string;
  scope: ReviewScope;
  provider: ProviderKind;
  /** "format" = schema enforced by the API / grammar; "prompt" = only asked for in the prompt */
  schema_mode: SchemaMode;
  /** Ollama context window used */
  num_ctx?: number;
  model: string;
  /** Anthropic only */
  effort: Effort | null;
  lang: Lang;
  sections: string[];
  paragraphs: Paragraph[];
  words: number;
  prompt: { system: string; user: string };
  response_text: string;
  /** thinking text when the provider returns it separately (Ollama) */
  thinking?: string;
  attempts: number;
  /** validation error of every attempt that failed (empty when the first answer passed) */
  attempt_errors: string[];
  /** null when no attempt produced a usable curve; then `error` says why */
  curve: Curve | null;
  error: string | null;
  usage: Usage;
  cost_usd: number;
  duration_ms: number;
  /** "relative": the model compared pairs of paragraphs and the scores are relative to the note (relative.ts); absent in older snapshots = absolute */
  scoring?: Scoring;
  /** each run's own scores and summary, when more than one run was asked for; `curve` is then their average */
  run_details?: RunRecord[];
}

/** One of several runs averaged into a curve. */
export interface RunRecord {
  /** null when this run never produced a usable curve */
  points: CurvePoint[] | null;
  summary: string | null;
  response_text: string;
  attempts: number;
  attempt_errors: string[];
  /** the provider error that ended this run, when it failed outright */
  error: string | null;
}

/** most runs one analysis may average */
export const MAX_RUNS = 5;

export class TooLongError extends Error {
  constructor(
    public readonly words: number,
    public readonly limit: number = LONG_PIECE_WORDS,
    scope: ScopeKind = "note",
  ) {
    // "analyze one section instead" is no advice for a section that is itself too long
    super(scope === "section" ? translateOr("tooLongSection", "This section has {words} words, over the limit of {limit}; split it with a heading", { words, limit }) : t("tooLong", { words, limit }));
    this.name = "TooLongError";
  }
}

/**
 * More paragraphs than one reply can score within the output cap. A TooLongError, so callers that
 * already treat "too long" as a known, user-facing condition handle it too; `force` does not skip it.
 */
export class TooManyParagraphsError extends TooLongError {
  constructor(
    public readonly paragraphs: number,
    public readonly maxParagraphs: number,
    words: number,
  ) {
    super(words);
    this.message = translateOr("tooManyParagraphs", "{n} paragraphs is more than one request can score (limit {limit}); analyze one section instead", { n: paragraphs, limit: maxParagraphs });
    this.name = "TooManyParagraphsError";
  }
}
export class NoParagraphsError extends Error {
  constructor() {
    super(t("noParagraphs"));
    this.name = "NoParagraphsError";
  }
}

export interface RunReviewArgs {
  note: string;
  markdown: string;
  scope: ScopeKind;
  /** 0-based cursor line, required for scope === "section" */
  cursorLine?: number;
  /** language of the note; detected from the text when omitted */
  lang?: Lang;
  cfg: ProviderConfig;
  http: HttpFn;
  /** runs the Claude Code command for the claude_cli engine (node-cli.ts); without it that engine reports itself unavailable */
  cli?: CliRunner;
  /** skip the long-piece guard */
  force?: boolean;
  /**
   * Requests to average, 1–5 (default 1). The Anthropic API takes no temperature, so two runs of
   * one note differ by a point here and there; averaging steadies the curve and the spread shows
   * where the runs disagree. Anthropic runs go out together; other engines run one after another.
   */
  runs?: number;
  /** "absolute" (default): a 1–5 score per paragraph; "relative": compare pairs of paragraphs (relative.ts). Ignored by Instant. */
  scoring?: Scoring;
  onStatus?: (message: string) => void;
  now?: () => Date;
}

export function prepare(markdown: string, scope: ScopeKind, cursorLine = 0): { paragraphs: Paragraph[]; sections: string[]; scopeInfo: ReviewScope; words: number } {
  const seg = segment(markdown);
  if (scope === "section") {
    const sel = selectSection(seg, cursorLine);
    return {
      paragraphs: sel.paragraphs,
      sections: sel.heading ? [sel.heading.text] : [],
      scopeInfo: { kind: "section", heading: sel.heading?.text ?? null },
      words: wordsOf(sel.paragraphs),
    };
  }
  return { paragraphs: seg.paragraphs, sections: seg.sections, scopeInfo: { kind: "note", heading: null }, words: seg.words };
}

export async function runReview(args: RunReviewArgs): Promise<ReviewSnapshot> {
  const now = args.now ?? (() => new Date());
  const status = args.onStatus ?? (() => undefined);
  const { paragraphs, sections, scopeInfo, words } = prepare(args.markdown, args.scope, args.cursorLine);
  if (paragraphs.length === 0) throw new NoParagraphsError();
  // the word limit protects a model's context and output cap; the instant engine has neither
  if (!args.force && args.cfg.kind !== "instant" && words > LONG_PIECE_WORDS) throw new TooLongError(words, LONG_PIECE_WORDS, args.scope);
  // the reply needs ~15 output tokens per paragraph; past this the output cap would cut it off
  const paragraphLimit = maxParagraphs(args.cfg);
  if (paragraphs.length > paragraphLimit) throw new TooManyParagraphsError(paragraphs.length, paragraphLimit, words);
  const relative = args.scoring === "relative" && args.cfg.kind !== "instant";
  const pairs: Pair[] = relative ? comparisonPairs(paragraphs.map((p) => p.p)) : [];
  // about three answers per paragraph: a relative reply is longer, so the paragraph limit is lower
  const units = outputUnits({ pairs: pairs.length });
  if (relative && units > paragraphLimit) throw new TooManyParagraphsError(paragraphs.length, Math.floor((paragraphLimit * paragraphs.length) / units), words);
  const lang = args.lang ?? detectLanguage(paragraphs.map((p) => p.text).join("\n"));

  if (args.cfg.kind === "instant") {
    // no model: score from text cues and return at once
    const started = now();
    status(translateOr("statusInstant", "Scoring from text cues…"));
    const curve = instantCurve(paragraphs, lang);
    status(t("statusDone"));
    return {
      version: 2,
      ts: started.toISOString(),
      note: args.note,
      scope: scopeInfo,
      provider: "instant",
      schema_mode: "format",
      model: INSTANT_MODEL,
      effort: null,
      lang,
      sections,
      paragraphs,
      words,
      prompt: { system: "", user: "" },
      response_text: "",
      attempts: 1,
      attempt_errors: [],
      curve,
      error: null,
      usage: { input_tokens: 0, output_tokens: 0 },
      cost_usd: 0,
      duration_ms: now().getTime() - started.getTime(),
    };
  }

  const scopeNote =
    scopeInfo.kind === "section"
      ? lang === "en"
        ? `this is the section "${scopeInfo.heading ?? "untitled"}"; paragraph numbers follow the whole note`
        : `這是「${scopeInfo.heading ?? "無標題"}」一節，段落編號沿用全文編號`
      : undefined;
  const system = relative ? relativeSystemPrompt(lang) : systemPrompt(lang);
  const user = relative ? buildRelativeUserMessage(paragraphs, pairs, lang, words, scopeNote) : buildUserMessage(paragraphs, lang, words, scopeNote);
  const started = now();
  const runs = Math.min(MAX_RUNS, Math.max(1, Math.floor(args.runs ?? 1)));
  const ctx: RunContext = {
    args,
    system,
    user,
    paragraphs,
    lang,
    words,
    status,
    announce: runs === 1,
    relative,
    pairs,
    validate: (raw, lastAttempt) => (relative ? validateRelative(raw, paragraphs, pairs, lang, { lastAttempt }) : validateCurve(raw, paragraphs, lang, { lastAttempt })),
  };

  const outcomes: RunOutcome[] = [];
  const failures: unknown[] = [];
  if (runs === 1) {
    outcomes.push(await scoreOnce(ctx, "format"));
  } else if (args.cfg.kind === "anthropic") {
    status(translateOr("statusRuns", "Calling {provider} {runs} times at once ({n} paragraphs, {words} words)…", { provider: describeProvider(args.cfg), runs, n: paragraphs.length, words }));
    const settled = await Promise.allSettled(Array.from({ length: runs }, () => scoreOnce(ctx, "format")));
    for (const r of settled) {
      if (r.status === "fulfilled") outcomes.push(r.value);
      else failures.push(r.reason);
    }
  } else {
    // a local model or the Claude Code command: one at a time; a runner that cannot enforce a schema is learned once
    let mode: SchemaMode = "format";
    for (let i = 1; i <= runs; i++) {
      status(translateOr("statusRun", "Run {i} of {runs}: calling {provider}…", { i, runs, provider: describeProvider(args.cfg) }));
      try {
        const out = await scoreOnce(ctx, mode);
        mode = out.schemaMode;
        outcomes.push(out);
      } catch (e) {
        failures.push(e);
      }
    }
  }
  // every run failed at the provider: report the first error, as a single run would
  if (outcomes.length === 0) throw failures[0];

  const good = outcomes.filter((o) => o.curve !== null);
  const combined = good.length > 1 ? combineCurves(good.map((o) => o.curve as Curve), paragraphs) : null;
  // outcomes is not empty (checked above): with no usable curve, the last run's error is reported
  const last = outcomes[outcomes.length - 1] as RunOutcome;
  const pick = combined ? (good[combined.chosen] as RunOutcome) : (good[0] ?? last);
  const curve = combined ? combined.curve : (pick.curve ?? null);
  if (curve && runs > 1 && good.length < runs) curve.warnings.push(`${runs - good.length} of ${runs} runs gave no usable curve`);

  const usage: Usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let cost = 0;
  for (const o of outcomes) {
    usage.input_tokens += o.usage.input_tokens;
    usage.output_tokens += o.usage.output_tokens;
    usage.cache_read_input_tokens = (usage.cache_read_input_tokens ?? 0) + (o.usage.cache_read_input_tokens ?? 0);
    usage.cache_creation_input_tokens = (usage.cache_creation_input_tokens ?? 0) + (o.usage.cache_creation_input_tokens ?? 0);
    cost += o.cost;
  }

  status(t("statusDone"));
  const snapshot: ReviewSnapshot = {
    version: 2,
    ts: started.toISOString(),
    note: args.note,
    scope: scopeInfo,
    provider: args.cfg.kind,
    scoring: relative ? "relative" : "absolute",
    schema_mode: pick.schemaMode,
    num_ctx: pick.numCtx,
    model: pick.model,
    effort: args.cfg.kind === "anthropic" ? args.cfg.effort : null,
    lang,
    sections,
    paragraphs,
    words,
    prompt: { system, user },
    response_text: pick.responseText,
    thinking: pick.thinking,
    attempts: outcomes.reduce((n, o) => n + o.attempts, 0),
    attempt_errors: outcomes.flatMap((o) => o.attemptErrors),
    curve,
    error: curve ? null : pick.lastError,
    usage,
    cost_usd: Math.round(cost * 1_000_000) / 1_000_000,
    duration_ms: now().getTime() - started.getTime(),
  };
  if (runs > 1) {
    snapshot.run_details = [
      ...outcomes.map((o) => ({ points: o.curve?.points ?? null, summary: o.curve?.summary ?? null, response_text: o.responseText, attempts: o.attempts, attempt_errors: o.attemptErrors, error: null })),
      ...failures.map((e) => ({ points: null, summary: null, response_text: "", attempts: 1, attempt_errors: [], error: e instanceof Error ? e.message : String(e) })),
    ];
  }
  return snapshot;
}

interface RunContext {
  args: RunReviewArgs;
  system: string;
  user: string;
  paragraphs: Paragraph[];
  lang: Lang;
  words: number;
  status: (message: string) => void;
  /** show the "calling…" line for the first attempt (off when several runs share one status line) */
  announce: boolean;
  /** compare pairs (relative scoring) instead of scoring each paragraph */
  relative: boolean;
  pairs: Pair[];
  validate: (raw: unknown, lastAttempt: boolean) => Validation;
}

interface RunOutcome {
  curve: Curve | null;
  responseText: string;
  thinking?: string;
  attempts: number;
  attemptErrors: string[];
  lastError: string | null;
  usage: Usage;
  cost: number;
  model: string;
  schemaMode: SchemaMode;
  numCtx?: number;
}

/** One run: request, validate, and on a format error retry once with the error fed back. Provider errors propagate. */
async function scoreOnce(ctx: RunContext, schemaModeIn: SchemaMode): Promise<RunOutcome> {
  const { args, system, user, paragraphs, lang, words, status } = ctx;
  const cfg = args.cfg as Exclude<ProviderConfig, { kind: "instant" }>;
  const usage: Usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let cost = 0;
  let attempts = 0;
  let responseText = "";
  let thinking: string | undefined;
  let schemaMode: SchemaMode = schemaModeIn;
  let numCtx: number | undefined;
  let model = cfg.model;
  let curve: Curve | null = null;
  let lastError: string | null = null;
  const attemptErrors: string[] = [];

  let userForAttempt = user;
  const MAX_ATTEMPTS = 2;
  while (attempts < MAX_ATTEMPTS) {
    attempts++;
    if (attempts > 1 && lastError) {
      // same input at temperature 0 reproduces the same mistake: tell the model what was wrong
      status(t("statusRetryFormat"));
      userForAttempt = user + retryFeedback(lang, lastError, ctx.relative);
    } else if (ctx.announce) {
      status(t("statusCalling", { provider: describeProvider(cfg), n: paragraphs.length, words }));
    }
    const schema = ctx.relative ? RELATIVE_JSON_SCHEMA : CURVE_JSON_SCHEMA;
    const size = ctx.relative ? { pairs: ctx.pairs.length } : {};
    const res = await requestReport(cfg, args.http, { system, user: userForAttempt, schema, paragraphs: paragraphs.length, ...size, lang }, {
      onRetry: (err: ProviderError) => status(err.retryable ? t("statusRetryLater", { error: err.message }) : t("statusResent", { error: err.message })),
      schemaMode, // the second attempt goes straight to prompt mode when the first learned the runner cannot enforce a schema
      cli: args.cli,
    });
    usage.input_tokens += res.usage.input_tokens;
    usage.output_tokens += res.usage.output_tokens;
    usage.cache_read_input_tokens = (usage.cache_read_input_tokens ?? 0) + (res.usage.cache_read_input_tokens ?? 0);
    usage.cache_creation_input_tokens = (usage.cache_creation_input_tokens ?? 0) + (res.usage.cache_creation_input_tokens ?? 0);
    cost += res.cost_usd;
    model = res.model;
    responseText = res.text;
    thinking = res.thinking;
    schemaMode = res.schema_mode;
    numCtx = res.num_ctx;

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(extractJson(res.text));
    } catch (e) {
      lastError = `not valid JSON: ${(e as Error).message}`;
      attemptErrors.push(lastError);
      continue;
    }
    const v = ctx.validate(parsedJson, attempts === MAX_ATTEMPTS);
    if (v.ok && v.curve) {
      curve = v.curve;
      lastError = null;
      break;
    }
    lastError = v.error ?? "invalid";
    attemptErrors.push(lastError);
  }
  return { curve, responseText, thinking, attempts, attemptErrors, lastError, usage, cost, model, schemaMode, numCtx };
}

/**
 * Average several curves of the same paragraphs. Each paragraph gets the mean of the runs that
 * scored it (rounded to 0.01) and the lowest and highest score as `lo` / `hi`; a paragraph no run
 * scored is missing. The summary comes from the run closest to the average (mean absolute
 * difference, the first on a tie), so the paragraph it names fits the curve that is drawn.
 */
export function combineCurves(curves: Curve[], paragraphs: Paragraph[]): { curve: Curve; chosen: number } {
  const scores = curves.map((c) => new Map(c.points.map((pt) => [pt.p, pt.tension])));
  const points: CurvePoint[] = [];
  const missing: number[] = [];
  for (const { p } of paragraphs) {
    const got = scores.map((m) => m.get(p)).filter((v): v is number => v !== undefined);
    if (got.length === 0) {
      missing.push(p);
      continue;
    }
    const mean = got.reduce((a, b) => a + b, 0) / got.length;
    points.push({ p, tension: Math.round(mean * 100) / 100, lo: Math.min(...got), hi: Math.max(...got) });
  }
  const mean = new Map(points.map((pt) => [pt.p, pt.tension]));
  let chosen = 0;
  let best = Number.POSITIVE_INFINITY;
  scores.forEach((m, i) => {
    let sum = 0;
    let n = 0;
    for (const [p, v] of m) {
      const avg = mean.get(p);
      if (avg === undefined) continue;
      sum += Math.abs(v - avg);
      n++;
    }
    const d = n ? sum / n : Number.POSITIVE_INFINITY;
    if (d < best) {
      best = d;
      chosen = i;
    }
  });
  const warnings = [...new Set(curves.flatMap((c) => c.warnings))];
  return { curve: { points, summary: (curves[chosen] as Curve).summary, missing, warnings, runs: curves.length }, chosen };
}

/** A v1 snapshot (the full diagnosis report of plugin 0.1) still has a tension column and an overview; read those. */
interface V1Snapshot {
  version: 1;
  ts: string;
  note: string;
  scope: ReviewScope;
  provider: ProviderKind;
  schema_mode: SchemaMode;
  num_ctx?: number;
  model: string;
  effort: Effort | null;
  sections: string[];
  paragraphs: Paragraph[];
  words: number;
  prompt: { system: string; user: string };
  response_text: string;
  attempts: number;
  attempt_errors?: string[];
  validation: { ok: boolean; error?: string | null; report?: { overview: string; paragraphs: { p: number; tension: number }[] } | null };
  usage: Usage;
  cost_usd: number;
  duration_ms: number;
}

export function upgradeSnapshot(raw: unknown): ReviewSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const v = (raw as { version?: number }).version;
  if (v === 2) return raw as ReviewSnapshot;
  if (v !== 1) return null;
  const s = raw as V1Snapshot;
  const lang = detectLanguage(s.paragraphs.map((p) => p.text).join("\n"));
  const r = s.validation.report;
  const curve: Curve | null = r
    ? {
        points: r.paragraphs.map((a) => ({ p: a.p, tension: Math.min(5, Math.max(1, Math.round(a.tension))) })).sort((a, b) => a.p - b.p),
        summary: clipSummary(r.overview, lang),
        missing: s.paragraphs.map((p) => p.p).filter((p) => !r.paragraphs.some((a) => a.p === p)),
        warnings: ["converted from a v0.1 full report"],
      }
    : null;
  return {
    version: 2,
    ts: s.ts,
    note: s.note,
    scope: s.scope,
    provider: s.provider,
    schema_mode: s.schema_mode,
    num_ctx: s.num_ctx,
    model: s.model,
    effort: s.effort,
    lang,
    sections: s.sections,
    paragraphs: s.paragraphs,
    words: s.words,
    prompt: s.prompt,
    response_text: s.response_text,
    attempts: s.attempts,
    attempt_errors: s.attempt_errors ?? [],
    curve,
    error: curve ? null : (s.validation.error ?? "no report"),
    usage: s.usage,
    cost_usd: s.cost_usd,
    duration_ms: s.duration_ms,
  };
}
