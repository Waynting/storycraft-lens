import { test } from "node:test";
import assert from "node:assert/strict";
import {
  ANTHROPIC_MAX_OUTPUT,
  DEFAULT_ANTHROPIC_CONFIG,
  DEFAULT_OLLAMA_CONFIG,
  MAX_RETRY_AFTER_MS,
  MODELS,
  OLLAMA_MAX_OUTPUT,
  anthropicOutputCap,
  estimateContext,
  estimateCost,
  type HttpFn,
  type HttpRequest,
  maxParagraphs,
  ollamaOutputCap,
  parseRetryAfter,
  ProviderError,
  buildRequest,
  replyTokens,
  requestReport,
} from "../src/provider";

const args = { system: "SYS", user: "USER", schema: { type: "object", properties: {}, required: [], additionalProperties: false } };
const ollama = { ...DEFAULT_OLLAMA_CONFIG, model: "qwen3.5:9b" };
// the fallback is opted into here so the tests below can check where it is and is not sent
const anthropic = { ...DEFAULT_ANTHROPIC_CONFIG, model: "claude-sonnet-5-5", effort: "high" as const, apiKey: "k", serverSideFallback: true };

function fakeHttp(responses: { status: number; body: unknown; headers?: Record<string, string> }[]): { http: HttpFn; calls: HttpRequest[] } {
  const calls: HttpRequest[] = [];
  const http: HttpFn = async (req) => {
    calls.push(req);
    const r = responses.shift();
    if (!r) throw new Error("no more responses");
    return { status: r.status, text: typeof r.body === "string" ? r.body : JSON.stringify(r.body), headers: r.headers };
  };
  return { http, calls };
}

test("ollama request: /api/chat, schema in format, think flag, raised num_ctx, no streaming", () => {
  const req = buildRequest(ollama, { ...args, paragraphs: 1 });
  assert.equal(req.url, "http://localhost:11434/api/chat");
  const body = JSON.parse(req.body) as Record<string, unknown>;
  assert.equal(body["model"], "qwen3.5:9b");
  assert.equal(body["stream"], false);
  assert.equal(body["think"], false);
  assert.deepEqual(body["format"], args.schema);
  assert.deepEqual(body["options"], { temperature: 0, num_ctx: 8192, num_predict: 4000 }); // tiny prompt -> floor
  assert.deepEqual(body["messages"], [
    { role: "system", content: "SYS" },
    { role: "user", content: "USER" },
  ]);
});

test("ollama response: content is the JSON, usage from eval counts, cost 0, duration from total_duration", async () => {
  const { http } = fakeHttp([
    {
      status: 200,
      body: {
        model: "qwen3.5:9b",
        message: { role: "assistant", content: '{"ok":true}', thinking: "…" },
        done: true,
        done_reason: "stop",
        prompt_eval_count: 5000,
        eval_count: 7000,
        total_duration: 180_000_000_000,
      },
    },
  ]);
  const res = await requestReport(ollama, http, args);
  assert.equal(res.provider, "ollama");
  assert.equal(res.text, '{"ok":true}');
  assert.equal(res.thinking, "…");
  assert.deepEqual(res.usage, { input_tokens: 5000, output_tokens: 7000 });
  assert.equal(res.cost_usd, 0);
  assert.equal(res.duration_ms, 180_000);
});

test("ollama: missing model gives a pull hint; truncated output is an error", async () => {
  const notFound = fakeHttp([{ status: 404, body: { error: "model 'qwen3.5:9b' not found" } }]);
  await assert.rejects(requestReport(ollama, notFound.http, args), (e: unknown) => e instanceof ProviderError && /ollama pull qwen3\.5:9b/.test(e.message));

  const truncated = fakeHttp([{ status: 200, body: { model: "m", message: { role: "assistant", content: "{" }, done: true, done_reason: "length" } }]);
  await assert.rejects(requestReport(ollama, truncated.http, args), /num_predict/);
});

test("ollama: a model without thinking mode gets the request resent without `think`", async () => {
  const { http, calls } = fakeHttp([
    { status: 400, body: { error: '"gemma3:12b" does not support thinking' } },
    { status: 200, body: { model: "gemma3:12b", message: { role: "assistant", content: "{}" }, done: true, done_reason: "stop" } },
  ]);
  const res = await requestReport({ ...ollama, model: "gemma3:12b" }, http, args);
  assert.equal(res.text, "{}");
  assert.equal(calls.length, 2);
  assert.ok("think" in (JSON.parse(calls[0]!.body) as object));
  assert.ok(!("think" in (JSON.parse(calls[1]!.body) as object)));
});

