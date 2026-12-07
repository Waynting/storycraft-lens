import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { t } from "../src/i18n";
import type { ReviewSnapshot } from "../src/review";
import { segment } from "../src/segment";
import { flush, makePlugin, markdownLeaf, notices } from "./helpers/app";
import { mockCurve } from "./fixtures/mock-curve";
import { Notice, type RequestUrlParam, setRequestUrl } from "./stubs/obsidian";

const here = dirname(fileURLToPath(import.meta.url));
const khivaEn = readFileSync(join(here, "fixtures", "khiva-en.md"), "utf8");
const JAPANESE = "朝、駅の前で彼女を待っていた。電車はなかなか来なかった。\n\n昼になっても、彼女は来なかった。私はベンチに座って空を見ていた。\n\n夕方、ようやく電話が鳴った。彼女の声は震えていた。";
/** an absolute path that exists, standing in for an installed claude */
const MISSING = "/nonexistent/storycraft-test/claude";

beforeEach(() => {
  Notice.reset();
  setRequestUrl(() => Promise.reject(new Error("unexpected network call")));
});

// ------------------------------------------------------------------ settings load / save

test("loadSettings: the engine counts as chosen only when the saved data has `provider`", async () => {
  const fresh = makePlugin(null);
  await fresh.plugin.loadSettings();
  await fresh.plugin.saveSettings();
  assert.equal(fresh.plugin.settings.provider, "instant", "the default engine is in memory");
  assert.ok(!("provider" in (fresh.stub.saved[0] as object)), "but not written back while unchosen");

  const noProvider = makePlugin({ logDir: "Logs" });
  await noProvider.plugin.loadSettings();
  await noProvider.plugin.saveSettings();
  const saved = noProvider.stub.saved[0] as Record<string, unknown>;
  assert.equal(saved.logDir, "Logs", "other settings are kept");
  assert.ok(!("provider" in saved));

  const chosen = makePlugin({ provider: "ollama" });
  await chosen.plugin.loadSettings();
  await chosen.plugin.saveSettings();
  assert.equal(chosen.plugin.settings.provider, "ollama");
  assert.equal((chosen.stub.saved[0] as Record<string, unknown>).provider, "ollama");
});

test("saveSettings: even an explicitly saved default engine stays saved", async () => {
  const { plugin, stub } = makePlugin({ provider: "claude_cli" });
  await plugin.loadSettings();
  await plugin.saveSettings();
  assert.equal((stub.saved[0] as Record<string, unknown>).provider, "claude_cli");
});

// ------------------------------------------------------------------ default engine

test("onload: a fresh install uses Instant (no Claude plan, no network), and nothing is written", async () => {
  const { plugin, stub } = makePlugin({});
  await plugin.onload();
  assert.equal(plugin.activeProvider(), "instant");
  assert.equal(plugin.providerConfig().kind, "instant");
  assert.equal(stub.saved.length, 0, "nothing written on load");
  assert.deepEqual(
    stub.commands.map((c) => c.id),
    ["review-note", "review-section", "open-view"],
  );
});

test("onload: a saved engine is kept, even when its command is missing", async () => {
  const { plugin } = makePlugin({ provider: "claude_cli", claudeBin: MISSING });
  await plugin.onload();
  assert.equal(plugin.activeProvider(), "claude_cli");
});

test("setProvider: persists the engine; a reload keeps it", async () => {
  const { plugin, stub } = makePlugin({});
  await plugin.onload();
  await plugin.setProvider("claude_cli");
  assert.equal(plugin.activeProvider(), "claude_cli");
  assert.equal((stub.saved.at(-1) as Record<string, unknown>).provider, "claude_cli");
  const reloaded = makePlugin(stub.saved.at(-1));
  await reloaded.plugin.onload();
  assert.equal(reloaded.plugin.activeProvider(), "claude_cli");
});

// ------------------------------------------------------------------ jumpToParagraph

