/**
 * Run the curve pipeline on one note without Obsidian and print timing, the curve and the summary.
 *
 *   npm run day0 -- <note.md>                      # Ollama by default, Anthropic when ANTHROPIC_API_KEY is set
 *   npm run day0 -- <note.md> --provider ollama --model qwen3.5:9b --think
 *   npm run day0 -- <note.md> --provider anthropic --model claude-sonnet-5-5
 *   npm run day0 -- <note.md> --provider claude_cli --model haiku      # your own Claude Code command, no key
 *   npm run day0 -- <note.md> --provider instant                      # text cues only, no model
 *   npm run day0 -- <note.md> --dump-prompt        # no API: print what would be sent
 *   npm run day0 -- <note.md> --section 60         # only the section containing line 60 (0-based)
 *   flags: --effort <low|medium|high|xhigh|max> (anthropic) --ollama-url <url> --num-ctx <n> --num-predict <n> (ollama)
 *          --lang <zh-Hant|zh-Hans|en> (override detection) --ui <zh|en> --out <dir> (default ./out/.storycraft) --force
 *          --scoring <absolute|relative> (relative: compare pairs of paragraphs) --runs <1–5> (average several requests)
 */
import { basename, resolve } from "node:path";
import { readFileSync } from "node:fs";
import { setUiLang, type UiLang } from "../src/i18n";
import { detectLanguage, type Lang } from "../src/lang";
import { reviewEvent } from "../src/log";
import { buildUserMessage, systemPrompt } from "../src/prompt";
import { nodeCli } from "../src/node-cli";
import { DEFAULT_ANTHROPIC_CONFIG, DEFAULT_CLAUDE_CLI_CONFIG, DEFAULT_INSTANT_CONFIG, DEFAULT_OLLAMA_CONFIG, EFFORTS, type Effort, type ProviderConfig, type ProviderKind, describeProvider } from "../src/provider";
import { nodeHttp } from "./node-http";
import { prepare, runReview, TooLongError } from "../src/review";
import { FsLogSink } from "./fs-sink";

interface Args {
  file: string;
  section?: number;
  dumpPrompt: boolean;
  out: string;
  provider: ProviderKind;
  model: string | null;
  effort: Effort;
  ollamaUrl: string;
  think: boolean;
  numCtx: number;
  numPredict: number;
  lang: Lang | null;
  ui: UiLang;
  force: boolean;
  scoring: "absolute" | "relative";
  runs: number;
  claudeBin: string;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    file: "",
    dumpPrompt: false,
    out: resolve("out/.storycraft"),
    provider: process.env["ANTHROPIC_API_KEY"] ? "anthropic" : "ollama",
    model: null,
    effort: DEFAULT_ANTHROPIC_CONFIG.effort,
    ollamaUrl: DEFAULT_OLLAMA_CONFIG.baseUrl,
    think: DEFAULT_OLLAMA_CONFIG.think,
    numCtx: DEFAULT_OLLAMA_CONFIG.numCtx,
    numPredict: DEFAULT_OLLAMA_CONFIG.numPredict,
    lang: null,
    ui: "en",
    force: false,
    scoring: "absolute",
    runs: 1,
    claudeBin: DEFAULT_CLAUDE_CLI_CONFIG.bin,
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] as string;
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`${tok} needs a value`);
      return v;
    };
    switch (tok) {
      case "--section":
        a.section = Number(next());
        break;
      case "--dump-prompt":
        a.dumpPrompt = true;
        break;
      case "--out":
        a.out = resolve(next());
        break;
      case "--provider": {
        const v = next().replace("-", "_");
        if (!["ollama", "anthropic", "claude_cli", "instant"].includes(v)) throw new Error("provider must be ollama, anthropic, claude_cli or instant");
        a.provider = v as ProviderKind;
        break;
      }
      case "--claude-bin":
        a.claudeBin = next();
        break;
      case "--model":
        a.model = next();
        break;
      case "--effort": {
        const e = next() as Effort;
        if (!EFFORTS.includes(e)) throw new Error(`effort must be one of ${EFFORTS.join(", ")}`);
        a.effort = e;
        break;
      }
      case "--ollama-url":
        a.ollamaUrl = next();
        break;
      case "--think":
        a.think = true;
        break;
      case "--num-ctx":
        a.numCtx = Number(next());
        break;
      case "--num-predict":
        a.numPredict = Number(next());
        break;
      case "--lang":
        a.lang = next() as Lang;
        break;
      case "--ui":
        a.ui = next() as UiLang;
        break;
      case "--scoring": {
        const v = next();
        if (v !== "absolute" && v !== "relative") throw new Error("scoring must be absolute or relative");
        a.scoring = v;
        break;
      }
      case "--runs":
        a.runs = Number(next());
        break;
      case "--force":
        a.force = true;
        break;
      default:
        if (tok.startsWith("--")) throw new Error(`unknown flag ${tok}`);
        a.file = resolve(tok);
    }
  }
  if (!a.file) throw new Error("usage: npm run day0 -- <note.md> [flags]");
  return a;
}

