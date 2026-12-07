import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { t } from "../src/i18n";
import { DEFAULT_INSTANT_CONFIG, describeProvider } from "../src/provider";
import { type ReviewSnapshot, runReview } from "../src/review";
import { StorycraftView } from "../src/view";
import { makePlugin } from "./helpers/app";
import { Notice, WorkspaceLeaf } from "./stubs/obsidian";

const here = dirname(fileURLToPath(import.meta.url));
const khivaEn = readFileSync(join(here, "fixtures", "khiva-en.md"), "utf8");
const JAPANESE = "朝、駅の前で彼女を待っていた。電車はなかなか来なかった。\n\n昼になっても、彼女は来なかった。私はベンチに座って空を見ていた。\n\n夕方、ようやく電話が鳴った。彼女の声は震えていた。";
const MISSING = "/nonexistent/storycraft-test/claude";

beforeEach(() => Notice.reset());

async function viewFor(data: unknown): Promise<{ view: StorycraftView; plugin: Awaited<ReturnType<typeof makePlugin>>["plugin"] }> {
  const { plugin } = makePlugin(data);
  await plugin.onload();
  const view = new StorycraftView(new WorkspaceLeaf() as never, plugin);
  return { view, plugin };
}

function instantSnapshot(note: string, markdown: string): Promise<ReviewSnapshot> {
  return runReview({ note, markdown, scope: "note", cfg: DEFAULT_INSTANT_CONFIG, http: () => Promise.reject(new Error("no network")) });
}

const q = (view: StorycraftView, sel: string): Element | null => view.contentEl.querySelector(sel);
const qa = (view: StorycraftView, sel: string): Element[] => Array.from(view.contentEl.querySelectorAll(sel));

test("empty state: a fresh install shows Instant and the line pointing to the other engines", async () => {
  const { view, plugin } = await viewFor({});
  view.setEmpty("story.md");
  assert.equal(q(view, ".sc-status")?.textContent, t("empty"));
  const hints = qa(view, ".sc-hint").map((e) => e.textContent);
  assert.deepEqual(hints, [t("engineHintCli", { engine: describeProvider(plugin.providerConfig()) })]);
  assert.match(hints[0]!, /Claude Code/);
  assert.equal((q(view, "select.sc-engine") as HTMLSelectElement).value, "instant");
  assert.equal(view.shownNote(), "story.md");
});

test("empty state: a model engine gets only its name, not the pointer to a model-read curve", async () => {
  for (const kind of ["ollama", "claude_cli", "anthropic"] as const) {
    const { view, plugin } = await viewFor({ provider: kind });
    view.setEmpty();
    const hints = qa(view, ".sc-hint").map((e) => e.textContent);
    assert.deepEqual(hints, [t("engineIs", { engine: describeProvider(plugin.providerConfig()) })], kind);
  }
});

test("engine <select> lists the four engines and reflects activeProvider()", async () => {
  for (const kind of ["claude_cli", "ollama", "anthropic", "instant"] as const) {
    const { view, plugin } = await viewFor({ provider: kind, claudeBin: process.execPath });
    view.render();
    const select = q(view, "select.sc-engine") as HTMLSelectElement;
    assert.deepEqual(
      Array.from(select.options).map((o) => o.value),
      ["claude_cli", "ollama", "anthropic", "instant"],
    );
    assert.equal(select.value, plugin.activeProvider());
    assert.equal(select.value, kind);
  }
});

test("engine <select>: picking an engine calls setProvider and re-renders the empty state", async () => {
  const { view, plugin } = await viewFor({ claudeBin: MISSING });
  view.setEmpty();
  const select = q(view, "select.sc-engine") as HTMLSelectElement;
  select.value = "ollama";
  select.dispatchEvent(new window.Event("change"));
  await new Promise((r) => setImmediate(r));
  assert.equal(plugin.settings.provider, "ollama");
  // re-rendered with the Ollama engine line
  const hint = q(view, ".sc-hint")?.textContent ?? "";
  assert.equal(hint, t("engineIs", { engine: describeProvider(plugin.providerConfig()) }));
});

