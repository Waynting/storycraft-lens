import { type App, PluginSettingTab, Setting } from "obsidian";
import { t } from "./i18n";
import type StorycraftLensPlugin from "./main";
import { CLAUDE_CLI_MODELS } from "./claude-cli";
import { DEFAULT_ANTHROPIC_CONFIG, DEFAULT_CLAUDE_CLI_CONFIG, DEFAULT_OLLAMA_CONFIG, EFFORTS, type Effort, MODELS, OLLAMA_SUGGESTED_MODELS, type ProviderKind } from "./provider";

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

export class StorycraftSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: StorycraftLensPlugin,
  ) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    this.plugin.refreshUiLang();
    containerEl.empty();
    const s = this.plugin.settings;
    const save = (): Promise<void> => this.plugin.saveSettings();

    new Setting(containerEl)
      .setName(t("sEngine"))
      .setDesc(t("sEngineDesc"))
      .addDropdown((d) => {
        d.addOption("claude_cli", t("sClaudeCli"));
        d.addOption("ollama", t("sOllama"));
        d.addOption("anthropic", t("sAnthropic"));
        d.addOption("instant", t("sInstant"));
        // the engine in use, which is Instant for a session without Claude Code until the user picks one
        d.setValue(this.plugin.activeProvider()).onChange(async (v) => {
          await this.plugin.setProvider(v as ProviderKind);
          this.display();
        });
      });

    const engine = this.plugin.activeProvider();
    if (engine === "ollama") this.renderOllama(containerEl, save);
    else if (engine === "anthropic") this.renderAnthropic(containerEl, save);
    else if (engine === "claude_cli") this.renderClaudeCli(containerEl, save);

    new Setting(containerEl).setName(t("sLogHeading")).setHeading();

    new Setting(containerEl)
      .setName(t("sLogDir"))
      .setDesc(t("sLogDirDesc"))
      .addText((text) =>
        text.setValue(s.logDir).onChange(async (v) => {
          s.logDir = v.trim().replace(/^\/+|\/+$/g, "") || DEFAULT_SETTINGS.logDir;
          await save();
        }),
      );

    new Setting(containerEl)
      .setName(t("sExcluded"))
      .setDesc(t("sExcludedDesc"))
      .addTextArea((ta) => {
        ta.inputEl.rows = 4;
        ta.inputEl.addClass("storycraft-settings-wide");
        ta.setPlaceholder("Private\nDrafts/secret").setValue(s.excludedFolders.join("\n")).onChange(async (v) => {
          s.excludedFolders = v
            .split("\n")
            .map((x) => x.trim().replace(/^\/+|\/+$/g, ""))
            .filter((x) => x.length > 0);
          await save();
        });
      });
  }

  private renderOllama(containerEl: HTMLElement, save: () => Promise<void>): void {
    const s = this.plugin.settings;
    new Setting(containerEl).setName("Ollama").setHeading();

    new Setting(containerEl)
      .setName(t("sOllamaUrl"))
      .setDesc(t("sOllamaUrlDesc"))
      .addText((text) =>
        text.setValue(s.ollamaUrl).onChange(async (v) => {
          s.ollamaUrl = v.trim() || DEFAULT_OLLAMA_CONFIG.baseUrl;
          await save();
        }),
      );

    const listId = "storycraft-ollama-models";
    const datalist = containerEl.createEl("datalist", { attr: { id: listId } });
    for (const m of OLLAMA_SUGGESTED_MODELS) datalist.createEl("option", { attr: { value: m } });

    new Setting(containerEl)
      .setName(t("sModel"))
      .setDesc(t("sOllamaModelDesc", { models: OLLAMA_SUGGESTED_MODELS.slice(0, 2).join(" / ") }))
      .addText((text) => {
        text.inputEl.setAttribute("list", listId);
        text.setValue(s.ollamaModel).onChange(async (v) => {
          s.ollamaModel = v.trim() || DEFAULT_OLLAMA_CONFIG.model;
          await save();
        });
      });

    new Setting(containerEl)
      .setName(t("sThink"))
      .setDesc(t("sThinkDesc"))
      .addToggle((tg) =>
        tg.setValue(s.ollamaThink).onChange(async (v) => {
          s.ollamaThink = v;
          await save();
        }),
      );

    new Setting(containerEl)
      .setName(t("sNumCtx"))
      .setDesc(t("sNumCtxDesc"))
      .addText((text) =>
        text.setValue(String(s.ollamaNumCtx)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && (n === 0 || n >= 8192)) {
            s.ollamaNumCtx = Math.floor(n);
            await save();
          }
        }),
      );

    new Setting(containerEl)
      .setName(t("sNumPredict"))
      .setDesc(t("sNumPredictDesc"))
      .addText((text) =>
        text.setValue(String(s.ollamaNumPredict)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 500) {
            s.ollamaNumPredict = Math.floor(n);
            await save();
          }
        }),
      );
  }

  private renderClaudeCli(containerEl: HTMLElement, save: () => Promise<void>): void {
    const s = this.plugin.settings;
    new Setting(containerEl).setName("Claude Code").setHeading();

    new Setting(containerEl)
      .setName(t("sClaudeBin"))
      .setDesc(t("sClaudeBinDesc"))
      .addText((text) =>
        text
          .setPlaceholder(DEFAULT_CLAUDE_CLI_CONFIG.bin)
          .setValue(s.claudeBin)
          .onChange(async (v) => {
            s.claudeBin = v.trim() || DEFAULT_CLAUDE_CLI_CONFIG.bin;
            await save();
          }),
      );

    new Setting(containerEl)
      .setName(t("sModel"))
      .setDesc(t("sClaudeModelDesc"))
      .addDropdown((d) => {
        for (const m of CLAUDE_CLI_MODELS) d.addOption(m.id, m.label);
        d.setValue(s.claudeModel).onChange(async (v) => {
          s.claudeModel = v;
          await save();
        });
      });
  }

  private renderAnthropic(containerEl: HTMLElement, save: () => Promise<void>): void {
    const s = this.plugin.settings;
    new Setting(containerEl).setName("Anthropic").setHeading();

    new Setting(containerEl)
      .setName(t("sApiKey"))
      .setDesc(t("sApiKeyDesc", { configDir: this.app.vault.configDir }))
      .addText((text) => {
        text.inputEl.type = "password";
        text.inputEl.addClass("storycraft-settings-wide");
        text
          .setPlaceholder("sk-ant-…")
          .setValue(s.apiKey)
          .onChange(async (v) => {
            s.apiKey = v.trim();
            await save();
          });
      });

    new Setting(containerEl)
      .setName(t("sModel"))
      .setDesc(t("sAnthropicModelDesc"))
      .addDropdown((d) => {
        for (const m of MODELS) d.addOption(m.id, `${m.label}  ≈ $${m.input} / $${m.output} per M tokens`);
        d.setValue(s.model).onChange(async (v) => {
          s.model = v;
          await save();
        });
      });

    new Setting(containerEl)
      .setName(t("sEffort"))
      .setDesc(t("sEffortDesc"))
      .addDropdown((d) => {
        for (const e of EFFORTS) d.addOption(e, e);
        d.setValue(s.effort).onChange(async (v) => {
          s.effort = v as Effort;
          await save();
        });
      });

    new Setting(containerEl)
      .setName(t("sMaxTokens"))
      .setDesc(t("sMaxTokensDesc"))
      .addText((text) =>
        text.setValue(String(s.maxTokens)).onChange(async (v) => {
          const n = Number(v);
          if (Number.isFinite(n) && n >= 500) {
            s.maxTokens = Math.floor(n);
            await save();
          }
        }),
      );

    new Setting(containerEl)
      .setName(t("sFallback"))
      .setDesc(t("sFallbackDesc"))
      .addToggle((tg) =>
        tg.setValue(s.serverSideFallback).onChange(async (v) => {
          s.serverSideFallback = v;
          await save();
        }),
      );
  }
}
