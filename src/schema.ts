/**
 * Curve schema, in two forms that must stay in sync:
 *  - parseCurveReply: runtime validation of what the model returned (hand-written; a schema
 *    library would be most of the bundle for this one shape)
 *  - JSON schema: sent as `output_config.format` (Anthropic) or `format` (Ollama) so decoding is constrained.
 *    Restrictions for the API: every object has additionalProperties:false and lists all keys in
 *    `required`; no min/max; enums are scalars only.
 */

export interface CurveReply {
  paragraphs: { p: number; t: number }[];
  summary: string;
}

export type CurveParse = { success: true; data: CurveReply } | { success: false; error: { path: string; message: string } };

/** A finite number, or a string that is one (local models sometimes quote their numbers). */
function toNumber(v: unknown): number | null {
  if (typeof v === "number") return Number.isFinite(v) ? v : null;
  if (typeof v === "string" && /^\s*[+-]?(?:\d+(?:\.\d*)?|\.\d+)\s*$/.test(v)) return Number(v);
  return null;
}

function describe(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (typeof v === "string") return `string ${JSON.stringify(v.length > 20 ? `${v.slice(0, 20)}…` : v)}`;
  return typeof v;
}

/**
 * Check a parsed reply against the curve shape. Numeric strings are accepted for `p` and `t`;
 * extra keys are ignored. The first problem found is returned as `path: message`, which is fed
 * back to the model on the retry.
 */
export function parseCurveReply(raw: unknown): CurveParse {
  const fail = (path: string, message: string): CurveParse => ({ success: false, error: { path, message } });
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("root", `expected an object, received ${describe(raw)}`);
  const obj = raw as Record<string, unknown>;
  if (!Array.isArray(obj.paragraphs)) return fail("paragraphs", `expected an array, received ${describe(obj.paragraphs)}`);
  const paragraphs: CurveReply["paragraphs"] = [];
  for (const [i, item] of obj.paragraphs.entries()) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return fail(`paragraphs.${i}`, `expected an object, received ${describe(item)}`);
    const pt = item as Record<string, unknown>;
    const p = toNumber(pt.p);
    if (p === null) return fail(`paragraphs.${i}.p`, `expected a number, received ${describe(pt.p)}`);
    if (!Number.isInteger(p)) return fail(`paragraphs.${i}.p`, `expected an integer, received ${p}`);
    const t = toNumber(pt.t);
    if (t === null) return fail(`paragraphs.${i}.t`, `expected a number, received ${describe(pt.t)}`);
    paragraphs.push({ p, t });
  }
  if (typeof obj.summary !== "string") return fail("summary", `expected a string, received ${describe(obj.summary)}`);
  return { success: true, data: { paragraphs, summary: obj.summary } };
}

export const CURVE_JSON_SCHEMA: Record<string, unknown> = {
  type: "object",
  properties: {
    paragraphs: {
      type: "array",
      items: {
        type: "object",
        properties: { p: { type: "integer" }, t: { type: "integer", enum: [1, 2, 3, 4, 5] } },
        required: ["p", "t"],
        additionalProperties: false,
      },
    },
    summary: { type: "string" },
  },
  required: ["paragraphs", "summary"],
  additionalProperties: false,
};
