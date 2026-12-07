/**
 * The pipeline shared by the Node script and the Obsidian command:
 *   segment -> prompt -> provider -> validate (retry once with the error fed back)
 * One request, a few hundred output tokens: on a local 9B model this is 20–40 s, not minutes.
 */
import { t } from "./i18n";
import { detectLanguage, type Lang } from "./lang";
import { buildUserMessage, retryFeedback, systemPrompt } from "./prompt";
import { INSTANT_MODEL, instantCurve } from "./instant";
import { type CliRunner, describeProvider, type Effort, type HttpFn, maxParagraphs, type ProviderConfig, ProviderError, type ProviderKind, requestReport, type SchemaMode, translateOr, type Usage } from "./provider";
import { CURVE_JSON_SCHEMA } from "./schema";
import { LONG_PIECE_WORDS, type Paragraph, segment, selectSection, wordsOf } from "./segment";
import { clipSummary, type Curve, extractJson, validateCurve } from "./validate";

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
}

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
  const system = systemPrompt(lang);
  const user = buildUserMessage(paragraphs, lang, words, scopeNote);
  const started = now();

  const usage: Usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let cost = 0;
  let attempts = 0;
  let responseText = "";
  let thinking: string | undefined;
  let schemaMode: SchemaMode = "format";
  let numCtx: number | undefined;
  let model = args.cfg.model;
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
      userForAttempt = user + retryFeedback(lang, lastError);
    } else {
      status(t("statusCalling", { provider: describeProvider(args.cfg), n: paragraphs.length, words }));
    }
    const res = await requestReport(args.cfg, args.http, { system, user: userForAttempt, schema: CURVE_JSON_SCHEMA, paragraphs: paragraphs.length, lang }, {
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
    const v = validateCurve(parsedJson, paragraphs, lang, { lastAttempt: attempts === MAX_ATTEMPTS });
    if (v.ok && v.curve) {
      curve = v.curve;
      lastError = null;
      break;
    }
    lastError = v.error ?? "invalid";
    attemptErrors.push(lastError);
  }

  status(t("statusDone"));
  return {
    version: 2,
    ts: started.toISOString(),
    note: args.note,
    scope: scopeInfo,
    provider: args.cfg.kind,
    schema_mode: schemaMode,
    num_ctx: numCtx,
    model,
    effort: args.cfg.kind === "anthropic" ? args.cfg.effort : null,
    lang,
    sections,
    paragraphs,
    words,
    prompt: { system, user },
    response_text: responseText,
    thinking,
    attempts,
    attempt_errors: attemptErrors,
    curve,
    error: curve ? null : lastError,
    usage,
    cost_usd: Math.round(cost * 1_000_000) / 1_000_000,
    duration_ms: now().getTime() - started.getTime(),
  };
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
