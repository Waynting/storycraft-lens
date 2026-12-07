/**
 * The one prompt the plugin sends: rate the tension of every paragraph, then write a short summary.
 * The plugin owns segmentation and counting; the model only scores and summarises.
 */
import { type Lang } from "./lang";
import type { Paragraph } from "./segment";

/** summary length the prompt asks for: characters for Chinese, words for English */
export const SUMMARY_TARGET = { zh: { min: 50, max: 100 }, en: { min: 30, max: 60 } } as const;

const ZH_SYSTEM = (script: "繁體中文" | "簡體中文"): string => `你是敘事編輯。讀完整篇後做兩件事：
1. 為每一段打「張力」分數 1–5。張力＝讀者「想知道接下來會怎樣」的程度：1 = 靜態背景、解說或評論；2 = 平穩敘述；3 = 有事情在發生；4 = 衝突、懸念或情緒升高；5 = 高潮或最大懸念。分數跟著讀者的感受走，不要跟著段落長度走；整篇要用到不只一種分數。
2. 寫 summary，${SUMMARY_TARGET.zh.min}–${SUMMARY_TARGET.zh.max} 字，兩句話：第一句說整篇張力的形狀（哪裡升、哪裡掉），第二句指出最該修的一處並寫 ¶編號。只診斷，不示範改寫。
只輸出 JSON：{"paragraphs":[{"p":1,"t":2},…],"summary":"…"}。paragraphs 每段恰好一筆，依段落編號排序，只能用送進來的編號。summary 用${script}。不要輸出其他文字。`;

const EN_SYSTEM = `You are a narrative editor. Read the whole piece, then do two things:
1. Rate the tension of every paragraph from 1 to 5. Tension = how much the reader wants to know what happens next: 1 = static background, exposition or commentary; 2 = steady narration; 3 = something is happening; 4 = conflict, suspense or rising emotion; 5 = climax or maximum suspense. Follow the reader's feeling, not paragraph length; use more than one score across the piece.
2. Write a summary of ${SUMMARY_TARGET.en.min}–${SUMMARY_TARGET.en.max} words in two sentences: first the shape of the tension across the piece (where it rises, where it drops), then the one place that most needs work, cited as ¶number. Diagnose only; do not rewrite.
Output JSON only: {"paragraphs":[{"p":1,"t":2},…],"summary":"…"}. Exactly one entry per paragraph, ordered by paragraph number, using only the numbers given. Write the summary in English. No other text.`;

export function systemPrompt(lang: Lang): string {
  if (lang === "en") return EN_SYSTEM;
  return ZH_SYSTEM(lang === "zh-Hans" ? "簡體中文" : "繁體中文");
}

const ZH_RELATIVE = (script: "繁體中文" | "簡體中文"): string => `你是敘事編輯。讀完整篇後做兩件事：
1. 比較最後列出的每一組段落，判斷哪一段的張力比較高。張力＝讀者「想知道接下來會怎樣」的程度。每組寫成「a>b」（a 的張力較高）、「a<b」（b 較高）或「a=b」（差不多），a、b 是段落編號。跟著讀者的感受走，不要跟著段落長度走；真的差不多才寫「=」。每一組都要回答，照列出的順序。
2. 寫 summary，${SUMMARY_TARGET.zh.min}–${SUMMARY_TARGET.zh.max} 字，兩句話：第一句說整篇張力的形狀（哪裡升、哪裡掉），第二句指出最該修的一處並寫 ¶編號。只診斷，不示範改寫。
只輸出 JSON：{"comparisons":["1<2","1=3",…],"summary":"…"}。summary 用${script}。不要輸出其他文字。`;

