/**
 * Side panel: the tension curve of the note drawn top to bottom, one row per paragraph, so the
 * chart runs the same way as the note itself. Tension goes left (1) to right (5). A two-sentence
 * summary sits above the chart. Click a row to jump to that paragraph.
 */
import { ItemView, type WorkspaceLeaf } from "obsidian";
import { t } from "./i18n";
import { isSupportedLanguage } from "./lang";
import type StorycraftLensPlugin from "./main";
import { claudeCliEngine } from "./build-flags";
import { availableEngines, describeProvider, type ProviderKind } from "./provider";
import type { ReviewSnapshot } from "./review";
import type { CurvePoint } from "./validate";

export const VIEW_TYPE = "storycraft-lens";

/** chart geometry in CSS px; the width follows the panel, the height follows the paragraph count */
const ROW = 16;
const PAD_TOP = 18;
const PAD_BOTTOM = 10;
const PAD_LEFT_MIN = 32;
const PAD_RIGHT = 12;

/** rough width of an axis label (--font-smallest, sized here as 9px): a CJK character is about 9px, a Latin one about 5px */
function labelWidth(text: string): number {
  return Array.from(text).reduce((w, ch) => w + (/[\u2e80-\u9fff\uf900-\ufaff]/.test(ch) ? 9 : 5), 0);
}

type ViewState =
  /** `note`: the note this empty state is for (no saved curve yet), so switching back does not re-render */
  | { kind: "empty"; note: string | null }
  | { kind: "loading"; message: string; detail: string | null; startedAt: number; note: string | null }
  | { kind: "error"; message: string; note: string | null }
  | { kind: "report"; snapshot: ReviewSnapshot };

interface Point {
  x: number;
  y: number;
  a: CurvePoint;
}

export class StorycraftView extends ItemView {
  private state: ViewState = { kind: "empty", note: null };
  private elapsedTimer: number | null = null;
  private resize: ResizeObserver | null = null;
  private drawnWidth = 0;

  constructor(
    leaf: WorkspaceLeaf,
    private readonly plugin: StorycraftLensPlugin,
  ) {
    super(leaf);
  }

  getViewType(): string {
    return VIEW_TYPE;
  }
  getDisplayText(): string {
    return "Storycraft Lens";
  }
  getIcon(): string {
    return "activity";
  }

  async onOpen(): Promise<void> {
    this.resize = new ResizeObserver(() => this.redraw());
    this.resize.observe(this.contentEl);
    this.render();
    await this.plugin.restoreLatest(this);
  }
  async onClose(): Promise<void> {
    this.stopElapsed();
    this.resize?.disconnect();
    this.resize = null;
    this.contentEl.empty();
  }

  setLoading(message: string, note: string | null = null): void {
    this.state = { kind: "loading", message, detail: null, startedAt: Date.now(), note };
    this.render();
  }
  /** progress text under the fixed "analysing…" line (e.g. provider fallbacks, retries) */
  setStatus(message: string): void {
    if (this.state.kind === "loading") {
      this.state.detail = message;
      const el = this.contentEl.querySelector(".sc-status-detail");
      if (el) el.textContent = message;
    }
  }
  setError(message: string, note: string | null = null): void {
    this.state = { kind: "error", message, note };
    this.render();
  }
  setEmpty(note: string | null = null): void {
    this.state = { kind: "empty", note };
    this.render();
  }
  setSnapshot(snapshot: ReviewSnapshot): void {
    this.state = { kind: "report", snapshot };
    this.render();
  }
  currentSnapshot(): ReviewSnapshot | null {
    return this.state.kind === "report" ? this.state.snapshot : null;
  }
  isLoading(): boolean {
    return this.state.kind === "loading";
  }
  /** the note whose state the panel shows; null in the empty state */
  shownNote(): string | null {
    return this.state.kind === "report" ? this.state.snapshot.note : this.state.note;
  }

  private stopElapsed(): void {
    if (this.elapsedTimer !== null) {
      window.clearInterval(this.elapsedTimer);
      this.elapsedTimer = null;
    }
  }

