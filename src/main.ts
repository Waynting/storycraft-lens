import { type Editor, MarkdownView, type MarkdownFileInfo, Notice, Plugin, TFile, type WorkspaceLeaf, getLanguage, requestUrl } from "obsidian";
import { detectUiLang, setUiLang, t } from "./i18n";
import { isSupportedLanguage } from "./lang";
import { locateParagraph } from "./locate";
import { type LogEventBody, reviewEvent } from "./log";
import { claudeCliEngine } from "./build-flags";
import type { CliRunner } from "./provider";
import { DEFAULT_ANTHROPIC_CONFIG, DEFAULT_CLAUDE_CLI_CONFIG, DEFAULT_INSTANT_CONFIG, DEFAULT_OLLAMA_CONFIG, type HttpFn, type ProviderConfig, ProviderError, type ProviderKind } from "./provider";
import { NoParagraphsError, type ReviewSnapshot, type ScopeKind, TooLongError, runReview } from "./review";
import { scoringFor, toScoring } from "./relative";
import { clampRuns, DATA_VERSION, DEFAULT_SETTINGS, StorycraftSettingTab, type StorycraftSettings } from "./settings";
import { INSTANT_MODEL } from "./instant";
import { VaultLogSink } from "./vault-sink";
import { StorycraftView, VIEW_TYPE } from "./view";

/** one HTTP request may take this long; a cold local model load is slow, a hung server must not lock the button forever */
export const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

/** keychain name for an API key moved out of data.json by the data-version-2 migration */
export const LEGACY_SECRET_ID = "storycraft-lens-anthropic";

/** Obsidian's rule for a secret name: lowercase letters, digits and dashes. An Anthropic key ("sk-ant-api03-…", mixed case) never matches. */
export function isSecretName(value: string): boolean {
  return /^[a-z0-9-]+$/.test(value) && !value.startsWith("sk-");
}

/** Data saved by 0.3.0 or older, which may still hold `apiKey`: the key itself (0.2.x) or a secret's name (0.3.0). */
type SavedData = Partial<StorycraftSettings> & { apiKey?: unknown };

export default class StorycraftLensPlugin extends Plugin {
  settings: StorycraftSettings = { ...DEFAULT_SETTINGS };
  sink!: VaultLogSink;
  /** latest snapshot per note path, for the view */
  private readonly snapshots = new Map<string, ReviewSnapshot>();
  private running = false;
  /** the markdown editor the user was last in; kept while focus is in a sidebar (e.g. our panel) */
  private lastMarkdown: MarkdownView | null = null;
  /** bumps on every panel sync, so a slow disk read for an older note is dropped */
  private syncSeq = 0;
  /** false while the saved data has no engine: the default is then not written back, so it can still change */
  private providerChosen = false;
  /** an old plain-text API key that could not be moved to the keychain: still used, and kept in data.json so it is not lost */
  private unmovedKey = "";

  async onload(): Promise<void> {
    this.refreshUiLang();
    await this.loadSettings();
    this.sink = new VaultLogSink(this.app, () => this.settings.logDir);

    this.registerView(VIEW_TYPE, (leaf) => new StorycraftView(leaf, this));
    this.addSettingTab(new StorycraftSettingTab(this.app, this));
    this.addRibbonIcon("activity", t("ribbon"), () => void this.activateView());

    this.addCommand({ id: "review-note", name: t("cmdReview"), editorCallback: (editor, ctx) => void this.review("note", editor, ctx) });
    this.addCommand({ id: "review-section", name: t("cmdSection"), editorCallback: (editor, ctx) => void this.review("section", editor, ctx) });
    this.addCommand({ id: "open-view", name: t("cmdOpen"), callback: () => void this.activateView() });

    const { workspace } = this.app;
    workspace.onLayoutReady(() => {
      this.lastMarkdown = workspace.getActiveViewOfType(MarkdownView);
      void this.addPanelOnce().then(() => this.syncView());
    });
    this.registerEvent(
      workspace.on("active-leaf-change", (leaf) => {
        this.trackLeaf(leaf);
        void this.syncView();
      }),
    );
    // a different file opened in the same tab does not change the active leaf
    this.registerEvent(
      workspace.on("file-open", () => {
        const md = workspace.getActiveViewOfType(MarkdownView);
        if (md) this.lastMarkdown = md;
        void this.syncView();
      }),
    );
  }

