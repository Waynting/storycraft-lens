/**
 * A happy-dom window installed as the globals Obsidian's renderer has (window, document,
 * activeDocument, HTMLElement…), plus the helpers Obsidian adds to every element
 * (createEl, createDiv, empty, setText, addClass…). Loaded by the obsidian stub, so only tests
 * that import a module using "obsidian" get a DOM.
 */
import { Window } from "happy-dom";

export interface DomElementInfo {
  cls?: string | string[];
  text?: string;
  attr?: Record<string, string | number | boolean | null>;
  title?: string;
  value?: string;
  type?: string;
  placeholder?: string;
  href?: string;
}

type Info = DomElementInfo | string | undefined;
type Callback = ((el: HTMLElement) => void) | undefined;

const g = globalThis as unknown as Record<string, unknown>;

function install(): void {
  if (g.__storycraftDom) return;
  const win = new Window({ url: "http://localhost/" });
  g.__storycraftDom = win;
  g.window = win;
  g.document = win.document;
  g.activeWindow = win;
  g.activeDocument = win.document;
  for (const name of ["HTMLElement", "Element", "Node", "SVGElement", "Event", "MouseEvent", "KeyboardEvent", "DocumentFragment"]) {
    g[name] = (win as unknown as Record<string, unknown>)[name];
  }
  if (typeof g.ResizeObserver !== "function") {
    g.ResizeObserver = class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    };
  }

  const proto = (win as unknown as { Node: { prototype: Record<string, unknown> } }).Node.prototype;

  function applyInfo(el: HTMLElement, o: Info): void {
    if (o === undefined) return;
    const info: DomElementInfo = typeof o === "string" ? { cls: o } : o;
    if (info.cls) {
      const list = Array.isArray(info.cls) ? info.cls : info.cls.split(/\s+/);
      for (const c of list) if (c) el.classList.add(c);
    }
    if (info.text !== undefined) el.textContent = info.text;
    if (info.attr) {
      for (const [k, v] of Object.entries(info.attr)) {
        if (v === null || v === false) continue;
        el.setAttribute(k, String(v));
      }
    }
    if (info.title !== undefined) el.title = info.title;
    if (info.value !== undefined) (el as HTMLInputElement).value = info.value;
    if (info.type !== undefined) (el as HTMLInputElement).type = info.type;
    if (info.placeholder !== undefined) (el as HTMLInputElement).placeholder = info.placeholder;
    if (info.href !== undefined) (el as HTMLAnchorElement).href = info.href;
  }

  function createEl(this: Node, tag: string, o?: Info, cb?: Callback): HTMLElement {
    const doc = this.ownerDocument ?? (win.document as unknown as Document);
    const el = doc.createElement(tag);
    applyInfo(el, o);
    this.appendChild(el);
    cb?.(el);
    return el;
  }

  const helpers: Record<string, unknown> = {
    createEl,
    createDiv(this: Node, o?: Info, cb?: Callback) {
      return createEl.call(this, "div", o, cb);
    },
    createSpan(this: Node, o?: Info, cb?: Callback) {
      return createEl.call(this, "span", o, cb);
    },
    empty(this: Node) {
      while (this.firstChild) this.removeChild(this.firstChild);
    },
    setText(this: Node, text: string) {
      this.textContent = text;
    },
    addClass(this: Element, ...cls: string[]) {
      this.classList.add(...cls);
    },
    removeClass(this: Element, ...cls: string[]) {
      this.classList.remove(...cls);
    },
    toggleClass(this: Element, cls: string, on: boolean) {
      this.classList.toggle(cls, on);
    },
    hasClass(this: Element, cls: string) {
      return this.classList.contains(cls);
    },
    setAttr(this: Element, name: string, value: string | number | boolean | null) {
      if (value === null) this.removeAttribute(name);
      else this.setAttribute(name, String(value));
    },
  };
  for (const [name, fn] of Object.entries(helpers)) {
    Object.defineProperty(proto, name, { value: fn, configurable: true, writable: true });
  }
}

install();

/** a detached <div> with the Obsidian helpers, for a view's containerEl */
export function newDiv(): HTMLElement {
  return (g.document as Document).createElement("div");
}
