import { test } from "node:test";
import assert from "node:assert/strict";
import { type SnapshotStore, errorRelPath, noteDir, noteSlug, readLatestSnapshotFrom, reviewEvent, snapshotRelPath, snapshotsToPrune } from "../src/log";
import type { ReviewSnapshot } from "../src/review";

function snap(note: string, ts: string): ReviewSnapshot {
  return { version: 2, note, ts } as unknown as ReviewSnapshot;
}

/** in-memory log folder: path -> file content */
function memStore(files: Record<string, string>): SnapshotStore {
  return {
    list: async (dir) => Object.keys(files).filter((f) => f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes("/")),
    read: async (file) => {
      const c = files[file];
      if (c === undefined) throw new Error(`no ${file}`);
      return c;
    },
  };
}
const asIs = (raw: unknown): ReviewSnapshot | null => raw as ReviewSnapshot;

test("noteDir: same-named notes in different folders get different folders; the readable part stays", () => {
  const a = noteDir("A/Draft.md");
  const b = noteDir("B/Draft.md");
  assert.notEqual(a, b);
  assert.match(a, /^draft-[0-9a-f]{8}$/);
  assert.equal(noteDir("A/Draft.md"), a, "stable");
  assert.equal(noteDir("A\\Draft.md"), a, "backslashes count as separators");
  assert.match(noteDir("遊記/烏茲別克軼事之二：在希瓦遇到的小孩們.md"), /^烏茲別克軼事之二-在希瓦遇到的小孩們-[0-9a-f]{8}$/);
  assert.match(noteDir("???.md"), /^note-[0-9a-f]{8}$/);
});

test("snapshot and error paths use the per-path folder", () => {
  const s = snap("A/Draft.md", "2026-12-06T10:00:00.000Z");
  assert.equal(snapshotRelPath(s), `reviews/${noteDir("A/Draft.md")}/2026-12-06T10-00-00-000Z.json`);
  assert.equal(errorRelPath("A/Draft.md", s.ts), `errors/${noteDir("A/Draft.md")}/2026-12-06T10-00-00-000Z.txt`);
});

test("readLatestSnapshotFrom: never returns another note's snapshot", async () => {
  const a = "A/Draft.md";
  const b = "B/Draft.md";
  const files: Record<string, string> = {};
  for (const s of [snap(a, "2026-12-01T00:00:00.000Z"), snap(b, "2026-12-02T00:00:00.000Z")]) files[snapshotRelPath(s)] = JSON.stringify(s);
  const store = memStore(files);
  assert.equal((await readLatestSnapshotFrom(a, store, asIs))?.ts, "2026-12-01T00:00:00.000Z");
  assert.equal((await readLatestSnapshotFrom(b, store, asIs))?.ts, "2026-12-02T00:00:00.000Z");
  assert.equal(await readLatestSnapshotFrom("C/Draft.md", store, asIs), null);
});

test("readLatestSnapshotFrom: rejects a file in the note's folder whose `note` differs", async () => {
  const a = "A/Draft.md";
  const store = memStore({
    [`reviews/${noteDir(a)}/2026-12-01T00-00-00-000Z.json`]: JSON.stringify(snap(a, "old")),
    [`reviews/${noteDir(a)}/2026-12-02T00-00-00-000Z.json`]: JSON.stringify(snap("Other.md", "wrong")),
    [`reviews/${noteDir(a)}/2026-12-03T00-00-00-000Z.json`]: "{ half written",
  });
  assert.equal((await readLatestSnapshotFrom(a, store, asIs))?.ts, "old");
});

test("readLatestSnapshotFrom: old basename-only folders are still read when the note field matches", async () => {
  const a = "A/Draft.md";
  const b = "B/Draft.md";
  const legacy = `reviews/${noteSlug(a)}`;
  assert.equal(legacy, "reviews/draft");
  const store = memStore({
    [`${legacy}/2026-11-01T00-00-00-000Z.json`]: JSON.stringify(snap(a, "a-old")),
    [`${legacy}/2026-11-02T00-00-00-000Z.json`]: JSON.stringify(snap(b, "b-newer")),
  });
  assert.equal((await readLatestSnapshotFrom(a, store, asIs))?.ts, "a-old");
  assert.equal((await readLatestSnapshotFrom(b, store, asIs))?.ts, "b-newer");
  assert.equal(await readLatestSnapshotFrom("C/Draft.md", store, asIs), null);
});

test("readLatestSnapshotFrom: the per-path folder wins over the old folder", async () => {
  const a = "A/Draft.md";
  const s = snap(a, "2026-12-05T00:00:00.000Z");
  const store = memStore({
    [`reviews/draft/2026-11-01T00-00-00-000Z.json`]: JSON.stringify(snap(a, "legacy")),
    [snapshotRelPath(s)]: JSON.stringify(s),
  });
  assert.equal((await readLatestSnapshotFrom(a, store, asIs))?.ts, s.ts);
});

test("readLatestSnapshotFrom: a store that throws on list is treated as empty", async () => {
  const store: SnapshotStore = { list: async () => Promise.reject(new Error("io")), read: async () => "" };
  assert.equal(await readLatestSnapshotFrom("A.md", store, asIs), null);
});

test("snapshotsToPrune: keeps the newest 10 .json files, ignores other files", () => {
  const files = Array.from({ length: 13 }, (_, i) => `r/2026-12-${String(i + 1).padStart(2, "0")}T00-00-00-000Z.json`).reverse();
  files.push("r/notes.txt");
  const pruned = snapshotsToPrune(files);
  assert.deepEqual(pruned, ["r/2026-12-01T00-00-00-000Z.json", "r/2026-12-02T00-00-00-000Z.json", "r/2026-12-03T00-00-00-000Z.json"]);
  assert.deepEqual(snapshotsToPrune(files.slice(0, 5)), []);
  assert.deepEqual(snapshotsToPrune(["a.json", "b.json"], 1), ["a.json"]);
});

test("reviewEvent: logs cache writes and reads next to tokens_in (0 when the provider reports none)", () => {
  const base = {
    version: 2,
    note: "A/Draft.md",
    ts: "2026-12-07T12:42:11.000Z",
    scope: { kind: "note" },
    provider: "claude_cli",
    model: "haiku",
    lang: "en",
    words: 2500,
    paragraphs: [{ p: 1 }, { p: 2 }],
    cost_usd: 0.0165,
    duration_ms: 12000,
    attempts: 1,
    curve: { points: [], missing: [] },
  };
  const cli = reviewEvent({ ...base, usage: { input_tokens: 2, output_tokens: 2069, cache_creation_input_tokens: 77483, cache_read_input_tokens: 0 } } as unknown as ReviewSnapshot);
  assert.equal(cli.type, "review");
  if (cli.type !== "review") return;
  assert.equal(cli.tokens_in, 2);
  assert.equal(cli.tokens_out, 2069);
  assert.equal(cli.tokens_cache_write, 77483);
  assert.equal(cli.tokens_cache_read, 0);
  const ollama = reviewEvent({ ...base, provider: "ollama", usage: { input_tokens: 2893, output_tokens: 354 } } as unknown as ReviewSnapshot);
  if (ollama.type !== "review") return;
  assert.equal(ollama.tokens_cache_write, 0);
  assert.equal(ollama.tokens_cache_read, 0);
});