  onunload(): void {
    // Obsidian detaches our leaves automatically
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as SavedData | null;
    const saved: SavedData = loaded !== null && typeof loaded === "object" ? { ...loaded } : {};
    this.providerChosen = "provider" in saved;
    const legacyKey = typeof saved.apiKey === "string" ? saved.apiKey.trim() : "";
    delete saved.apiKey;
    const old = loaded !== null && (saved.dataVersion ?? 1) < DATA_VERSION;
    // rewrite only when there is something to move: a plain-text key, or the old fallback default
    const rewrite = old && (legacyKey !== "" || "serverSideFallback" in saved);
    // up to 0.3.0 the server-side fallback was on by default with no explanation: start everyone from the new default (off)
    if (old) delete saved.serverSideFallback;
    this.settings = { ...DEFAULT_SETTINGS, ...saved, dataVersion: DATA_VERSION };
    this.settings.runs = clampRuns(this.settings.runs);
    this.settings.scoring = toScoring(this.settings.scoring);
    if (legacyKey) this.adoptLegacyKey(legacyKey);
    // a saved choice of an engine this build does not contain (see build-flags.ts) falls back to Instant
    if (this.settings.provider === "claude_cli" && !claudeCliEngine()) this.settings.provider = "instant";
    // rewrite old data at once, so a plain-text key leaves data.json now and not at the next settings change
    if (rewrite) await this.saveSettings();
  }
  async saveSettings(): Promise<void> {
    const data: SavedData = { ...this.settings };
    if (!this.providerChosen) delete data.provider;
    if (this.unmovedKey && !this.settings.apiKeySecret) data.apiKey = this.unmovedKey;
    await this.saveData(data);
  }

  /**
   * Turn an `apiKey` from older data into a keychain reference. 0.3.0 already stored a secret's
   * name there; 0.2.x stored the key itself, which moves into Obsidian's keychain under
   * LEGACY_SECRET_ID (or LEGACY_SECRET_ID-2… when that name holds another value).
   */
  private adoptLegacyKey(value: string): void {
    if (this.settings.apiKeySecret) return;
    if (isSecretName(value)) {
      this.settings.apiKeySecret = value;
      return;
    }
    try {
      const store = this.app.secretStorage;
      let id = LEGACY_SECRET_ID;
      for (let n = 2; n < 100; n++) {
        const existing = store.getSecret(id);
        if (existing === null || existing === value) break;
        id = `${LEGACY_SECRET_ID}-${n}`;
      }
      store.setSecret(id, value);
      this.settings.apiKeySecret = id;
    } catch (e) {
      console.error("Storycraft Lens: could not move the API key into Obsidian's keychain", e);
      this.unmovedKey = value;
    }
  }

  /** The Anthropic API key: the secret named in the settings, read from Obsidian's keychain on this device. */
  anthropicKey(): string {
    const id = this.settings.apiKeySecret;
    const fromKeychain = id ? (this.app.secretStorage.getSecret(id) ?? "").trim() : "";
    return fromKeychain || this.unmovedKey;
  }

  /**
   * A new install puts its panel in the right sidebar once, without taking focus from the editor.
   * Afterwards Obsidian's saved layout decides, so a panel the user closed stays closed.
   */
  private async addPanelOnce(): Promise<void> {
    if (this.settings.panelAdded) return;
    this.settings.panelAdded = true;
    await this.saveSettings();
    const { workspace } = this.app;
    if (workspace.getLeavesOfType(VIEW_TYPE).length > 0) return;
    const leaf = workspace.getRightLeaf(false);
    if (!leaf) return;
    await leaf.setViewState({ type: VIEW_TYPE, active: false });
    await workspace.revealLeaf(leaf);
  }

  /** Re-read Obsidian's interface language; cheap, so the panel and the settings tab call it on every render. */
  refreshUiLang(): void {
    // getLanguage() exists from Obsidian 1.8.7, the minAppVersion
    setUiLang(detectUiLang(getLanguage()));
  }

  /** The engine in use. */
  activeProvider(): ProviderKind {
    return this.settings.provider;
  }
  /** An engine picked by the user (panel menu or settings): saved from now on. */
  async setProvider(kind: ProviderKind): Promise<void> {
    if (kind === "claude_cli" && !claudeCliEngine()) kind = "instant";
    this.settings.provider = kind;
    this.providerChosen = true;
    await this.saveSettings();
  }


  /**
   * The runner for the Claude Code engine. esbuild folds the condition: the normal build bundles
   * node-cli.ts (child_process, fs); a lite build (STORYCRAFT_CLAUDE_CLI=0) has neither the module
   * nor those imports, and the engine reports itself unavailable.
   */
  private async cliRunner(): Promise<CliRunner | undefined> {
    if (process.env.STORYCRAFT_CLAUDE_CLI !== "0") return (await import("./node-cli")).nodeCli;
    return undefined;
  }