  // ------------------------------------------------------------------ render

  render(): void {
    this.stopElapsed();
    this.plugin.refreshUiLang();
    const root = this.contentEl;
    root.empty();
    root.addClass("storycraft-view");

    const bar = root.createDiv({ cls: "sc-bar" });
    // the same engine switch as the settings page; Ollama's address and the API key still live there
    const engine = bar.createEl("select", { cls: "dropdown sc-engine", attr: { "aria-label": "engine" } });
    for (const e of availableEngines()) engine.createEl("option", { text: t(e.label), attr: { value: e.kind } });
    engine.value = this.plugin.activeProvider();
    engine.disabled = this.state.kind === "loading";
    engine.onchange = () => {
      void this.plugin.setProvider(engine.value as ProviderKind).then(() => {
        if (this.state.kind === "empty") this.render();
      });
    };
    const btn = bar.createEl("button", { text: this.state.kind === "report" ? t("reanalyze") : t("analyze") });
    btn.disabled = this.state.kind === "loading";
    btn.onclick = () => void this.plugin.reviewActiveNote("note");

    switch (this.state.kind) {
      case "empty":
        root.createDiv({ cls: "sc-status", text: t("empty") });
        {
          const cfg = this.plugin.providerConfig();
          const engine = describeProvider(cfg);
          // the pointer to a model-read curve only makes sense while the engine is Instant
          const hint = cfg.kind !== "instant" ? t("engineIs", { engine }) : t(claudeCliEngine() ? "engineHintCli" : "engineHint", { engine });
          root.createDiv({ cls: "sc-hint", text: hint });
        }
        return;
      case "loading": {
        const box = root.createDiv({ cls: "sc-status" });
        box.createDiv({ cls: "sc-status-main", text: this.state.message });
        box.createDiv({ cls: "sc-status-detail", text: this.state.detail ?? "" });
        const elapsed = box.createDiv({ cls: "sc-status-elapsed" });
        const startedAt = this.state.startedAt;
        const tick = (): void => {
          const sec = Math.floor((Date.now() - startedAt) / 1000);
          elapsed.textContent = t("elapsed", { m: Math.floor(sec / 60), s: String(sec % 60).padStart(2, "0") });
        };
        tick();
        this.elapsedTimer = window.setInterval(tick, 1000);
        return;
      }
      case "error":
        root.createDiv({ cls: "sc-error", text: this.state.message });
        return;
      case "report":
        this.renderReport(root, this.state.snapshot);
        return;
    }
  }

  private renderReport(root: HTMLElement, snapshot: ReviewSnapshot): void {
    const curve = snapshot.curve;
    if (!curve) {
      root.createDiv({ cls: "sc-error", text: t("validationFailed", { n: snapshot.attempts, error: snapshot.error ?? "" }) });
      const det = root.createEl("details");
      det.createEl("summary", { text: t("rawResponse") });
      det.createEl("pre", { text: snapshot.response_text.slice(0, 20000) });
      return;
    }
    if (curve.summary) root.createDiv({ cls: "sc-summary", text: curve.summary });
    // scored with the closest prompt (Japanese → Chinese, French → English): one line so it is not silent
    if (!isSupportedLanguage(snapshot.paragraphs.map((p) => p.text).join("\n"))) root.createDiv({ cls: "sc-hint", text: t("unsupportedLang") });

    const chart = root.createDiv({ cls: "sc-curve" });
    this.drawCurve(chart, snapshot, curve.points, (curve.runs ?? 1) > 1);

    const when = new Date(snapshot.ts).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const scope = snapshot.scope.kind === "section" ? `${snapshot.scope.heading ?? "—"} · ` : "";
    const missing = curve.missing.length ? t("metaMissing", { list: curve.missing.join(", ¶") }) : "";
    const runs = (curve.runs ?? 1) > 1 ? t("metaRuns", { n: curve.runs ?? 1 }) : "";
    // compared scores centre on the note's own average (3), not on a fixed level: say so where the run count is
    const relative = snapshot.scoring === "relative" ? t("metaRelative") : "";
    root.createDiv({ cls: "sc-meta", text: `${scope}${t("metaParagraphs", { n: curve.points.length })}${relative}${runs}${missing} · ${when}` });
  }

