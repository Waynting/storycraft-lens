/**
 * Test-only stand-in for the "obsidian" module: just the parts src/main.ts, src/view.ts,
 * src/settings.ts and src/vault-sink.ts touch. test/setup.mjs points `import … from "obsidian"`
 * here; the production build never sees this file (esbuild keeps "obsidian" external).
 *
 * The App (workspace, vault) is not modelled here: tests pass a fake one, see test/helpers/app.ts.
 */
import type { SettingDefinition, SettingDefinitionItem } from "obsidian";
import { newDiv } from "./dom";

// ------------------------------------------------------------------ knobs for tests

export interface RequestUrlParam {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  contentType?: string;
  throw?: boolean;
}
export interface RequestUrlResponse {
  status: number;
  text: string;
  headers?: Record<string, string>;
}
type RequestUrlFn = (req: RequestUrlParam) => Promise<RequestUrlResponse>;

let requestUrlImpl: RequestUrlFn = () => Promise.reject(new Error("requestUrl: no fake set (call setRequestUrl)"));
let language = "en";

/** what requestUrl does in the next calls */
export function setRequestUrl(fn: RequestUrlFn): void {
  requestUrlImpl = fn;
}
/** what getLanguage() returns */
export function setLanguage(lang: string): void {
  language = lang;
}

export function requestUrl(req: RequestUrlParam): Promise<RequestUrlResponse> {
  return requestUrlImpl(req);
}
export function getLanguage(): string {
  return language;
}

export function normalizePath(path: string): string {
  return path
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "");
}

// ------------------------------------------------------------------ Notice

export class Notice {
  /** every notice shown since the last reset, oldest first */
  static shown: { message: string; duration?: number }[] = [];
  static reset(): void {
    Notice.shown = [];
  }
  constructor(
    public message: string,
    public duration?: number,
  ) {
    Notice.shown.push({ message, duration });
  }
  hide(): void {}
}

// ------------------------------------------------------------------ files, leaves, views

export class TFile {
  constructor(public path: string) {}
  get basename(): string {
    return this.path.split("/").pop()?.replace(/\.md$/, "") ?? "";
  }
  get extension(): string {
    return this.path.split(".").pop() ?? "";
  }
}

export interface ViewStateLike {
  type: string;
  active?: boolean;
  state?: Record<string, unknown>;
}

export class View {
  containerEl: HTMLElement;
  constructor(public leaf: WorkspaceLeaf) {
    this.containerEl = newDiv();
  }
}

export class WorkspaceLeaf {
  view: View | null = null;
  viewState: ViewStateLike = { type: "empty" };
  root: unknown = null;
  /** set by the fake workspace's setViewState: builds the view for a type */
  viewFactory: ((type: string, leaf: WorkspaceLeaf) => View | null) | null = null;
  openedFiles: TFile[] = [];

  getRoot(): unknown {
    return this.root;
  }
  getViewState(): ViewStateLike {
    return this.viewState;
  }
  async setViewState(state: ViewStateLike): Promise<void> {
    this.viewState = state;
    const v = this.viewFactory?.(state.type, this);
    if (v) this.view = v;
  }
  async openFile(file: TFile): Promise<void> {
    this.openedFiles.push(file);
    const md = new MarkdownView(this);
    md.file = file;
    this.view = md;
  }
}

export class ItemView extends View {
  contentEl: HTMLElement;
  constructor(leaf: WorkspaceLeaf) {
    super(leaf);
    this.containerEl.createDiv({ cls: "view-header" });
    this.contentEl = this.containerEl.createDiv({ cls: "view-content" });
  }
}

/** a minimal Editor on an array of lines; records the cursor and scroll calls */
export class FakeEditor {
  cursor = { line: 0, ch: 0 };
  scrolledTo: number | null = null;
  focused = false;
  constructor(public text = "") {}
  getValue(): string {
    return this.text;
  }
  lineCount(): number {
    return this.text.split("\n").length;
  }
  getLine(n: number): string {
    return this.text.split("\n")[n] ?? "";
  }
  getCursor(): { line: number; ch: number } {
    return this.cursor;
  }
  setCursor(pos: { line: number; ch: number }): void {
    this.cursor = pos;
  }
  scrollIntoView(range: { from: { line: number } }): void {
    this.scrolledTo = range.from.line;
  }
  focus(): void {
    this.focused = true;
  }
}

