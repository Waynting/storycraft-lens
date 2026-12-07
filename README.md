# Storycraft Lens

An Obsidian plugin (v0.2) that draws the **tension curve** of the current note in the side panel: one point per paragraph, scored 1–5 by a language model. A short two-sentence summary sits above the curve; it describes the overall shape and names the one paragraph that most needs work. Click a point to jump to that paragraph. Works on Chinese (Traditional or Simplified) and English notes.

The panel has one engine menu, one button, one summary and one curve. Nothing else.

中文說明在下方（[中文](#中文)）。

## How it works

The plugin splits the note into paragraphs (frontmatter removed), sends them to a language model in one request, and asks for a tension score per paragraph plus a two-sentence summary. You choose the engine in the panel's menu or in the settings:

- **Your Claude Code** (personal use; only in a build you make yourself, see Install): the `claude` command already installed and signed in on this computer, run headless (`claude -p`) with no tools, no MCP servers and no saved session; the note goes in through stdin. It runs under your own Claude account and Anthropic's terms; the plugin never reads or stores your credentials. No API key; each curve counts against your Claude plan. About 12 s with Haiku.
- **Ollama**: a model running through Ollama, by default on your own computer. Free. About 20–30 s per note with the default model `qwen3.5:9b` on an Apple Silicon Mac with 24 GB RAM.
- **Anthropic API**: a few seconds. Needs your own Anthropic API key (Haiku 5.5 by default); usage is billed to your Anthropic account.
- **Instant** (default): no model at all. A rough curve from text cues (action, conflict, dialogue and exposition markers) in a few milliseconds; the summary says it is a draft.

Desktop only (`isDesktopOnly: true`).

## Install

In Obsidian: Settings → Community plugins → Browse, search for **Storycraft Lens**, Install, then Enable. The "activity" icon in the ribbon opens the panel. Needs Obsidian 1.13.2 or newer.

### Manual install

1. Download `main.js`, `manifest.json` and `styles.css` from the latest GitHub release.
2. Create the folder `<vault>/.obsidian/plugins/storycraft-lens/` and copy the three files into it.
3. In Obsidian, open Settings → Community plugins, reload the plugin list, and enable **Storycraft Lens**.

### Claude Code engine (not in the published build)

The published plugin does not include the "Your Claude Code" engine: it needs `child_process` and `fs`, which the community directory flags for every user, and it rides your own Claude plan. To use it on your own computer, build the plugin yourself with `npm run build:cli` (that is `STORYCRAFT_CLAUDE_CLI=1 npm run build`), copy `main.js` into the plugin folder, then pick "Your Claude Code" in the panel menu or the settings. Install Claude Code and sign in once (run `claude` in a terminal). On Windows the plugin looks for `claude.exe` or `claude.cmd`. The plugin looks for the command on PATH and in the usual places (`~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`); if yours is elsewhere, enter its full path in the settings.

### Ollama setup (optional)

1. Install Ollama from <https://ollama.com/download> (or `brew install ollama` on macOS) and make sure it is running.
2. Pull the default model (about 7.6 GB download; a Mac with 24 GB RAM runs it):

   ```bash
   ollama pull qwen3.5:9b
   ```

3. The plugin talks to `http://localhost:11434` by default. You can change the URL and model in the settings.

After each run Ollama keeps the model loaded in memory for 15 minutes (the plugin sends `keep_alive: "15m"`), roughly 7.6 GB for the default model, so a second run starts faster. Ollama unloads it after that.

### Anthropic setup (optional)

You need an Anthropic account and an API key. In the plugin settings switch the engine to **Anthropic API** and paste the key. Each run is billed by Anthropic at the rates of the model you pick; the plugin shows its cost estimate when a run finishes.

## Usage

Open a note and press **Analyze note** in the Storycraft Lens side panel (ribbon icon "activity"), or use a command:

- **Storycraft Lens: Draw the tension curve of this note** — the whole note.
- **Storycraft Lens: Draw the tension curve of the current section** — only the section under the cursor, bounded by the nearest heading; paragraph numbers follow the whole note.
- **Storycraft Lens: Open side panel** — opens the panel and shows the last saved curve of the active note, if there is one.

The interface follows Obsidian's language setting (Chinese or English).

## Network use and data

- **What is sent:** when you run an analysis, the paragraph text of the active note (or of the current section) is sent to the selected engine, together with the section headings, image captions and the instructions (prompt). Frontmatter is removed first. The note's file name and path are not sent. Notes inside the folders listed under "Excluded folders" in the settings are never sent.
- **Ollama:** the text goes to the configured Ollama URL, `http://localhost:11434` by default, which stays on your computer. If you point the URL at another machine, the note text goes to that machine.
- **Anthropic:** the text is sent to Anthropic's Messages API (`https://api.anthropic.com`). This needs an Anthropic account and API key, and usage is billed by Anthropic. With "Server-side fallback" on (the default), Anthropic may re-run a refused request on another Anthropic model.
- **Your Claude Code** (only in a build with the engine): the text is handed to the local `claude` command on stdin, and that command sends it to Anthropic under your own Claude login; no key passes through the plugin. To find and run that command the plugin touches a few places outside the vault: it checks the usual install locations for the `claude` executable, creates an empty folder under the system temp directory to run it in (so none of your own projects' Claude Code settings apply), and on Windows may write the prompt to a temporary file there. `claude` is started as a child process. Nothing else outside the vault is read or written.
- **Instant:** nothing leaves your computer.
- **Nothing is sent anywhere else.** The plugin has no telemetry and no analytics. It makes no network requests except the analysis request to the engine you selected, and only when you start an analysis.
- **Files written in your vault:** every run writes a snapshot to `.storycraft/reviews/<note>/<time>.json` (the note's paragraph text, the full prompt, the model's raw reply, the curve, token counts) and appends one line per event (`review`, `review_failed`, `jump`) to `.storycraft/log.jsonl`. When a run fails, the raw reply is saved under `.storycraft/errors/<note>/`. The folder name can be changed in the settings ("Log folder"). These files stay in the vault and travel with any vault sync or backup; delete the folder to remove them.
- **API key:** the Anthropic API key is stored **unencrypted** in the plugin's data file, `<vault>/.obsidian/plugins/storycraft-lens/data.json`. It travels with any sync of the vault (Obsidian Sync, iCloud, Dropbox, git and so on). Do not commit that file or sync it to places others can read.

## Development

```bash
npm install
npm run build          # tsc --noEmit + esbuild -> main.js
npm test               # node:test: segmentation, validation, review pipeline, both providers
npm run dev            # watch and rebuild (pair it with the Hot Reload plugin)
```

`npm run build:cli` builds with the Claude Code engine (`STORYCRAFT_CLAUDE_CLI=1`); `npm run build` is the published build without it.

Symlink the repo into a test vault, reload Obsidian and enable the plugin:

```bash
ln -s "$(pwd)" "/path/to/vault/.obsidian/plugins/storycraft-lens"
```

`test/fixtures/khiva.md` (Chinese) and `test/fixtures/khiva-en.md` (English) are sample articles you can copy into a vault to try it.

## Releasing

Create a GitHub release whose tag is exactly the version in `manifest.json`, for example `0.2.0` (no `v` prefix), and attach `main.js`, `manifest.json` and `styles.css` as release assets. Run `npm run build` first so `main.js` is current. Add the new version and its `minAppVersion` to `versions.json`.

## License

MIT. See [LICENSE](LICENSE).

---

# 中文

在側欄畫出目前筆記的**張力曲線**：一段一個點，點一下跳到那一段；曲線上方一句 50–100 字（英文 30–60 個詞）的簡評，說整篇的形狀和最該修的一處。中文（繁／簡）與英文筆記都可以。背後是一次很小的模型呼叫（每段一個 1–5 的分數加兩句話），本機 9B 模型約 20–30 秒。

公開版有三個引擎，預設是「即時」（什麼都不用裝、不送出任何東西）；想要模型讀的曲線，在側欄選單或設定頁改成 Ollama 或 Anthropic API（側欄的空白狀態也會提醒）。「你的 Claude Code」引擎只在自己 build 的版本裡（見〈安裝〉）：走你自己的 Claude 帳號與 Anthropic 的條款，插件不讀也不存任何憑證。

| 引擎 | 要準備什麼 | 一次多久 | 文章去哪 | 曲線品質（希瓦實測） |
|---|---|---|---|---|
| **你的 Claude Code**（不在公開版，自己 build 才有） | 電腦上已裝並登入 Claude Code | 約 12 秒（haiku） | Anthropic，算在你的 Claude 方案 | 最好，簡評最準 |
| **Ollama** | 裝 Ollama、拉 `qwen3.5:9b` | 20–30 秒 | 只到本機 | 好，有雜訊 |
| **Anthropic API** | 自己的 API key（預設 Haiku） | 幾秒 | Anthropic，按 token 計費 | 好（12-06 用 Haiku 與 Sonnet 實跑） |
| **即時**（預設） | 什麼都不用 | 毫秒 | 不離開本機 | 粗稿：只靠文字線索，和 9b 曲線相關 0.33–0.37（Spearman，同一篇內測，換文章會更低） |

「你的 Claude Code」引擎是直接呼叫使用者電腦上的 `claude -p --output-format json --json-schema …`，不開工具、不存 session，文章從 stdin 送進去；不用 API key。「即時」引擎用手寫的中英文線索表（動作、衝突、對話、標點、句長、解說與反思標記）算分、平滑後壓成 1–5，當作沒有模型時的粗稿，簡評會註明。曾試過在 Obsidian 內用 WebGPU 跑 Qwen3-1.7B：跑得通、載入 4 秒、但曲線幾乎是平的（和 9b 相關 0 到 -0.35），所以沒有內建。

## 目前狀態（2026-12-07）

| 項目 | 狀態 |
|---|---|
| 切段、語言偵測、prompt、provider、驗證、log | 完成；中英文希瓦文章各 34 段，測試全過 |
| 本機模型實跑（qwen3.5:9b，M4 Pro 24 GB） | 中文 22.5 秒、英文 20.6 秒，34/34 段都有分數，簡評長度在範圍內 |
| 側欄：引擎選單、一顆按鈕、一條曲線、一句簡評 | 完成；12-06、12-07 在 Obsidian 內以 Ollama 與 Claude Code 實跑並點擊跳轉 |
| Anthropic API 實跑 | 12-06 用 Day 0 腳本跑過：Haiku 與 Sonnet 各中、英一篇，34/34 段都有分數；Sonnet 約 4–6 秒、每篇約 $0.015，Haiku 約 10–15 秒、每篇約 $0.002 |
| 社群發布（Obsidian 社群、r/ObsidianMD） | 未開始。要看的是回訪率（log 裡的 `jump` 事件），不是下載數 |

## 安裝

一般使用者：Obsidian → 設定 → 社群外掛 → 瀏覽，搜尋 **Storycraft Lens**，安裝後啟用；需要 Obsidian 1.13.2 以上。手動安裝：從 GitHub release 下載 `main.js`、`manifest.json`、`styles.css`，放進 `<vault>/.obsidian/plugins/storycraft-lens/`。

開發用：

```bash
npm install
npm run build          # tsc --noEmit + esbuild → main.js
npm test               # node:test：切段、驗證、review 管線、兩個 provider
```

公開版不包含「你的 Claude Code」引擎（它需要 child_process 與 fs，審查會對每個使用者標示警告，而且走你自己的 Claude 方案）。要用它就自己 build：`npm run build:cli`（等於 `STORYCRAFT_CLAUDE_CLI=1 npm run build`），把 `main.js` 放進外掛資料夾。

把這個資料夾 symlink 進測試 vault，重載 Obsidian，啟用 Storycraft Lens：

```bash
ln -s "$(pwd)" "/path/to/vault/.obsidian/plugins/storycraft-lens"
```

開發時 `npm run dev` 會 watch 重編，配合 Hot Reload plugin。`test/fixtures/` 裡有中文與英文兩篇希瓦文章可以複製進 vault 試。

### 本機模型（Ollama）

```bash
brew install ollama          # 或 https://ollama.com/download；需要 0.40 以上才有 Qwen3.5
ollama pull qwen3.5:9b       # 約 7.6 GB；24 GB RAM 的 Mac 可跑
```

引擎切到 Ollama 後，預設模型是 `qwen3.5:9b`、`num_ctx` 自動（依文章長度估，希瓦這篇 8k）。每次分析後 Ollama 會把模型留在記憶體 15 分鐘（`keep_alive: "15m"`），預設模型約佔 7.6 GB，之後自動釋放。

Ollama 0.40 在 Apple Silicon 上預設用 MLX runner，它沒有 xgrammar，所以 `format` 會回 501「structured output is unavailable」。插件收到後自動改成「把 schema 寫進 prompt、自己剝出 JSON」的模式重送，快照裡記為 `schema_mode: "prompt"`；側欄狀態列會寫「本機模型不支援格式約束，改用 prompt 模式繼續」，這不是錯誤。要 grammar 約束就拉 GGUF tag，例如 `ollama pull qwen3.5:9b-q4_K_M`。

## 怎麼運作

1. **切段**（`segment.ts`，純程式）：去 frontmatter、標題變 section 標記、清單是一段、`---` 是場景分隔、圖片與圖說掛在前一段。段落編號、行號、字數都由程式算。
2. **語言偵測**（`lang.ts`）：漢字 vs 拉丁字母比例決定中文或英文；再用一組只在繁體或簡體出現的常用字判斷繁簡。決定送哪個 prompt、簡評用哪種語言。
3. **一次呼叫**（`prompt.ts`、`review.ts`）：system prompt 定義張力 1–5（讀者「想知道接下來會怎樣」的程度），要求每段一筆 `{p, t}` 加 50–100 字（英文 30–60 個詞）的 summary。輸出只有幾百個 token。
4. **驗證**（`validate.ts`）：補上模型漏寫的結尾括號（qwen3.5 在 prompt 模式偶爾會停在 summary 的引號後）、分數夾到 1–5、重複段落取第一筆、不存在的編號丟掉；有分數的段落少於 90% 就把錯誤附回 prompt 重試一次。簡評超長時在句尾截斷。
5. **側欄**（`view.ts`）：簡評在上，曲線由上往下畫，一段一列（段落編號在左、張力 1–5 在上），和筆記本身的方向一致；最後一行是時間。點任一列跳到那一段，並寫一筆 `jump` 事件到 log。

### 為什麼只要二十幾秒

輸出只有每段一個整數加兩句話，所以模型幾乎不用生成：

| | 中文 | 英文 |
|---|---|---|
| 輸入 tokens | 2,965 | 2,893 |
| 輸出 tokens | 359 | 360 |
| 總時間 | 22.5 秒 | 20.6 秒 |

（qwen3.5:9b，M4 Pro 24 GB。早期未發布的原型要模型產出長篇診斷，同一篇要 255 秒，大部分時間花在生成輸出；只問曲線後降到上表的時間。）

另外兩件讓它更快的事：Ollama 的 prefix cache 會記住上一次的 prompt，同一篇改幾段再跑，prompt 處理從 11 秒掉到 0.2 秒；以及 `num_ctx` 依「小輸出」估算（8k 而不是 24k），載入更快、記憶體更省。

原型比較：只問張力的曲線和長篇診斷裡的張力欄位，Spearman 相關 0.67–0.70（長篇診斷自己兩次之間是 0.92）。形狀一致（同樣抓到 ¶21–22 的要錢衝突是高點、¶31 是該修的地方），逐段分數有雜訊，這是本機模型的本性，和文獻結論一致（見下）。

### 本機模型怎麼選

同一篇希瓦文章（34 段、2,691 字），Ollama 0.40.11，M4 Pro 24 GB，temperature 0，在早期原型上比較：

- **qwen3.5:9b**：穩定，是預設。
- **qwen3.5:4b**：勉強可用，但張力常常是平的（模型越小，曲線越不可信）。
- **qwen3.5:2b**：不能用，輸出會無限重複，且寫簡體。
- **qwen3:14b**（llamacpp，grammar）：慢（約 500 秒），逐段標註幾乎一樣。

### 相關研究

- Reagan 等 2016《The emotional arcs of stories are dominated by six basic shapes》（EPJ Data Science）：用情緒字典加滑動視窗畫整本小說的情緒弧，歸納出六種基本形狀。字典法零延遲，但量的是正負情緒，不是張力。
- Boyd、Blackburn、Pennebaker 2020《The narrative arc》（Science Advances）：從功能詞的分布抓出 staging、plot progression、cognitive tension 三條曲線；「認知張力」在高潮前上升。
- Wilmot、Keller 2020《Modelling Suspense in Short Stories as Uncertainty Reduction over Neural Representation》（ACL）：把懸念定義成「讀下一段後不確定性減少多少」，接近人類判斷。
- Toubia、Berger、Eliashberg 2021《How quantifying the shape of stories predicts their success》（PNAS）：用嵌入向量算故事的 speed／volume／circuitousness，能預測成功。
- Tian 等 2024《Are Large Language Models Capable of Generating Human-Level Narratives?》（EMNLP）：三層標註，宏觀故事弧、中觀轉折點、微觀 arousal／valence；人寫的故事有懸念，LLM 寫的平。本插件的「每段張力 1–5」對應他們的微觀 arousal。
- 《Do Language Models Agree with Human Perceptions of Suspense in Stories?》（COLM 2025）：語言模型分得出一段文字是否要製造懸念，但估不準相對的懸念量。所以側欄畫的是形狀，不列數字。
- 中文資源：CVAW／CVAT（Yu 等，NAACL 2016；ROCLING 2025 擴充到 5,512 個詞）是中文的 valence–arousal 字典，可做零延遲的「情緒弧」基準線，目前沒有用。

## 指令

- **Storycraft Lens: 畫出這篇的張力曲線**：整篇。
- **Storycraft Lens: 只畫游標所在的這一節**：以最近的標題為界，段落編號沿用全文。
- **Storycraft Lens: 打開側欄**：打開時自動載入這篇筆記最後一次存檔的曲線。

介面語言跟著 Obsidian 的介面語言（中文或英文）。

## 資料去向

- **送出什麼**：按下分析時，把目前筆記（或這一節）的段落正文、小節標題、圖說和 prompt 送給選定的引擎；frontmatter 先去掉，檔名與路徑不送。排除資料夾內的筆記不會送。除了這一次分析請求，插件不做任何網路連線，沒有遙測。
- **Ollama**：送到設定的 Ollama 位址，預設 `http://localhost:11434`，也就是本機。位址改成別台機器時，文章會送到那台機器。
- **Anthropic**：送到 Anthropic Messages API，需要 Anthropic 帳號與 API key，費用由 Anthropic 計費。
- **你的 Claude Code**：筆記正文從 stdin 交給本機的 `claude` 指令，由它送到 Anthropic；不經過這個插件的任何 key。為了找到並執行這個指令，插件會碰到 vault 以外的幾個位置：檢查常見安裝路徑有沒有 `claude`、在系統暫存資料夾建立一個空目錄讓它在裡面跑（避免套用你其他專案的 Claude Code 設定）、Windows 上可能把 prompt 寫成那裡的暫存檔；`claude` 以子程序啟動。除此之外不讀寫 vault 以外的任何檔案。
- **即時**：不送出任何東西。
- **API key 以明文（未加密）存在 vault 裡的 `.obsidian/plugins/storycraft-lens/data.json`**，會跟著 vault 的任何同步（Obsidian Sync、iCloud、Dropbox、git 等）一起走。不要放進 git 或公開同步。
- 每次分析的快照（段落正文、prompt、原始回應、曲線、token 數）寫到 vault 的 `.storycraft/reviews/<note>/<ts>.json`；失敗時原始回應存到 `.storycraft/errors/<note>/`；每個事件（`review`、`review_failed`、`jump`）一行寫到 `.storycraft/log.jsonl`。這些檔案也會跟著 vault 同步；資料夾名稱可在設定頁改。

## Day 0 腳本

```bash
npm run day0 -- test/fixtures/khiva.md --ui zh            # 本機 Ollama，印出時間、曲線、簡評
npm run day0 -- test/fixtures/khiva-en.md                 # 英文版
npm run day0 -- test/fixtures/khiva.md --dump-prompt      # 只印會送出的 prompt，不呼叫模型
npm run day0 -- test/fixtures/khiva.md --section 60       # 只分析游標在第 60 行（0-based）的那一節
ANTHROPIC_API_KEY=sk-ant-... npm run day0 -- test/fixtures/khiva.md --provider anthropic --model claude-haiku-5-5
```

## 專案結構

```
src/
  main.ts          指令、分析流程、跳轉、log 寫入
  view.ts          側欄：簡評、曲線、時間
  settings.ts      設定頁（引擎切換、Ollama／Anthropic 參數、log、排除）
  i18n.ts          介面字串（繁中／英文）
  lang.ts          筆記語言偵測
  vault-sink.ts    用 vault adapter 寫 .storycraft/
  segment.ts       切段（純函式，Node 與 Obsidian 共用）
  text.ts          字數、正規化
  prompt.ts        張力曲線 prompt（中／英）
  schema.ts        zod schema ＋ 送給模型的 JSON schema
  provider.ts      Anthropic Messages API 與 Ollama /api/chat（HTTP 函式可注入）
  validate.ts      補括號、剝 JSON、曲線驗證、簡評截斷
  review.ts        segment → prompt → provider → validate，失敗重試一次；舊快照轉換
  log.ts           事件型別、快照路徑
scripts/day0.ts    Day 0 腳本
test/              node:test；fixtures/khiva.md 與 khiva-en.md 是測試文章
```
