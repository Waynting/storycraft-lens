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