function snapshotFor(note: string, texts: string[]): ReviewSnapshot {
  let line = 0;
  const paragraphs = texts.map((text, i) => {
    const p = { p: i + 1, text, line_start: line, line_end: line, section: null };
    line += 2;
    return p;
  });
  return {
    version: 2,
    ts: "2026-12-07T00:00:00.000Z",
    note,
    scope: { kind: "note", heading: null },
    provider: "instant",
    paragraphs,
    curve: { points: paragraphs.map((p) => ({ p: p.p, tension: 2 })), summary: "", missing: [] },
  } as unknown as ReviewSnapshot;
}

test("jumpToParagraph: the note's tab is found -> logs a jump and moves the cursor", async () => {
  const texts = ["First paragraph here.", "Second paragraph here.", "Third paragraph here."];
  const { plugin, app } = makePlugin({ provider: "instant" });
  await plugin.onload();
  const { leaf, view } = markdownLeaf("story.md", texts.join("\n\n"));
  app.workspace.leaves.push(leaf);

  await plugin.jumpToParagraph(snapshotFor("story.md", texts), 3);
  await flush();

  const jumps = app.vault.adapter.events().filter((e) => e.type === "jump");
  assert.equal(jumps.length, 1);
  assert.equal(jumps[0]!.p, 3);
  assert.equal(jumps[0]!.note, "story.md");
  assert.equal(view.editor.cursor.line, 4);
  assert.equal(view.editor.scrolledTo, 4);
  assert.equal(app.workspace.activeLeaf, leaf);
  assert.deepEqual(notices(), []);
});

test("jumpToParagraph: the note is gone -> 'Note not found', nothing logged", async () => {
  const { plugin, app } = makePlugin({ provider: "instant" });
  await plugin.onload();
  await plugin.jumpToParagraph(snapshotFor("deleted.md", ["Only paragraph."]), 1);
  await flush();
  assert.deepEqual(notices(), [t("noteNotFound")]);
  assert.equal(app.vault.adapter.events().length, 0);
});

test("jumpToParagraph: an unknown paragraph number does nothing", async () => {
  const { plugin, app } = makePlugin({ provider: "instant" });
  await plugin.onload();
  const { leaf } = markdownLeaf("story.md", "One.");
  app.workspace.leaves.push(leaf);
  await plugin.jumpToParagraph(snapshotFor("story.md", ["One."]), 9);
  await flush();
  assert.equal(app.vault.adapter.events().length, 0);
  assert.deepEqual(notices(), []);
});

// ------------------------------------------------------------------ review: notices

const realSetTimeout = window.setTimeout;
afterEach(() => {
  window.setTimeout = realSetTimeout;
});

/** make window.setTimeout (the request timeout in main.ts) fire at once */
function expireTimersImmediately(): void {
  window.setTimeout = ((fn: () => void) => {
    queueMicrotask(fn);
    return 0;
  }) as unknown as typeof window.setTimeout;
}

test("review: an Ollama timeout says Ollama may still be running the abandoned request", async () => {
  const { plugin, app } = makePlugin({ provider: "ollama" });
  await plugin.onload();
  const { view, file } = markdownLeaf("story.md", khivaEn);
  const requests: RequestUrlParam[] = [];
  setRequestUrl((req) => {
    requests.push(req);
    return new Promise(() => undefined); // never answers
  });
  expireTimersImmediately();

  await plugin.review("note", view.editor as never, { file } as never);

  assert.ok(requests.length >= 1, "a request was sent");
  const msgs = notices();
  assert.equal(msgs.length, 1, msgs.join(" | "));
  assert.ok(msgs[0]!.includes("Ollama"), msgs[0]);
  assert.ok(msgs[0]!.includes(t("timeoutOllama")), msgs[0]);
  assert.ok(msgs[0]!.startsWith(t("failed", { error: "" })), msgs[0]);
  const failed = app.vault.adapter.events().filter((e) => e.type === "review_failed");
  assert.equal(failed.length, 1);
  assert.equal(failed[0]!.provider, "ollama");
});

