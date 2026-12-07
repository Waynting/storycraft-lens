/**
 * Segmentation: markdown -> Paragraph[] (dev doc §5.1).
 * The plugin decides the paragraph boundaries; the LLM only ever sees numbered paragraphs.
 *
 * Rules:
 *  - frontmatter is removed (line numbers stay relative to the original file, 0-based)
 *  - Obsidian comments `%% … %%` and HTML comments `<!-- … -->` are removed, inline or across lines;
 *    they are private notes, never prose
 *  - heading lines (ATX `#` and setext `===` / `---` under a paragraph) become section / subsection
 *    markers, never paragraphs
 *  - a list block (contiguous lines) is one paragraph
 *  - `---` / `***` / `___` after a blank line is a scene break, recorded on the next paragraph
 *  - an image-only line attaches to the previous paragraph of the same section;
 *    a short (<= 30 chars) line directly under it becomes the caption
 *  - fenced code blocks and markdown tables are not narrative: they are left out entirely
 */
import { charLength, countWords } from "./text";

export interface Paragraph {
  /** 1-based, body paragraphs only */
  p: number;
  /** top-level section heading this paragraph belongs to */
  section: string | null;
  /** nearest deeper heading, if any */
  subsection: string | null;
  text: string;
  /** 0-based line index in the original file (inclusive) */
  line_start: number;
  line_end: number;
  has_image: boolean;
  images: string[];
  caption: string | null;
  scene_break_before: boolean;
  words: number;
}

export interface HeadingInfo {
  level: number;
  text: string;
  /** 0-based line of the heading (first line of the text for a setext heading) */
  line: number;
  /** last 0-based line that belongs to this heading's scope (inclusive) */
  scope_end: number;
}

export interface Segmented {
  /** first body line (0-based) */
  body_start: number;
  headings: HeadingInfo[];
  /** top-level section names in document order */
  sections: string[];
  paragraphs: Paragraph[];
  /** total words across paragraphs (captions and headings excluded) */
  words: number;
}

export const CAPTION_MAX_CHARS = 30;
export const LONG_PIECE_WORDS = 8000;

const HEADING_RE = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
/** setext underline: `===` makes an H1, `---` an H2, when directly under paragraph text */
const SETEXT_RE = /^\s{0,3}(=+|-+)\s*$/;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;
const LIST_OR_QUOTE_RE = /^\s{0,3}(?:[-*+]|\d+[.)])\s+|^\s{0,3}>/;
/** table delimiter row such as `| --- | :-: |` or `---|---`; needs at least one pipe */
const TABLE_DELIM_RE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
/** any embed: `![[…]]` (an image, or a transcluded note) or markdown `![alt](…)` */
const EMBED_TOKEN = String.raw`!\[\[[^\]]*\]\]|!\[[^\]]*\]\((?:\\.|[^()\\]|\([^()]*\))*\)`;
/** a line holding only embeds; whether any of them is an image is decided by isImageTarget */
const EMBED_ONLY_RE = new RegExp(`^\\s*(?:${EMBED_TOKEN})(?:\\s*(?:${EMBED_TOKEN}))*\\s*$`);
const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|svg|heic|bmp|avif)$/i;
const IMAGE_EXTRACT_RE = /!\[\[([^\]|]*)(?:\|[^\]]*)?\]\]|!\[[^\]]*\]\(((?:\\.|[^()\\]|\([^()]*\))*)\)/g;

interface Fence {
  ch: string;
  len: number;
}

function fenceOpen(line: string): Fence | null {
  const m = FENCE_OPEN_RE.exec(line);
  if (!m) return null;
  const marker = m[1] as string;
  // a backtick fence's info string may not contain backticks (CommonMark)
  if (marker[0] === "`" && line.slice((m.index ?? 0) + m[0].length).includes("`")) return null;
  return { ch: marker[0] as string, len: marker.length };
}

