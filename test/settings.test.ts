import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { App } from "obsidian";
import { t } from "../src/i18n";
import { StorycraftSettingTab } from "../src/settings";
import { makePlugin } from "./helpers/app";
import { Notice } from "./stubs/obsidian";

const MISSING = "/nonexistent/storycraft-test/claude";

beforeEach(() => Notice.reset());

async function tabFor(data: unknown) {
  const made = makePlugin(data);
  await made.plugin.onload();
  const tab = new StorycraftSettingTab(made.app as unknown as App, made.plugin);
  tab.display();
  return { ...made, tab };
}

function names(tab: StorycraftSettingTab): string[] {
  return Array.from(tab.containerEl.querySelectorAll(".setting-item-name")).map((e) => e.textContent ?? "");
}
function headings(tab: StorycraftSettingTab): string[] {
  return Array.from(tab.containerEl.querySelectorAll(".setting-item-heading .setting-item-name")).map((e) => e.textContent ?? "");
}
function engineSelect(tab: StorycraftSettingTab): HTMLSelectElement {
  return tab.containerEl.querySelector(".setting-item select") as HTMLSelectElement;
}

test("display: renders the engine menu, the engine's section and the records section", async () => {
  const { tab } = await tabFor({ provider: "claude_cli", claudeBin: process.execPath });
  assert.equal(names(tab)[0], t("sEngine"));
  const select = engineSelect(tab);
  assert.deepEqual(
    Array.from(select.options).map((o) => o.value),
    ["claude_cli", "ollama", "anthropic", "instant"],
  );
  assert.equal(select.value, "claude_cli");
  assert.deepEqual(headings(tab), ["Claude Code", t("sLogHeading")]);
  assert.ok(names(tab).includes(t("sLogDir")));
  assert.ok(names(tab).includes(t("sExcluded")));
});

test("display: a fresh install shows Instant with no engine section", async () => {
  const { tab } = await tabFor({});
  assert.equal(engineSelect(tab).value, "instant");
  assert.deepEqual(headings(tab), [t("sLogHeading")]);
});

test("display: each engine shows its own section", async () => {
  assert.deepEqual(headings((await tabFor({ provider: "ollama" })).tab), ["Ollama", t("sLogHeading")]);
  assert.deepEqual(headings((await tabFor({ provider: "anthropic" })).tab), ["Anthropic", t("sLogHeading")]);
  assert.deepEqual(headings((await tabFor({ provider: "instant" })).tab), [t("sLogHeading")]);
});

test("changing the engine calls setProvider, saves it and re-renders", async () => {
  const { tab, plugin, stub } = await tabFor({ claudeBin: MISSING });
  const calls: string[] = [];
  const real = plugin.setProvider.bind(plugin);
  plugin.setProvider = async (kind) => {
    calls.push(kind);
    await real(kind);
  };
  const select = engineSelect(tab);
  select.value = "ollama";
  select.dispatchEvent(new window.Event("change"));
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(calls, ["ollama"]);
  assert.equal((stub.saved.at(-1) as Record<string, unknown>).provider, "ollama");
  assert.equal(engineSelect(tab).value, "ollama");
  assert.deepEqual(headings(tab), ["Ollama", t("sLogHeading")]);
});

test("the log folder field trims slashes and saves", async () => {
  const { tab, plugin, stub } = await tabFor({ provider: "instant" });
  const input = Array.from(tab.containerEl.querySelectorAll(".setting-item")).find((el) => el.querySelector(".setting-item-name")?.textContent === t("sLogDir"))!.querySelector("input") as HTMLInputElement;
  assert.equal(input.value, ".storycraft");
  input.value = "/Logs/Lens/";
  input.dispatchEvent(new window.Event("input"));
  await new Promise((r) => setImmediate(r));
  assert.equal(plugin.settings.logDir, "Logs/Lens");
  assert.equal((stub.saved.at(-1) as Record<string, unknown>).logDir, "Logs/Lens");
  assert.equal((stub.saved.at(-1) as Record<string, unknown>).provider, "instant");
});

test("saving another setting before an engine is chosen does not write the default engine", async () => {
  const { tab, stub } = await tabFor(null);
  const textarea = tab.containerEl.querySelector("textarea") as HTMLTextAreaElement;
  textarea.value = "Private\n/Drafts/secret/\n";
  textarea.dispatchEvent(new window.Event("input"));
  await new Promise((r) => setImmediate(r));
  const saved = stub.saved.at(-1) as Record<string, unknown>;
  assert.deepEqual(saved.excludedFolders, ["Private", "Drafts/secret"]);
  assert.ok(!("provider" in saved));
});

