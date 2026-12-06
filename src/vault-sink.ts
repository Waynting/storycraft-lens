/** Obsidian implementation of LogSink using the vault adapter (works for dot-folders). */
import { type App, normalizePath } from "obsidian";
import type { LogEvent, LogSink, SnapshotStore } from "./log";
import { errorRelPath, readLatestSnapshotFrom, snapshotRelPath, snapshotsToPrune } from "./log";
import { type ReviewSnapshot, upgradeSnapshot } from "./review";

export class VaultLogSink implements LogSink {
  constructor(
    private readonly app: App,
    private readonly rootProvider: () => string,
  ) {}

  private root(): string {
    return normalizePath(this.rootProvider());
  }

  private async ensureDir(path: string): Promise<void> {
    const parts = normalizePath(path).split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
      cur = cur ? `${cur}/${part}` : part;
      if (!(await this.app.vault.adapter.exists(cur))) await this.app.vault.adapter.mkdir(cur);
    }
  }

  async appendEvent(event: LogEvent): Promise<void> {
    await this.ensureDir(this.root());
    const path = normalizePath(`${this.root()}/log.jsonl`);
    const line = `${JSON.stringify(event)}\n`;
    if (await this.app.vault.adapter.exists(path)) await this.app.vault.adapter.append(path, line);
    else await this.app.vault.adapter.write(path, line);
  }

  async writeSnapshot(snapshot: ReviewSnapshot): Promise<string> {
    const rel = snapshotRelPath(snapshot);
    const path = normalizePath(`${this.root()}/${rel}`);
    const dir = path.split("/").slice(0, -1).join("/");
    await this.ensureDir(dir);
    await this.app.vault.adapter.write(path, JSON.stringify(snapshot, null, 2));
    await this.prune(dir);
    return path;
  }

  /** keep only the newest snapshots of this note; a failure here never fails the write */
  private async prune(dir: string): Promise<void> {
    try {
      const listing = await this.app.vault.adapter.list(dir);
      for (const old of snapshotsToPrune(listing.files)) {
        try {
          await this.app.vault.adapter.remove(old);
        } catch (e) {
          console.error("Storycraft Lens: could not delete an old snapshot", old, e);
        }
      }
    } catch (e) {
      console.error("Storycraft Lens: could not prune old snapshots", e);
    }
  }

  async writeErrorBody(note: string, ts: string, body: string): Promise<string> {
    const path = normalizePath(`${this.root()}/${errorRelPath(note, ts)}`);
    await this.ensureDir(path.split("/").slice(0, -1).join("/"));
    await this.app.vault.adapter.write(path, body);
    return path;
  }

  async readLatestSnapshot(note: string): Promise<ReviewSnapshot | null> {
    const adapter = this.app.vault.adapter;
    const store: SnapshotStore = {
      list: async (rel) => {
        const dir = normalizePath(`${this.root()}/${rel}`);
        if (!(await adapter.exists(dir))) return [];
        return (await adapter.list(dir)).files;
      },
      read: (file) => adapter.read(file),
    };
    return readLatestSnapshotFrom(note, store, upgradeSnapshot);
  }
}
