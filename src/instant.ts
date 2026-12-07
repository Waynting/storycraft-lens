/**
 * The "instant" engine: a rough tension curve from text cues alone, no model, no download, a few
 * milliseconds. In the spirit of Reagan et al. 2016 (lexicon + window) and Boyd et al. 2020
 * (function-word categories), but with small hand-written cue lists so nothing needs a licence.
 * It is a draft for people who have no engine configured; the summary says so.
 */
import type { Lang } from "./lang";
import type { Paragraph } from "./segment";
import { stripMarkdown } from "./text";
import type { Curve } from "./validate";

export const INSTANT_MODEL = "cues-v1";

interface Cues {
  /** action, danger, conflict, strong feeling: raises tension */
  arousal: string[];
  /** turns and refusals: raises tension a little */
  conflict: string[];
  /** background, facts, explanation: lowers tension */
  exposition: string[];
  /** the narrator stepping back to comment: lowers tension */
  reflection: string[];
}

const ZH: Cues = {
  arousal: ["突然", "忽然", "瞬間", "立刻", "馬上", "衝", "跑", "追", "逃", "喊", "叫", "吼", "哭", "驚", "嚇", "怕", "恐懼", "緊張", "慌", "急", "危險", "衝擊", "拒絕", "搶", "抓", "拉", "推", "打", "撞", "摔", "痛", "血", "死", "吵", "罵", "生氣", "憤怒", "不開心", "不爽", "糟", "怎麼辦", "錢", "纏", "圍", "盯", "爆發", "衝突", "威脅", "掙扎", "沉默", "顫", "敲", "砰", "碎", "斷", "迷路", "來不及", "終於", "竟然", "居然", "沒想到", "不理解", "格格不入", "訝異"],
  conflict: ["但", "卻", "不過", "然而", "偏偏", "不", "沒", "別", "無法", "不能"],
  exposition: ["位於", "始建", "建於", "世紀", "公里", "公尺", "介紹", "歷史", "著名", "列入", "遺產", "首都", "人口", "面積", "稱為", "名為", "出自", "翻譯", "著作", "數學", "一般", "通常", "大多", "平均", "每天", "制度", "文化", "傳統", "說明", "資料", "維基", "提供", "可以", "預設", "約", "大約"],
  reflection: ["我覺得", "我想", "我認為", "反思", "回想", "回憶", "羨慕", "意義", "對我來說", "總是", "人生", "某部分", "或許", "也許", "大概", "原來", "其實", "深信", "總有一天"],
};

const EN: Cues = {
  arousal: ["suddenly", "sudden", "rushed", "rush", "ran", "run", "chase", "chased", "grab", "grabbed", "snatch", "snatched", "shout", "shouted", "shouting", "scream", "screamed", "cried", "cry", "fear", "afraid", "scared", "danger", "dangerous", "panic", "urgent", "hurry", "refuse", "refused", "stop", "hit", "struck", "fight", "fought", "angry", "anger", "furious", "upset", "shock", "shocked", "crowd", "crowded", "crowding", "surround", "surrounded", "stared", "money", "demand", "demanded", "threat", "silence", "silent", "dark", "blood", "dead", "death", "pain", "tense", "nervous", "worry", "worried", "hard", "fuck", "finally", "nobody", "empty", "cryptic", "warning"],
  conflict: ["but", "however", "yet", "instead", "except", "although", "though", "never", "nothing", "not", "without", "no"],
  exposition: ["located", "founded", "century", "history", "historic", "heritage", "capital", "population", "kilometres", "kilometers", "km", "built", "known", "called", "named", "inscribed", "region", "translated", "treatise", "mathematician", "generally", "usually", "typically", "introduces", "default", "free", "provided", "about", "roughly"],
  reflection: ["i think", "i feel", "i believe", "reflect", "remember", "memory", "envy", "envied", "meaning", "for me", "travel is", "childhood", "perhaps", "maybe", "certain that", "one day"],
};