const EN_RELATIVE = `You are a narrative editor. Read the whole piece, then do two things:
1. For each pair of paragraphs listed at the end, say which one has more tension. Tension = how much the reader wants to know what happens next. Write each answer as "a>b" (a has more tension), "a<b" (b has more) or "a=b" (about the same), with a and b the paragraph numbers. Follow the reader's feeling, not paragraph length; write "=" only when they really are about the same. Answer every pair, in the order given.
2. Write a summary of ${SUMMARY_TARGET.en.min}–${SUMMARY_TARGET.en.max} words in two sentences: first the shape of the tension across the piece (where it rises, where it drops), then the one place that most needs work, cited as ¶number. Diagnose only; do not rewrite.
Output JSON only: {"comparisons":["1<2","1=3",…],"summary":"…"}. Write the summary in English. No other text.`;

/** The system prompt for relative scoring: compare listed pairs of paragraphs (see relative.ts). */
export function relativeSystemPrompt(lang: Lang): string {
  if (lang === "en") return EN_RELATIVE;
  return ZH_RELATIVE(lang === "zh-Hans" ? "簡體中文" : "繁體中文");
}

/** The note as in buildUserMessage, followed by the pairs to compare, one per line. */
export function buildRelativeUserMessage(paragraphs: Paragraph[], pairs: [number, number][], lang: Lang, totalWords: number, scopeNote?: string): string {
  const zh = lang !== "en";
  const head = zh ? `## 要比較的段落（共 ${pairs.length} 組）` : `## Pairs to compare (${pairs.length})`;
  return `${buildUserMessage(paragraphs, lang, totalWords, scopeNote)}\n\n${head}\n${pairs.map(([a, b]) => `${a} vs ${b}`).join("\n")}`;
}

export function buildUserMessage(paragraphs: Paragraph[], lang: Lang, totalWords: number, scopeNote?: string): string {
  const zh = lang !== "en";
  const lines: string[] = [];
  lines.push(zh ? `共 ${paragraphs.length} 段、${totalWords} 字${scopeNote ? `；${scopeNote}` : ""}。` : `${paragraphs.length} paragraphs, ${totalWords} words${scopeNote ? `; ${scopeNote}` : ""}.`);
  lines.push("");
  let lastSectionKey = "";
  for (const p of paragraphs) {
    const key = `${p.section ?? ""}\u0000${p.subsection ?? ""}`;
    if (p.scene_break_before) lines.push(zh ? "── 場景分隔線 ──" : "── scene break ──", "");
    if (key !== lastSectionKey) {
      const label = p.section === null ? (zh ? "（無小節）" : "(no section)") : p.subsection ? `${p.section} › ${p.subsection}` : p.section;
      lines.push(`[section] ${label}`, "");
      lastSectionKey = key;
    }
    lines.push(`¶${p.p}`);
    lines.push(p.text);
    if (p.has_image) {
      const n = Math.max(1, p.images.length);
      lines.push(zh ? (p.caption ? `（附圖 ${n} 張；圖說：「${p.caption}」）` : `（附圖 ${n} 張，無圖說）`) : p.caption ? `(${n} image${n > 1 ? "s" : ""}; caption: "${p.caption}")` : `(${n} image${n > 1 ? "s" : ""}, no caption)`);
    }
    lines.push("");
  }
  return lines.join("\n").trimEnd();
}

/** Appended to the user message on the retry, so the model knows what was wrong with its first answer. */
export function retryFeedback(lang: Lang, error: string, relative = false): string {
  if (relative) {
    return lang === "en"
      ? `\n\n## Problem with the previous reply\nThe previous reply failed the format check: ${error}. Reply again with the complete JSON object, one answer per listed pair, and nothing else.`
      : `\n\n## 上一次輸出的問題\n上一次的輸出沒有通過格式檢查：${error}。請重新輸出完整的 JSON，列出的每一組都要回答，不要有其他文字。`;
  }
  return lang === "en"
    ? `\n\n## Problem with the previous reply\nThe previous reply failed the format check: ${error}. Reply again with the complete JSON object, one entry per paragraph, and nothing else.`
    : `\n\n## 上一次輸出的問題\n上一次的輸出沒有通過格式檢查：${error}。請重新輸出完整的 JSON，每段一筆，不要有其他文字。`;
}
