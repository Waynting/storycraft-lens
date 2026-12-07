/**
 * A lite build (STORYCRAFT_CLAUDE_CLI=0) has no Claude Code engine: not in the menus, and a saved
 * choice of it falls back to Instant. The normal build (flag unset) has it; so does the rest of the suite.
 */
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import type { App } from "obsidian";
import { claudeCliEngine } from "../src/build-flags";
import { availableEngines } from "../src/provider";
import { StorycraftSettingTab } from "../src/settings";
import { StorycraftView } from "../src/view";
import { makePlugin } from "./helpers/app";
import { WorkspaceLeaf } from "./stubs/obsidian";

let saved: string | undefined;
beforeEach(() => {
  saved = process.env.STORYCRAFT_CLAUDE_CLI;
  process.env.STORYCRAFT_CLAUDE_CLI = "0";
});
afterEach(() => {
  if (saved === undefined) delete process.env.STORYCRAFT_CLAUDE_CLI;
  else process.env.STORYCRAFT_CLAUDE_CLI = saved;
});

test("lite build: the flag is off and the engine list has three engines", () => {
  assert.equal(claudeCliEngine(), false);
  assert.deepEqual(
    availableEngines().map((e) => e.kind),
    ["ollama", "anthropic", "instant"],
  );
});

test("lite build: a saved claude_cli choice loads as instant, and setProvider refuses it", async () => {
  const { plugin, stub } = makePlugin({ provider: "claude_cli" });
  await plugin.onload();
  assert.equal(plugin.activeProvider(), "instant");
  await plugin.setProvider("claude_cli");
  assert.equal(plugin.activeProvider(), "instant");
  assert.equal((stub.saved.at(-1) as Record<string, unknown>).provider, "instant");
});

test("lite build: the settings tab and the panel menu offer three engines", async () => {
  const { plugin, app } = makePlugin({ provider: "ollama" });
  await plugin.onload();
  const tab = new StorycraftSettingTab(app as unknown as App, plugin);
  tab.display();
  const select = tab.containerEl.querySelector(".setting-item select") as HTMLSelectElement;
  assert.deepEqual(
    Array.from(select.options).map((o) => o.value),
    ["ollama", "anthropic", "instant"],
  );
  const view = new StorycraftView(new WorkspaceLeaf() as never, plugin);
  view.render();
  const menu = view.contentEl.querySelector("select.sc-engine") as HTMLSelectElement;
  assert.deepEqual(
    Array.from(menu.options).map((o) => o.value),
    ["ollama", "anthropic", "instant"],
  );
});

test("the normal build (flag unset) lists the Claude Code engine first", () => {
  delete process.env.STORYCRAFT_CLAUDE_CLI;
  assert.equal(claudeCliEngine(), true);
  assert.deepEqual(
    availableEngines().map((e) => e.kind),
    ["claude_cli", "ollama", "anthropic", "instant"],
  );
});