test("ollama: connection failure is retried once, then surfaces a hint", async () => {
  let n = 0;
  const http: HttpFn = async () => {
    n++;
    throw new Error("ECONNREFUSED");
  };
  await assert.rejects(requestReport(ollama, http, args), /Cannot reach Ollama/);
  assert.equal(n, 2);
});

test("anthropic request: 2026-10-21 version, structured output, no temperature, fallback header", () => {
  const req = buildRequest(anthropic, { ...args, paragraphs: 34 });
  assert.equal(req.url, "https://api.anthropic.com/v1/messages");
  assert.equal(req.headers["anthropic-version"], "2026-10-21");
  assert.equal(req.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
  const body = JSON.parse(req.body) as Record<string, unknown>;
  assert.equal(body["fallbacks"], "default");
  assert.equal(body["temperature"], undefined);
  assert.equal(body["tool_choice"], undefined);
  assert.deepEqual(body["output_config"], { effort: "high", format: { type: "json_schema", schema: args.schema } });
  assert.equal(body["max_tokens"], anthropicOutputCap(anthropic, 34));
  assert.ok((body["max_tokens"] as number) > 4000, "thinking reserve on top of the reply");
  // the system prompt is below the minimum cacheable length, so it carries no cache_control marker
  assert.deepEqual(body["system"], [{ type: "text", text: "SYS" }]);
});

test("anthropic request: the default config sends no server-side fallback", () => {
  assert.equal(DEFAULT_ANTHROPIC_CONFIG.serverSideFallback, false);
  const req = buildRequest({ ...DEFAULT_ANTHROPIC_CONFIG, model: "claude-sonnet-5-5", apiKey: "k" }, args);
  assert.equal(req.headers["anthropic-beta"], undefined);
  assert.equal((JSON.parse(req.body) as Record<string, unknown>)["fallbacks"], undefined);
});

test("anthropic request: fallback only where the model accepts it, effort only for known models", () => {
  const haiku = JSON.parse(buildRequest({ ...anthropic, model: "claude-haiku-5-5" }, args).body) as Record<string, unknown>;
  const haikuReq = buildRequest({ ...anthropic, model: "claude-haiku-5-5" }, args);
  assert.equal(haiku["fallbacks"], undefined); // Haiku 5.5 has no server-side fallback
  assert.equal(haikuReq.headers["anthropic-beta"], undefined);
  assert.deepEqual(haiku["output_config"], { effort: "high", format: { type: "json_schema", schema: args.schema } });

  const off = buildRequest({ ...anthropic, serverSideFallback: false }, args);
  assert.equal(off.headers["anthropic-beta"], undefined);
  assert.equal((JSON.parse(off.body) as Record<string, unknown>)["fallbacks"], undefined);

  const unknown = JSON.parse(buildRequest({ ...anthropic, model: "claude-some-future-model" }, args).body) as { output_config: Record<string, unknown>; fallbacks?: unknown };
  assert.equal(unknown.output_config["effort"], undefined);
  assert.equal(unknown.fallbacks, undefined);

  assert.deepEqual(
    MODELS.map((m) => m.id),
    ["claude-sonnet-5-5", "claude-haiku-5-5", "claude-opus-5-5", "claude-fable-5-2"],
  );
});

test("anthropic response: text block parsed, cost estimated, max_tokens is an error", async () => {
  const ok = fakeHttp([
    {
      status: 200,
      body: { model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: '{"a":1}' }], usage: { input_tokens: 1_000_000, output_tokens: 100_000 } },
    },
  ]);
  const res = await requestReport(anthropic, ok.http, args);
  assert.equal(res.text, '{"a":1}');
  assert.equal(res.cost_usd, 3); // $2 + $1

  const cut = fakeHttp([{ status: 200, body: { model: "m", stop_reason: "max_tokens", content: [{ type: "text", text: "{" }], usage: { input_tokens: 1, output_tokens: 1 } } }]);
  await assert.rejects(requestReport(anthropic, cut.http, args), /max_tokens/);
});

test("ollama: a runner without structured output falls back to a prompt-embedded schema and fenced JSON is extracted", async () => {
  const { http, calls } = fakeHttp([
    { status: 501, body: { error: "structured output is unavailable" } },
    { status: 200, body: { model: "qwen3.5:9b", message: { role: "assistant", content: '```json\n{"ok":true}\n```' }, done: true, done_reason: "stop", prompt_eval_count: 1, eval_count: 1 } },
  ]);
  const res = await requestReport(ollama, http, args);
  assert.equal(calls.length, 2);
  const first = JSON.parse(calls[0]!.body) as Record<string, unknown>;
  const second = JSON.parse(calls[1]!.body) as { format?: unknown; messages: { role: string; content: string }[] };
  assert.ok("format" in first);
  assert.ok(!("format" in second));
  assert.match(second.messages[0]!.content, /JSON Schema/);
  assert.ok(second.messages[0]!.content.includes('"additionalProperties":false'));
  assert.equal(res.schema_mode, "prompt");
  assert.equal(res.text, '{"ok":true}');
});

