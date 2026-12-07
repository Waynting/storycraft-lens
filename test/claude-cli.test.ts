import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildCliArgs, type CliRunner, DEFAULT_CLAUDE_CLI_CONFIG, parseCliOutput } from "../src/claude-cli";
import { resolveClaudeBin } from "../src/node-cli";
import { type HttpFn, ProviderError, requestReport } from "../src/provider";
import { runReview } from "../src/review";
import { CURVE_JSON_SCHEMA } from "../src/schema";
import { segment } from "../src/segment";
import { mockCurve } from "./fixtures/mock-curve";

const here = dirname(fileURLToPath(import.meta.url));
const khiva = readFileSync(join(here, "fixtures", "khiva.md"), "utf8");
const cfg = { ...DEFAULT_CLAUDE_CLI_CONFIG, model: "haiku" };
const noHttp: HttpFn = async () => {
  throw new Error("the CLI engine must not use HTTP");
};

/** the `--output-format json` document Claude Code 2.1.337 printed for a real structured-output call */
function cliSuccess(structured: unknown): string {
  return JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    duration_ms: 3594,
    duration_api_ms: 3146,
    num_turns: 2,
    result: JSON.stringify(structured),
    structured_output: structured,
    total_cost_usd: 0.0013492,
    usage: { input_tokens: 2, cache_creation_input_tokens: 5765, cache_read_input_tokens: 0, output_tokens: 392 },
    modelUsage: { "claude-haiku-5-5": { inputTokens: 2, outputTokens: 392 } },
  });
}

test("buildCliArgs: print mode, json output, schema, no tools, no session, system prompt; the note goes through stdin", () => {
  const argv = buildCliArgs(cfg, { system: "SYS", user: "USER", schema: CURVE_JSON_SCHEMA });
  assert.deepEqual(argv.slice(0, 4), ["-p", "--no-session-persistence", "--output-format", "json"]);
  assert.equal(argv[argv.indexOf("--model") + 1], "haiku");
  assert.equal(argv[argv.indexOf("--tools") + 1], "");
  assert.deepEqual(JSON.parse(argv[argv.indexOf("--json-schema") + 1] as string), CURVE_JSON_SCHEMA);
  assert.equal(argv[argv.indexOf("--system-prompt") + 1], "SYS");
  assert.ok(!argv.includes("--bare"), "--bare would drop the user's login");
  assert.ok(!argv.includes("USER"));
});

test("buildCliArgs: keeps the user's MCP servers, skills, hooks and plugins out of the session (A1)", () => {
  const argv = buildCliArgs(cfg, { system: "SYS", user: "USER", schema: CURVE_JSON_SCHEMA });
  assert.ok(argv.includes("--strict-mcp-config"));
  const mcp = argv[argv.indexOf("--mcp-config") + 1] as string;
  assert.equal(mcp, '{"mcpServers":{}}', "a raw argv item, no shell quotes");
  assert.deepEqual(JSON.parse(mcp), { mcpServers: {} });
  // --mcp-config takes several values: the next item must be an option, not swallowed as a config
  assert.match(argv[argv.indexOf("--mcp-config") + 2] ?? "", /^--/);
  assert.ok(argv.includes("--disable-slash-commands"));
  assert.equal(argv[argv.indexOf("--setting-sources") + 1], "");
  assert.equal(argv.filter((a) => a === "-p").length, 1);
});

test("parseCliOutput: structured_output becomes the reply text; usage, model and cost are read", () => {
  const structured = { paragraphs: [{ p: 1, t: 1 }, { p: 2, t: 5 }], summary: "Calm, then a door bursts open." };
  const parsed = parseCliOutput(`${cliSuccess(structured)}\n`);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(JSON.parse(parsed.text), structured);
  assert.equal(parsed.model, "claude-haiku-5-5");
  assert.deepEqual(parsed.usage, { input_tokens: 2, output_tokens: 392, cache_read_input_tokens: 0, cache_creation_input_tokens: 5765 });
  assert.equal(parsed.cost_usd, 0.0013492);
  assert.equal(parsed.duration_ms, 3594);
});

