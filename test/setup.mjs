/**
 * Loaded by `npm test` (node --import tsx --import ./test/setup.mjs --test …), after tsx.
 * Points every `import … from "obsidian"` at test/stubs/obsidian.ts, for both import and require
 * (tsx compiles the .ts sources to CommonJS). Tests only: esbuild never reads this file and keeps
 * "obsidian" external, and tsc still type-checks against the real obsidian.d.ts.
 */
import { registerHooks } from "node:module";

// The suite exercises the full local build, Claude Code engine included (src/build-flags.ts reads
// this at call time, so a test can clear it to check the published build).
process.env.STORYCRAFT_CLAUDE_CLI ??= "1";

if (typeof registerHooks !== "function") {
  throw new Error(`test/setup.mjs needs module.registerHooks (Node 22.15+ or 23.5+); this is Node ${process.versions.node}`);
}

const stub = new URL("./stubs/obsidian.ts", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "obsidian") return { url: stub, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