test("estimateContext: sized from prompt length and paragraph count, clamped, bigger with thinking", () => {
  assert.equal(estimateContext(100, 1, false), 8192); // floor
  assert.equal(estimateContext(6400, 34, false), 8192); // the Khiva article: ~3k prompt tokens + ~400 reply tokens fit the floor
  const long = estimateContext(30_000, 150, false);
  assert.ok(long >= 32768 && long <= 40960, String(long));
  assert.ok(estimateContext(30_000, 150, true) > long);
  assert.equal(estimateContext(200_000, 400, true), 65536); // ceiling
  assert.equal(long % 2048, 0);
  const req = buildRequest({ ...ollama, numCtx: 0 }, { ...args, paragraphs: 150, user: "x".repeat(30_000) });
  assert.equal((JSON.parse(req.body) as { options: { num_ctx: number } }).options.num_ctx, estimateContext(args.system.length + 30_000, 150, false));
  const fixed = buildRequest({ ...ollama, numCtx: 16384 }, args);
  assert.equal((JSON.parse(fixed.body) as { options: { num_ctx: number } }).options.num_ctx, 16384);
});

test("output caps: derived from the paragraph count, never below the setting, clamped, more with thinking", () => {
  assert.equal(replyTokens(0), 520);
  assert.equal(replyTokens(300), Math.ceil((300 * 15 + 400) * 1.3));
  // small note: the configured minimum wins
  assert.equal(ollamaOutputCap(ollama, 10), 4000);
  // 300 short paragraphs overran the old fixed 4000
  assert.ok(ollamaOutputCap(ollama, 300) > 300 * 15);
  assert.ok(ollamaOutputCap({ ...ollama, think: true }, 300) > ollamaOutputCap(ollama, 300));
  assert.equal(ollamaOutputCap(ollama, 100_000), OLLAMA_MAX_OUTPUT);
  assert.equal(ollamaOutputCap({ ...ollama, numPredict: 50_000 }, 10), 50_000);
  // anthropic: thinking reserve grows with effort, derived cap stays non-streaming sized
  assert.ok(anthropicOutputCap({ ...anthropic, effort: "max" }, 300) > anthropicOutputCap({ ...anthropic, effort: "low" }, 300));
  assert.equal(anthropicOutputCap(anthropic, 100_000), ANTHROPIC_MAX_OUTPUT);
  assert.equal(anthropicOutputCap({ ...anthropic, maxTokens: 500_000 }, 10), 128_000);
  const body = JSON.parse(buildRequest(ollama, { ...args, paragraphs: 300 }).body) as { options: { num_predict: number } };
  assert.equal(body.options.num_predict, ollamaOutputCap(ollama, 300));
});

test("maxParagraphs: the reply for that many paragraphs fits under the cap with the thinking reserve, one more does not", () => {
  const cases = [
    { cfg: anthropic, ceiling: ANTHROPIC_MAX_OUTPUT, reserve: 4000 },
    { cfg: { ...anthropic, effort: "max" as const }, ceiling: ANTHROPIC_MAX_OUTPUT, reserve: 8000 },
    { cfg: ollama, ceiling: OLLAMA_MAX_OUTPUT, reserve: 0 },
    { cfg: { ...ollama, think: true }, ceiling: OLLAMA_MAX_OUTPUT, reserve: 6000 },
  ];
  for (const { cfg, ceiling, reserve } of cases) {
    const n = maxParagraphs(cfg);
    assert.ok(n >= 300, `${cfg.kind} limit ${n} should cover a 300-paragraph note`);
    assert.ok(replyTokens(n) + reserve <= ceiling, "fits");
    assert.ok(replyTokens(n + 1) + reserve > ceiling, "one more would not");
  }
});