  /** Redraw the curve at the new panel width; the ResizeObserver calls this. */
  private redraw(): void {
    if (this.state.kind !== "report") return;
    const wrap = this.contentEl.querySelector<HTMLElement>(".sc-curve");
    if (!wrap) return;
    const w = Math.floor(wrap.clientWidth);
    if (!w || w === this.drawnWidth) return;
    const curve = this.state.snapshot.curve;
    if (curve) this.drawCurve(wrap, this.state.snapshot, curve.points, (curve.runs ?? 1) > 1);
  }

  /** `averaged`: the points are the mean of several runs; the band between each paragraph's lowest and highest score replaces the area fill */
  private drawCurve(wrap: HTMLElement, snapshot: ReviewSnapshot, points: CurvePoint[], averaged = false): void {
    wrap.empty();
    const W = Math.max(160, Math.floor(wrap.clientWidth || this.contentEl.clientWidth || 300));
    this.drawnWidth = W;

    // one row per paragraph of the note, so a paragraph the validator dropped leaves an empty row
    const order = snapshot.paragraphs.map((p) => p.p);
    const slots = order.length;
    const H = PAD_TOP + Math.max(0, slots - 1) * ROW + PAD_BOTTOM;
    const y = (slot: number): number => PAD_TOP + slot * ROW;
    const axisLabel = t("tension");
    const padLeft = Math.max(PAD_LEFT_MIN, labelWidth(axisLabel) + 10, labelWidth(String(order[slots - 1] ?? 0)) + 12);
    const xMin = padLeft;
    const xMax = W - PAD_RIGHT;
    const x = (tension: number): number => xMin + ((clamp(tension, 1, 5) - 1) / 4) * (xMax - xMin);

    const pts: Point[] = [...points]
      .sort((a, b) => a.p - b.p)
      .map((a, i) => {
        const slot = order.indexOf(a.p);
        return { x: x(a.tension), y: y(slot >= 0 ? slot : i), a };
      });
    if (pts.length === 0) return;

    const svg = mk("svg", { viewBox: `0 0 ${W} ${H}`, width: W, height: H });

    // hit rows first, so the curve and the dots paint over them
    const hits = mk("g", { class: "sc-hits" });
    const dots = mk("g", { class: "sc-dots" });
    for (const pt of pts) {
      const hit = mk("rect", { class: "sc-hit", x: 0, y: f(pt.y - ROW / 2), width: W, height: ROW });
      const title = mk("title");
      const spread = averaged && pt.a.lo !== undefined && pt.a.hi !== undefined;
      title.textContent = spread ? t("tooltipRuns", { p: pt.a.p, t: score(pt.a.tension), lo: pt.a.lo ?? "", hi: pt.a.hi ?? "" }) : t("tooltip", { p: pt.a.p, t: score(pt.a.tension) });
      hit.appendChild(title);
      const dot = mk("circle", { class: "sc-dot", cx: f(pt.x), cy: f(pt.y), r: 3 });
      hit.addEventListener("mouseenter", () => dot.classList.add("is-hover"));
      hit.addEventListener("mouseleave", () => dot.classList.remove("is-hover"));
      hit.addEventListener("click", () => void this.plugin.jumpToParagraph(snapshot, pt.a.p));
      hits.appendChild(hit);
      dots.appendChild(dot);
    }
    svg.appendChild(hits);

    // tension axis along the top: faint guide lines at 1–5, the baseline at 1 a little stronger
    const top = y(0) - 6;
    const bottom = y(slots - 1) + 6;
    for (let tension = 1; tension <= 5; tension++) {
      svg.appendChild(mk("line", { class: tension === 1 ? "sc-base" : "sc-grid", x1: f(x(tension)), x2: f(x(tension)), y1: f(top), y2: f(bottom) }));
      const tick = mk("text", { class: "sc-axis", x: f(x(tension)), y: 10, "text-anchor": "middle" });
      tick.textContent = String(tension);
      svg.appendChild(tick);
    }
    const label = mk("text", { class: "sc-axis", x: 2, y: 10 });
    label.textContent = axisLabel;
    svg.appendChild(label);

    // paragraph numbers down the left, one per row
    order.forEach((p, slot) => {
      const num = mk("text", { class: "sc-axis", x: padLeft - 7, y: f(y(slot) + 3), "text-anchor": "end" });
      num.textContent = String(p);
      svg.appendChild(num);
    });

    // the line breaks where a paragraph has no score, so the gap shows as an empty row
    for (const run of runs(pts, ROW)) {
      const a = run[0];
      const b = run[run.length - 1];
      if (!a || !b || run.length < 2) continue;
      const line = smoothPath(run, xMin, xMax);
      if (averaged) {
        // where the runs disagree: right edge at each paragraph's highest score, back up along the lowest
        const hi = run.map((pt) => ({ ...pt, x: x(pt.a.hi ?? pt.a.tension) }));
        const lo = run.map((pt) => ({ ...pt, x: x(pt.a.lo ?? pt.a.tension) })).reverse();
        if (run.some((pt) => (pt.a.hi ?? pt.a.tension) > (pt.a.lo ?? pt.a.tension))) {
          svg.appendChild(mk("path", { class: "sc-band", d: `${smoothPath(hi, xMin, xMax)} ${smoothPath(lo, xMin, xMax).replace(/^M/, "L")} Z` }));
        }
      } else {
        svg.appendChild(mk("path", { class: "sc-area", d: `${line} L ${f(xMin)} ${f(b.y)} L ${f(xMin)} ${f(a.y)} Z` }));
      }
      svg.appendChild(mk("path", { class: "sc-line", d: line }));
    }
    svg.appendChild(dots);

    wrap.appendChild(svg);
  }
}