  // ------------------------------------------------------------------ which note

  private trackLeaf(leaf: WorkspaceLeaf | null): void {
    if (!leaf) return;
    if (leaf.view instanceof MarkdownView) {
      this.lastMarkdown = leaf.view;
      return;
    }
    // our panel, the file explorer, the outline…: the note the user was reading is still the target
    const root = leaf.getRoot();
    const { leftSplit, rightSplit } = this.app.workspace;
    if (root === leftSplit || root === rightSplit) return;
    // a canvas, PDF, empty tab or other non-note view has focus in the main area
    this.lastMarkdown = null;
  }

  /** The note to analyse: the active editor, else the editor the user was last in if it is still open. Never an arbitrary background tab. */
  private targetMarkdownView(): MarkdownView | null {
    const { workspace } = this.app;
    const active = workspace.getActiveViewOfType(MarkdownView);
    if (active?.file) return active;
    const md = this.lastMarkdown;
    if (md?.file && workspace.getLeavesOfType("markdown").some((leaf) => leaf.view === md)) return md;
    return null;
  }

  private currentNotePath(): string | null {
    return this.targetMarkdownView()?.file?.path ?? null;
  }

  // ------------------------------------------------------------------ view

  private findView(): StorycraftView | null {
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE)) {
      if (leaf.view instanceof StorycraftView) return leaf.view;
    }
    return null;
  }

  async activateView(): Promise<StorycraftView | null> {
    const { workspace } = this.app;
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(VIEW_TYPE)[0] ?? null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) return null;
      await leaf.setViewState({ type: VIEW_TYPE, active: true });
    }
    // revealLeaf returns a promise from 1.7.2 on (and loads a deferred view)
    await workspace.revealLeaf(leaf);
    await loadIfDeferred(leaf);
    const view = leaf.view instanceof StorycraftView ? leaf.view : null;
    if (view) await this.syncView(view);
    return view;
  }

  /** Called by the panel when it opens (e.g. after a reload): show the active note's last curve. */
  async restoreLatest(view: StorycraftView): Promise<void> {
    await this.syncView(view);
  }

  /**
   * Make the panel show the current note: its latest snapshot (memory, then disk) or the empty state.
   * Does nothing while an analysis runs, and nothing when the panel already shows this note.
   */
  private async syncView(target?: StorycraftView): Promise<void> {
    if (this.running) return;
    const view = target ?? this.findView();
    if (!view || view.isLoading()) return;
    const path = this.currentNotePath();
    if (!path || view.shownNote() === path) return;
    const seq = ++this.syncSeq;
    let snapshot = this.snapshots.get(path) ?? null;
    if (!snapshot) {
      try {
        snapshot = await this.sink.readLatestSnapshot(path);
      } catch (e) {
        console.error("Storycraft Lens: could not restore the last curve", e);
      }
    }
    if (seq !== this.syncSeq || this.running || view.isLoading() || this.currentNotePath() !== path) return;
    if (snapshot) {
      this.snapshots.set(path, snapshot);
      view.setSnapshot(snapshot);
    } else {
      view.setEmpty(path);
    }
  }

  /** Update the panel with a finished run only if that note is still the one in front of the user. */
  private showIfCurrent(note: string, apply: (view: StorycraftView) => void): void {
    const current = this.currentNotePath();
    if (current !== null && current !== note) return;
    const view = this.findView();
    if (view) apply(view);
  }

  // ------------------------------------------------------------------ commands

  /** Entry point for the button in the side panel: use the note the user was last in. */
  async reviewActiveNote(scope: ScopeKind): Promise<void> {
    const md = this.targetMarkdownView();
    if (!md?.file) {
      new Notice(t("openNoteFirst"));
      return;
    }
    await this.review(scope, md.editor, md);
  }

  private isExcluded(path: string): boolean {
    return this.settings.excludedFolders.some((f) => path === f || path.startsWith(`${f}/`));
  }

  async review(scope: ScopeKind, editor: Editor, ctx: MarkdownView | MarkdownFileInfo): Promise<void> {
    const file = ctx.file;
    if (!file) {
      new Notice(t("noFile"));
      return;
    }
    if (this.isExcluded(file.path)) {
      new Notice(t("excluded"));
      return;
    }
    const cfg = this.providerConfig();
    if (cfg.kind === "anthropic" && !cfg.apiKey) {
      // a secret picked on another computer is not in this one's keychain
      const id = this.settings.apiKeySecret;
      new Notice(id ? t("secretMissing", { id }) : t("needApiKey"));
      return;
    }
    if (this.running) {
      new Notice(t("alreadyRunning"));
      return;
    }

    // claimed before the first await, so a second click cannot start a second run
    this.running = true;
    const note = file.path;
    const started = new Date();
    try {
      const markdown = editor.getValue();
      const cursorLine = editor.getCursor().line;
      const view = await this.activateView();
      view?.setLoading(cfg.kind === "ollama" ? t("analyzingLocal") : cfg.kind === "claude_cli" ? t("analyzingCli") : t("analyzing"), note);
      try {
        // no `lang`: runReview detects it from the segmented paragraphs, not from frontmatter, links or code
        const snapshot = await runReview({
          note,
          markdown,
          scope,
          cursorLine,
          cfg,
          http: obsidianHttp(cfg),
          cli: await this.cliRunner(),
          // only the API is noisy enough to be worth several runs; Ollama runs at temperature 0
          runs: cfg.kind === "anthropic" ? this.settings.runs : 1,
          // comparing paragraphs is offered for the API and Claude Code only (relative.ts: RELATIVE_ENGINES)
          scoring: scoringFor(cfg.kind, this.settings.scoring),
          onStatus: (m) => this.findView()?.setStatus(m),
        });
        this.snapshots.set(note, snapshot);
        // show the result first: a log write that fails must not cost the user the curve
        this.showIfCurrent(note, (v) => v.setSnapshot(snapshot));
        const path = await this.safeSink(() => this.sink.writeSnapshot(snapshot));
        await this.safeSink(() => this.sink.appendEvent(reviewEvent(snapshot)));
        const seconds = (snapshot.duration_ms / 1000).toFixed(0);
        const cost =
          snapshot.provider === "anthropic" ? t("costUsd", { cost: snapshot.cost_usd.toFixed(3) }) : snapshot.provider === "claude_cli" ? t("costPlan", { s: seconds }) : snapshot.provider === "instant" ? t("costInstant") : t("seconds", { s: seconds });
        const done = snapshot.curve ? t("done", { n: snapshot.curve.points.length, cost }) : t("doneFailed", { path: path ?? "—" });
        // a Japanese, Korean, French… note was scored with the closest prompt; say so instead of staying silent
        const langNote = isSupportedLanguage(snapshot.paragraphs.map((p) => p.text).join("\n")) ? "" : `\n${t("unsupportedLang")}`;
        new Notice(done + langNote);
      } catch (e) {
        const known = e instanceof TooLongError || e instanceof NoParagraphsError;
        let msg = known ? e.message : t("failed", { error: (e as Error).message });
        if (!known) {
          // keep the raw response (e.g. a local model that looped until num_predict) and log the failure
          let rawPath: string | null = null;
          if (e instanceof ProviderError && e.body) {
            const body = e.body;
            rawPath = await this.safeSink(() => this.sink.writeErrorBody(note, started.toISOString(), body));
            if (rawPath) msg += `\n${t("rawSaved", { path: rawPath })}`;
          }
          await this.safeSink(() =>
            this.sink.appendEvent({
              type: "review_failed",
              ts: new Date().toISOString(),
              note,
              review: started.toISOString(),
              scope,
              provider: cfg.kind,
              model: cfg.kind === "instant" ? INSTANT_MODEL : cfg.model,
              error: (e as Error).message,
              duration_ms: Date.now() - started.getTime(),
              raw_path: rawPath,
            }),
          );
        }
        this.showIfCurrent(note, (v) => v.setError(msg, note));
        new Notice(msg, 8000);
      }
    } catch (e) {
      // only reachable if the panel itself failed; the finally below still ends the loading state
      console.error("Storycraft Lens: review failed", e);
    } finally {
      this.running = false;
      const view = this.findView();
      // the run finished for a note that is no longer in front (or something threw): never leave "Analyzing…" up
      if (view?.isLoading()) view.setEmpty();
      void this.syncView();
    }
  }

  /** Run one log-folder write; a failure is reported but never ends the run. */
  private async safeSink<T>(write: () => Promise<T>): Promise<T | null> {
    try {
      return await write();
    } catch (e) {
      console.error("Storycraft Lens: log write failed", e);
      new Notice(t("logFailed", { error: (e as Error).message }), 8000);
      return null;
    }
  }

  providerConfig(): ProviderConfig {
    const s = this.settings;
    switch (this.activeProvider()) {
      case "ollama":
        return { ...DEFAULT_OLLAMA_CONFIG, baseUrl: s.ollamaUrl, model: s.ollamaModel, think: s.ollamaThink, numCtx: s.ollamaNumCtx, numPredict: s.ollamaNumPredict };
      case "claude_cli":
        return { ...DEFAULT_CLAUDE_CLI_CONFIG, bin: s.claudeBin || DEFAULT_CLAUDE_CLI_CONFIG.bin, model: s.claudeModel || DEFAULT_CLAUDE_CLI_CONFIG.model };
      case "instant":
        return DEFAULT_INSTANT_CONFIG;
      default:
        return { ...DEFAULT_ANTHROPIC_CONFIG, apiKey: this.anthropicKey(), model: s.model, effort: s.effort, maxTokens: s.maxTokens, serverSideFallback: s.serverSideFallback };
    }
  }

  // ------------------------------------------------------------------ logging & navigation

  async log(snapshot: ReviewSnapshot, body: LogEventBody): Promise<void> {
    try {
      await this.sink.appendEvent({ ts: new Date().toISOString(), note: snapshot.note, review: snapshot.ts, ...body });
    } catch (e) {
      // click handlers call this with `void`, so a failure would otherwise vanish into the console
      console.error("Storycraft Lens: log write failed", e);
      new Notice(t("logFailed", { error: (e as Error).message }), 8000);
    }
  }

  /** An open tab with the note (also a background tab not loaded yet), else open it in the current tab. */
  private async leafForNote(path: string): Promise<WorkspaceLeaf | null> {
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      if (leaf.view instanceof MarkdownView) {
        if (leaf.view.file?.path === path) return leaf;
        continue;
      }
      // a deferred tab (Obsidian 1.7.2+) has a placeholder view; its state still names the file
      const state = leaf.getViewState().state as { file?: unknown } | undefined;
      if (state?.file === path) {
        await loadIfDeferred(leaf);
        return leaf;
      }
    }
    const file = this.app.vault.getAbstractFileByPath(path);
    if (!(file instanceof TFile)) return null;
    const leaf = this.app.workspace.getLeaf(false);
    await leaf.openFile(file);
    return leaf;
  }

  /** Click on the curve: jump to the paragraph and log it, since the jump is the one interaction the panel has. */
  async jumpToParagraph(snapshot: ReviewSnapshot, p: number): Promise<void> {
    const para = snapshot.paragraphs.find((x) => x.p === p);
    if (!para) return;
    const leaf = await this.leafForNote(snapshot.note);
    if (!leaf) {
      new Notice(t("noteNotFound"));
      return;
    }
    // logged only once the note is found: a click on a deleted or renamed note is not a use of the curve
    void this.log(snapshot, { type: "jump", p });
    await this.app.workspace.revealLeaf(leaf);
    if (!(leaf.view instanceof MarkdownView)) {
      new Notice(t("noteNotFound"));
      return;
    }
    const editor = leaf.view.editor;
    const line = locateParagraph(editor, para);
    this.app.workspace.setActiveLeaf(leaf, { focus: true });
    editor.setCursor({ line, ch: 0 });
    editor.scrollIntoView({ from: { line, ch: 0 }, to: { line, ch: 0 } }, true);
    editor.focus();
  }
}