test("number controls: validate() rejects out-of-range values and setControlValue stores integers", async () => {
  const { tab, plugin } = await tabFor({ provider: "ollama" });
  const numCtx = tab
    .getSettingDefinitions()
    .flatMap((i) => ("items" in i ? (i.items ?? []) : [i]))
    .find((d) => "control" in d && d.control?.key === "ollamaNumCtx");
  assert.ok(numCtx && "control" in numCtx && numCtx.control?.type === "number");
  const validate = numCtx.control.validate!;
  assert.equal(validate(0), undefined);
  assert.equal(validate(16384), undefined);
  assert.equal(typeof validate(100), "string");
  await tab.setControlValue("ollamaNumCtx", 16384.7);
  assert.equal(plugin.settings.ollamaNumCtx, 16384);
  await tab.setControlValue("maxTokens", Number.NaN);
  assert.equal(plugin.settings.maxTokens, 4000);
});

test("every control key is a settings property, and the engine sections hide for other engines", async () => {
  const { tab, plugin } = await tabFor({ provider: "anthropic" });
  const keys = new Set(Object.keys(plugin.settings));
  for (const item of tab.getSettingDefinitions()) {
    for (const d of "items" in item ? (item.items ?? []) : [item]) {
      if ("control" in d && d.control) assert.ok(keys.has(d.control.key), `unknown key ${d.control.key}`);
    }
  }
  assert.deepEqual(headings(tab), ["Anthropic", t("sLogHeading")]);
  assert.ok(tab.containerEl.querySelector("input.setting-secret-name"), "the API key is a keychain secret control");
});

function controlOf(tab: StorycraftSettingTab, key: string) {
  for (const item of tab.getSettingDefinitions()) {
    for (const d of "items" in item ? (item.items ?? []) : [item]) {
      if ("control" in d && d.control?.key === key) return d.control;
    }
  }
  return undefined;
}

test("Anthropic section: the key is a keychain secret control, and runs is a 1 / 3 / 5 menu", async () => {
  const { tab, plugin, stub } = await tabFor({ provider: "anthropic", dataVersion: 2 });
  assert.equal(controlOf(tab, "apiKeySecret")?.type, "secret");
  assert.equal(controlOf(tab, "apiKey"), undefined, "no control stores the key itself");
  const runs = controlOf(tab, "runs");
  assert.ok(runs && runs.type === "dropdown");
  assert.deepEqual(Object.keys(runs.options), ["1", "3", "5"]);
  assert.equal(tab.getControlValue("runs"), "1");

  await tab.setControlValue("runs", "3");
  assert.equal(plugin.settings.runs, 3);
  await tab.setControlValue("runs", "99");
  assert.equal(plugin.settings.runs, 5, "clamped");
  await tab.setControlValue("apiKeySecret", " anthropic-key ");
  assert.equal(plugin.settings.apiKeySecret, "anthropic-key");
  const saved = stub.saved.at(-1) as Record<string, unknown>;
  assert.equal(saved.apiKeySecret, "anthropic-key");
  assert.ok(!("apiKey" in saved));
});

test("the fallback setting starts off and says the note stays with Anthropic", async () => {
  const { tab, plugin } = await tabFor({ provider: "anthropic" });
  assert.equal(plugin.settings.serverSideFallback, false);
  assert.match(t("sFallbackDesc"), /Anthropic API only/);
  assert.match(t("sFallbackDesc"), /Ollama and Instant never send anything to Anthropic/);
  assert.equal(controlOf(tab, "serverSideFallback")?.type, "toggle");
});

test("scoring: shown for the API and Claude Code, not for Ollama or Instant; unknown values are absolute", async () => {
  const shown = (tab: StorycraftSettingTab): boolean => names(tab).includes(t("sScoring"));
  assert.ok(shown((await tabFor({ provider: "anthropic" })).tab));
  assert.ok(shown((await tabFor({ provider: "claude_cli", claudeBin: process.execPath })).tab));
  assert.ok(!shown((await tabFor({ provider: "ollama" })).tab));
  assert.ok(!shown((await tabFor({})).tab));

  const { tab, plugin, stub } = await tabFor({ provider: "anthropic", dataVersion: 2 });
  assert.equal(plugin.settings.scoring, "absolute", "each paragraph on its own by default");
  const control = controlOf(tab, "scoring");
  assert.ok(control && control.type === "dropdown");
  assert.deepEqual(Object.keys(control.options), ["absolute", "relative"]);
  await tab.setControlValue("scoring", "relative");
  assert.equal(plugin.settings.scoring, "relative");
  assert.equal((stub.saved.at(-1) as Record<string, unknown>).scoring, "relative");
  await tab.setControlValue("scoring", "loud");
  assert.equal(plugin.settings.scoring, "absolute");
  assert.equal((await tabFor({ scoring: 7 })).plugin.settings.scoring, "absolute");
});
