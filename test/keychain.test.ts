/**
 * The Anthropic key lives in Obsidian's keychain (app.secretStorage); data.json holds only the
 * secret's name. Older data is migrated on load: 0.2.x stored the key itself, 0.3.0 a secret's
 * name, and up to 0.3.0 the server-side fallback was on by default. Also: the panel shows itself
 * once on a new install.
 */
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { t } from "../src/i18n";
import { isSecretName, LEGACY_SECRET_ID } from "../src/main";
import { DATA_VERSION } from "../src/settings";
import { makePlugin, markdownLeaf, notices } from "./helpers/app";
import { Notice, setRequestUrl, WorkspaceLeaf } from "./stubs/obsidian";
import { VIEW_TYPE } from "../src/view";

const RAW = "sk-ant-api03-AbCdEf_123-xyz";

beforeEach(() => {
  Notice.reset();
  setRequestUrl(() => Promise.reject(new Error("unexpected network call")));
});

test("isSecretName: Obsidian's secret names yes, an Anthropic key no", () => {
  assert.equal(isSecretName("anthropic"), true);
  assert.equal(isSecretName("my-anthropic-key-2"), true);
  assert.equal(isSecretName(RAW), false);
  assert.equal(isSecretName("sk-ant-lowercase-only"), false);
  assert.equal(isSecretName("Has Space"), false);
});

test("0.2.x data: a plain-text key moves into the keychain and leaves data.json at once", async () => {
  const { plugin, app, stub } = makePlugin({ provider: "anthropic", apiKey: RAW });
  await plugin.loadSettings();
  assert.equal(app.secretStorage.getSecret(LEGACY_SECRET_ID), RAW);
  assert.equal(plugin.settings.apiKeySecret, LEGACY_SECRET_ID);
  assert.equal(plugin.anthropicKey(), RAW);
  assert.equal(stub.saved.length, 1, "rewritten on load");
  const saved = stub.saved[0] as Record<string, unknown>;
  assert.ok(!("apiKey" in saved), "the key is gone from data.json");
  assert.ok(!JSON.stringify(saved).includes(RAW));
  assert.equal(saved.apiKeySecret, LEGACY_SECRET_ID);
  assert.equal(saved.dataVersion, DATA_VERSION);
  const cfg = plugin.providerConfig();
  assert.ok(cfg.kind === "anthropic" && cfg.apiKey === RAW, "the request still gets the key");
});

test("0.2.x data: an existing keychain entry with another value is not overwritten", async () => {
  const { plugin, app } = makePlugin({ apiKey: RAW });
  app.secretStorage.secrets.set(LEGACY_SECRET_ID, "someone-elses-value");
  await plugin.loadSettings();
  assert.equal(app.secretStorage.getSecret(LEGACY_SECRET_ID), "someone-elses-value");
  assert.equal(plugin.settings.apiKeySecret, `${LEGACY_SECRET_ID}-2`);
  assert.equal(app.secretStorage.getSecret(`${LEGACY_SECRET_ID}-2`), RAW);
});

test("0.2.x data: when the keychain refuses, the key keeps working and stays in data.json", async () => {
  const { plugin, app, stub } = makePlugin({ provider: "anthropic", apiKey: RAW, serverSideFallback: true });
  app.secretStorage.failSet = true;
  await plugin.loadSettings();
  assert.equal(plugin.settings.apiKeySecret, "");
  assert.equal(plugin.anthropicKey(), RAW);
  assert.equal((stub.saved.at(-1) as Record<string, unknown>).apiKey, RAW, "not lost");
  // once the user picks a secret, the plain-text copy is dropped
  app.secretStorage.failSet = false;
  app.secretStorage.setSecret("anthropic", "sk-ant-new");
  plugin.settings.apiKeySecret = "anthropic";
  await plugin.saveSettings();
  assert.ok(!("apiKey" in (stub.saved.at(-1) as object)));
  assert.equal(plugin.anthropicKey(), "sk-ant-new");
});

test("0.3.0 data: `apiKey` held a secret's name; it becomes apiKeySecret and the key comes from the keychain", async () => {
  const { plugin, app, stub } = makePlugin({ provider: "anthropic", apiKey: "anthropic" });
  app.secretStorage.secrets.set("anthropic", RAW);
  await plugin.loadSettings();
  assert.equal(plugin.settings.apiKeySecret, "anthropic");
  assert.equal(plugin.anthropicKey(), RAW);
  assert.equal(app.secretStorage.secrets.size, 1, "nothing new written to the keychain");
  assert.ok(!("apiKey" in (stub.saved[0] as object)));
});

test("old data: the server-side fallback starts from the new default (off); newer data keeps the choice", async () => {
  const old = makePlugin({ provider: "anthropic", serverSideFallback: true });
  await old.plugin.loadSettings();
  assert.equal(old.plugin.settings.serverSideFallback, false);
  assert.equal((old.stub.saved[0] as Record<string, unknown>).serverSideFallback, false);

  const chosen = makePlugin({ provider: "anthropic", serverSideFallback: true, dataVersion: DATA_VERSION });
  await chosen.plugin.loadSettings();
  assert.equal(chosen.plugin.settings.serverSideFallback, true);
  assert.equal(chosen.stub.saved.length, 0, "current data is not rewritten");
});

test("review: a secret name with no secret on this computer says so, and sends nothing", async () => {
  const { plugin } = makePlugin({ provider: "anthropic", apiKeySecret: "anthropic", dataVersion: DATA_VERSION });
  await plugin.onload();
  const { view, file } = markdownLeaf("story.md", "One paragraph of text here.");
  await plugin.review("note", view.editor as never, { file } as never);
  assert.deepEqual(notices(), [t("secretMissing", { id: "anthropic" })]);
});

// ------------------------------------------------------------------ the panel on first load

test("first load: the panel is added to the right sidebar and shown, without focus, once", async () => {
  const { plugin, app, stub } = makePlugin(null);
  await plugin.onload();
  const right = new WorkspaceLeaf();
  app.workspace.rightLeaf = right;
  app.workspace.runLayoutReady();
  await new Promise((r) => setImmediate(r));
  assert.equal(right.viewState.type, VIEW_TYPE);
  assert.equal(right.viewState.active, false, "the editor keeps focus");
  assert.deepEqual(app.workspace.revealed, [right]);
  assert.equal(plugin.settings.panelAdded, true);
  const saved = stub.saved.at(-1) as Record<string, unknown>;
  assert.equal(saved.panelAdded, true);
  assert.ok(!("provider" in saved), "the default engine is still not written");

  // the next start: Obsidian's layout decides; a closed panel is not reopened
  const again = makePlugin(saved);
  await again.plugin.onload();
  const other = new WorkspaceLeaf();
  again.app.workspace.rightLeaf = other;
  again.app.workspace.runLayoutReady();
  await new Promise((r) => setImmediate(r));
  assert.equal(other.viewState.type, "empty");
  assert.deepEqual(again.app.workspace.revealed, []);
});

test("first load: a panel the layout already has is not added twice", async () => {
  const { plugin, app } = makePlugin({ provider: "instant" });
  await plugin.onload();
  const existing = new WorkspaceLeaf();
  existing.viewState = { type: VIEW_TYPE };
  app.workspace.leaves.push(existing);
  const right = new WorkspaceLeaf();
  app.workspace.rightLeaf = right;
  app.workspace.runLayoutReady();
  await new Promise((r) => setImmediate(r));
  assert.equal(right.viewState.type, "empty");
  assert.equal(app.workspace.getLeavesOfType(VIEW_TYPE).length, 1);
  assert.equal(plugin.settings.panelAdded, true);
});
