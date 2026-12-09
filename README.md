# Storycraft Lens

![Storycraft Lens in Obsidian: press Analyze note, the tension curve appears in the side panel, click a paragraph to jump to it](https://raw.githubusercontent.com/Waynting/storycraft-lens/main/docs/demo.gif)

An Obsidian plugin that draws the **tension curve** of the current note in the side panel: one point per paragraph, scored 1–5, with a two-sentence summary that names the paragraph most in need of work. Click a point to jump to that paragraph. Works on Chinese (Traditional or Simplified) and English notes. Desktop only.

中文說明在下方（[中文](#中文)）。

## Install

In Obsidian: Settings → Community plugins → Browse, search for **Storycraft Lens**, Install, then Enable. Needs Obsidian 1.13.2 or newer.

The panel opens in the right sidebar the first time. After that, the ribbon icon (a pulse line) or the command **Open side panel** brings it back.

## Use

Open a note and press **Analyze note** in the panel. The same is available as commands:

- **Draw the tension curve of this note**: the whole note.
- **Draw the tension curve of the current section**: only the section under the cursor, bounded by the nearest heading. Paragraph numbers follow the whole note.
- **Open side panel**: shows the last saved curve of the active note.

The interface follows Obsidian's language (Chinese or English).

## Engines

Pick an engine in the panel's menu or in the settings. The default is Instant.

| Engine | What you need | Per note | Where the note goes |
|---|---|---|---|
| **Instant** (default) | Nothing | Milliseconds | Nowhere. A rough curve from text cues; the summary says it is a draft |
| **Your Claude Code** | Claude Code installed and signed in on this computer | About 10–15 s with Haiku | Anthropic, under your own Claude login; counts against your Claude plan |
| **Ollama** | Ollama and a model, for example `ollama pull qwen3.5:9b` (7.6 GB) | 20–30 s on an Apple Silicon Mac | The Ollama server at the URL you set, which is this computer by default |
| **Anthropic API** | Your own Anthropic API key | A few seconds | Anthropic's Messages API, billed to your account; under a cent per note with Haiku |

## Settings

- **Engine**: one of the four above.
- **Scoring** (Anthropic API and Claude Code): **each paragraph on its own** (default) gives every paragraph a score from 1 to 5. **Compare paragraphs** has the model judge about three pairs per paragraph and works the scores out from those answers, so 3 is the note's own average. In our measurements comparing was no steadier, agreed less with a stronger model's curve and took longer.
- **Your Claude Code**: the `claude` command and the model (haiku, sonnet or opus). The plugin looks for `claude` on PATH and in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`; enter a full path if yours is elsewhere. On Windows it looks for `claude.exe` or `claude.cmd`.
- **Ollama**: the server URL, the model, thinking on or off, the context length (0 sizes it from the note) and the output cap.
- **Anthropic API**:
  - **API key**: a secret in Obsidian's keychain (Settings → Keychain). Obsidian encrypts it with the system keychain and keeps it outside the vault, so vault sync and git never carry it. The plugin's `data.json` holds only the secret's name. Add the secret on each computer you use.
  - **Model** (Haiku 5.5 by default), **Effort** (low by default) and **max_tokens**.
  - **Runs per curve** (1, 3 or 5): see the next section. Each run is billed.
  - **Server-side fallback** (off by default): if the model declines a request because of a safety classifier, Anthropic re-runs it once on another of its own models, billed at that model's rate. The note goes only to Anthropic either way.
- **Records**: the log folder (default `.storycraft`) and folders whose notes are never analyzed.

## How steady is the curve?

Measured on a 34-paragraph note:

- **Instant** gives the same curve every time.
- **Ollama** runs at temperature 0. Across three runs, one or two paragraphs moved by one point.
- **The Anthropic API** takes no temperature setting. Two Haiku runs gave five paragraphs scores one point apart, and the summary sometimes names a different paragraph to fix. With **Runs per curve** set to 3 or 5, the curve is the average of that many requests, sent at the same time. A light band then marks where the runs disagree.

## Network use and data

- **What is sent**: when you start an analysis, the paragraph text of the note (or the section), its section headings and image captions, and the instructions. Frontmatter is removed first. The file name and path are not sent. Notes in excluded folders are never sent.
- **Instant**: nothing leaves your computer.
- **Ollama**: the text goes to the Ollama URL you set, `http://localhost:11434` by default. If you point it at another machine, the text goes there.
- **Anthropic API**: the text goes to `https://api.anthropic.com` with your API key.
- **Your Claude Code**: the text goes to the local `claude` command on stdin, and that command sends it to Anthropic under your own Claude login. No key passes through the plugin. To find and run the command, the plugin checks the usual install locations listed above, starts `claude` as a child process in an empty folder under the system temp directory (so none of your projects' Claude Code settings apply), and on Windows may write the prompt to a temporary file there. It reads and writes nothing else outside the vault.
- **No telemetry.** The plugin makes no network request except the analysis request to the engine you chose, and only when you start one.
- **Files in your vault**: each run writes a snapshot to `.storycraft/reviews/` (paragraph text, prompt, raw reply, curve, token counts) and one line per event to `.storycraft/log.jsonl`. A failed run keeps the raw reply in `.storycraft/errors/`. These files travel with your vault sync; delete the folder to remove them.

## Feedback

Bug reports and ideas: [GitHub issues](https://github.com/Waynting/storycraft-lens/issues). Building, testing and how the plugin works: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## License

MIT. See [LICENSE](LICENSE).

---

# 中文

![Storycraft Lens 的側欄：中文筆記的張力曲線與簡評](https://raw.githubusercontent.com/Waynting/storycraft-lens/main/docs/screenshot-zh.png)

在 Obsidian 側欄畫出目前筆記的**張力曲線**：一段一個點，分數 1–5；曲線上方兩句簡評，說整篇的形狀和最該修的一段。點曲線上的點就跳到那一段。中文（繁／簡）與英文筆記都可以。只支援桌面版。

## 安裝

Obsidian → 設定 → 社群外掛 → 瀏覽，搜尋 **Storycraft Lens**，安裝後啟用。需要 Obsidian 1.13.2 以上。

第一次啟用時，側欄會自動出現在右邊。之後可以點左側的脈搏圖示，或執行指令「打開側欄」叫回來。

## 用法

打開一篇筆記，在側欄按「分析這篇」。也可以用指令：

- **畫出這篇的張力曲線**：整篇。
- **只畫游標所在的這一節**：以最近的標題為界，段落編號沿用全文。
- **打開側欄**：顯示這篇筆記最後一次存下的曲線。

介面語言跟著 Obsidian（中文或英文）。

## 引擎

在側欄選單或設定頁切換，預設是「即時」。

| 引擎 | 要準備什麼 | 一篇多久 | 文章去哪 |
|---|---|---|---|
| **即時**（預設） | 什麼都不用 | 毫秒 | 不離開本機。只靠文字線索粗估，簡評會註明是粗稿 |
| **你的 Claude Code** | 這台電腦已安裝並登入 Claude Code | Haiku 約 10–15 秒 | Anthropic，走你自己的 Claude 帳號，算在你的方案裡 |
| **Ollama** | 安裝 Ollama 和模型，例如 `ollama pull qwen3.5:9b`（7.6 GB） | Apple Silicon Mac 約 20–30 秒 | 你設定的 Ollama 位址，預設就是本機 |
| **Anthropic API** | 自己的 Anthropic API key | 幾秒 | Anthropic Messages API，費用算在你的帳號；Haiku 每篇不到一美分 |

## 設定

- **分析引擎**：上面四種之一。
- **評分方式**（Anthropic API 和 Claude Code）：**每段各自打分**（預設）給每一段 1 到 5 分。**段落互相比較**讓模型每段大約比三組，再從答案算出分數，所以 3 分是這篇自己的平均。實測下互相比較沒有比較穩，和較強模型的曲線差得更多，也比較慢。
- **你的 Claude Code**：`claude` 指令與模型（haiku、sonnet、opus）。插件會在 PATH 和 `~/.local/bin`、`/opt/homebrew/bin`、`/usr/local/bin` 找 `claude`；裝在別處就填完整路徑。Windows 上找 `claude.exe` 或 `claude.cmd`。
- **Ollama**：位址、模型、thinking 開關、context 長度（0 代表依文章自動估算）、輸出上限。
- **Anthropic API**：
  - **API key**：存在 Obsidian 的 Keychain（設定 → Keychain）裡的 secret。Obsidian 用系統鑰匙圈加密保存，不放在 vault 裡，所以 vault 同步和 git 都不會帶走它；插件的 `data.json` 只記 secret 的名稱。每台電腦要各自加一次。
  - **模型**（預設 Haiku 5.5）、**Effort**（預設 low）、**max_tokens**。
  - **每條曲線跑幾次**（1、3、5）：見下一節。每次都會計費。
  - **伺服器端 fallback**（預設關閉）：模型因安全分類器拒絕時，Anthropic 改用它自己的另一個模型重跑一次，按那個模型的價格計費。文章不管怎樣都只送到 Anthropic。
- **記錄**：log 資料夾（預設 `.storycraft`）、不分析的排除資料夾。

## 曲線穩不穩？

同一篇 34 段的文章實測：

- **即時**：每次都一樣。
- **Ollama**：temperature 0。跑三次，有一到兩段差 1 分。
- **Anthropic API**：不能設 temperature。Haiku 跑兩次，有五段差 1 分，簡評點名要修的段落有時也不同。把「每條曲線跑幾次」設成 3 或 5，曲線就是同時送出的幾次請求的平均，淡色帶標出各次不一致的地方。

## 資料去向

- **送出什麼**：按下分析時，送出這篇（或這一節）的段落正文、小節標題、圖說和指令。frontmatter 先去掉，檔名與路徑不送，排除資料夾裡的筆記不送。
- **即時**：什麼都不送。
- **Ollama**：送到你設定的 Ollama 位址，預設 `http://localhost:11434`。位址改成別台機器時，文章會送到那台。
- **Anthropic API**：用你的 API key 送到 `https://api.anthropic.com`。
- **你的 Claude Code**：文章從 stdin 交給本機的 `claude` 指令，由它用你自己的 Claude 登入送到 Anthropic，插件不經手任何 key。為了找到並執行這個指令，插件會檢查上面列的安裝位置、在系統暫存資料夾裡的一個空目錄以子程序啟動 `claude`（避免套用你其他專案的 Claude Code 設定）、Windows 上可能把 prompt 寫成那裡的暫存檔。除此之外不讀寫 vault 以外的檔案。
- **沒有遙測。** 除了你按下分析時送給所選引擎的那一次請求，插件不做任何網路連線。
- **vault 裡的檔案**：每次分析寫一份快照到 `.storycraft/reviews/`（段落正文、prompt、原始回應、曲線、token 數），每個事件一行寫到 `.storycraft/log.jsonl`；失敗時原始回應存到 `.storycraft/errors/`。這些檔案會跟著 vault 同步，刪掉資料夾就沒了。

## 回饋

問題回報與建議：[GitHub issues](https://github.com/Waynting/storycraft-lens/issues)。開發、測試與運作細節：[docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)。