const OPEN_QUOTES = /[「『“"]/g;
const PUNCT = /[！？!?…⋯]/g;
const SENTENCE_END = /[。！？!?.]+/;

interface Features {
  arousal: number;
  conflict: number;
  exposition: number;
  reflection: number;
  dialogue: number;
  punct: number;
  shortness: number;
}

function countCues(text: string, cues: string[], zh: boolean): number {
  let n = 0;
  if (zh) {
    for (const cue of cues) {
      let at = text.indexOf(cue);
      while (at !== -1) {
        n++;
        at = text.indexOf(cue, at + cue.length);
      }
    }
    return n;
  }
  const lower = text.toLowerCase();
  const words = lower.split(/[^a-z']+/).filter(Boolean);
  const counts = new Map<string, number>();
  for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
  for (const cue of cues) {
    if (cue.includes(" ")) {
      let at = lower.indexOf(cue);
      while (at !== -1) {
        n++;
        at = lower.indexOf(cue, at + cue.length);
      }
    } else {
      n += counts.get(cue) ?? 0;
      // simple plurals / past tense not in the list
      n += counts.get(`${cue}s`) ?? 0;
    }
  }
  return n;
}

function features(para: Paragraph, lang: Lang): Features {
  const zh = lang !== "en";
  const text = stripMarkdown(para.text).replace(/\s+/g, " ").trim();
  const cues = zh ? ZH : EN;
  const units = Math.max(20, zh ? (text.match(/\p{Script=Han}/gu)?.length ?? 0) : text.split(/\s+/).filter(Boolean).length);
  const per100 = 100 / units;
  const sentences = Math.max(1, text.split(SENTENCE_END).filter((s) => s.trim().length > 0).length);
  return {
    arousal: countCues(text, cues.arousal, zh) * per100,
    conflict: countCues(text, cues.conflict, zh) * per100,
    exposition: countCues(text, cues.exposition, zh) * per100,
    reflection: countCues(text, cues.reflection, zh) * per100,
    dialogue: (text.match(OPEN_QUOTES)?.length ?? 0) * per100,
    punct: (text.match(PUNCT)?.length ?? 0) * per100,
    shortness: -Math.log(units / sentences),
  };
}

function zscores(values: number[]): number[] {
  const n = values.length;
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const sd = Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / n);
  return sd > 1e-9 ? values.map((v) => (v - mean) / sd) : values.map(() => 0);
}

const WEIGHTS: Record<keyof Features, number> = { arousal: 1.0, conflict: 0.5, dialogue: 0.6, punct: 0.4, shortness: 0.4, exposition: -0.9, reflection: -0.5 };

/** Raw composite score per paragraph before smoothing; exported for tests and tuning. */
export function instantScores(paragraphs: Paragraph[], lang: Lang): number[] {
  const feats = paragraphs.map((p) => features(p, lang));
  const keys = Object.keys(WEIGHTS) as (keyof Features)[];
  const z = Object.fromEntries(keys.map((k) => [k, zscores(feats.map((f) => f[k]))])) as Record<keyof Features, number[]>;
  const raw = paragraphs.map((_, i) => keys.reduce((acc, k) => acc + WEIGHTS[k] * (z[k][i] as number), 0));
  // a light 1-2-1 smoothing: one paragraph's cue count is a noisy signal, a neighbourhood is less so
  return raw.map((v, i) => {
    const prev = raw[i - 1];
    const next = raw[i + 1];
    let sum = 2 * v;
    let w = 2;
    if (prev !== undefined) {
      sum += prev;
      w++;
    }
    if (next !== undefined) {
      sum += next;
      w++;
    }
    return sum / w;
  });
}

function scale(scores: number[]): number[] {
  const min = Math.min(...scores);
  const max = Math.max(...scores);
  if (max - min < 1e-9) return scores.map(() => 3);
  return scores.map((s) => 1 + Math.round((4 * (s - min)) / (max - min)));
}

function summarise(points: { p: number; tension: number }[], lang: Lang): string {
  const sorted = [...points].sort((a, b) => b.tension - a.tension || a.p - b.p);
  const peaks = sorted.slice(0, 2).map((x) => `¶${x.p}`);
  const low = sorted[sorted.length - 1];
  if (lang === "en") return `Rough curve from text cues, no model: tension peaks around ${peaks.join(" and ")}, lowest at ¶${low?.p ?? 1}. Add Ollama, Claude Code or an API key in the settings for a model's reading.`;
  const hans = lang === "zh-Hans";
  return hans
    ? `文字线索粗估，没有模型：张力最高在 ${peaks.join("、")}，最低在 ¶${low?.p ?? 1}。到设置里接上 Ollama、Claude Code 或 API key，可得模型的判断。`
    : `文字線索粗估，沒有模型：張力最高在 ${peaks.join("、")}，最低在 ¶${low?.p ?? 1}。到設定裡接上 Ollama、Claude Code 或 API key，可得模型的判斷。`;
}

export function instantCurve(paragraphs: Paragraph[], lang: Lang): Curve {
  if (paragraphs.length === 0) return { points: [], summary: "", missing: [], warnings: [] };
  const tension = scale(instantScores(paragraphs, lang));
  const points = paragraphs.map((p, i) => ({ p: p.p, tension: tension[i] as number }));
  return { points, summary: summarise(points, lang), missing: [], warnings: ["rough curve from text cues, not a model"] };
}