/** WorkspaceLeaf.loadIfDeferred exists from Obsidian 1.7.2 (the minAppVersion is 1.8.7). */
async function loadIfDeferred(leaf: WorkspaceLeaf): Promise<void> {
  await leaf.loadIfDeferred();
}

/** Thrown when a request gets no reply within REQUEST_TIMEOUT_MS. */
export class RequestTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TimeoutError";
  }
}

/** HttpFn backed by Obsidian's requestUrl (exempt from CORS), with a timeout. requestUrl cannot be aborted, so a late reply is ignored. */
function obsidianHttp(cfg: ProviderConfig): HttpFn {
  const who = cfg.kind === "ollama" ? "Ollama" : "Anthropic API";
  return async (req) => {
    let timer: number | undefined;
    const timeout = new Promise<never>((_, reject) => {
      // requestUrl cannot be aborted: Ollama keeps generating the abandoned reply and queues the next request behind it
      const hint = cfg.kind === "ollama" ? t("timeoutOllama") : "";
      timer = window.setTimeout(() => reject(new RequestTimeoutError(t("timeout", { min: REQUEST_TIMEOUT_MS / 60000, who }) + hint)), REQUEST_TIMEOUT_MS);
    });
    try {
      const res = await Promise.race([requestUrl({ url: req.url, method: req.method, headers: req.headers, body: req.body, contentType: "application/json", throw: false }), timeout]);
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(res.headers ?? {})) headers[k.toLowerCase()] = String(v);
      // built as a variable, not a literal, so this compiles whether or not HttpResponse declares `headers`
      const out = { status: res.status, text: res.text, headers };
      return out;
    } finally {
      window.clearTimeout(timer);
    }
  };
}