/** A closing fence uses the same character as the opener, at least as many times, and nothing else. */
function closesFence(line: string, fence: Fence): boolean {
  const m = /^\s{0,3}(`{3,}|~{3,})\s*$/.exec(line);
  return !!m && (m[1] as string)[0] === fence.ch && (m[1] as string).length >= fence.len;
}

function isTableStart(line: string, next: string | null | undefined): boolean {
  return line.includes("|") && typeof next === "string" && next.includes("|") && next.includes("-") && TABLE_DELIM_RE.test(next);
}

/** Index of the first body line: 0 without frontmatter, else the line after the closing `---` / `...`. */
export function frontmatterEnd(lines: string[]): number {
  if (lines.length === 0 || lines[0]?.trim() !== "---") return 0;
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i]?.trim();
    if (t === "---" || t === "...") return i + 1;
  }
  return 0;
}

/**
 * Remove `%% … %%` and `<!-- … -->` comments, keeping one entry per original line so line numbers
 * stay valid. A line that held only comment text becomes null (the segmenter skips it as if it
 * were not there); other lines keep their non-comment text. Comment markers inside fenced code
 * blocks are code, not comments.
 */
export function stripComments(lines: string[], from = 0): (string | null)[] {
  const out: (string | null)[] = [];
  let open: "%%" | "<!--" | null = null;
  let fence: Fence | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (i < from) {
      out.push(line);
      continue;
    }
    if (open === null) {
      if (fence) {
        if (closesFence(line, fence)) fence = null;
        out.push(line);
        continue;
      }
      const f = fenceOpen(line);
      if (f) {
        fence = f;
        out.push(line);
        continue;
      }
    }
    let kept = "";
    let hadComment = open !== null;
    let pos = 0;
    while (pos <= line.length) {
      if (open !== null) {
        const close = open === "%%" ? "%%" : "-->";
        const at = line.indexOf(close, pos);
        if (at === -1) break;
        pos = at + close.length;
        open = null;
        continue;
      }
      const pct = line.indexOf("%%", pos);
      const html = line.indexOf("<!--", pos);
      if (pct === -1 && html === -1) {
        kept += line.slice(pos);
        break;
      }
      const usePct = pct !== -1 && (html === -1 || pct < html);
      const at = usePct ? pct : html;
      kept += line.slice(pos, at);
      open = usePct ? "%%" : "<!--";
      pos = at + (usePct ? 2 : 4);
      hadComment = true;
    }
    out.push(hadComment && kept.trim() === "" ? null : kept);
  }
  return out;
}

function normalizeHeading(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

/**
 * Whether an embed target is an image, by file extension. `![[Some note]]` and `![[note#Heading]]`
 * transclude another note and are not images. For markdown `![](…)` an optional `<…>` wrapper and
 * `"title"` are dropped, a URL's query or fragment is ignored, and a remote http(s) URL counts as
 * an image unless it ends in `.md`.
 */
export function isImageTarget(target: string, markdownLink = false): boolean {
  let t = target.trim();
  if (markdownLink) {
    t = t.replace(/\s+(?:"[^"]*"|'[^']*'|\([^)]*\))\s*$/, "").trim();
    if (t.startsWith("<") && t.endsWith(">")) t = t.slice(1, -1).trim();
    if (/^data:image\//i.test(t)) return true;
    t = t.replace(/[?#].*$/, "");
    // a remote `![](https://…)` renders as an image even without an extension; a `.md` one does not
    if (/^https?:\/\//i.test(t) && !/\.md$/i.test(t)) return true;
  } else {
    t = t.replace(/#.*$/, "");
  }
  return IMAGE_EXT_RE.test(t.trim());
}

/** image targets on an embed-only line; transcluded notes are left out */
function extractImages(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(IMAGE_EXTRACT_RE)) {
    const wiki = m[1];
    const target = (wiki ?? m[2] ?? "").trim();
    if (isImageTarget(target, wiki === undefined)) out.push(target);
  }
  return out;
}

function cleanCaption(line: string): string {
  return line.trim().replace(/^[*_]+|[*_]+$/g, "").trim();
}

function isCaptionLine(line: string): boolean {
  const t = line.trim();
  if (t === "") return false;
  if (HEADING_RE.test(t) || HR_RE.test(t) || EMBED_ONLY_RE.test(t) || fenceOpen(t)) return false;
  if (/^\s{0,3}(?:[-*+]|\d+[.)])\s+/.test(line)) return false;
  return charLength(cleanCaption(t)) <= CAPTION_MAX_CHARS;
}

type Block =
  | { kind: "heading"; level: number; text: string; line: number }
  | { kind: "break" }
  | { kind: "images"; images: string[]; caption: string | null; line_end: number }
  | { kind: "para"; text: string; start: number; end: number };

/** First pass: lines -> blocks. Comments, code fences and tables are dropped here. */
function tokenize(lines: (string | null)[], from: number): Block[] {
  const blocks: Block[] = [];
  let cur: string[] = [];
  let curStart = -1;
  let curEnd = -1;
  let fence: Fence | null = null;

  const flush = (): void => {
    if (cur.length === 0) return;
    const text = cur.join("\n").trim();
    if (text !== "") blocks.push({ kind: "para", text, start: curStart, end: curEnd });
    cur = [];
  };

  for (let i = from; i < lines.length; i++) {
    const line = lines[i];
    if (line === null || line === undefined) continue; // comment-only line

    if (fence) {
      if (closesFence(line, fence)) fence = null;
      continue;
    }
    const f = fenceOpen(line);
    if (f) {
      flush();
      fence = f;
      continue;
    }

    if (line.trim() === "") {
      flush();
      continue;
    }

    const h = HEADING_RE.exec(line);
    if (h) {
      flush();
      blocks.push({ kind: "heading", level: (h[1] as string).length, text: normalizeHeading(h[2] as string), line: i });
      continue;
    }

    const setext = SETEXT_RE.exec(line);
    if (setext && cur.length > 0 && !LIST_OR_QUOTE_RE.test(cur[0] as string)) {
      const level = (setext[1] as string)[0] === "=" ? 1 : 2;
      blocks.push({ kind: "heading", level, text: normalizeHeading(cur.join(" ")), line: curStart });
      cur = [];
      continue;
    }

    if (HR_RE.test(line)) {
      flush();
      blocks.push({ kind: "break" });
      continue;
    }

    if (isTableStart(line, lines[i + 1])) {
      flush();
      i++; // delimiter row
      while (i + 1 < lines.length) {
        const next = lines[i + 1];
        if (next === null) {
          i++;
          continue;
        }
        if (next === undefined || next.trim() === "") break;
        i++;
      }
      continue;
    }

    if (EMBED_ONLY_RE.test(line)) {
      flush();
      const images = extractImages(line);
      // a transcluded note is not prose of this piece and not an image: skip it, keep no caption
      if (images.length === 0) continue;
      let caption: string | null = null;
      const next = lines[i + 1];
      if (typeof next === "string" && isCaptionLine(next)) {
        caption = cleanCaption(next);
        i++;
      }
      blocks.push({ kind: "images", images, caption, line_end: i });
      continue;
    }

    if (cur.length === 0) curStart = i;
    cur.push(line);
    curEnd = i;
  }
  flush();
  return blocks;
}

/**
 * Decide which heading level counts as "section". Normally the shallowest level in the body,
 * but a lone top heading that precedes every other heading is a title, not a section.
 */
function pickSectionLevel(headings: { level: number; line: number }[]): { sectionLevel: number; titleLine: number } {
  if (headings.length === 0) return { sectionLevel: 7, titleLine: -1 };
  const minLevel = Math.min(...headings.map((l) => l.level));
  const atMin = headings.filter((l) => l.level === minLevel);
  const first = headings[0] as { level: number; line: number };
  if (atMin.length === 1 && first.level === minLevel && headings.length > 1) {
    const deeper = headings.filter((l) => l.level > minLevel).map((l) => l.level);
    return { sectionLevel: Math.min(...deeper), titleLine: first.line };
  }
  return { sectionLevel: minLevel, titleLine: -1 };
}

export function segment(markdown: string): Segmented {
  const raw = markdown.split(/\r?\n/);
  const bodyStart = frontmatterEnd(raw);
  const lines = stripComments(raw, bodyStart);
  const blocks = tokenize(lines, bodyStart);
  const headingBlocks = blocks.filter((b): b is Extract<Block, { kind: "heading" }> => b.kind === "heading");
  const { sectionLevel, titleLine } = pickSectionLevel(headingBlocks);

  const paragraphs: Paragraph[] = [];
  const headings: HeadingInfo[] = [];
  const sections: string[] = [];
  let section: string | null = null;
  let subsection: string | null = null;
  let sceneBreak = false;
  let pendingImages: string[] = [];
  let pendingCaption: string | null = null;
  let last: Paragraph | null = null;

  for (const b of blocks) {
    if (b.kind === "heading") {
      for (const hd of headings) if (hd.scope_end === -1 && hd.level >= b.level) hd.scope_end = b.line - 1;
      if (b.line !== titleLine) {
        if (b.level <= sectionLevel) {
          section = b.text;
          subsection = null;
          if (!sections.includes(b.text)) sections.push(b.text);
        } else {
          subsection = b.text;
        }
      }
      headings.push({ level: b.level, text: b.text, line: b.line, scope_end: -1 });
      last = null;
    } else if (b.kind === "break") {
      sceneBreak = true;
    } else if (b.kind === "images") {
      if (last) {
        last.has_image = true;
        last.images.push(...b.images);
        if (b.caption) last.caption = last.caption ? `${last.caption} / ${b.caption}` : b.caption;
        last.line_end = b.line_end;
      } else {
        pendingImages.push(...b.images);
        if (b.caption) pendingCaption = pendingCaption ? `${pendingCaption} / ${b.caption}` : b.caption;
      }
    } else {
      const para: Paragraph = {
        p: paragraphs.length + 1,
        section,
        subsection,
        text: b.text,
        line_start: b.start,
        line_end: b.end,
        has_image: pendingImages.length > 0,
        images: pendingImages,
        caption: pendingCaption,
        scene_break_before: sceneBreak,
        words: countWords(b.text),
      };
      pendingImages = [];
      pendingCaption = null;
      sceneBreak = false;
      paragraphs.push(para);
      last = para;
    }
  }
  for (const hd of headings) if (hd.scope_end === -1) hd.scope_end = raw.length - 1;

  const words = paragraphs.reduce((acc, p) => acc + p.words, 0);
  return { body_start: bodyStart, headings, sections, paragraphs, words };
}

/**
 * "Current section" = the innermost heading whose scope contains the cursor line.
 * Before the first heading, the preamble paragraphs are the section.
 * Paragraph numbers are kept as in the full document so logs stay comparable.
 */
export function selectSection(seg: Segmented, cursorLine: number): { heading: HeadingInfo | null; paragraphs: Paragraph[] } {
  let best: HeadingInfo | null = null;
  for (const h of seg.headings) {
    if (h.line <= cursorLine && cursorLine <= h.scope_end) {
      if (!best || h.line > best.line) best = h;
    }
  }
  if (!best) {
    const firstHeading = seg.headings[0]?.line ?? Number.POSITIVE_INFINITY;
    return { heading: null, paragraphs: seg.paragraphs.filter((p) => p.line_start < firstHeading) };
  }
  const h = best;
  return { heading: h, paragraphs: seg.paragraphs.filter((p) => p.line_start > h.line && p.line_start <= h.scope_end) };
}

/** Mode share etc. are computed by the plugin, not the LLM. */
export function wordsOf(paragraphs: Paragraph[]): number {
  return paragraphs.reduce((acc, p) => acc + p.words, 0);
}
