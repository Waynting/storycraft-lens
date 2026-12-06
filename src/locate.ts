/**
 * Find the line a paragraph now starts on. Pure, so it is testable without Obsidian; main.ts
 * passes the editor (which has lineCount / getLine).
 */
export interface LineSource {
  lineCount(): number;
  getLine(line: number): string;
}

/** long enough to tell apart paragraphs that open alike, short enough to survive edits later in the line */
const LONG_PROBE = 80;
const SHORT_PROBE = 20;

function prefix(s: string, n: number): string {
  return Array.from(s).slice(0, n).join("");
}

/**
 * Lines shift as the author edits. Order of preference:
 * 1. the recorded line, if it still opens with the paragraph's first line (up to 80 chars);
 * 2. the line nearest the recorded one that opens with that long prefix;
 * 3. the same with only the first 20 chars (the opening was edited further in);
 * 4. the recorded line, clamped to the document.
 */
export function locateParagraph(lines: LineSource, para: { text: string; line_start: number }): number {
  const count = lines.lineCount();
  if (count <= 0) return 0;
  const stored = Math.max(0, Math.min(para.line_start, count - 1));
  const first = (para.text.split("\n")[0] ?? "").trim();
  if (!first) return stored;

  const longProbe = prefix(first, LONG_PROBE);
  if (para.line_start >= 0 && para.line_start < count && lines.getLine(para.line_start).trim().startsWith(longProbe)) return para.line_start;

  const trimmed: string[] = [];
  for (let i = 0; i < count; i++) trimmed.push(lines.getLine(i).trim());

  const nearest = (probe: string): number | null => {
    let best: number | null = null;
    for (let i = 0; i < count; i++) {
      if (!(trimmed[i] ?? "").startsWith(probe)) continue;
      if (best === null || Math.abs(i - para.line_start) < Math.abs(best - para.line_start)) best = i;
    }
    return best;
  };

  return nearest(longProbe) ?? nearest(prefix(first, SHORT_PROBE)) ?? stored;
}
