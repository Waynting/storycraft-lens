# Storycraft Lens 問題報告

- 日期：2026-12-07
- 對象：v0.2.0，commit `6fcdc8a`（main）
- 方法：讀完 `src/` 19 個檔案、`test/`、README、v0.1 開發文件；跑 `npm test`（80/80 過）、`tsc --noEmit`（乾淨）、`npm run build`（成功）；讀 `test-vault/.storycraft/` 與 Day 0 的實跑快照；用 `claude -p` 做了 7 次極小量測（Haiku，合計不到 US$0.04 的方案額度）確認第 A1 項。
- 沒做的事：沒改任何 `src/` 程式（只修 README 與整理檔案，見最後一節）；Windows 的問題是讀程式推出來的，沒有在 Windows 上實跑。

## 一句話

程式本身穩：切段、驗證、重試、四個引擎都有測試且全過，Obsidian 內實跑過 Ollama 與 Claude Code 並能點擊跳轉。真正該先處理的是三件事：**預設引擎每畫一條曲線多燒約 7 萬個 token**（Claude Code 在 Obsidian 內會把你所有 MCP／連接器的工具定義一起送上去）、**Windows 上預設引擎跑不起來**、以及**文件與程式對不上**（本次已修 README，程式內字串還沒）。

## 問題總表

| # | 嚴重度 | 問題 | 位置 |
|---|---|---|---|
| A1 | 先修 | Claude Code 引擎每次多載入約 70k token（US$0.0165 vs 直接 API 的 US$0.0014–0.0018） | `src/claude-cli.ts:47`、`src/node-cli.ts:42` |
| A2 | 先修 | Windows 上找不到 `claude`（不找 `.exe`／`.cmd`，候選路徑全是 Unix） | `src/node-cli.ts:12-27` |
| A3 | 先修 | 程式內字串與註解過時：設定頁說 Sonnet 是預設（實為 Haiku）；provider 註解說 API 從未實跑（12-06 已跑 4 次） | `src/i18n.ts:91,191`、`src/provider.ts:5-6` |
| B1 | 公開前 | repo 私有→README 的 release 連結不可用；還沒有任何 GitHub release；`test/fixtures/` 是作者的遊記；名稱是書名；審核會問 `child_process` 與 vault 根目錄的 `.storycraft/` | repo、`manifest.json`、`test/fixtures/` |
| B2 | 公開前 | 「先是實驗裝置」的量測沒有實作：只剩 `jump` 事件，且被開發測試污染；沒有 Stats／Settle；殺掉條件算不出來 | `src/log.ts:35`、`test-vault/.storycraft/log.jsonl` |
| B3 | 公開前 | 第一次使用：預設引擎需要已安裝並登入的 Claude Code，多數 Obsidian 使用者沒有；第一下就看到錯誤 | `src/settings.ts:32` |
| B4 | 公開前 | Haiku 預設 effort high：思考 token 讓它比 Sonnet 慢 2.5 倍（14.6 s vs 5.8 s） | `src/provider.ts:138` |
| B5 | 公開前 | 即時引擎的線索表對希瓦這一篇過擬合；`scale()` 永遠拉滿 1–5 | `src/instant.ts:26-36,136-141` |
| C1 | 次要 | 完成通知的費用沒有單位（顯示「0.002」） | `src/main.ts:231` |
| C2 | 次要 | 簡體中文介面的使用者看到繁體 UI；介面語言只在載入時讀一次 | `src/i18n.ts:13-15`、`src/main.ts:27` |
| C3 | 次要 | 轉錄 `![[另一篇筆記]]` 被當成圖片，prompt 寫「附圖 1 張」 | `src/segment.ts:68-70` |
| C4 | 次要 | 非中、英文筆記沒有提示：日文走中文 prompt，其他語言走英文 prompt | `src/lang.ts:28-41` |
| C5 | 次要 | 即時引擎沒有 token 限制，卻仍受 8,000 字上限 | `src/review.ts:126` |
| C6 | 次要 | 點擊先寫 `jump` 再找筆記；找不到也算一次使用 | `src/main.ts:336` |
| C7 | 次要 | 逾時後 `requestUrl` 無法中止，Ollama 繼續生成，下一次請求會排在後面 | `src/main.ts:370-389` |
| C8 | 次要 | `cache_control` 標在 ~400 token 的 system prompt 上，低於可快取下限，等於沒標 | `src/provider.ts:335` |
| C9 | 次要 | summary 沒檢查引用的 ¶ 是否存在、是否寫對語言（qwen 偶爾回簡體） | `src/validate.ts:161-198` |
| C10 | 次要 | 沒有 CI、沒有 release workflow；`package.json` 寫 `"type": "module"` 但 `main.js` 是 CJS | repo 根目錄 |
| C11 | 次要 | `view.ts`、`main.ts`、`settings.ts` 沒有自動測試（依賴 Obsidian），只能手動看 | `test/` |
| C12 | 已知 | API key 明文存在 `data.json`（已在 README 與設定頁說明）；`.env` 內有裸 key，只在本機，git 歷史乾淨（全部 commit 只找到 `sk-ant-…` 佔位字） | `.env`、`src/settings.ts:216` |

