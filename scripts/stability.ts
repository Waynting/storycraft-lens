/**
 * How steady is the curve? Runs the pipeline several times per note and scoring mode through one
 * engine and prints, per note and mode: run-to-run Spearman (mean and lowest pair), mean absolute
 * difference between runs (on that mode's own scale), Spearman against a reference curve
 * (Claude Sonnet 5.5, 2026-12-06, absolute scoring) and the paragraph each summary says to fix.
 *
 *   npm run stability -- --engine claude_cli --runs 3                  # your Claude Code, Haiku
 *   npm run stability -- --engine ollama --runs 1 --scoring relative
 *   npm run stability -- --engine claude_cli --runs 3 --out /tmp/stability.json
 *
 * The notes are test/fixtures/khiva.md (Chinese) and khiva-en.md (English), 34 paragraphs each.
 * The Claude Code engine counts against your Claude plan; Ollama is free.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { nodeCli } from "../src/node-cli";
import { DEFAULT_CLAUDE_CLI_CONFIG, DEFAULT_OLLAMA_CONFIG, type ProviderConfig } from "../src/provider";
import type { Scoring } from "../src/relative";
import { runReview } from "../src/review";
import { nodeHttp } from "./node-http";

/** Claude Sonnet 5.5, absolute scoring, 2026-12-06 (the curve on the landing page) */
const REFERENCE: Record<string, string> = { zh: "1111112222132323212144321222135321", en: "1111112222133322222144321221135321" };
const NOTES: Record<string, string> = { zh: "test/fixtures/khiva.md", en: "test/fixtures/khiva-en.md" };

function ranks(v: number[]): number[] {
  const idx = v.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0]);
  const r = new Array<number>(v.length).fill(0);
  for (let i = 0; i < idx.length; ) {
    let j = i;
    while (j + 1 < idx.length && (idx[j + 1] as readonly [number, number])[0] === (idx[i] as readonly [number, number])[0]) j++;
    for (let k = i; k <= j; k++) r[(idx[k] as readonly [number, number])[1]] = (i + j) / 2 + 1;
    i = j + 1;
  }
  return r;
}

/** Spearman's rank correlation, ties at their mean rank */
export function spearman(a: number[], b: number[]): number {
  const ra = ranks(a);
  const rb = ranks(b);
  const ma = mean(ra);
  const mb = mean(rb);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < ra.length; i++) {
    const x = (ra[i] as number) - ma;
    const y = (rb[i] as number) - mb;
    num += x * y;
    da += x * x;
    db += y * y;
  }
  return da && db ? num / Math.sqrt(da * db) : Number.NaN;
}

function mean(v: number[]): number {
  return v.reduce((s, x) => s + x, 0) / Math.max(1, v.length);
}

/** the first ¶ number after the summary's first sentence: the paragraph it says to fix */
function fixRef(summary: string): number | null {
  const rest = summary.split(/(?<=[。.!?！？])\s*/).slice(1).join(" ");
  const m = /¶\s*(\d+)/.exec(rest);
  return m ? Number(m[1]) : null;
}

function args(argv: string[]): { engine: string; runs: number; scorings: Scoring[]; out: string | null } {
  const a = { engine: "claude_cli", runs: 3, scorings: ["absolute", "relative"] as Scoring[], out: null as string | null };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i + 1];
    if (argv[i] === "--engine" && v) a.engine = v;
    else if (argv[i] === "--runs" && v) a.runs = Number(v);
    else if (argv[i] === "--scoring" && v) a.scorings = v.split(",") as Scoring[];
    else if (argv[i] === "--out" && v) a.out = resolve(v);
    else continue;
    i++;
  }
  return a;
}

async function main(): Promise<void> {
  const a = args(process.argv.slice(2));
  const cfg: ProviderConfig = a.engine === "ollama" ? { ...DEFAULT_OLLAMA_CONFIG } : { ...DEFAULT_CLAUDE_CLI_CONFIG, model: "haiku" };
  const results: Record<string, unknown> = {};
  for (const [lang, path] of Object.entries(NOTES)) {
    const markdown = readFileSync(resolve(path), "utf8");
    for (const scoring of a.scorings) {
      const curves: number[][] = [];
      const fixes: (number | null)[] = [];
      const seconds: number[] = [];
      for (let i = 0; i < a.runs; i++) {
        const snap = await runReview({ note: `${lang}.md`, markdown, scope: "note", cfg, http: nodeHttp, cli: nodeCli, scoring });
        if (!snap.curve) {
          console.log(`${lang} ${scoring} run ${i + 1}: no curve (${snap.error})`);
          continue;
        }
        curves.push(snap.curve.points.map((p) => p.tension));
        fixes.push(fixRef(snap.curve.summary));
        seconds.push(snap.duration_ms / 1000);
        console.log(`${lang} ${scoring} run ${i + 1}: ${(snap.duration_ms / 1000).toFixed(1)} s, ${snap.usage.output_tokens} output tokens, fix ¶${fixes.at(-1) ?? "?"}`);
      }
      const rho: number[] = [];
      const mad: number[] = [];
      for (let i = 0; i < curves.length; i++) {
        for (let j = i + 1; j < curves.length; j++) {
          const x = curves[i] as number[];
          const y = curves[j] as number[];
          rho.push(spearman(x, y));
          mad.push(mean(x.map((v, k) => Math.abs(v - (y[k] as number)))));
        }
      }
      const reference = (REFERENCE[lang] as string).split("").map(Number);
      const row = { runs: curves.length, seconds: mean(seconds), runRho: rho.length ? mean(rho) : null, runRhoMin: rho.length ? Math.min(...rho) : null, runMad: mad.length ? mean(mad) : null, vsReference: mean(curves.map((c) => spearman(c, reference))), fixes, curves };
      results[`${lang}/${scoring}`] = row;
      const f = (v: number | null): string => (v === null ? "—" : v.toFixed(2));
      console.log(`== ${lang} ${scoring}: run-to-run ${f(row.runRho)} (lowest ${f(row.runRhoMin)}), mean |Δ| ${f(row.runMad)}, vs reference ${f(row.vsReference)}, ${row.seconds.toFixed(1)} s, fix ${fixes.map((x) => x ?? "?").join(",")}`);
    }
  }
  if (a.out) writeFileSync(a.out, JSON.stringify(results, null, 1));
}

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