/**
 * The key from ./.env (git-ignored): either `ANTHROPIC_API_KEY=sk-...` or the bare key on a line.
 * Only read when `--provider anthropic` is asked for, so a .env never switches the default away from Ollama.
 */
function keyFromDotEnv(): string {
  let text: string;
  try {
    text = readFileSync(resolve(".env"), "utf8");
  } catch {
    return "";
  }
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const named = /^(?:export\s+)?ANTHROPIC_API_KEY\s*=\s*(.*)$/.exec(line);
    const value = named ? (named[1] as string) : line.includes("=") ? "" : line;
    const key = value.trim().replace(/^["']|["']$/g, "");
    if (key) return key;
  }
  return "";
}

function config(a: Args): ProviderConfig {
  if (a.provider === "instant") return DEFAULT_INSTANT_CONFIG;
  if (a.provider === "claude_cli") return { ...DEFAULT_CLAUDE_CLI_CONFIG, bin: a.claudeBin, model: a.model ?? DEFAULT_CLAUDE_CLI_CONFIG.model };
  if (a.provider === "ollama") {
    return { ...DEFAULT_OLLAMA_CONFIG, baseUrl: a.ollamaUrl, model: a.model ?? DEFAULT_OLLAMA_CONFIG.model, think: a.think, numCtx: a.numCtx, numPredict: a.numPredict };
  }
  const apiKey = process.env["ANTHROPIC_API_KEY"] ?? keyFromDotEnv();
  if (!apiKey) throw new Error("ANTHROPIC_API_KEY is not set (export it, or put it in ./.env)");
  return { ...DEFAULT_ANTHROPIC_CONFIG, apiKey, model: a.model ?? DEFAULT_ANTHROPIC_CONFIG.model, effort: a.effort };
}

const BARS = ["▁", "▂", "▄", "▆", "█"];
function sparkline(tension: number[]): string {
  return tension.map((v) => BARS[Math.min(5, Math.max(1, Math.round(v))) - 1]).join("");
}

async function main(): Promise<void> {
  const a = parseArgs(process.argv.slice(2));
  setUiLang(a.ui);
  const markdown = readFileSync(a.file, "utf8");
  const note = basename(a.file);
  const scope = a.section === undefined ? "note" : "section";
  const { paragraphs, words } = prepare(markdown, scope, a.section ?? 0);
  const lang = a.lang ?? detectLanguage(paragraphs.map((p) => p.text).join("\n"));
  console.log(`${note}: ${paragraphs.length} paragraphs, ${words} words, language ${lang}`);

  if (a.dumpPrompt) {
    console.log("\n===== system =====\n");
    console.log(systemPrompt(lang));
    console.log("\n===== user =====\n");
    console.log(buildUserMessage(paragraphs, lang, words));
    return;
  }

  const cfg = config(a);
  console.log(`provider: ${describeProvider(cfg)}`);
  const t0 = Date.now();
  let snapshot;
  try {
    snapshot = await runReview({ note, markdown, scope, cursorLine: a.section ?? 0, lang, cfg, http: nodeHttp, cli: nodeCli, force: a.force, scoring: a.scoring, runs: a.runs, onStatus: (m) => console.log(`  … ${m}`) });
  } catch (e) {
    if (e instanceof TooLongError) {
      console.error(e.message);
      process.exit(2);
    }
    throw e;
  }
  const sink = new FsLogSink(a.out);
  const path = await sink.writeSnapshot(snapshot);
  await sink.appendEvent(reviewEvent(snapshot));

  console.log(`\nwall ${((Date.now() - t0) / 1000).toFixed(1)} s · provider ${(snapshot.duration_ms / 1000).toFixed(1)} s · tokens ${snapshot.usage.input_tokens} in / ${snapshot.usage.output_tokens} out · attempts ${snapshot.attempts} · schema_mode ${snapshot.schema_mode}${snapshot.num_ctx ? ` · num_ctx ${snapshot.num_ctx}` : ""}${snapshot.cost_usd ? ` · $${snapshot.cost_usd.toFixed(4)}` : ""}`);
  if (!snapshot.curve) {
    console.log(`no usable curve: ${snapshot.error}`);
    for (const err of snapshot.attempt_errors) console.log(`  attempt error: ${err}`);
    console.log(`snapshot: ${path}`);
    process.exit(1);
  }
  const c = snapshot.curve;
  console.log(`\n${sparkline(c.points.map((p) => p.tension))}`);
  // whole scores as one string ("1121…"); averaged or relative scores, which have decimals, one per paragraph
  const scores = c.points.map((p) => p.tension);
  console.log(scores.every(Number.isInteger) ? scores.join("") : scores.map((v) => v.toFixed(1)).join(" "));
  console.log(`\n${c.summary}`);
  if (c.missing.length) console.log(`\nmissing: ¶${c.missing.join(", ¶")}`);
  for (const w of c.warnings) console.log(`warning: ${w}`);
  for (const err of snapshot.attempt_errors) console.log(`attempt error (recovered): ${err}`);
  console.log(`\nsnapshot: ${path}`);
}

main().catch((e: unknown) => {
  console.error((e as Error).message);
  process.exit(1);
});