## A. 先修

### A1. Claude Code 引擎每次多燒約 7 萬個 token

**現象。** 同一篇 34 段的英文希瓦文章：

| 路徑 | 輸入（含 cache 寫入） | 輸出 | 費用 | 時間 |
|---|---|---|---|---|
| Obsidian 內，「你的 Claude Code」（Haiku），12-07 12:42 | **77,485** | 2,069 | US$0.0165 | 12.0 s |
| `npm run day0 -- … --provider claude_cli`（同樣的 argv，從 repo 目錄） | 7,365 | 2,382 | US$0.0027 | 12.0 s |
| 直接 Anthropic API（Haiku），12-06 | 4,160 | 1,925 | US$0.0014 | 9.6 s |
| Ollama qwen3.5:9b | 2,893 | 354 | 0 | 11.9–31.5 s |

文章本身約 3,500 token。Obsidian 那次多出來的 7 萬多個 token 不是文章，是 Claude Code 自己的上下文。

**原因。** `claude -p` 是一個完整的 Claude Code session：它會載入使用者所有的 MCP server、claude.ai 連接器和外掛的工具定義，把它們放進 system prompt。`--tools ""` 只關掉內建工具，不擋 MCP。證據：

- Claude Code 的 MCP log（`~/Library/Caches/claude-cli-nodejs/-/`，`-` 是 cwd `/` 的代號）裡有 12:42:11Z 這次 session 的紀錄，`cwd: "/"`，連上了 claude.ai 的 Supermetrics（`hasTools: true`）、Claude Docs，以及 paper-desktop、cloudflare-docs 兩個外掛的 server。Supermetrics 一個連接器就有四十幾個工具。
- 用 Obsidian 的環境（cwd `/`、乾淨的 env）跑一句「回答 ok」：加 `--strict-mcp-config --mcp-config '{"mcpServers":{}}'` 後整個 prompt 只剩 **573** token，也不再產生任何 MCP log；不加的話，隨連接器有沒有在送出前連上，介於 2k 到數萬之間。
- cwd 也有關：從家目錄跑同一句話是 **81,342** token（家目錄是一個有兩個 MCP server 的 Claude 專案）。插件沒有指定 `cwd`（`src/node-cli.ts:42`），繼承 Obsidian 的；從 Finder 啟動是 `/`，從終端機啟動就是當時的目錄。
- `--bare` 不能用：實測回 `api_error: no_credential`，程式裡的註解是對的。

**影響。** 每條曲線的方案額度是必要量的 10–20 倍；時間多 0.5–1 秒在連 MCP；而且使用者的 MCP server 會被一個「只是畫曲線」的外掛悄悄啟動（paper-desktop 那次連不上，留下 ECONNREFUSED）。

**建議。**