test("parseCliOutput: not signed in, other errors, and non-JSON output are told apart", () => {
  const notLoggedIn = JSON.stringify({ type: "result", is_error: true, api_error: "no_credential", result: "Not logged in · Please run /login", usage: {} });
  const a = parseCliOutput(notLoggedIn);
  assert.equal(a.ok, false);
  if (!a.ok) assert.equal(a.kind, "not_logged_in");
  const other = parseCliOutput(JSON.stringify({ type: "result", is_error: true, result: "Rate limit reached", usage: {} }));
  assert.equal(other.ok, false);
  if (!other.ok) {
    assert.equal(other.kind, "error");
    assert.match(other.detail, /Rate limit/);
  }
  const junk = parseCliOutput("Segmentation fault");
  assert.equal(junk.ok, false);
  if (!junk.ok) assert.equal(junk.kind, "not_json");
  // a plain-text result without structured_output still comes back as text for the JSON extractor
  const plain = parseCliOutput(JSON.stringify({ type: "result", is_error: false, result: '{"paragraphs":[],"summary":"x"}', usage: {} }));
  assert.equal(plain.ok, true);
  if (plain.ok) assert.equal(plain.text, '{"paragraphs":[],"summary":"x"}');
});

test("runReview with the Claude Code engine: one spawn, the note on stdin, a curve from structured_output", async () => {
  const seg = segment(khiva);
  const calls: { bin: string; argv: string[]; stdin: string }[] = [];
  const runner: CliRunner = async (bin, argv, stdin) => {
    calls.push({ bin, argv, stdin });
    return { code: 0, stdout: cliSuccess(mockCurve(seg)), stderr: "" };
  };
  const snap = await runReview({ note: "khiva.md", markdown: khiva, scope: "note", cfg, http: noHttp, cli: runner });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.bin, "claude");
  assert.match(calls[0]!.stdin, /¶34/);
  assert.match(calls[0]!.argv[calls[0]!.argv.indexOf("--system-prompt") + 1] ?? "", /張力/);
  assert.equal(snap.provider, "claude_cli");
  assert.equal(snap.model, "claude-haiku-5-5");
  assert.equal(snap.curve?.points.length, 34);
  assert.equal(snap.attempts, 1);
  assert.equal(snap.usage.output_tokens, 392);
});

test("Claude Code engine errors: command missing, not signed in, process failure, no runner", async () => {
  const args = { system: "s", user: "u", schema: CURVE_JSON_SCHEMA, paragraphs: 1 };
  const enoent: CliRunner = async () => {
    const e = new Error("spawn claude ENOENT") as NodeJS.ErrnoException;
    e.code = "ENOENT";
    throw e;
  };
  await assert.rejects(requestReport(cfg, noHttp, args, { cli: enoent }), (e: unknown) => e instanceof ProviderError && /not found|找不到/.test(e.message));
  const notLoggedIn: CliRunner = async () => ({ code: 1, stdout: JSON.stringify({ is_error: true, api_error: "no_credential", result: "Not logged in" }), stderr: "" });
  await assert.rejects(requestReport(cfg, noHttp, args, { cli: notLoggedIn }), (e: unknown) => e instanceof ProviderError && /signed in|登入/.test(e.message));
  const crashed: CliRunner = async () => ({ code: 2, stdout: "", stderr: "error: unknown option '--json-schema'" });
  await assert.rejects(requestReport(cfg, noHttp, args, { cli: crashed }), (e: unknown) => e instanceof ProviderError && /unknown option/.test(e.message));
  await assert.rejects(requestReport(cfg, noHttp, args, {}), (e: unknown) => e instanceof ProviderError && /STORYCRAFT_CLAUDE_CLI/.test(e.message));
});

test("resolveClaudeBin: explicit paths pass through; a bare name is found on PATH or in the usual places", () => {
  assert.equal(resolveClaudeBin("/opt/x/claude", {}, () => false, "linux"), "/opt/x/claude");
  const exists = (p: string): boolean => p === "/usr/bin/claude" || p.endsWith("/.local/bin/claude");
  assert.equal(resolveClaudeBin("claude", { PATH: "/nowhere:/usr/bin" }, exists, "linux"), "/usr/bin/claude");
  assert.ok(resolveClaudeBin("claude", { PATH: "/nowhere" }, exists, "linux").endsWith("/.local/bin/claude"));
  assert.equal(resolveClaudeBin("", { PATH: "" }, () => false, "linux"), "claude");
});
