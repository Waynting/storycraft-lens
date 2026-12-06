/**
 * Text helpers shared by segmentation, word counting and summary clipping.
 * All counting is done by the plugin, never by the LLM (dev doc §1).
 */

/** Remove markdown syntax that should not count as prose. */
export function stripMarkdown(text: string): string {
  return text
    .replace(/!\[\[[^\]]*\]\]/g, "") // ![[embed]]
    .replace(/!\[[^\]]*\]\((?:\\.|[^()\\]|\([^()]*\))*\)/g, "") // ![alt](url)
    .replace(/\[\[([^\]|]*)\|([^\]]*)\]\]/g, "$2") // [[target|alias]] -> alias
    .replace(/\[\[([^\]]*)\]\]/g, "$1") // [[target]] -> target
    .replace(/\[([^\]]*)\]\((?:\\.|[^()\\]|\([^()]*\))*\)/g, "$1") // [text](url) -> text
    .replace(/`+/g, "")
    .replace(/\*\*|~~|==/g, "")
    .replace(/\*/g, "")
    .replace(/^\s{0,3}(?:[-*+]|\d+[.)])\s+/gm, "") // list bullets
    .replace(/^\s{0,3}>\s?/gm, "") // blockquote marker
    .replace(/^#{1,6}\s+/gm, "") // heading marker
    .replace(/%%[^%]*%%/g, ""); // obsidian comments
}

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}々〇]/gu;
const LATIN_RUN_RE = /[A-Za-z0-9]+(?:['’.\-][A-Za-z0-9]+)*/g;

/**
 * Word count for mixed Chinese / Latin prose:
 * each CJK character counts as one, each run of Latin letters or digits counts as one.
 * Punctuation and whitespace never count.
 */
export function countWords(text: string): number {
  const t = stripMarkdown(text).normalize("NFKC");
  const cjk = t.match(CJK_RE)?.length ?? 0;
  const latin = t.match(LATIN_RUN_RE)?.length ?? 0;
  return cjk + latin;
}

/** Length in Unicode code points (what a reader would call "字"). */
export function charLength(text: string): number {
  return Array.from(text).length;
}