1. `buildCliArgs` 加 `--strict-mcp-config --mcp-config '{"mcpServers":{}}'`；再考慮 `--disable-slash-commands`（不載入 skills 說明）與 `--setting-sources ""`（不載入使用者的 hooks／外掛；實測這兩個加上去還是 573 token，登入不受影響）。
2. `spawn` 指定 `cwd`，例如 `os.tmpdir()` 底下一個固定的空目錄，讓結果不隨 Obsidian 怎麼被啟動而變。
3. 快照已經有 `usage.cache_creation_input_tokens`；把它也寫進 `log.jsonl` 的 `review` 事件（現在只有 `tokens_in`，那次顯示 2），這個問題才看得到。
4. README 的引擎表把「最省方案額度」改成實測數字。

### A2. Windows 上預設引擎跑不起來

`resolveClaudeBin`（`src/node-cli.ts:17-27`）用 `join(dir, "claude")` 在 PATH 裡找檔案，Windows 上實際的檔名是 `claude.exe`（原生安裝）或 `claude.cmd`（npm），所以找不到；候選路徑（`:12-14`）全是 Unix 路徑；`spawn` 沒有 `shell: true`，`.cmd` 本來就不能直接 spawn。結果是 Windows 使用者第一次按下去會看到「找不到 Claude Code 指令」，除非在設定頁填完整的 `claude.exe` 路徑。manifest 沒有限制平台，`isDesktopOnly` 包含 Windows。

建議：Windows 時依序試 `claude.exe`、`claude.cmd`；候選路徑加 `%USERPROFILE%\.local\bin`、`%APPDATA%\npm`；或先用 `where claude`／`which claude` 取路徑。同一段程式也會讓 npm 安裝的 `claude`（shebang 需要 `node`）在 Obsidian 的最小 PATH（`/usr/bin:/bin:/usr/sbin:/sbin`）下以 ENOENT 失敗，錯誤訊息會誤導成「沒安裝」。

### A3. 程式內的字串與註解過時

- `src/i18n.ts:91`「Sonnet is the default; Haiku is cheaper」、`:191`「預設 Sonnet；Haiku 更便宜」：`DEFAULT_MODEL` 已是 `claude-haiku-5-5`（`src/provider.ts:95`）。
- `src/provider.ts:5-6`「never yet exercised against the live API」：12-06 已用 Haiku 與 Sonnet 各跑中、英一篇，快照在 `archive/day0-runs/`。
- `src/i18n.ts:38` `needApiKey` 只提 Ollama，沒提 Claude Code 與即時。
- README 英文段原本說 Ollama 是預設、只列兩個引擎、「一顆按鈕」沒提引擎選單；中文狀態表說 Anthropic「未實跑」。**這些已在本次整理中修掉**（見最後一節）。

## B. 公開前要處理的

### B1. 公開的阻礙

- repo 目前 PRIVATE，README 的「從 GitHub release 下載」對任何人都不可用；`gh release list` 是空的。GitHub Pages 在免費方案需要公開 repo；Vercel 可以直接接私有 repo。
- `test/fixtures/khiva.md`、`khiva-en.md` 是作者自己的遊記全文，已進 git。repo 一公開，文章就跟著公開；要先決定是否可以，或換一篇授權清楚的文章當 fixture。
- 名稱：v0.1 開發文件 §9 自己寫了「Storycraft 是書名，若要公開，改名」。
- Obsidian 社群審核會問：為什麼 spawn 一個外部指令（`child_process`）、為什麼把資料寫在 vault 根目錄的 `.storycraft/` 而不是外掛資料夾、為什麼 `window.localStorage.getItem("language")` 而不是 API 的 `getLanguage()`（`obsidian.d.ts:5081`，1.8+）。README 已經解釋前兩項，審核時直接引用。
- 用自己的 Claude 方案驅動 `claude -p` 給第三方外掛用，是否符合 Anthropic 的使用條款，公開前查一次；只做自用沒有這個問題。

### B2. 量測沒有實作

v0.1 文件的前提是「首先是實驗裝置」，有採納率、新資訊率、Settle 差等六個數字與殺掉條件。v0.2 把問題卡、按鈕、Settle 全拿掉，只剩 `jump`。`test-vault/.storycraft/log.jsonl` 裡的 jump：12-06 15:06 十秒內點了 15 列（明顯是在測每一列都能跳），之後零星幾次。沒有辦法分辨測試與真實使用，沒有 Stats 指令，殺掉條件一個都算不出來。

