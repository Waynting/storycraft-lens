/**
 * 64-bit FNV-1a over the UTF-8 bytes of a string, returned as 16 hex chars.
 * Pure TS so the same function runs in Node scripts and in the Obsidian renderer.
 * Used only for change detection (settle), never for security.
 */
const FNV_OFFSET = 0xcbf29ce484222325n;
const FNV_PRIME = 0x100000001b3n;
const MASK64 = 0xffffffffffffffffn;

export function fnv1a64(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let h = FNV_OFFSET;
  for (const b of bytes) {
    h ^= BigInt(b);
    h = (h * FNV_PRIME) & MASK64;
  }
  return h.toString(16).padStart(16, "0");
}
