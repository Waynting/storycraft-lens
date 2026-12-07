/**
 * Usage log: one JSON snapshot per analysis plus an append-only log.jsonl.
 * Storage is behind LogSink so Node (fs) and Obsidian (vault adapter) share the event logic.
 * The jump event is the one that matters for the product question: does anyone come back and use the curve?
 */
import { fnv1a64 } from "./hash";
import type { ReviewSnapshot } from "./review";

interface BaseEvent {
  ts: string;
  note: string;
  review: string;
}

export type LogEvent =
  | (BaseEvent & {
      type: "review";
      scope: "note" | "section";
      provider: string;
      model: string;
      effort: string;
      lang: string;
      words: number;
      paragraphs: number;
      tokens_in: number;
      tokens_out: number;
      /** input tokens written to / read from the prompt cache; tokens_in is only the uncached rest (the Claude Code path reports almost everything here) */
      tokens_cache_write: number;
      tokens_cache_read: number;
      cost_usd: number;
      duration_ms: number;
      attempts: number;
      valid: boolean;
      missing: number;
      /** runs averaged into the curve (1 for a single request) */
      runs: number;
      /** mean over paragraphs of (highest − lowest score) across the runs; 0 for one run */
      run_spread: number;
      /** "absolute" or "relative" (pairs compared, relative.ts) */
      scoring: string;
    })
  | (BaseEvent & { type: "review_failed"; scope: "note" | "section"; provider: string; model: string; error: string; duration_ms: number; raw_path: string | null })
  /** a click on the curve in the side panel */
  | (BaseEvent & { type: "jump"; p: number });

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** A log event without the envelope (ts / note / review), which the plugin fills in. */
export type LogEventBody = DistributiveOmit<LogEvent, "ts" | "note" | "review">;

export interface LogSink {
  appendEvent(event: LogEvent): Promise<void>;
  /** returns the path the snapshot was written to */
  writeSnapshot(snapshot: ReviewSnapshot): Promise<string>;
  /** the newest saved snapshot whose `note` is exactly this path, upgraded to the current shape; null when there is none */
  readLatestSnapshot(note: string): Promise<ReviewSnapshot | null>;
  /** keeps the raw provider response of a failed review (truncated / looping local-model output); returns the path */
  writeErrorBody(note: string, ts: string, body: string): Promise<string>;
}

/**
 * Readable, filesystem-safe name from a note's basename. CJK is kept; path separators and punctuation go.
 * Before v0.2.1 this alone was the snapshot folder, so two notes with the same name shared one;
 * it is still used to find those older snapshots. New folders use noteDir().
 */
export function noteSlug(notePath: string): string {
  const base = notePath.replace(/\\/g, "/").split("/").pop() ?? notePath;
  const noExt = base.replace(/\.md$/i, "");
  return (
    noExt
      .normalize("NFKC")
      .replace(/[\\/:*?"<>|#^[\]]+/g, "-")
      .replace(/\s+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "")
      .toLowerCase() || "note"
  );
}

/**
 * Folder name for a note's snapshots: the readable basename slug plus a short hash of the full
 * vault path, so "A/Draft.md" and "B/Draft.md" no longer share a folder.
 */
export function noteDir(notePath: string): string {
  const path = notePath.replace(/\\/g, "/");
  const readable = Array.from(noteSlug(path)).slice(0, 48).join("").replace(/-$/, "") || "note";
  return `${readable}-${fnv1a64(path).slice(0, 8)}`;
}

export function tsForFilename(iso: string): string {
  return iso.replace(/[:.]/g, "-");
}

export function snapshotRelPath(snapshot: ReviewSnapshot): string {
  return `reviews/${noteDir(snapshot.note)}/${tsForFilename(snapshot.ts)}.json`;
}

export function errorRelPath(note: string, ts: string): string {
  return `errors/${noteDir(note)}/${tsForFilename(ts)}.txt`;
}

/** snapshots kept per note; older ones are deleted after each successful write */
export const SNAPSHOTS_PER_NOTE = 10;

/** The snapshot files to delete so that only the newest `keep` remain (names sort by time). */
export function snapshotsToPrune(files: string[], keep = SNAPSHOTS_PER_NOTE): string[] {
  const json = files.filter((f) => f.endsWith(".json")).sort();
  return json.slice(0, Math.max(0, json.length - keep));
}

/** Minimal read access to the log folder; paths are relative to the log root. */
export interface SnapshotStore {
  /** the .json files (any path form `read` accepts) in a folder; [] when it does not exist */
  list(dir: string): Promise<string[]>;
  read(file: string): Promise<string>;
}

/** how many files of an old shared (basename-only) folder are opened looking for this note */
const LEGACY_SCAN = 50;

/**
 * The newest snapshot whose `note` is exactly `note`. Looks in the per-path folder first, then in
 * the old basename-only folder, where snapshots of other same-named notes may sit and are skipped.
 * Unreadable files are skipped too.
 */
export async function readLatestSnapshotFrom(
  note: string,
  store: SnapshotStore,
  upgrade: (raw: unknown) => ReviewSnapshot | null,
): Promise<ReviewSnapshot | null> {
  const dirs = [`reviews/${noteDir(note)}`, `reviews/${noteSlug(note)}`];
  for (const [i, dir] of dirs.entries()) {
    let files: string[];
    try {
      files = (await store.list(dir)).filter((f) => f.endsWith(".json")).sort().reverse();
    } catch {
      continue;
    }
    for (const file of i === 0 ? files : files.slice(0, LEGACY_SCAN)) {
      try {
        const snap = upgrade(JSON.parse(await store.read(file)));
        if (snap && snap.note === note) return snap;
      } catch {
        // a half-written or hand-edited file: try the next one
      }
    }
  }
  return null;
}

export function reviewEvent(snapshot: ReviewSnapshot): LogEvent {
  return {
    ts: snapshot.ts,
    note: snapshot.note,
    review: snapshot.ts,
    type: "review",
    scope: snapshot.scope.kind,
    provider: snapshot.provider,
    model: snapshot.model,
    effort: snapshot.effort ?? "",
    lang: snapshot.lang,
    words: snapshot.words,
    paragraphs: snapshot.paragraphs.length,
    tokens_in: snapshot.usage.input_tokens,
    tokens_out: snapshot.usage.output_tokens,
    tokens_cache_write: snapshot.usage.cache_creation_input_tokens ?? 0,
    tokens_cache_read: snapshot.usage.cache_read_input_tokens ?? 0,
    cost_usd: snapshot.cost_usd,
    duration_ms: snapshot.duration_ms,
    attempts: snapshot.attempts,
    valid: snapshot.curve !== null,
    missing: snapshot.curve?.missing.length ?? 0,
    runs: snapshot.curve?.runs ?? 1,
    run_spread: runSpread(snapshot),
    scoring: snapshot.scoring ?? "absolute",
  };
}

/** Mean over the scored paragraphs of (highest − lowest score) across the averaged runs, rounded to 0.01. */
export function runSpread(snapshot: ReviewSnapshot): number {
  const pts = snapshot.curve?.points ?? [];
  if (pts.length === 0) return 0;
  const sum = pts.reduce((n, pt) => n + ((pt.hi ?? pt.tension) - (pt.lo ?? pt.tension)), 0);
  return Math.round((sum / pts.length) * 100) / 100;
}