建議（任選一條，不要都做）：log 事件加 `source: "dev"` 旗標（例如 vault 路徑含 `test-vault` 就標）；或只看「分析後 5 分鐘以上才發生的 jump」；或乾脆承認 v0.2 是工具不是實驗，把 v0.1 文件的量測章節正式歸檔。

### B3. 第一次使用

預設引擎是「你的 Claude Code」（`src/settings.ts:32`）。沒有 Claude Code 的人第一次按「分析這篇」會得到一條錯誤（`provCliNotFound`），再被引導去設定頁。這對作者本人是最好的預設，對社群版不是。建議：`onload` 時 `resolveClaudeBin` 一次，找不到就把預設改成「即時」並在空白狀態寫一句「找不到 Claude Code，先用即時引擎；設定頁可改」。

### B4. Haiku 的 effort 預設

12-06 API 實測同一篇中文：Haiku（effort high）輸出 2,514 token、14.6 s；Sonnet 542 token、5.8 s。Haiku 多出來的 2,000 token 是思考，讀者只拿到每段一個整數。`DEFAULT_ANTHROPIC_CONFIG.effort = "high"`（`src/provider.ts:138`）對 Haiku 大概是錯的預設；量一次 low／medium 的曲線相關性再決定。Claude Code 路徑（`-p --model haiku`）同樣看到 2,069–2,382 output token，但那邊沒有 effort 可以調。

### B5. 即時引擎

- 線索表是對著希瓦這一篇寫的：英文 `arousal` 含 "fuck"、"cryptic"、"warning"、"nobody"、"empty"、"money"；中文含「錢」「纏」「圍」「不理解」「格格不入」（`src/instant.ts:26-36`）。README 報的 0.35–0.48 相關是在同一篇上量的（in-sample），換一篇會掉。
- `scale()`（`:136-141`）把最低分配 1、最高分配 5，一篇真的很平的文章也會畫出滿幅起伏；簡評雖然有說「粗估」，形狀本身在說謊。建議改成固定映射（z 分數截在 ±2 再映到 1–5）。
- 中文 `conflict` 線索含「不」「沒」，幾乎每段都有，等於雜訊。

## C. 次要

- **C1** `src/main.ts:231`：Anthropic 的完成通知是 `snapshot.cost_usd.toFixed(3)`，沒有「US$」。
- **C2** `detectUiLang` 把所有 `zh*` 都當繁體（`src/i18n.ts:13-15`），簡體使用者看到繁體 UI；且只在 `onload` 讀一次（`src/main.ts:27`），改語言要重載。Obsidian 1.8+ 有 `getLanguage()`。
- **C3** `IMAGE_TOKEN`（`src/segment.ts:68`）比對任何 `![[…]]`，所以轉錄別篇筆記會被記成圖片。可用副檔名白名單（png/jpg/jpeg/gif/webp/svg/heic）區分。
- **C4** `detectLanguage` 只分 zh-Hant／zh-Hans／en：日文（漢字多）走中文 prompt、簡評用中文；韓、法、德文走英文 prompt。至少在空白狀態或錯誤裡說一句「目前只支援中、英文」。
- **C5** `runReview`（`src/review.ts:126`）的 `LONG_PIECE_WORDS` 對即時引擎也生效；它沒有輸出上限，不需要。
- **C6** `jumpToParagraph`（`src/main.ts:336`）先 `log` 再 `leafForNote`；找不到筆記也記一次 jump。
- **C7** `obsidianHttp`（`src/main.ts:370-389`）的逾時只是不等了，`requestUrl` 不能中止；Ollama 會把那次跑完，下一次請求排在它後面，使用者會覺得「又卡住」。可在逾時訊息加一句「Ollama 可能還在跑上一次」。
- **C8** `cache_control`（`src/provider.ts:335`）標在 system prompt 上，但它只有約 400 token，低於 Haiku／Sonnet 的最小可快取長度，等於沒有；真正重複的是 user message（文章）。無害，但不要以為有快取。
- **C9** `validateCurve` 不檢查 summary 引用的 ¶ 是否存在，也不檢查語言；README 自己記錄 qwen3.5:2b 會寫簡體。
- **C10** 沒有 `.github/workflows`：push 不跑測試，release 要手動 build 再上傳三個檔。`package.json` 的 `"type": "module"` 讓 `node main.js` 直接跑會錯（Obsidian 不在意，只是會讓人困惑）。
- **C11** 80 個測試都在純函式層；側欄、指令、設定頁沒有自動測試，改 `view.ts` 後只能人眼看。
- **C12** API key 明文：已知、已文件化。`.env`（裸 key）只在本機，`git grep` 全部 commit 只找到 README 與設定頁的 `sk-ant-…` 佔位字，歷史乾淨。