export class MarkdownView extends ItemView {
  file: TFile | null = null;
  editor = new FakeEditor();
}

// ------------------------------------------------------------------ plugin

export interface PluginManifestLike {
  id: string;
  name: string;
  version: string;
}

export class Plugin {
  /** what loadData() returns; tests set it before onload/loadSettings */
  data: unknown = null;
  /** every saveData() argument, oldest first */
  saved: unknown[] = [];
  views = new Map<string, (leaf: WorkspaceLeaf) => View>();
  settingTabs: PluginSettingTab[] = [];
  commands: { id: string; name: string }[] = [];
  ribbon: string[] = [];
  events: unknown[] = [];

  constructor(
    public app: unknown,
    public manifest: PluginManifestLike = { id: "storycraft-lens", name: "Storycraft Lens", version: "0.0.0" },
  ) {}

  async loadData(): Promise<unknown> {
    return this.data === null ? null : structuredClone(this.data);
  }
  async saveData(data: unknown): Promise<void> {
    const copy = structuredClone(data);
    this.saved.push(copy);
    this.data = copy;
  }
  registerView(type: string, factory: (leaf: WorkspaceLeaf) => View): void {
    this.views.set(type, factory);
  }
  addSettingTab(tab: PluginSettingTab): void {
    this.settingTabs.push(tab);
  }
  addRibbonIcon(icon: string, title: string, _cb: () => void): HTMLElement {
    this.ribbon.push(`${icon}:${title}`);
    return newDiv();
  }
  addCommand(cmd: { id: string; name: string }): void {
    this.commands.push(cmd);
  }
  registerEvent(ref: unknown): void {
    this.events.push(ref);
  }
}

// ------------------------------------------------------------------ settings

/**
 * PluginSettingTab with the 1.13 declarative API, rendered the way Obsidian does as far as the
 * tests need: groups with headings, `visible` predicates, and the control types the plugin uses.
 * The real app toggles visibility in place on refreshDomState(); the stub re-renders.
 */
export class PluginSettingTab {
  containerEl: HTMLElement;
  settingItems: SettingDefinitionItem[] = [];
  constructor(
    public app: unknown,
    public plugin: unknown,
  ) {
    this.containerEl = newDiv();
  }
  getSettingDefinitions(): SettingDefinitionItem[] {
    return [];
  }
  getControlValue(key: string): unknown {
    return (this.plugin as { settings: Record<string, unknown> }).settings[key];
  }
  async setControlValue(key: string, value: unknown): Promise<void> {
    (this.plugin as { settings: Record<string, unknown> }).settings[key] = value;
  }
  update(): void {
    this.settingItems = this.getSettingDefinitions();
  }
  refreshDomState(): void {
    this.display();
  }
  display(): void {
    this.update();
    this.containerEl.empty();
    const shown = (v: boolean | (() => boolean) | undefined): boolean => (typeof v === "function" ? v() : v !== false);
    const render = (item: SettingDefinitionItem): void => {
      if ("type" in item && (item.type === "group" || item.type === "list")) {
        if (!shown(item.visible)) return;
        if (item.heading) new Setting(this.containerEl).setName(item.heading).setHeading();
        for (const child of item.items ?? []) render(child);
        return;
      }
      if ("type" in item && item.type === "page") return;
      const def = item as SettingDefinition;
      if (!shown(def.visible)) return;
      const setting = new Setting(this.containerEl).setName(def.name);
      if (typeof def.desc === "string") setting.setDesc(def.desc);
      if (!def.control) return;
      const c = def.control;
      const current = this.getControlValue(c.key) ?? c.defaultValue;
      const commit = (v: unknown): void => {
        const err = (c.validate as ((x: unknown) => unknown) | undefined)?.(v);
        if (typeof err === "string" && err) return;
        void this.setControlValue(c.key, v);
      };
      switch (c.type) {
        case "dropdown":
          setting.addDropdown((d) => {
            for (const [v, label] of Object.entries(c.options)) d.addOption(v, label);
            d.setValue(String(current)).onChange(commit);
          });
          break;
        case "toggle":
          setting.addToggle((tg) => tg.setValue(Boolean(current)).onChange(commit));
          break;
        case "textarea":
          setting.addTextArea((ta) => {
            if (c.placeholder) ta.setPlaceholder(c.placeholder);
            ta.setValue(String(current ?? "")).onChange(commit);
          });
          break;
        case "number":
          setting.addText((tx) => {
            (tx.inputEl as HTMLInputElement).type = "number";
            tx.setValue(String(current ?? "")).onChange((v) => commit(Number(v)));
          });
          break;
        case "secret":
          // Obsidian's secret control holds the name of a keychain secret, never the secret itself
          setting.addText((tx) => {
            tx.inputEl.classList.add("setting-secret-name");
            tx.setValue(String(current ?? "")).onChange(commit);
          });
          break;
        default:
          setting.addText((tx) => {
            if ("placeholder" in c && c.placeholder) tx.setPlaceholder(c.placeholder);
            tx.setValue(String(current ?? "")).onChange(commit);
          });
      }
    };
    for (const item of this.settingItems) render(item);
  }
}

