/** Node implementation of LogSink: writes under <root>/.storycraft (or any root). */
import { mkdir, readFile, readdir, appendFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import type { LogEvent, LogSink, SnapshotStore } from "../src/log";
import { errorRelPath, readLatestSnapshotFrom, snapshotRelPath } from "../src/log";
import { type ReviewSnapshot, upgradeSnapshot } from "../src/review";

export class FsLogSink implements LogSink {
  constructor(private readonly root: string) {}

  async appendEvent(event: LogEvent): Promise<void> {
    await mkdir(this.root, { recursive: true });
    await appendFile(join(this.root, "log.jsonl"), `${JSON.stringify(event)}\n`, "utf8");
  }

  async writeSnapshot(snapshot: ReviewSnapshot): Promise<string> {
    const path = join(this.root, snapshotRelPath(snapshot));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(snapshot, null, 2), "utf8");
    return path;
  }

  async writeErrorBody(note: string, ts: string, body: string): Promise<string> {
    const path = join(this.root, errorRelPath(note, ts));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, body, "utf8");
    return path;
  }

  async readLatestSnapshot(note: string): Promise<ReviewSnapshot | null> {
    const store: SnapshotStore = {
      list: async (rel) => {
        const dir = join(this.root, rel);
        if (!existsSync(dir)) return [];
        return (await readdir(dir)).map((f) => join(dir, f));
      },
      read: (file) => readFile(file, "utf8"),
    };
    return readLatestSnapshotFrom(note, store, upgradeSnapshot);
  }
}