## 建議順序

1. A1（兩個 flag 加一個 `cwd`，半小時，省 90% 的方案額度）。
2. A3 剩下的三個字串／註解，連 C1 一起。
3. A2 之前，先在 manifest 或 README 寫「Windows 上請填 `claude.exe` 的完整路徑」。
4. 決定 B1 的三個問題（公開 repo？fixture 換不換？名字改不改？），landing page 的連結才會有東西。
5. B3、B4 各量一次再改預設。
6. B2：決定 v0.2 到底是不是實驗。

## 本次已做的整理（2026-12-07，未 commit）

- README：英文段改為四個引擎、預設是 Claude Code、資料去向補 Claude Code 與即時；中文引擎表的時間與 Anthropic 狀態改成實測；狀態表日期改 12-07。
- 新增 `archive/`（已加進 `.gitignore`，只留本機）：v0.1 開發文件、作者原文、舊的測試 vault 說明、`out/` 下所有 Day 0 輸出（含 10-29 的錯誤回應）。`archive/README.md` 說明每一項。
- `test-vault/README-測試用.md` 改寫成 v0.2 流程。
- `.gitignore` 移除兩條指向個別私人文件的規則，改為一條 `archive/`。
- 新增 `docs/index.html`（landing page，中英切換，無外部資源）、`docs/.nojekyll`、`vercel.json`。

## 處理結果（2026-12-07 稍晚）

| # | 狀態 |
|---|---|
| A1 | 已修：`--strict-mcp-config --mcp-config '{"mcpServers":{}}' --disable-slash-commands --setting-sources ""`，固定 cwd 在 `os.tmpdir()/storycraft-lens-cli`；`review` 事件新增 `tokens_cache_write`／`tokens_cache_read`。Obsidian 內的實際 token 數待重跑確認。 |
| A2 | 已修：Windows 找 `claude.exe`／`claude.cmd`、補候選路徑、`.cmd` 盡量不經 shell；子程序 PATH 補 node 所在目錄；「找到但無法啟動」有獨立訊息。只有單元測試，未在 Windows 實跑。 |
| A3、C1–C10 | 已修（C2 未做簡體翻譯；C4 只提示，不阻擋）。CI 與 release workflow 用 Node 24，尚未在 GitHub 上跑過。 |
| B1 | 已查：名稱沒有撞名，不改；repo 已公開、fixture 已在歷史中，保留；Anthropic 的條款不允許第三方代替使用者走其 Claude 方案，所以**預設引擎改成「即時」**，Claude Code 改為手動選擇、標示個人使用。 |
| B2 | 已查：`log.jsonl` 全是開發測試資料；v0.2 定位為工具，不是實驗。 |
| B3 | 由 B1 的決定取代：預設已是即時，原本「找不到 Claude Code 就退回即時」的邏輯移除。 |
| B4 | 已量（8 次 Haiku，US$0.0064）：low 與 high 跟 Sonnet 的相關相近，時間約 1/4、費用約一半；預設 effort 改為 `low`。 |
| B5 | 已修：通用線索表、z 分數截 ±2 映到 1–5；Spearman 降到 0.33（中）／0.37（英），標記改 `cues-v2`。 |
| C11 | 已補：`test/stubs/obsidian.ts` + happy-dom，`main`／`view`／`settings` 共 30 多個測試；跟隨筆記切換與縮放仍未測。 |
| C12 | 已查：`.env` 從未進 git，歷史乾淨。 |