test("estimateCost: priced by the answering model, falls back to the requested one, counts cache reads and writes", () => {
  const u = { input_tokens: 1_000_000, output_tokens: 100_000 };
  assert.equal(estimateCost("claude-opus-4-8", u, "claude-opus-5-5"), 7.5); // a fallback answer: $5 + $2.5
  assert.equal(estimateCost("claude-unknown", u, "claude-sonnet-5-5"), 3);
  assert.equal(estimateCost("claude-unknown", u), 0);
  // input_tokens excludes cache reads/writes: 1M read on Sonnet 5.5 = $0.10, 1M written = $2.50
  assert.equal(estimateCost("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 1_000_000 }), 0.1);
  assert.equal(estimateCost("claude-sonnet-5-5", { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000 }), 2.5);
  // Haiku 5.5 long-prompt rate card above 100K prompt tokens
  assert.equal(estimateCost("claude-haiku-5-5", { input_tokens: 50_000, output_tokens: 0 }), 0.005);
  assert.equal(estimateCost("claude-haiku-5-5", { input_tokens: 200_000, output_tokens: 0 }), 0.1);
});

test("anthropic response: a fallback model's answer is priced at its own rates", async () => {
  const { http } = fakeHttp([
    { status: 200, body: { model: "claude-opus-5", stop_reason: "end_turn", content: [{ type: "fallback" }, { type: "text", text: "{}" }], usage: { input_tokens: 1_000_000, output_tokens: 0 } } },
  ]);
  const res = await requestReport({ ...anthropic, model: "claude-opus-5-5" }, http, args);
  assert.equal(res.model, "claude-opus-5");
  assert.equal(res.cost_usd, 5);
});

test("replies go through extractJson in format mode too (anthropic and ollama)", async () => {
  const a = fakeHttp([{ status: 200, body: { model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [{ type: "text", text: '\u200b```json\n{"a":1}\n```' }], usage: { input_tokens: 1, output_tokens: 1 } } }]);
  assert.equal((await requestReport(anthropic, a.http, args)).text, '{"a":1}');
  const o = fakeHttp([{ status: 200, body: { model: "m", message: { role: "assistant", content: 'Sure: {"ok":true' }, done: true, done_reason: "stop" } }]);
  const res = await requestReport(ollama, o.http, args);
  assert.equal(res.schema_mode, "format");
  assert.deepEqual(JSON.parse(res.text), { ok: true });
});

test("parseRetryAfter: seconds, HTTP date, absent, garbage", () => {
  assert.equal(parseRetryAfter({ "retry-after": "7" }), 7000);
  assert.equal(parseRetryAfter({ "retry-after": "1.5" }), 1500);
  assert.equal(parseRetryAfter({ "retry-after": new Date(10_000 + 20_000).toUTCString() }, 10_000), 20_000);
  assert.equal(parseRetryAfter(undefined), null);
  assert.equal(parseRetryAfter({}), null);
  assert.equal(parseRetryAfter({ "retry-after": "soon" }), null);
});

test("429: retry-after is honoured, absent falls back to the fixed backoff, too long fails without sleeping", async () => {
  const ok = { status: 200, body: { model: "claude-sonnet-5-5", stop_reason: "end_turn", content: [{ type: "text", text: "{}" }], usage: { input_tokens: 1, output_tokens: 1 } } };
  const limited = (headers?: Record<string, string>) => ({ status: 429, body: { type: "error", error: { type: "rate_limit_error", message: "slow down" } }, headers });

  let slept: number[] = [];
  const sleep = async (ms: number) => {
    slept.push(ms);
  };
  const honoured = fakeHttp([limited({ "retry-after": "12" }), ok]);
  await requestReport(anthropic, honoured.http, args, { sleep });
  assert.deepEqual(slept, [12_000]);
  assert.equal(honoured.calls.length, 2);

  slept = [];
  const absent = fakeHttp([limited(), ok]);
  await requestReport(anthropic, absent.http, args, { sleep });
  assert.deepEqual(slept, [3000]);

  slept = [];
  const tooLong = fakeHttp([limited({ "retry-after": String(MAX_RETRY_AFTER_MS / 1000 + 1) }), ok]);
  await assert.rejects(
    requestReport(anthropic, tooLong.http, args, { sleep }),
    (e: unknown) => e instanceof ProviderError && e.status === 429 && !e.retryable && /61/.test(e.message),
  );
  assert.deepEqual(slept, []);
  assert.equal(tooLong.calls.length, 1);
});

test("anthropic: connection failure is retried once, then surfaces a translated hint", async () => {
  let n = 0;
  const http: HttpFn = async () => {
    n++;
    throw new Error("ENOTFOUND");
  };
  await assert.rejects(requestReport(anthropic, http, args, { sleep: async () => undefined }), /(Connection failed|連線失敗): ENOTFOUND/);
  assert.equal(n, 2);
});

test("anthropic default: Haiku at effort low (measured 2026-12-07)", () => {
  assert.equal(DEFAULT_ANTHROPIC_CONFIG.model, "claude-haiku-5-5");
  assert.equal(DEFAULT_ANTHROPIC_CONFIG.effort, "low");
});
