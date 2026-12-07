/**
 * Two providers behind one HTTP-function interface, so the same code runs in Node (fetch)
 * and inside Obsidian (requestUrl, which avoids CORS):
 *
 *  - anthropic: Messages API. Facts this code relies on (Anthropic's claude-api reference, models
 *      table cached 2026-11-03; run live 2026-12-06 with Haiku 5.5 and Sonnet 5.5 on one Chinese
 *      and one English note, snapshots in archive/day0-runs/):
 *      `anthropic-version: 2026-10-21`; temperature/top_p/top_k are rejected on that version;
 *      forced tool_choice is rejected on Sonnet 5.5 / Opus 5.5 / Fable 5.1+, so JSON comes from
 *      `output_config.format = {type: "json_schema", schema}` and arrives in a `text` block;
 *      thinking is adaptive when `thinking` is omitted on every model listed here, depth is
 *      `output_config.effort`, and `max_tokens` caps thinking + reply text together;
 *      `fallbacks: "default"` + beta `server-side-fallback-2026-07-01` re-runs a refused request
 *      (Fable 5.1/5.2, Opus 5/5.5, Sonnet 5.5 only: Haiku 5.5 has no server-side fallback).
 *  - ollama: local `POST /api/chat` with `format: <json schema>` (grammar-constrained decoding),
 *      `stream: false`, `think` on/off, `options.num_ctx` raised because Ollama's default context
 *      (4k) is far too small for a note of a few dozen paragraphs. Costs nothing; slow on consumer hardware.
 */

import { type ClaudeCliConfig, type CliResult, type CliRunner, CLI_TIMEOUT_MS, buildCliArgs, parseCliOutput } from "./claude-cli";
import { type StringKey, t } from "./i18n";
import type { Lang } from "./lang";
import { claudeCliEngine } from "./build-flags";
import { setTimer } from "./timers";
import { extractJson } from "./validate";

export type { ClaudeCliConfig, CliRunner } from "./claude-cli";
export { DEFAULT_CLAUDE_CLI_CONFIG } from "./claude-cli";

export interface HttpRequest {
  url: string;
  method: "POST";
  headers: Record<string, string>;
  body: string;
}
export interface HttpResponse {
  status: number;
  text: string;
  /** response headers with lower-cased names, when the HTTP layer exposes them (used for `retry-after`) */
  headers?: Record<string, string>;
}
export type HttpFn = (req: HttpRequest) => Promise<HttpResponse>;

/** anthropic = Messages API; ollama = local server; claude_cli = the user's Claude Code command; instant = text cues, no model */
export type ProviderKind = "anthropic" | "ollama" | "claude_cli" | "instant";
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

const ALL_EFFORTS: readonly Effort[] = EFFORTS;

export interface ModelInfo {
  id: string;
  label: string;
  /**
   * ESTIMATED list price, USD per million tokens, Anthropic first-party API, copied from Anthropic's
   * model table as of PRICES_AS_OF. Not fetched at runtime: prices change, so anything shown to the
   * user from these numbers is an estimate, never a quote.
   */
  input: number;
  output: number;
  /** estimated USD per million cache-read input tokens (cache writes are estimated at 1.25x input, 5-minute TTL) */
  cacheRead: number;
  /** a higher rate card that applies when the whole prompt exceeds `above` tokens (Haiku 5.5) */
  longPrompt?: { above: number; input: number; output: number };
  /** effort levels the model accepts in `output_config.effort`; empty = do not send effort */
  efforts: readonly Effort[];
  /** accepts server-side `fallbacks: "default"` */
  serverFallback: boolean;
}

/** date of the price list below (Anthropic model table, claude-api reference) */
export const PRICES_AS_OF = "2026-11-03";