test("loading state disables the engine menu and the button", async () => {
  const { view } = await viewFor({ provider: "instant" });
  view.setLoading("Analyzing…", "story.md");
  assert.equal((q(view, "select.sc-engine") as HTMLSelectElement).disabled, true);
  assert.equal((q(view, ".sc-bar button") as HTMLButtonElement).disabled, true);
  assert.equal(q(view, ".sc-status-main")?.textContent, "Analyzing…");
  view.setStatus("retrying");
  assert.equal(q(view, ".sc-status-detail")?.textContent, "retrying");
  view.setEmpty(); // stops the elapsed-time interval
});

test("report: one curve point (and one click row) per paragraph of the snapshot", async () => {
  const { view } = await viewFor({ provider: "instant" });
  const snap = await instantSnapshot("khiva-en.md", khivaEn);
  assert.equal(snap.paragraphs.length, 34);
  view.setSnapshot(snap);
  assert.equal(qa(view, "circle.sc-dot").length, snap.paragraphs.length);
  assert.equal(qa(view, "rect.sc-hit").length, snap.paragraphs.length);
  assert.equal(q(view, ".sc-bar button")?.textContent, t("reanalyze"));
  assert.ok(q(view, ".sc-meta")?.textContent?.startsWith(t("metaParagraphs", { n: 34 })));
  assert.equal(qa(view, ".sc-hint").length, 0, "an English note gets no language line");
  assert.equal(view.currentSnapshot(), snap);
  assert.equal(view.shownNote(), "khiva-en.md");
});

test("report: a paragraph without a score leaves its row empty (no dot)", async () => {
  const { view } = await viewFor({ provider: "instant" });
  const snap = await instantSnapshot("khiva-en.md", khivaEn);
  const curve = snap.curve!;
  const gapped: ReviewSnapshot = { ...snap, curve: { ...curve, points: curve.points.filter((p) => p.p !== 5), missing: [5] } };
  view.setSnapshot(gapped);
  assert.equal(qa(view, "circle.sc-dot").length, 33);
  assert.ok(q(view, ".sc-meta")?.textContent?.includes("¶5"));
});

test("report: clicking a row jumps to that paragraph", async () => {
  const { view, plugin } = await viewFor({ provider: "instant" });
  const snap = await instantSnapshot("khiva-en.md", khivaEn);
  const jumps: number[] = [];
  plugin.jumpToParagraph = async (_s, p) => {
    jumps.push(p);
  };
  view.setSnapshot(snap);
  const rows = qa(view, "rect.sc-hit");
  rows[2]!.dispatchEvent(new window.Event("click"));
  assert.deepEqual(jumps, [3]);
});

test("report: the summary is shown, with the 'only Chinese and English' line for an unsupported note", async () => {
  const { view } = await viewFor({ provider: "instant" });
  const snap = await instantSnapshot("jp.md", JAPANESE);
  const withSummary: ReviewSnapshot = { ...snap, curve: { ...snap.curve!, summary: "A short summary." } };
  view.setSnapshot(withSummary);
  assert.equal(q(view, ".sc-summary")?.textContent, "A short summary.");
  assert.deepEqual(
    qa(view, ".sc-hint").map((e) => e.textContent),
    [t("unsupportedLang")],
  );
  assert.equal(qa(view, "circle.sc-dot").length, snap.paragraphs.length);
});

test("report without a curve: the format error and the raw reply", async () => {
  const { view } = await viewFor({ provider: "instant" });
  const snap = await instantSnapshot("khiva-en.md", khivaEn);
  view.setSnapshot({ ...snap, curve: null, attempts: 2, error: "bad json", response_text: "{oops" });
  assert.equal(q(view, ".sc-error")?.textContent, t("validationFailed", { n: 2, error: "bad json" }));
  assert.equal(q(view, "details pre")?.textContent, "{oops");
  assert.equal(qa(view, "circle.sc-dot").length, 0);
});

test("error state shows the message", async () => {
  const { view } = await viewFor({ provider: "instant" });
  view.setError("Something broke", "story.md");
  assert.equal(q(view, ".sc-error")?.textContent, "Something broke");
  assert.equal(view.shownNote(), "story.md");
});

test("onOpen renders and onClose empties the panel", async () => {
  const { view } = await viewFor({ provider: "instant" });
  await view.onOpen();
  assert.ok(q(view, "select.sc-engine"));
  assert.equal(q(view, ".sc-status")?.textContent, t("empty"));
  await view.onClose();
  assert.equal(view.contentEl.childNodes.length, 0);
});
