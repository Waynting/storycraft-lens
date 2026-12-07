/**
 * Build-time switches. esbuild replaces `process.env.STORYCRAFT_CLAUDE_CLI` with a string literal
 * (see esbuild.config.mjs), so a branch on it is folded away in the bundle; under tsx (tests and
 * scripts) the real environment variable is read.
 *
 * The published build leaves the "Your Claude Code" engine out: it needs child_process and fs,
 * which the community directory flags for every user, and it rides the user's own Claude plan.
 * `STORYCRAFT_CLAUDE_CLI=1 npm run build` (or `npm run build:cli`) includes it for personal use.
 */
export function claudeCliEngine(): boolean {
  return process.env.STORYCRAFT_CLAUDE_CLI === "1";
}
