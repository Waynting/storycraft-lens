/**
 * Language of a note, detected from its characters. It decides which prompt is sent and which
 * language the summary comes back in. Pure TS: shared by Node scripts and the plugin.
 */
export type Lang = "zh-Hant" | "zh-Hans" | "en";

const HAN_RE = /\p{Script=Han}/gu;
const LATIN_WORD_RE = /[A-Za-z]+(?:['’-][A-Za-z]+)*/g;
/** common characters that exist in only one of the two Chinese scripts */
const HANS_ONLY = "这说们国时会对为个么过与开还发经来样见现东车马门长问间给让头书点体几实";
const HANT_ONLY = "這說們國時會對為個麼過與開還發經來樣見現東車馬門長問間給讓頭書點體幾實";

/** Drop text that is Latin but not prose: URLs, e-mail addresses, link targets, embeds, inline code. */
function proseOnly(text: string): string {
  return text
    .replace(/!?\[\[[^\]]*\]\]/g, " ") // [[wikilink]] / ![[embed]]: file names, not prose
    .replace(/\]\((?:\\.|[^()\\]|\([^()]*\))*\)/g, "] ") // [text](url) -> keep text, drop url
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+/gi, " ")
    .replace(/\S+@\S+\.\S+/g, " ");
}

/**
 * Chinese unless Latin words outnumber Han characters. A Han character is compared with a whole
 * Latin word (not with letters), and URLs / link targets are ignored, so a short Chinese paragraph
 * with a few English names or a link stays Chinese.
 */
export function detectLanguage(text: string): Lang {
  const prose = proseOnly(text);
  const han = prose.match(HAN_RE)?.length ?? 0;
  if (han === 0) return "en";
  const latinWords = prose.match(LATIN_WORD_RE)?.length ?? 0;
  if (latinWords > han) return "en";
  let hans = 0;
  let hant = 0;
  for (const ch of prose) {
    if (HANS_ONLY.includes(ch)) hans++;
    else if (HANT_ONLY.includes(ch)) hant++;
  }
  return hans > hant ? "zh-Hans" : "zh-Hant";
}

const KANA_RE = /[\p{Script=Hiragana}\p{Script=Katakana}]/gu;
/** letters that are neither Han nor plain ASCII: Hangul, Cyrillic, Arabic, Thai, accented Latin… */
const OTHER_LETTER_RE = /[^\P{L}A-Za-z\p{Script=Han}]/gu;
/** the commonest English function words; they make up a quarter or more of any English prose */
const EN_FUNCTION_WORDS = new Set("the and of to a in is it that was i for on with as you he she we they at be this but not his her my me had have are were from by".split(" "));

/**
 * Whether the prompts fit this note: only Chinese and English have one. detectLanguage still picks
 * the closest prompt for anything else (Japanese → Chinese, French → English); this says it is a guess.
 * Japanese is told apart by its kana, other scripts by their letters, other Latin-script languages
 * by the near absence of English function words.
 */
export function isSupportedLanguage(text: string): boolean {
  const prose = proseOnly(text);
  const han = prose.match(HAN_RE)?.length ?? 0;
  const kana = prose.match(KANA_RE)?.length ?? 0;
  const latinWords = prose.match(LATIN_WORD_RE) ?? [];
  const asciiLetters = latinWords.reduce((n, w) => n + w.length, 0);
  const other = (prose.match(OTHER_LETTER_RE)?.length ?? 0) - kana;
  const letters = han + kana + asciiLetters + other;
  if (letters === 0) return true;
  // a few kana (a quoted name, a ノ in a title) do not make a Chinese note Japanese
  if (kana >= 10 && kana >= (han + kana) * 0.1) return false;
  if (other > letters * 0.2) return false;
  if (detectLanguage(text) === "en" && latinWords.length >= 30) {
    const fn = latinWords.filter((w) => EN_FUNCTION_WORDS.has(w.toLowerCase())).length;
    if (fn < latinWords.length * 0.08) return false;
  }
  return true;
}
