# Storycraft Lens: development notes

Building, testing and releasing, then how the plugin works inside. For installing and using the plugin, see the [README](../README.md).

## Build and test

```bash
npm install
npm run build          # tsc --noEmit + esbuild -> main.js (the release build, Claude Code engine included)
npm test               # node:test: segmentation, validation, review pipeline, providers, panel, settings
npm run dev            # watch and rebuild (pair it with the Hot Reload plugin)
```

`npm run build:lite` (that is `STORYCRAFT_CLAUDE_CLI=0`) builds without the Claude Code engine: `main.js` then has no `child_process` or `fs`, the menus show three engines, and a saved Claude Code choice falls back to Instant. `src/build-flags.ts` reads the switch; esbuild folds it at build time. Version 0.3.0 shipped the lite build to clear the directory's fs and child_process warnings. Later versions ship the full build again, so the directory lists those two warnings.

Symlink the repo into a test vault, reload Obsidian and enable the plugin:

```bash
ln -s "$(pwd)" "/path/to/vault/.obsidian/plugins/storycraft-lens"
```

`test-vault/` (git-ignored) is set up that way. `test/fixtures/khiva.md` (Chinese) and `test/fixtures/khiva-en.md` (English) are the 34-paragraph sample articles used in the tests and the measurements below.

Obsidian 1.12+ has a CLI that reaches a running vault, which is handy for checking a build without clicking:

```bash
obsidian vault=test-vault plugin:reload id=storycraft-lens
obsidian vault=test-vault dev:errors
obsidian vault=test-vault eval code='app.plugins.plugins["storycraft-lens"].settings'
obsidian vault=test-vault dev:screenshot path=/tmp/shot.png   # returns the frame painted at the previous capture: take two
```

## Releasing

1. Bump `version` in `manifest.json` and `package.json`, and add the version with its `minAppVersion` to `versions.json`.
2. Commit, then push a tag that is exactly the version, for example `0.4.0` (no `v`).
3. `.github/workflows/release.yml` checks the tag against `manifest.json`, runs the tests, builds, attests the build provenance and creates the GitHub release with `main.js`, `manifest.json` and `styles.css`.

The community directory reads `manifest.json` at the head of `main` and installs the files of the release whose tag equals its `version`.

## Settings data

`data.json` has a `dataVersion`. Version 2 (after 0.3.0) moved three things, migrated once in `StorycraftLensPlugin.loadSettings`:

- **API key**: the settings hold `apiKeySecret`, the name of a secret in Obsidian's keychain (`app.secretStorage`, 1.11.4+), and `anthropicKey()` reads the key from there. Obsidian's `secret` setting control stores the secret's name, not the key; 0.3.0 sent that name as the key, so its Anthropic engine failed with any key picked through the control. On load, an old `apiKey` that is a secret name becomes `apiKeySecret`; a plain-text key (0.2.x) is written to the keychain as `storycraft-lens-anthropic` (or `-2`… when that name holds another value) and removed from `data.json` at once. If the keychain refuses, the key keeps working and stays in `data.json` until the user picks a secret.
- **Server-side fallback**: off by default. Older data had it on without explanation, so it is reset once.
- **First-run panel**: `panelAdded` records that the panel was put in the right sidebar on the first load. After that Obsidian's saved layout decides, so a panel the user closed stays closed.

## How it works

