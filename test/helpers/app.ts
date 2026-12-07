/**
 * A fake Obsidian App for the plugin tests: a workspace with a list of leaves and a vault whose
 * adapter keeps files in a Map. Only what main.ts and vault-sink.ts call.
 */
import type { App } from "obsidian";
import StorycraftLensPlugin from "../../src/main";
import { VIEW_TYPE } from "../../src/view";
import { MarkdownView, Notice, TFile, WorkspaceLeaf } from "../stubs/obsidian";

export class MemoryAdapter {
  files = new Map<string, string>();
  dirs = new Set<string>();
  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.dirs.has(path);
  }
  async mkdir(path: string): Promise<void> {
    this.dirs.add(path);
  }
  async write(path: string, data: string): Promise<void> {
    this.files.set(path, data);
  }
  async append(path: string, data: string): Promise<void> {
    this.files.set(path, (this.files.get(path) ?? "") + data);
  }
  async read(path: string): Promise<string> {
    const v = this.files.get(path);
    if (v === undefined) throw new Error(`no file ${path}`);
    return v;
  }
  async list(dir: string): Promise<{ files: string[]; folders: string[] }> {
    const files = [...this.files.keys()].filter((f) => f.startsWith(`${dir}/`) && !f.slice(dir.length + 1).includes("/"));
    return { files, folders: [] };
  }
  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
  /** the parsed lines of the log file, or [] */
  events(logDir = ".storycraft"): Record<string, unknown>[] {
    const text = this.files.get(`${logDir}/log.jsonl`) ?? "";
    return text
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
  }
}

export class FakeWorkspace {
  leaves: WorkspaceLeaf[] = [];
  leftSplit = { side: "left" };
  rightSplit = { side: "right" };
  active: MarkdownView | null = null;
  revealed: WorkspaceLeaf[] = [];
  activeLeaf: WorkspaceLeaf | null = null;
  /** the leaf getRightLeaf hands out; null means the panel cannot open */
  rightLeaf: WorkspaceLeaf | null = null;
  /** the leaf getLeaf(false) hands out for opening a file */
  newLeaf: WorkspaceLeaf | null = null;

  getActiveViewOfType<T>(type: abstract new (...args: never[]) => T): T | null {
    return this.active instanceof (type as unknown as typeof MarkdownView) ? (this.active as unknown as T) : null;
  }
  getLeavesOfType(type: string): WorkspaceLeaf[] {
    return this.leaves.filter((l) => l.getViewState().type === type);
  }
  getRightLeaf(): WorkspaceLeaf | null {
    const leaf = this.rightLeaf;
    if (leaf && !this.leaves.includes(leaf)) this.leaves.push(leaf);
    return leaf;
  }
  getLeaf(): WorkspaceLeaf {
    const leaf = this.newLeaf ?? new WorkspaceLeaf();
    if (!this.leaves.includes(leaf)) this.leaves.push(leaf);
    return leaf;
  }
  async revealLeaf(leaf: WorkspaceLeaf): Promise<void> {
    this.revealed.push(leaf);
  }
  setActiveLeaf(leaf: WorkspaceLeaf): void {
    this.activeLeaf = leaf;
  }
  /** callbacks given to onLayoutReady; a test runs them with runLayoutReady() */
  layoutCallbacks: (() => void)[] = [];
  onLayoutReady(cb: () => void): void {
    this.layoutCallbacks.push(cb);
  }
  runLayoutReady(): void {
    for (const cb of this.layoutCallbacks.splice(0)) cb();
  }
  on(name: string): { name: string } {
    return { name };
  }
}

export class FakeVault {
  adapter = new MemoryAdapter();
  configDir = ".obsidian";
  notes = new Map<string, TFile>();
  getAbstractFileByPath(path: string): TFile | null {
    return this.notes.get(path) ?? null;
  }
}

/** Obsidian's keychain (app.secretStorage, 1.11.4+): named secrets on this device. */
export class FakeSecretStorage {
  secrets = new Map<string, string>();
  /** make setSecret throw, as when no secure storage is available */
  failSet = false;
  getSecret(id: string): string | null {
    return this.secrets.get(id) ?? null;
  }
  setSecret(id: string, secret: string): void {
    if (this.failSet) throw new Error("Secure storage is not available.");
    if (!/^[a-z0-9-]+$/.test(id)) throw new Error("invalid secret id");
    this.secrets.set(id, secret);
  }
  listSecrets(): string[] {
    return [...this.secrets.keys()];
  }
}

export interface FakeApp {
  workspace: FakeWorkspace;
  vault: FakeVault;
  secretStorage: FakeSecretStorage;
}

export function fakeApp(): FakeApp {
  return { workspace: new FakeWorkspace(), vault: new FakeVault(), secretStorage: new FakeSecretStorage() };
}

/** a plugin on a fresh fake app; `data` is what loadData() returns (null: first run) */
export function makePlugin(data: unknown = null): { plugin: StorycraftLensPlugin; app: FakeApp; stub: StubPlugin } {
  const app = fakeApp();
  const plugin = new StorycraftLensPlugin(app as unknown as App, { id: "storycraft-lens", name: "Storycraft Lens", version: "0.0.0", minAppVersion: "1.0.0", author: "", description: "" });
  const stub = plugin as unknown as StubPlugin;
  stub.data = data;
  return { plugin, app, stub };
}

/** the stub's test-only fields on a plugin instance */
export interface StubPlugin {
  data: unknown;
  saved: unknown[];
  commands: { id: string; name: string }[];
}

/** a markdown tab showing `path`, with an editor holding `text` */
export function markdownLeaf(path: string, text = ""): { leaf: WorkspaceLeaf; view: MarkdownView; file: TFile } {
  const leaf = new WorkspaceLeaf();
  const view = new MarkdownView(leaf);
  const file = new TFile(path);
  view.file = file;
  view.editor.text = text;
  leaf.view = view;
  leaf.viewState = { type: "markdown", state: { file: path } };
  return { leaf, view, file };
}

/** let fire-and-forget promises (`void this.log(…)`) finish */
export async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
}

export function notices(): string[] {
  return Notice.shown.map((n) => n.message);
}

export { VIEW_TYPE };