// ------------------------------------------------------------------ helpers

const NS = "http://www.w3.org/2000/svg";

function mk<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number> = {}): SVGElementTagNameMap[K] {
  const el = activeDocument.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  return el;
}

function f(n: number): string {
  return n.toFixed(1);
}

/** a score for a tooltip: whole numbers as they are, an average to one decimal */
function score(n: number): string {
  return Number.isInteger(n) ? String(n) : n.toFixed(1);
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, n));
}

/** Split the points into runs of adjacent rows; a missing paragraph ends a run. */
function runs(pts: Point[], row: number): Point[][] {
  const out: Point[][] = [];
  let cur: Point[] = [];
  for (const pt of pts) {
    const prev = cur[cur.length - 1];
    if (prev && Math.abs(pt.y - prev.y - row) > 0.5) {
      out.push(cur);
      cur = [];
    }
    cur.push(pt);
  }
  if (cur.length) out.push(cur);
  return out;
}

/** Catmull-Rom through the points as cubic béziers, running down the page; control points stay inside the axis range. */
function smoothPath(pts: Point[], xMin: number, xMax: number): string {
  const p0 = pts[0];
  if (!p0) return "";
  let d = `M ${f(p0.x)} ${f(p0.y)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const b = pts[i] as Point;
    const a = pts[i - 1] ?? b;
    const c = pts[i + 1] as Point;
    const e = pts[i + 2] ?? c;
    const c1x = clamp(b.x + (c.x - a.x) / 6, xMin, xMax);
    const c1y = b.y + (c.y - a.y) / 6;
    const c2x = clamp(c.x - (e.x - b.x) / 6, xMin, xMax);
    const c2y = c.y - (e.y - b.y) / 6;
    d += ` C ${f(c1x)} ${f(c1y)} ${f(c2x)} ${f(c2y)} ${f(c.x)} ${f(c.y)}`;
  }
  return d;
}
