/**
 * Build-time switches. esbuild replaces `process.env.STORYCRAFT_CLAUDE_CLI` with a string literal
 * (see esbuild.config.mjs), so a branch on it is folded away in the bundle; under tsx (tests and
 * scripts) the real environment variable is read.
 *
 * The "Your Claude Code" engine is in the normal build (`npm run build`, the release). It needs
 * child_process and fs, which the community directory lists as warnings, and it runs on the user's
 * own Claude plan, so it is opt-in: the default engine is Instant. `STORYCRAFT_CLAUDE_CLI=0`
 * (`npm run build:lite`) leaves the engine and those imports out of main.js.
 */
export function claudeCliEngine(): boolean {
  return process.env.STORYCRAFT_CLAUDE_CLI !== "0";
}