1. **Segment** (`segment.ts`, pure): frontmatter and comments removed, headings become section markers, a list is one paragraph, `---` is a scene break, images and captions attach to the paragraph before. Paragraph numbers, lines and word counts are computed, never asked of the model.
2. **Detect the language** (`lang.ts`): the share of Han characters against Latin letters decides Chinese or English; a set of characters that exist only in Traditional or only in Simplified decides which Chinese. This picks the prompt and the language of the summary.
3. **One call** (`prompt.ts`, `review.ts`): the system prompt defines tension 1–5 (how much the reader wants to know what happens next) and asks for `{p, t}` per paragraph plus a 50–100 character (30–60 word) summary. The reply is a few hundred tokens.
4. **Validate** (`validate.ts`): closes a JSON object the model left open, clamps scores to 1–5, keeps the first of duplicate paragraphs, drops unknown numbers, removes summary references to paragraphs that do not exist, and clips a long summary at a sentence end. When fewer than 90% of paragraphs are scored, it retries once with the error fed back.
5. **Average runs** (`review.ts`, optional, Anthropic engine): with `runs` above 1, the requests go out together and `combineCurves` takes each paragraph's mean, lowest and highest score. The summary comes from the run closest to the mean, so the paragraph it names fits the drawn curve. The snapshot keeps every run in `run_details`; the `review` log event records `runs` and `run_spread` (mean of highest minus lowest).
6. **Draw** (`view.ts`): the summary on top, then the curve top to bottom, one row per paragraph, the same way as the note. An averaged curve draws a band from each paragraph's lowest to highest score instead of the area fill. Clicking a row jumps to the paragraph and logs a `jump` event.

### Engines in detail

- **Instant** (`instant.ts`): hand-written Chinese and English cue lists (action, conflict, dialogue, punctuation, sentence length, exposition and reflection markers), standardised per note, smoothed and squeezed to 1–5. On the Khiva article it correlates 0.33–0.37 (Spearman) with the qwen3.5:9b curve; expect less on other pieces. A WebGPU run of Qwen3-1.7B inside Obsidian was tried: it loaded in 4 s but its curve was nearly flat (0 to −0.35 against 9b), so it is not built in.
- **Your Claude Code** (`claude-cli.ts`, `node-cli.ts`): `claude -p --output-format json --json-schema …` with `--tools ""`, `--strict-mcp-config` and an empty `--mcp-config`, `--disable-slash-commands` and `--setting-sources ""`, run in an empty folder under the temp directory; the note goes in on stdin. Without the MCP flags, a session loads every MCP server and connector the user has, which cost about 70k extra input tokens per run. Measured inside Obsidian on 2026-12-07: about 5k prompt tokens, 10–13 s with Haiku.
- **Ollama** (`provider.ts`): `POST /api/chat` with `format: <json schema>`, `stream: false`, `temperature: 0`, `keep_alive: "15m"` and `num_ctx` sized from the note (8k for Khiva). Ollama 0.40 on Apple Silicon uses the MLX runner, which has no grammar engine, so `format` returns 501 "structured output is unavailable". The plugin then puts the schema in the prompt and extracts the JSON itself (`schema_mode: "prompt"` in the snapshot); the panel says so in its status line. A GGUF tag such as `qwen3.5:9b-q4_K_M` gives grammar enforcement.
- **Anthropic API** (`provider.ts`): `anthropic-version: 2026-10-21`, which rejects `temperature`; JSON through `output_config.format`, depth through `output_config.effort` (low by default: on Haiku it tracks Sonnet as closely as high at a quarter of the time). Cost is estimated from a price table dated in `PRICES_AS_OF`.

### Why it takes seconds, not minutes

The reply is one integer per paragraph and two sentences, so the model generates almost nothing:

| qwen3.5:9b, M4 Pro 24 GB | Chinese | English |
|---|---|---|
| Input tokens | 2,965 | 2,893 |
| Output tokens | 359 | 360 |
| Total time | 22.5 s | 20.6 s |

An early prototype asked for a long diagnosis and took 255 s on the same note, mostly generating output. Ollama's prefix cache also helps: re-running after editing a few paragraphs drops prompt processing from 11 s to 0.2 s.

The tension-only curve and the tension column of the long diagnosis correlate 0.67–0.70 (Spearman); two runs of the long diagnosis correlate 0.92 with each other. Same shape (the money confrontations at ¶21–22 are the high point, ¶31 is the place to fix), noisy scores per paragraph.

### Repeatability measurements

On the Khiva article (34 paragraphs), all on 2026-12-07:

| Engine | Runs | Paragraphs whose score changed | Summary |
|---|---|---|---|
| Instant | any | 0 | identical |
| Ollama qwen3.5:9b, temperature 0, prompt mode | 3, Chinese | 1–2 per pair, by one point | same shape |
| Anthropic Haiku 5.5, effort low | 2 each, Chinese and English | 5 of 34 in both languages, by one point; Spearman 0.94–0.95 | the English pair names different ¶ to fix |
| Claude Code, Haiku | 2, English | 8 of 34, by one point | names a different ¶ to fix |

