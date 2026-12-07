import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { instantCurve } from "../src/instant";
import { DEFAULT_INSTANT_CONFIG, type HttpFn } from "../src/provider";
import { runReview } from "../src/review";
import { segment } from "../src/segment";

const here = dirname(fileURLToPath(import.meta.url));
const khiva = readFileSync(join(here, "fixtures", "khiva.md"), "utf8");
const khivaEn = readFileSync(join(here, "fixtures", "khiva-en.md"), "utf8");

/** the local qwen3.5:9b curves of 2026-12-06, the reference the cue-based curve is compared with */
const REF = { zh: "2222223323233323222244322233334332", en: "2122223323334433222244322333234332" };

function spearman(a: number[], b: number[]): number {
  const rank = (v: number[]): number[] => {
    const s = v.map((x, i) => ({ x, i })).sort((p, q) => p.x - q.x);
    const r = new Array<number>(v.length);
    let i = 0;
    while (i < s.length) {
      let j = i;
      while (j + 1 < s.length && s[j + 1]!.x === s[i]!.x) j++;
      const avg = (i + j) / 2 + 1;
      for (let k = i; k <= j; k++) r[s[k]!.i] = avg;
      i = j + 1;
    }
    return r;
  };
  const ra = rank(a);
  const rb = rank(b);
  const n = a.length;
  const ma = ra.reduce((x, y) => x + y, 0) / n;
  const mb = rb.reduce((x, y) => x + y, 0) / n;
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (ra[i]! - ma) * (rb[i]! - mb);
    da += (ra[i]! - ma) ** 2;
    db += (rb[i]! - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

const mean = (v: number[]): number => v.reduce((a, b) => a + b, 0) / v.length;

for (const [name, md, lang] of [
  ["zh", khiva, "zh-Hant"],
  ["en", khivaEn, "en"],
] as const) {
  test(`instantCurve (${name}): every paragraph scored, several levels used, conflict scenes above the exposition`, () => {
    const seg = segment(md);
    const curve = instantCurve(seg.paragraphs, lang);
    assert.equal(curve.points.length, 34);
    assert.deepEqual(curve.missing, []);
    const tension = curve.points.map((p) => p.tension);
    assert.ok(new Set(tension).size >= 3, `levels used: ${tension.join("")}`);
    // ¶1–6 are an encyclopedia-style introduction; ¶21–22 and ¶30–31 are the "money" confrontations
    const intro = mean(tension.slice(0, 6));
    const conflicts = mean([tension[20]!, tension[21]!, tension[29]!, tension[30]!]);
    assert.ok(conflicts > intro + 1, `conflict scenes ${conflicts.toFixed(2)} should be well above the intro ${intro.toFixed(2)} (${tension.join("")})`);
    assert.ok(curve.summary.includes("¶"));
    assert.ok(curve.warnings.some((w) => /cues/.test(w)));
    const rho = spearman(tension, REF[name].split("").map(Number));
    console.log(`  instant ${name}: ${tension.join("")}  spearman vs 9b ${rho.toFixed(2)}`);
    assert.ok(rho > 0.3, `spearman vs the 9b curve ${rho.toFixed(2)} should be clearly positive`);
  });
}

test("instantCurve: a one-paragraph note gets a middle score; an empty list is empty", () => {
  const seg = segment("Just one paragraph, nothing else.");
  const curve = instantCurve(seg.paragraphs, "en");
  assert.deepEqual(curve.points, [{ p: 1, tension: 3 }]);
  assert.deepEqual(instantCurve([], "en").points, []);
});

test("runReview with the instant engine makes no request and returns a v2 snapshot in milliseconds", async () => {
  const http: HttpFn = async () => {
    throw new Error("must not be called");
  };
  const snap = await runReview({ note: "khiva.md", markdown: khiva, scope: "note", cfg: DEFAULT_INSTANT_CONFIG, http });
  assert.equal(snap.provider, "instant");
  assert.equal(snap.model, "cues-v1");
  assert.equal(snap.curve?.points.length, 34);
  assert.equal(snap.usage.input_tokens, 0);
  assert.equal(snap.cost_usd, 0);
  assert.equal(snap.lang, "zh-Hant");
  assert.ok(snap.duration_ms < 2000);
});
