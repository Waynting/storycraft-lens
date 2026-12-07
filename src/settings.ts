import { type App, PluginSettingTab, type SettingDefinitionItem, type SettingGroupItem } from "obsidian";
import { claudeCliEngine } from "./build-flags";
import { CLAUDE_CLI_MODELS } from "./claude-cli";
import { t } from "./i18n";
import type StorycraftLensPlugin from "./main";
import { availableEngines, DEFAULT_ANTHROPIC_CONFIG, DEFAULT_CLAUDE_CLI_CONFIG, DEFAULT_OLLAMA_CONFIG, EFFORTS, type Effort, MODELS, OLLAMA_SUGGESTED_MODELS, type ProviderKind } from "./provider";

export interface StorycraftSettings {
  provider: ProviderKind;
  // Anthropic
  apiKey: string;
  model: string;
  effort: Effort;
  maxTokens: number;
  serverSideFallback: boolean;
  // Ollama (local)
  ollamaUrl: string;
  ollamaModel: string;
  ollamaThink: boolean;
  ollamaNumCtx: number;
  ollamaNumPredict: number;
  // the user's Claude Code command
  claudeBin: string;
  claudeModel: string;
  /** vault-relative folder for snapshots and log.jsonl */
  logDir: string;
  /** vault-relative folders whose notes are never sent anywhere */
  excludedFolders: string[];
}

export const DEFAULT_SETTINGS: StorycraftSettings = {
  // Instant needs nothing installed and sends nothing anywhere; the user's own Claude Code, Ollama and the API
  // are opt-in (a third-party plugin should not ride the user's Claude plan by default)
  provider: "instant",
  apiKey: "",
  model: DEFAULT_ANTHROPIC_CONFIG.model,
  effort: DEFAULT_ANTHROPIC_CONFIG.effort,
  maxTokens: DEFAULT_ANTHROPIC_CONFIG.maxTokens,
  serverSideFallback: DEFAULT_ANTHROPIC_CONFIG.serverSideFallback,
  ollamaUrl: DEFAULT_OLLAMA_CONFIG.baseUrl,
  ollamaModel: DEFAULT_OLLAMA_CONFIG.model,
  ollamaThink: DEFAULT_OLLAMA_CONFIG.think,
  ollamaNumCtx: DEFAULT_OLLAMA_CONFIG.numCtx,
  ollamaNumPredict: DEFAULT_OLLAMA_CONFIG.numPredict,
  claudeBin: DEFAULT_CLAUDE_CLI_CONFIG.bin,
  claudeModel: DEFAULT_CLAUDE_CLI_CONFIG.model,
  logDir: ".storycraft",
  excludedFolders: [],
};

/** control keys are the settings' own property names; get/setControlValue map them onto StorycraftSettings */
type Key = keyof StorycraftSettings;
type NumberKey = "ollamaNumCtx" | "ollamaNumPredict" | "maxTokens";

/**
 * The settings tab, declared with Obsidian 1.13's setting definitions, so every control is
 * searchable from the settings search. The engine's own section shows for the engine in use.
 */
