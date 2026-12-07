/**
 * Engine "claude_cli": the user's own Claude Code command (`claude -p`), which answers with their
 * Claude plan and needs no API key. Pure helpers here (argument list, output parsing); the process
 * is spawned by a runner the caller injects (node-cli.ts in Obsidian and Node, a fake in tests).
 */
import type { Lang } from "./lang";

export interface ClaudeCliConfig {
  kind: "claude_cli";
  /** the command: "claude" (searched in the usual places) or an absolute path */
  bin: string;
  /** alias or full id accepted by `claude --model`: haiku, sonnet, opus */
  model: string;
}

export const DEFAULT_CLAUDE_CLI_CONFIG: ClaudeCliConfig = { kind: "claude_cli", bin: "claude", model: "haiku" };

export const CLAUDE_CLI_MODELS = [
  { id: "haiku", label: "Haiku" },
  { id: "sonnet", label: "Sonnet" },
  { id: "opus", label: "Opus" },
];

/** one headless call may take this long; Haiku answers a 34-paragraph note in a few seconds */
export const CLI_TIMEOUT_MS = 3 * 60 * 1000;

export interface CliResult {
  code: number | null;
  stdout: string;
  stderr: string;
}
/** Spawn `bin` with `argv`, feed `stdin`, collect the output. Rejects with an Error whose `code` is "ENOENT" when the command does not exist. */
export type CliRunner = (bin: string, argv: string[], stdin: string, timeoutMs: number) => Promise<CliResult>;

export interface CliRequest {
  system: string;
  user: string;
  schema: Record<string, unknown>;
  lang?: Lang;
}

/** an MCP config with no servers; with --strict-mcp-config it keeps every user, project and claude.ai server out */
export const EMPTY_MCP_CONFIG = '{"mcpServers":{}}';

/**
 * `claude -p` with structured output. No `--bare` (it drops the login), `--tools ""` so the model
 * never reads files or runs commands, no session persistence. The note goes through stdin.
 *
 * `claude -p` is a full Claude Code session: without the next flags it loads the user's MCP servers,
 * claude.ai connectors, plugins, hooks and skills into the prompt (measured: ~77k input tokens for a
 * 3.5k-token note). `--strict-mcp-config` with an empty `--mcp-config` drops every MCP server,
 * `--disable-slash-commands` the skills, `--setting-sources ""` the user/project/local settings
 * (hooks, plugins). Measured: the login still works and a one-line prompt is 573 tokens.
 * Each item is one argv entry for spawn, so there is no shell quoting here.
 */
export function buildCliArgs(cfg: ClaudeCliConfig, req: CliRequest): string[] {
  return [
    "-p",
    "--no-session-persistence",
    "--output-format",
    "json",
    "--model",
    cfg.model,
    "--tools",
    "",
    "--strict-mcp-config",
    "--mcp-config",
    EMPTY_MCP_CONFIG,
    "--disable-slash-commands",
    "--setting-sources",
    "",
    "--json-schema",
    JSON.stringify(req.schema),
    "--system-prompt",
    req.system,
  ];
}

/** the `--output-format json` document of Claude Code 2.1 (fields we read) */
interface CliOutput {
  type?: string;
  is_error?: boolean;
  api_error?: string | null;
  result?: unknown;
  structured_output?: unknown;
  usage?: { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
  modelUsage?: Record<string, unknown>;
  total_cost_usd?: number;
  duration_ms?: number;
  duration_api_ms?: number;
}

export type CliParse =
  | {
      ok: true;
      /** the JSON reply as text (structured_output when present, else the result text) */
      text: string;
      model: string | null;
      usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
      /** what Claude Code reports; nominal for a subscription */
      cost_usd: number;
      duration_ms: number | null;
      raw: unknown;
    }
  | { ok: false; kind: "not_logged_in" | "error" | "not_json"; detail: string; raw: unknown };

export function parseCliOutput(stdout: string): CliParse {
  let out: CliOutput;
  try {
    // the CLI may print a line or two before the document; take the last JSON object
    const start = stdout.lastIndexOf("\n{") >= 0 ? stdout.lastIndexOf("\n{") + 1 : stdout.indexOf("{");
    out = JSON.parse(stdout.slice(start)) as CliOutput;
  } catch {
    return { ok: false, kind: "not_json", detail: stdout.trim().slice(-300), raw: stdout };
  }
  const result = typeof out.result === "string" ? out.result : out.result === undefined ? "" : JSON.stringify(out.result);
  if (out.is_error) {
    if (out.api_error === "no_credential" || /not logged in/i.test(result)) return { ok: false, kind: "not_logged_in", detail: result, raw: out };
    return { ok: false, kind: "error", detail: result || out.api_error || "unknown error", raw: out };
  }
  const text = out.structured_output !== undefined ? JSON.stringify(out.structured_output) : result;
  const u = out.usage ?? {};
  return {
    ok: true,
    text,
    model: Object.keys(out.modelUsage ?? {})[0] ?? null,
    usage: { input_tokens: u.input_tokens ?? 0, output_tokens: u.output_tokens ?? 0, cache_read_input_tokens: u.cache_read_input_tokens ?? 0, cache_creation_input_tokens: u.cache_creation_input_tokens ?? 0 },
    cost_usd: out.total_cost_usd ?? 0,
    duration_ms: out.duration_ms ?? null,
    raw: out,
  };
}