type Changed<T> = (value: T) => unknown;

class ValueComponent<T> {
  protected changed: Changed<T> | null = null;
  onChange(cb: Changed<T>): this {
    this.changed = cb;
    return this;
  }
}

export class DropdownComponent extends ValueComponent<string> {
  constructor(public selectEl: HTMLSelectElement) {
    super();
    selectEl.addEventListener("change", () => void this.changed?.(selectEl.value));
  }
  addOption(value: string, display: string): this {
    this.selectEl.createEl("option", { text: display, attr: { value } });
    return this;
  }
  setValue(value: string): this {
    this.selectEl.value = value;
    return this;
  }
  getValue(): string {
    return this.selectEl.value;
  }
}

export class TextComponent extends ValueComponent<string> {
  constructor(public inputEl: HTMLInputElement | HTMLTextAreaElement) {
    super();
    inputEl.addEventListener("input", () => void this.changed?.(inputEl.value));
  }
  setValue(value: string): this {
    this.inputEl.value = value;
    return this;
  }
  getValue(): string {
    return this.inputEl.value;
  }
  setPlaceholder(p: string): this {
    this.inputEl.placeholder = p;
    return this;
  }
}

export class ToggleComponent extends ValueComponent<boolean> {
  constructor(public toggleEl: HTMLInputElement) {
    super();
    toggleEl.addEventListener("change", () => void this.changed?.(toggleEl.checked));
  }
  setValue(on: boolean): this {
    this.toggleEl.checked = on;
    return this;
  }
  getValue(): boolean {
    return this.toggleEl.checked;
  }
}

export class Setting {
  settingEl: HTMLElement;
  infoEl: HTMLElement;
  nameEl: HTMLElement;
  descEl: HTMLElement;
  controlEl: HTMLElement;
  constructor(containerEl: HTMLElement) {
    this.settingEl = containerEl.createDiv({ cls: "setting-item" });
    this.infoEl = this.settingEl.createDiv({ cls: "setting-item-info" });
    this.nameEl = this.infoEl.createDiv({ cls: "setting-item-name" });
    this.descEl = this.infoEl.createDiv({ cls: "setting-item-description" });
    this.controlEl = this.settingEl.createDiv({ cls: "setting-item-control" });
  }
  setName(name: string): this {
    this.nameEl.textContent = name;
    return this;
  }
  setDesc(desc: string): this {
    this.descEl.textContent = desc;
    return this;
  }
  setHeading(): this {
    this.settingEl.classList.add("setting-item-heading");
    return this;
  }
  addDropdown(cb: (d: DropdownComponent) => unknown): this {
    cb(new DropdownComponent(this.controlEl.createEl("select", { cls: "dropdown" })));
    return this;
  }
  addText(cb: (t: TextComponent) => unknown): this {
    cb(new TextComponent(this.controlEl.createEl("input", { type: "text" })));
    return this;
  }
  addTextArea(cb: (t: TextComponent) => unknown): this {
    cb(new TextComponent(this.controlEl.createEl("textarea")));
    return this;
  }
  addToggle(cb: (t: ToggleComponent) => unknown): this {
    cb(new ToggleComponent(this.controlEl.createEl("input", { type: "checkbox" })));
    return this;
  }
}