export class StorycraftSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: StorycraftLensPlugin,
  ) {
    super(app, plugin);
  }

  getSettingDefinitions(): SettingDefinitionItem<Key>[] {
    this.plugin.refreshUiLang();
    const active = (kind: ProviderKind) => (): boolean => this.plugin.activeProvider() === kind;
    const options = (pairs: [string, string][]): Record<string, string> => Object.fromEntries(pairs);
    const atLeast500 = (n: number): string | undefined => (n >= 500 ? undefined : t("vMin500"));

    const claude: SettingGroupItem<Key>[] = [
      { name: t("sClaudeBin"), desc: t("sClaudeBinDesc"), control: { type: "text", key: "claudeBin", placeholder: DEFAULT_CLAUDE_CLI_CONFIG.bin } },
      { name: t("sModel"), desc: t("sClaudeModelDesc"), control: { type: "dropdown", key: "claudeModel", options: options(CLAUDE_CLI_MODELS.map((m) => [m.id, m.label])) } },
    ];
    const ollama: SettingGroupItem<Key>[] = [
      { name: t("sOllamaUrl"), desc: t("sOllamaUrlDesc"), control: { type: "text", key: "ollamaUrl", placeholder: DEFAULT_OLLAMA_CONFIG.baseUrl } },
      { name: t("sModel"), desc: t("sOllamaModelDesc", { models: OLLAMA_SUGGESTED_MODELS.slice(0, 2).join(" / ") }), control: { type: "text", key: "ollamaModel", placeholder: DEFAULT_OLLAMA_CONFIG.model } },
      { name: t("sThink"), desc: t("sThinkDesc"), control: { type: "toggle", key: "ollamaThink" } },
      { name: t("sNumCtx"), desc: t("sNumCtxDesc"), control: { type: "number", key: "ollamaNumCtx", min: 0, validate: (n) => (n === 0 || n >= 8192 ? undefined : t("vNumCtx")) } },
      { name: t("sNumPredict"), desc: t("sNumPredictDesc"), control: { type: "number", key: "ollamaNumPredict", min: 500, validate: atLeast500 } },
    ];
    const anthropic: SettingGroupItem<Key>[] = [
      { name: t("sApiKey"), desc: t("sApiKeyDesc", { configDir: this.app.vault.configDir }), control: { type: "secret", key: "apiKey" } },
      { name: t("sModel"), desc: t("sAnthropicModelDesc"), control: { type: "dropdown", key: "model", options: options(MODELS.map((m) => [m.id, `${m.label}  ≈ $${m.input} / $${m.output} per M tokens`])) } },
      { name: t("sEffort"), desc: t("sEffortDesc"), control: { type: "dropdown", key: "effort", options: options(EFFORTS.map((e) => [e, e])) } },
      { name: t("sMaxTokens"), desc: t("sMaxTokensDesc"), control: { type: "number", key: "maxTokens", min: 500, validate: atLeast500 } },
      { name: t("sFallback"), desc: t("sFallbackDesc"), control: { type: "toggle", key: "serverSideFallback" } },
    ];
    return [
      { name: t("sEngine"), desc: t(claudeCliEngine() ? "sEngineDescCli" : "sEngineDesc"), control: { type: "dropdown", key: "provider", options: options(availableEngines().map((e) => [e.kind, t(e.label)])) } },
      { type: "group", heading: "Claude Code", visible: () => claudeCliEngine() && this.plugin.activeProvider() === "claude_cli", items: claude },
      { type: "group", heading: "Ollama", visible: active("ollama"), items: ollama },
      { type: "group", heading: "Anthropic", visible: active("anthropic"), items: anthropic },
      {
        type: "group",
        heading: t("sLogHeading"),
        items: [
          { name: t("sLogDir"), desc: t("sLogDirDesc"), control: { type: "text", key: "logDir", placeholder: DEFAULT_SETTINGS.logDir } },
          { name: t("sExcluded"), desc: t("sExcludedDesc"), control: { type: "textarea", key: "excludedFolders", placeholder: "Private\nDrafts/secret", rows: 4 } },
        ],
      },
    ];
  }

  getControlValue(key: string): unknown {
    const s = this.plugin.settings;
    if (key === "provider") return this.plugin.activeProvider();
    if (key === "excludedFolders") return s.excludedFolders.join("\n");
    return s[key as Key];
  }

  /** Normalises and saves one setting; the engine goes through the plugin so the choice is remembered. */
  async setControlValue(key: string, value: unknown): Promise<void> {
    const s = this.plugin.settings;
    const trimSlashes = (v: string): string => v.trim().replace(/^\/+|\/+$/g, "");
    switch (key as Key) {
      case "provider":
        await this.plugin.setProvider(value as ProviderKind);
        this.refreshDomState(); // the engine sections' `visible` predicates
        return;
      case "logDir":
        s.logDir = trimSlashes(String(value)) || DEFAULT_SETTINGS.logDir;
        break;
      case "excludedFolders":
        s.excludedFolders = String(value)
          .split("\n")
          .map(trimSlashes)
          .filter((x) => x.length > 0);
        break;
      case "ollamaUrl":
        s.ollamaUrl = String(value).trim() || DEFAULT_OLLAMA_CONFIG.baseUrl;
        break;
      case "ollamaModel":
        s.ollamaModel = String(value).trim() || DEFAULT_OLLAMA_CONFIG.model;
        break;
      case "claudeBin":
        s.claudeBin = String(value).trim() || DEFAULT_CLAUDE_CLI_CONFIG.bin;
        break;
      case "claudeModel":
      case "model":
        s[key as "claudeModel" | "model"] = String(value);
        break;
      case "apiKey":
        s.apiKey = String(value).trim();
        break;
      case "effort":
        s.effort = value as Effort;
        break;
      case "ollamaThink":
      case "serverSideFallback":
        s[key as "ollamaThink" | "serverSideFallback"] = Boolean(value);
        break;
      case "ollamaNumCtx":
      case "ollamaNumPredict":
      case "maxTokens": {
        const n = Number(value);
        if (!Number.isFinite(n)) return; // the control's validate() already rejected it; never store NaN
        s[key as NumberKey] = Math.floor(n);
        break;
      }
      default:
        return;
    }
    await this.plugin.saveSettings();
  }
}