So the shape holds and single paragraphs wobble. The **Runs per curve** setting averages API runs and shows the spread; Ollama does not need it.

### Relative scoring (the Scoring setting, since 0.5.0)

The idea: ask the model which of two paragraphs has more tension instead of rating each one on its own scale, since pairwise judgments are often steadier than absolute ones. `src/relative.ts` implements it, and `runReview({ scoring: "relative" })`, `npm run day0 -- … --scoring relative` and `npm run stability` run it.

- **Pairs**: each paragraph against its neighbour, the paragraph two further on, and one about a third of the piece away; 88 pairs for 34 paragraphs, one request. Answers are strings such as `"12>13"`, `"13<12"` or `"12=13"`; at least 90% of the pairs must be answered or the request is retried with the missing pairs named.
- **Fit**: Bradley–Terry with a Gaussian prior (sd 1.5) and ties as half a win. The score is 3 + strength, so 3 is the note's own average.
- **Order bias**: the first version showed every pair earlier-first, and qwen3.5:9b's curves climbed from the first paragraph to the last (Spearman with paragraph position 0.96 Chinese, 1.00 English): it mostly answered "the second one". The second version shows neighbours earlier-first, paragraphs two apart later-first and long jumps alternating by chain, so every paragraph is shown first about as often as second, and the fit carries an order term σ(θa − θb + order) that absorbs the lean. Tests cover a model that always picks the second paragraph: the fit gives a flat line.

Measured 2026-12-07 on the Khiva articles (34 paragraphs), with `scripts/stability.ts`; the reference is the Sonnet 5.5 absolute curve:

| Engine, scoring | Runs | Run-to-run Spearman, zh / en | vs reference, zh / en | Time per run |
|---|---|---|---|---|
| Haiku (Claude Code), absolute | 3 | 0.89 / 0.90 | 0.85 / 0.94 | 11–14 s |
| Haiku, relative, fixed order | 3 | 0.85 / 0.88 | 0.69 / 0.74 | 16–26 s |
| Haiku, relative, balanced order + order term | 3 | 0.89 / 0.88 | 0.70 / 0.68 | 14–26 s |
| qwen3.5:9b (Ollama), absolute | 1 | — | 0.77 / 0.76 | 12 s |
| qwen3.5:9b, relative, balanced order + order term | 1 | — | 0.01 / −0.04 | 17 s |

Relative scoring is not steadier than absolute scoring here, agrees less with the stronger model's reading, takes longer and writes up to twice the output; on the 9B local model it carries no signal once the order lean is removed. So absolute scoring stays the default, and the setting is offered only for the Anthropic API and Claude Code (`RELATIVE_ENGINES` in `relative.ts`); Ollama and Instant always score each paragraph, while the Node scripts can still run Ollama relative to measure it. The paragraph each summary names as the one to fix also moved between runs in both modes. This matches "Do Language Models Agree with Human Perceptions of Suspense in Stories?" (COLM 2025, below): models judge whether a passage builds suspense better than how much more one passage does than another.

Since 0.5.0 the **Scoring** setting (`scoring` in `data.json`, `"absolute"` by default; anything else loads as absolute) is passed to `runReview` through `scoringFor()`. A compared curve centres on 3, so the panel's meta line says the scores are relative to the note. With **Runs per curve** above 1 on the API, the runs are averaged the same way as absolute ones.

### Choosing a local model

Same Khiva article, Ollama 0.40.11, M4 Pro 24 GB, temperature 0, on an early prototype:

- **qwen3.5:9b**: stable, the default.
- **qwen3.5:4b**: usable, but the curve is often flat (the smaller the model, the less the curve can be trusted).
- **qwen3.5:2b**: not usable: it repeats itself without end and writes Simplified Chinese.
- **qwen3:14b** (llama.cpp, grammar): slow (about 500 s), nearly the same scores.

### Related work