/** the models offered in settings */
export const MODELS: ModelInfo[] = [
  { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", input: 2, output: 10, cacheRead: 0.1, efforts: ALL_EFFORTS, serverFallback: true },
  { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", input: 0.1, output: 0.5, cacheRead: 0.01, longPrompt: { above: 100_000, input: 0.5, output: 2.5 }, efforts: ALL_EFFORTS, serverFallback: false },
  { id: "claude-opus-5-5", label: "Claude Opus 5.5", input: 4, output: 20, cacheRead: 0.2, efforts: ALL_EFFORTS, serverFallback: true },
  { id: "claude-fable-5-2", label: "Claude Fable 5.2", input: 8, output: 40, cacheRead: 0.2, efforts: ALL_EFFORTS, serverFallback: true },
];

/**
 * Models that are not offered but may still appear: a saved setting from an older version
 * (Fable 5.1), or the model that actually answered after a server-side fallback
 * (Opus 5 / Opus 4.8 / Sonnet 5 are the documented fallback targets).
 */
const OTHER_KNOWN_MODELS: ModelInfo[] = [
  { id: "claude-fable-5-1", label: "Claude Fable 5.1", input: 10, output: 50, cacheRead: 0.25, efforts: ALL_EFFORTS, serverFallback: true },
  { id: "claude-opus-5", label: "Claude Opus 5", input: 5, output: 25, cacheRead: 0.5, efforts: ALL_EFFORTS, serverFallback: true },
  { id: "claude-opus-4-8", label: "Claude Opus 4.8", input: 5, output: 25, cacheRead: 0.5, efforts: ALL_EFFORTS, serverFallback: false },
  { id: "claude-sonnet-5", label: "Claude Sonnet 5", input: 2, output: 10, cacheRead: 0.2, efforts: ALL_EFFORTS, serverFallback: false },
];

export function modelInfo(id: string): ModelInfo | undefined {
  return MODELS.find((m) => m.id === id) ?? OTHER_KNOWN_MODELS.find((m) => m.id === id);
}

export const DEFAULT_MODEL = "claude-haiku-5-5";

/** Local models worth trying, roughly by quality. Tested on the Khiva article (see README): 9b is the stable default. */
export const OLLAMA_SUGGESTED_MODELS = ["qwen3.5:9b", "qwen3.5:4b", "qwen3.5:9b-q4_K_M", "qwen3:8b", "gemma3:12b"];

export interface AnthropicConfig {
  kind: "anthropic";
  apiKey: string;
  model: string;
  /** sent only when the model accepts this level (see ModelInfo.efforts) */
  effort: Effort;
  /** minimum `max_tokens`; the request raises it from the paragraph count (see anthropicOutputCap) */
  maxTokens: number;
  baseUrl: string;
  /** opt into server-side refusal fallback: Anthropic re-runs a refused request on another of its models; sent only to models that accept it */
  serverSideFallback: boolean;
}

export interface OllamaConfig {
  kind: "ollama";
  baseUrl: string;
  model: string;
  /** thinking models only (qwen3, deepseek-r1…); slower but usually more accurate */
  think: boolean;
  /** context window; 0 = size it automatically from the prompt length and paragraph count (see estimateContext) */
  numCtx: number;
  /** minimum output cap (num_predict); the request raises it from the paragraph count (see ollamaOutputCap) */
  numPredict: number;
  temperature: number;
  keepAlive: string;
}

/** no settings: the curve comes from text cues (see instant.ts) */
export interface InstantConfig {
  kind: "instant";
}
export const DEFAULT_INSTANT_CONFIG: InstantConfig = { kind: "instant" };

export type ProviderConfig = AnthropicConfig | OllamaConfig | ClaudeCliConfig | InstantConfig;

export const DEFAULT_ANTHROPIC_CONFIG: Omit<AnthropicConfig, "apiKey"> = {
  kind: "anthropic",
  model: DEFAULT_MODEL,
  // measured 2026-12-07 on Haiku 5.5, Khiva zh+en: low tracks Sonnet as closely as high (Spearman 0.79–0.90 vs 0.88–0.94),
  // at a quarter of the time (2.5–4 s vs 10–15 s) and half the cost; medium sometimes thinks for 2k tokens anyway
  effort: "low",
  maxTokens: 4000,
  baseUrl: "https://api.anthropic.com",
  // off by default after 0.3.0: a refused request then fails instead of being re-run on another Anthropic model
  serverSideFallback: false,
};

export const DEFAULT_OLLAMA_CONFIG: OllamaConfig = {
  kind: "ollama",
  baseUrl: "http://localhost:11434",
  model: "qwen3.5:9b",
  think: false,
  numCtx: 0,
  numPredict: 4000,
  temperature: 0,
  keepAlive: "15m",
};

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

/** how the JSON shape was enforced: API/grammar constraint, or only by instructions in the prompt */
export type SchemaMode = "format" | "prompt";

export interface ProviderResult {
  provider: ProviderKind;
  schema_mode: SchemaMode;
  /** context window actually requested (Ollama only) */
  num_ctx?: number;
  /** the JSON document the model produced */
  text: string;
  /** thinking text when the provider returns it separately (Ollama) */
  thinking?: string;
  model: string;
  stop_reason: string;
  usage: Usage;
  cost_usd: number;
  duration_ms: number;
  request_body: string;
  raw: unknown;
}

export class ProviderError extends Error {
  constructor(
    message: string,
    public readonly status: number | undefined,
    public readonly retryable: boolean,
    public readonly body?: string,
  ) {
    super(message);
    this.name = "ProviderError";
  }
}

/**
 * Translated string with an English fallback, for keys the i18n table may not have yet.
 * `t` is typed on the keys that exist; these keys are added to i18n.ts separately.
 */
export function translateOr(key: string, fallback: string, vars?: Record<string, string | number>): string {
  let s: unknown;
  try {
    s = t(key as StringKey);
  } catch {
    s = undefined;
  }
  let out = typeof s === "string" && s ? s : fallback;
  if (vars) for (const [k, v] of Object.entries(vars)) out = out.split(`{${k}}`).join(String(v));
  return out;
}

/**
 * ESTIMATED cost in USD from the hard-coded price list (see ModelInfo, PRICES_AS_OF). Priced by
 * `model`, which should be the model that actually answered (after a server-side fallback that is
 * the fallback model, billed at its own rates); `requestedModel` is used when the answering model
 * is not in the list. Returns 0 when neither is known. Ignores the partial billing of a declined
 * first attempt, batch/priority discounts and the 1-hour cache TTL.
 */
export function estimateCost(model: string, usage: Usage, requestedModel?: string): number {
  const info = modelInfo(model) ?? (requestedModel ? modelInfo(requestedModel) : undefined);
  if (!info) return 0;
  // input_tokens is only the uncached remainder; cache reads and writes are reported separately
  const read = usage.cache_read_input_tokens ?? 0;
  const write = usage.cache_creation_input_tokens ?? 0;
  const prompt = usage.input_tokens + read + write;
  const long = info.longPrompt && prompt > info.longPrompt.above ? info.longPrompt : undefined;
  const inRate = long?.input ?? info.input;
  const outRate = long?.output ?? info.output;
  const readRate = long ? info.cacheRead * (long.input / info.input) : info.cacheRead;
  const inputUsd = (usage.input_tokens * inRate + write * inRate * 1.25 + read * readRate) / 1_000_000;
  const outputUsd = (usage.output_tokens * outRate) / 1_000_000;
  return Math.round((inputUsd + outputUsd) * 1_000_000) / 1_000_000;
}

// ---------------------------------------------------------------- output caps

/** measured ~12 output tokens per scored paragraph on qwen3.5:9b; 15 leaves room for other tokenizers */
export const TOKENS_PER_PARAGRAPH = 15;
/** a relative answer such as `"12>13",` is about 5 tokens; 8 leaves room */
export const TOKENS_PER_PAIR = 8;
/** the 50–100 character / word summary plus JSON overhead */
const SUMMARY_TOKENS = 400;
const REPLY_HEADROOM = 1.3;
/**
 * Highest output cap we derive for Anthropic. The models accept up to 128K, but the docs advise
 * streaming above ~16K output tokens and this client does not stream.
 */
export const ANTHROPIC_MAX_OUTPUT = 16_000;
/** Hard ceiling of the API (128K output on every model offered); a user setting is clamped to it. */
const ANTHROPIC_API_MAX_OUTPUT = 128_000;
/** highest derived num_predict for Ollama; the reply also has to fit the context window (≤ 64K, see estimateContext) */
export const OLLAMA_MAX_OUTPUT = 32_768;
/**
 * Room for thinking tokens, which count against `max_tokens`. Every model offered thinks
 * (adaptive) by default; these amounts are estimates, not measurements.
 */
const ANTHROPIC_THINKING_RESERVE: Record<Effort, number> = { low: 2000, medium: 3000, high: 4000, xhigh: 6000, max: 8000 };
const OLLAMA_THINKING_RESERVE = 6000;

/** tokens the JSON reply itself needs for `paragraphs` paragraphs, with headroom */
export function replyTokens(paragraphs: number): number {
  return Math.ceil((paragraphs * TOKENS_PER_PARAGRAPH + SUMMARY_TOKENS) * REPLY_HEADROOM);
}

function anthropicReserve(cfg: AnthropicConfig): number {
  const info = modelInfo(cfg.model);
  // effort is omitted for models that do not take it; they run at their default, budget as "high"
  const effort: Effort = info?.efforts.includes(cfg.effort) ? cfg.effort : "high";
  return ANTHROPIC_THINKING_RESERVE[effort];
}

/** `max_tokens` for a request scoring `paragraphs` paragraphs: derived, never below the configured minimum */
export function anthropicOutputCap(cfg: AnthropicConfig, paragraphs: number): number {
  const derived = Math.min(ANTHROPIC_MAX_OUTPUT, replyTokens(paragraphs) + anthropicReserve(cfg));
  return Math.min(ANTHROPIC_API_MAX_OUTPUT, Math.max(cfg.maxTokens, derived));
}

/** `num_predict` for a request scoring `paragraphs` paragraphs: derived, never below the configured minimum */
export function ollamaOutputCap(cfg: OllamaConfig, paragraphs: number): number {
  const derived = Math.min(OLLAMA_MAX_OUTPUT, replyTokens(paragraphs) + (cfg.think ? OLLAMA_THINKING_RESERVE : 0));
  return Math.max(cfg.numPredict, derived);
}

/** Most paragraphs one request can score without the reply overrunning the derived output cap. */
export function maxParagraphs(cfg: ProviderConfig): number {
  if (cfg.kind === "instant") return Number.MAX_SAFE_INTEGER;
  const ceiling =
    cfg.kind === "anthropic"
      ? Math.max(ANTHROPIC_MAX_OUTPUT, Math.min(ANTHROPIC_API_MAX_OUTPUT, cfg.maxTokens)) - anthropicReserve(cfg)
      : cfg.kind === "ollama"
        ? Math.max(OLLAMA_MAX_OUTPUT, cfg.numPredict) - (cfg.think ? OLLAMA_THINKING_RESERVE : 0)
        : ANTHROPIC_MAX_OUTPUT; // claude_cli: Claude Code's own output cap applies; this is the same budget as the API path
  return Math.max(1, Math.floor((ceiling / REPLY_HEADROOM - SUMMARY_TOKENS) / TOKENS_PER_PARAGRAPH));
}

export interface RequestArgs {
  system: string;
  user: string;
  schema: Record<string, unknown>;
  /** number of paragraphs being scored; drives the output-size estimate for local models */
  paragraphs?: number;
  /** number of pairs being compared (relative scoring); when set, it drives the output-size estimate instead */
  pairs?: number;
  /** language of the note; decides the language of the prompt-mode format instructions */
  lang?: Lang;
}

/** The reply size of a request, in scored-paragraph units (what the output-cap estimates take). */
export function outputUnits(args: Pick<RequestArgs, "paragraphs" | "pairs">): number {
  if (args.pairs !== undefined) return Math.ceil((args.pairs * TOKENS_PER_PAIR) / TOKENS_PER_PARAGRAPH);
  return args.paragraphs ?? 30;
}

/**
 * Smallest context window that safely holds prompt + reply for a local model.
 * Measured on the Khiva article with qwen3.5:9b: ~0.85 tokens per prompt char (Chinese + markdown),
 * ~12 output tokens per scored paragraph plus ~300 for the summary. We add headroom, and more when
 * thinking is on because thinking tokens also live in the context.
 */
export function estimateContext(promptChars: number, paragraphs: number, think: boolean): number {
  const prompt = promptChars * 0.85;
  const output = paragraphs * 14 + 400;
  const need = (prompt + output) * (think ? 1.8 : 1.25);
  const rounded = Math.ceil(need / 2048) * 2048;
  return Math.min(65536, Math.max(8192, rounded));
}

// ---------------------------------------------------------------- Anthropic

interface AnthropicBody {
  model: string;
  max_tokens: number;
  system: { type: "text"; text: string }[];
  messages: { role: "user"; content: string }[];
  output_config: { effort?: Effort; format: { type: "json_schema"; schema: Record<string, unknown> } };
  fallbacks?: "default";
}

export const ANTHROPIC_VERSION = "2026-10-21";

export function buildAnthropicRequest(cfg: AnthropicConfig, args: RequestArgs): HttpRequest {
  const info = modelInfo(cfg.model);
  const body: AnthropicBody = {
    model: cfg.model,
    max_tokens: anthropicOutputCap(cfg, outputUnits(args)),
    // no cache_control: the ~400-token system prompt is below the minimum cacheable length, so a marker would do nothing
    system: [{ type: "text", text: args.system }],
    messages: [{ role: "user", content: args.user }],
    output_config: { format: { type: "json_schema", schema: args.schema } },
  };
  // unknown model ids get no effort: an unsupported value is a 400, an omitted one is the model's default
  if (info?.efforts.includes(cfg.effort)) body.output_config.effort = cfg.effort;
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-api-key": cfg.apiKey,
    "anthropic-version": ANTHROPIC_VERSION,
  };
  if (cfg.serverSideFallback && info?.serverFallback) {
    body.fallbacks = "default";
    headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
  }
  return { url: `${trimSlash(cfg.baseUrl)}/v1/messages`, method: "POST", headers, body: JSON.stringify(body) };
}

interface AnthropicMessage {
  model: string;
  stop_reason: string;
  content: { type: string; text?: string }[];
  usage: Usage;
}

function parseAnthropic(text: string, requestBody: string, durationMs: number, requestedModel: string): ProviderResult {
  let msg: AnthropicMessage;
  try {
    msg = JSON.parse(text) as AnthropicMessage;
  } catch {
    throw new ProviderError(t("provNotJson", { who: "API" }), undefined, false, text);
  }
  if (msg.stop_reason === "refusal") throw new ProviderError(t("provRefusal"), undefined, false, text);
  const out = (msg.content ?? [])
    .filter((b) => b.type === "text" && typeof b.text === "string")
    .map((b) => b.text as string)
    .join("");
  if (msg.stop_reason === "max_tokens") throw new ProviderError(t("provTruncated", { limit: "max_tokens" }), undefined, false, text);
  const usage: Usage = msg.usage ?? { input_tokens: 0, output_tokens: 0 };
  return {
    provider: "anthropic",
    schema_mode: "format",
    // structured output should already be bare JSON; extractJson only repairs what is not
    text: extractJson(out),
    model: msg.model ?? requestedModel,
    stop_reason: msg.stop_reason,
    usage,
    // msg.model is the model that answered, which after a server-side fallback is the fallback model
    cost_usd: estimateCost(msg.model ?? requestedModel, usage, requestedModel),
    duration_ms: durationMs,
    request_body: requestBody,
    raw: msg,
  };
}

// ---------------------------------------------------------------- Ollama

interface OllamaBody {
  model: string;
  stream: false;
  think?: boolean;
  format?: Record<string, unknown>;
  keep_alive: string;
  options: { temperature: number; num_ctx: number; num_predict: number };
  messages: { role: "system" | "user"; content: string }[];
}

/** Appended to the system prompt when the runner cannot enforce a schema (schema_mode "prompt"). */
export function schemaInstruction(schema: Record<string, unknown>, lang: Lang = "zh-Hant"): string {
  return lang === "en"
    ? `\n\n## Output format\nOutput one JSON object and nothing else: no markdown fences, no explanation. It must match this JSON Schema (every field required):\n${JSON.stringify(schema)}`
    : `\n\n## 輸出格式\n只輸出一個 JSON 物件，不要 markdown 圍欄、不要任何說明文字。這個物件必須符合下面的 JSON Schema（所有欄位都是必填）：\n${JSON.stringify(schema)}`;
}

export function buildOllamaRequest(
  cfg: OllamaConfig,
  args: RequestArgs,
  opts: { omitThink?: boolean; schemaMode?: SchemaMode } = {},
): HttpRequest {
  const mode: SchemaMode = opts.schemaMode ?? "format";
  const systemText = mode === "format" ? args.system : args.system + schemaInstruction(args.schema, args.lang);
  const numCtx = cfg.numCtx > 0 ? cfg.numCtx : estimateContext(systemText.length + args.user.length, outputUnits(args), cfg.think);
  const body: OllamaBody = {
    model: cfg.model,
    stream: false,
    keep_alive: cfg.keepAlive,
    options: { temperature: cfg.temperature, num_ctx: numCtx, num_predict: ollamaOutputCap(cfg, outputUnits(args)) },
    messages: [
      { role: "system", content: systemText },
      { role: "user", content: args.user },
    ],
  };
  if (mode === "format") body.format = args.schema;
  if (!opts.omitThink) body.think = cfg.think;
  return {
    url: `${trimSlash(cfg.baseUrl)}/api/chat`,
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

interface OllamaChat {
  model: string;
  message: { role: string; content: string; thinking?: string };
  done: boolean;
  done_reason?: string;
  prompt_eval_count?: number;
  eval_count?: number;
  total_duration?: number;
  error?: string;
}

function parseOllama(text: string, requestBody: string, durationMs: number, schemaMode: SchemaMode): ProviderResult {
  const numCtx = (JSON.parse(requestBody) as { options?: { num_ctx?: number } }).options?.num_ctx;
  let msg: OllamaChat;
  try {
    msg = JSON.parse(text) as OllamaChat;
  } catch {
    throw new ProviderError(t("provNotJson", { who: "Ollama" }), undefined, false, text);
  }
  if (msg.error) throw new ProviderError(`Ollama: ${msg.error}`, undefined, false, text);
  const stop = msg.done_reason ?? (msg.done ? "stop" : "unknown");
  if (stop === "length") throw new ProviderError(t("provTruncated", { limit: "num_predict" }), undefined, false, text);
  const usage: Usage = { input_tokens: msg.prompt_eval_count ?? 0, output_tokens: msg.eval_count ?? 0 };
  return {
    provider: "ollama",
    schema_mode: schemaMode,
    num_ctx: numCtx,
    // both modes: a format-mode reply can still carry <think> text or stray characters around the JSON
    text: extractJson(msg.message?.content ?? ""),
    thinking: msg.message?.thinking,
    model: msg.model,
    stop_reason: stop,
    usage,
    cost_usd: 0,
    duration_ms: msg.total_duration ? Math.round(msg.total_duration / 1_000_000) : durationMs,
    request_body: requestBody,
    raw: msg,
  };
}

// ---------------------------------------------------------------- shared

export function buildRequest(cfg: ProviderConfig, args: RequestArgs): HttpRequest {
  if (cfg.kind === "ollama") return buildOllamaRequest(cfg, args);
  if (cfg.kind === "anthropic") return buildAnthropicRequest(cfg, args);
  throw new Error(`engine ${cfg.kind} does not use HTTP`);
}

/** The engines this build offers, in menu order; the Claude Code engine only in a build that contains it (see build-flags.ts). */
export function availableEngines(): { kind: ProviderKind; label: StringKey }[] {
  const all: { kind: ProviderKind; label: StringKey }[] = [
    { kind: "claude_cli", label: "sClaudeCli" },
    { kind: "ollama", label: "sOllama" },
    { kind: "anthropic", label: "sAnthropic" },
    { kind: "instant", label: "sInstant" },
  ];
  return all.filter((e) => e.kind !== "claude_cli" || claudeCliEngine());
}

export function describeProvider(cfg: ProviderConfig): string {
  switch (cfg.kind) {
    case "ollama":
      return t("provLocal", { model: cfg.model, think: cfg.think ? t("provThink") : "" });
    case "anthropic":
      return t("provCloud", { model: cfg.model, effort: cfg.effort });
    case "claude_cli":
      return t("provCli", { model: cfg.model });
    case "instant":
      return t("provInstant");
  }
}

/** One call to the user's Claude Code command. Format errors are the caller's to retry; a failed process is not retried. */
async function requestViaCli(cfg: ClaudeCliConfig, args: RequestArgs, runner: CliRunner | undefined): Promise<ProviderResult> {
  if (!runner) throw new ProviderError(t("provCliUnavailable"), undefined, false);
  const argv = buildCliArgs(cfg, { system: args.system, user: args.user, schema: args.schema, lang: args.lang });
  const started = Date.now();
  let res: CliResult;
  try {
    res = await runner(cfg.bin, argv, args.user, CLI_TIMEOUT_MS);
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ENOENT") throw new ProviderError(t("provCliNotFound", { bin: cfg.bin }), undefined, false);
    if (err.code === "CLAUDE_START_FAILED") throw new ProviderError(t("provCliCannotStart", { bin: cfg.bin }), undefined, false);
    if (err.name === "TimeoutError") throw new ProviderError(t("provCliTimeout", { min: Math.round(CLI_TIMEOUT_MS / 60000) }), undefined, false);
    throw new ProviderError(t("provCliFailed", { detail: err.message }), undefined, false);
  }
  const parsed = parseCliOutput(res.stdout);
  if (!parsed.ok) {
    if (parsed.kind === "not_logged_in") throw new ProviderError(t("provCliNotLoggedIn"), undefined, false, res.stdout);
    const detail = parsed.detail || res.stderr.trim().slice(-300) || `exit ${res.code ?? "?"}`;
    throw new ProviderError(t("provCliFailed", { detail }), undefined, false, res.stdout || res.stderr);
  }
  return {
    provider: "claude_cli",
    schema_mode: "format",
    text: parsed.text,
    model: parsed.model ?? cfg.model,
    stop_reason: "stop",
    usage: parsed.usage,
    cost_usd: parsed.cost_usd,
    duration_ms: parsed.duration_ms ?? Date.now() - started,
    request_body: JSON.stringify({ bin: cfg.bin, argv, stdin_chars: args.user.length }),
    raw: parsed.raw,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimer(() => r(), ms));
}

function trimSlash(url: string): string {
  return url.replace(/\/+$/, "");
}

function errorDetail(text: string): string {
  try {
    const j = JSON.parse(text) as { error?: { message?: string } | string };
    if (typeof j.error === "string") return j.error;
    return j.error?.message ?? text;
  } catch {
    return text;
  }
}

/** Longest `retry-after` we wait out; beyond this the request fails with a rate-limit error. */
export const MAX_RETRY_AFTER_MS = 60_000;

/** `retry-after` in milliseconds (delta-seconds or an HTTP date), or null when absent or unreadable. */
export function parseRetryAfter(headers: Record<string, string> | undefined, now: number = Date.now()): number | null {
  if (!headers) return null;
  const raw = (headers["retry-after"] ?? Object.entries(headers).find(([k]) => k.toLowerCase() === "retry-after")?.[1])?.trim();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return Math.ceil(Number(raw) * 1000);
  const date = Date.parse(raw);
  return Number.isNaN(date) ? null : Math.max(0, date - now);
}

/** One structured-output request with a single retry on 429 / 5xx / network failure. */
export async function requestReport(
  cfg: ProviderConfig,
  http: HttpFn,
  args: RequestArgs,
  opts: { retries?: number; onRetry?: (err: ProviderError) => void; schemaMode?: SchemaMode; sleep?: (ms: number) => Promise<void>; cli?: CliRunner } = {},
): Promise<ProviderResult> {
  const wait = opts.sleep ?? sleep;
  if (cfg.kind === "instant") throw new ProviderError("the instant engine makes no request", undefined, false);
  if (cfg.kind === "claude_cli") return requestViaCli(cfg, args, opts.cli);
  if (cfg.kind === "anthropic" && !cfg.apiKey) throw new ProviderError(t("provNoKey"), undefined, false);
  const retries = opts.retries ?? 1;
  let attempt = 0;
  let thinkFallbackDone = false;
  // a caller that already learned this runner cannot enforce a schema passes "prompt" to skip the 501 round trip
  let schemaMode: SchemaMode = cfg.kind === "ollama" && opts.schemaMode === "prompt" ? "prompt" : "format";
  let omitThink = false;
  let req = cfg.kind === "ollama" && schemaMode === "prompt" ? buildOllamaRequest(cfg, args, { omitThink, schemaMode }) : buildRequest(cfg, args);
  for (;;) {
    const started = Date.now();
    let res: HttpResponse;
    try {
      res = await http(req);
    } catch (e) {
      // the caller's own timeout: waiting the same time again helps nobody, and it is not a connection failure
      if ((e as Error).name === "TimeoutError") throw new ProviderError((e as Error).message, undefined, false);
      const hint = cfg.kind === "ollama" ? t("provUnreachable", { url: cfg.baseUrl }) : t("connectionFailed");
      const err = new ProviderError(`${hint}: ${(e as Error).message}`, undefined, true);
      if (attempt++ < retries) {
        opts.onRetry?.(err);
        await wait(2000 * attempt);
        continue;
      }
      throw err;
    }
    if (cfg.kind === "ollama" && (res.status === 501 || res.status === 400) && /structured output|format/i.test(errorDetail(res.text)) && schemaMode === "format") {
      // e.g. Ollama's MLX runner: "structured output is unavailable" -> enforce the schema from the prompt instead
      schemaMode = "prompt";
      opts.onRetry?.(new ProviderError(t("provNoSchema"), res.status, false, res.text));
      req = buildOllamaRequest(cfg, args, { omitThink, schemaMode });
      continue;
    }
    if (res.status === 429 || res.status >= 500) {
      const err = new ProviderError(t("provHttp", { who: cfg.kind === "ollama" ? "Ollama" : "API", status: res.status, detail: errorDetail(res.text) }), res.status, true, res.text);
      if (attempt++ < retries) {
        const after = parseRetryAfter(res.headers);
        if (after !== null && after > MAX_RETRY_AFTER_MS) {
          const seconds = Math.ceil(after / 1000);
          throw new ProviderError(
            `${translateOr("provRateLimited", "Rate limited: the API asks to wait {seconds} s before retrying; try again later", { seconds })} (${err.message})`,
            res.status,
            false,
            res.text,
          );
        }
        opts.onRetry?.(err);
        await wait(after ?? 3000 * attempt);
        continue;
      }
      throw err;
    }
    if (res.status < 200 || res.status >= 300) {
      const detail = errorDetail(res.text);
      if (cfg.kind === "ollama") {
        // models without a thinking mode reject the `think` field: resend once without it
        if (res.status === 400 && /think/i.test(detail) && !thinkFallbackDone) {
          thinkFallbackDone = true;
          omitThink = true;
          req = buildOllamaRequest(cfg, args, { omitThink, schemaMode });
          continue;
        }
        if (res.status === 404 || /not found/i.test(detail)) {
          throw new ProviderError(t("provModelMissing", { model: cfg.model }), res.status, false, res.text);
        }
        throw new ProviderError(t("provHttp", { who: "Ollama", status: res.status, detail }), res.status, false, res.text);
      }
      throw new ProviderError(t("provHttp", { who: "API", status: res.status, detail }), res.status, false, res.text);
    }
    const ms = Date.now() - started;
    return cfg.kind === "ollama" ? parseOllama(res.text, req.body, ms, schemaMode) : parseAnthropic(res.text, req.body, ms, cfg.model);
  }
}