test("review: an Anthropic timeout has no Ollama hint", async () => {
  const { plugin } = makePlugin({ provider: "anthropic", apiKey: "sk-ant-test" });
  await plugin.onload();
  const { view, file } = markdownLeaf("story.md", khivaEn);
  setRequestUrl(() => new Promise(() => undefined));
  expireTimersImmediately();
  await plugin.review("note", view.editor as never, { file } as never);
  const msgs = notices();
  assert.equal(msgs.length, 1);
  assert.ok(msgs[0]!.includes("Anthropic API"), msgs[0]);
  assert.ok(!msgs[0]!.includes(t("timeoutOllama")), msgs[0]);
});

function anthropicReply(markdown: string): (req: RequestUrlParam) => Promise<{ status: number; text: string; headers: Record<string, string> }> {
  const text = JSON.stringify(mockCurve(segment(markdown)));
  return async () => ({
    status: 200,
    headers: {},
    text: JSON.stringify({ model: "claude-haiku-5-5", stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 1000, output_tokens: 200 } }),
  });
}

test("review: the completion notice shows the cost in US$ for the API engine", async () => {
  const { plugin, app } = makePlugin({ provider: "anthropic", apiKey: "sk-ant-test" });
  await plugin.onload();
  const { view, file } = markdownLeaf("story.md", khivaEn);
  setRequestUrl(anthropicReply(khivaEn));
  await plugin.review("note", view.editor as never, { file } as never);
  const msgs = notices();
  assert.equal(msgs.length, 1, msgs.join(" | "));
  assert.match(msgs[0]!, /US\$\d+\.\d{3}/);
  assert.ok(msgs[0]!.startsWith("Curve ready: 34 paragraphs"), msgs[0]);
  assert.ok(!msgs[0]!.includes(t("unsupportedLang")), "an English note is supported");
  // the snapshot and the review event were written
  assert.equal(app.vault.adapter.events().filter((e) => e.type === "review").length, 1);
  assert.ok([...app.vault.adapter.files.keys()].some((f) => f.endsWith(".json")));
});

test("review: a note in an unsupported language gets the 'only Chinese and English' line", async () => {
  const { plugin } = makePlugin({ provider: "anthropic", apiKey: "sk-ant-test" });
  await plugin.onload();
  const { view, file } = markdownLeaf("jp.md", JAPANESE);
  setRequestUrl(anthropicReply(JAPANESE));
  await plugin.review("note", view.editor as never, { file } as never);
  const msgs = notices();
  assert.equal(msgs.length, 1, msgs.join(" | "));
  assert.match(msgs[0]!, /US\$/);
  assert.ok(msgs[0]!.endsWith(`\n${t("unsupportedLang")}`), msgs[0]);
});

test("review: the Instant engine needs no network and shows its own cost line", async () => {
  const { plugin } = makePlugin({ provider: "instant" });
  await plugin.onload();
  const { view, file } = markdownLeaf("story.md", khivaEn);
  await plugin.review("note", view.editor as never, { file } as never);
  const msgs = notices();
  assert.equal(msgs.length, 1, msgs.join(" | "));
  assert.ok(msgs[0]!.includes(t("costInstant")), msgs[0]);
});

test("review: the API engine without a key stops before any request", async () => {
  const { plugin } = makePlugin({ provider: "anthropic", apiKey: "" });
  await plugin.onload();
  const { view, file } = markdownLeaf("story.md", khivaEn);
  await plugin.review("note", view.editor as never, { file } as never);
  assert.deepEqual(notices(), [t("needApiKey")]);
});

test("review: a note in an excluded folder is not sent", async () => {
  const { plugin } = makePlugin({ provider: "instant", excludedFolders: ["Private"] });
  await plugin.onload();
  const { view, file } = markdownLeaf("Private/diary.md", khivaEn);
  await plugin.review("note", view.editor as never, { file } as never);
  assert.deepEqual(notices(), [t("excluded")]);
});