- Reagan et al. 2016, "The emotional arcs of stories are dominated by six basic shapes" (EPJ Data Science): sentiment lexicon plus a sliding window over whole novels, six basic shapes. A lexicon has no latency but measures valence, not tension.
- Boyd, Blackburn, Pennebaker 2020, "The narrative arc" (Science Advances): staging, plot progression and cognitive tension from function words; cognitive tension rises before the climax.
- Wilmot, Keller 2020, "Modelling Suspense in Short Stories as Uncertainty Reduction over Neural Representation" (ACL): suspense as the drop in uncertainty after reading the next passage; close to human judgments.
- Toubia, Berger, Eliashberg 2021, "How quantifying the shape of stories predicts their success" (PNAS): speed, volume and circuitousness of a story in embedding space predict success.
- Tian et al. 2024, "Are Large Language Models Capable of Generating Human-Level Narratives?" (EMNLP): story arc, turning points, and arousal and valence per passage; human stories have suspense, LLM stories are flat. The plugin's per-paragraph tension corresponds to their arousal.
- "Do Language Models Agree with Human Perceptions of Suspense in Stories?" (COLM 2025): language models can tell whether a passage builds suspense but not how much, relative to another. Hence the panel shows the shape and no numbers.
- Chinese resources: CVAW and CVAT (Yu et al., NAACL 2016; extended to 5,512 words at ROCLING 2025) are Chinese valence–arousal lexicons, usable as a zero-latency emotional-arc baseline. Not used.

## Day 0 script

Runs the pipeline on one note without Obsidian and prints timing, the curve and the summary:

```bash
npm run day0 -- test/fixtures/khiva.md --ui zh            # local Ollama
npm run day0 -- test/fixtures/khiva-en.md                 # the English article
npm run day0 -- test/fixtures/khiva.md --dump-prompt      # print the prompt, call nothing
npm run day0 -- test/fixtures/khiva.md --section 60       # only the section containing line 60 (0-based)
npm run day0 -- test/fixtures/khiva.md --provider instant
npm run day0 -- test/fixtures/khiva.md --provider claude_cli --model haiku
npm run day0 -- test/fixtures/khiva.md --provider claude_cli --scoring relative   # compare pairs (not in the plugin's settings)
ANTHROPIC_API_KEY=sk-ant-... npm run day0 -- test/fixtures/khiva.md --provider anthropic --runs 3
```

`npm run stability -- --engine claude_cli --runs 3` repeats the pipeline on both Khiva articles in both scoring modes and prints run-to-run agreement, agreement with the Sonnet reference curve, timing and the paragraph each summary says to fix (`--engine ollama`, `--scoring absolute|relative`, `--out file.json`).

## Project layout

```
src/
  main.ts          plugin: commands, settings load and migration, analysis flow, first-run panel, jump, log writes
  view.ts          side panel: engine menu, button, summary, curve (and the spread band)
  settings.ts      settings tab (Obsidian 1.13 setting definitions)
  i18n.ts          interface strings (Traditional Chinese and English)
  build-flags.ts   build-time switch for the Claude Code engine
  lang.ts          note language detection
  segment.ts       segmentation (pure; shared by Node and Obsidian)
  text.ts          word counts, normalisation
  prompt.ts        the tension prompt (Chinese and English)
  schema.ts        reply validation and the JSON schema sent to the model
  provider.ts      Anthropic Messages API, Ollama /api/chat, the Claude Code call (HTTP function injectable)
  claude-cli.ts    arguments and output parsing for `claude -p`
  node-cli.ts      runs `claude` (child_process; not in the lite build)
  instant.ts       the Instant engine
  relative.ts      relative scoring: comparison pairs, Bradley–Terry fit with an order term (not in the settings)
  validate.ts      JSON repair, curve validation, summary clipping
  review.ts        segment -> prompt -> provider -> validate, retry, averaging runs, old-snapshot upgrade
  log.ts           event types, snapshot paths, run spread
  vault-sink.ts    writes .storycraft/ through the vault adapter
  locate.ts        finds a paragraph's line in the editor for the jump
  hash.ts, timers.ts
scripts/day0.ts    the Day 0 script
scripts/stability.ts  repeat runs per note and scoring mode; agreement and timing
test/              node:test; test/stubs/obsidian.ts stands in for the obsidian module
```
