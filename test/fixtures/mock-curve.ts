import type { Segmented } from "../../src/segment";

/** A well-formed curve reply for any segmented note: rises to a peak two thirds in, then falls. */
export function mockCurve(seg: Segmented): { paragraphs: { p: number; t: number }[]; summary: string } {
  const n = seg.paragraphs.length;
  const peak = Math.max(1, Math.round(n * 0.66));
  return {
    paragraphs: seg.paragraphs.map((p) => ({ p: p.p, t: p.p <= peak ? 1 + Math.round((4 * (p.p - 1)) / Math.max(1, peak - 1)) : Math.max(1, 5 - Math.round((4 * (p.p - peak)) / Math.max(1, n - peak))) })),
    summary: "張力從平緩的開場逐步升到三分之二處的高點，再快速落回。最該修的是 ¶1 的靜態介紹。",
  };
}
