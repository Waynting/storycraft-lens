/**
 * CliRunner on Node's child_process, for Obsidian (desktop, which exposes Node) and the Day 0 script.
 * Finds the `claude` command even when the app's PATH lacks the user's shell PATH.
 */
import { spawn } from "child_process";
import { existsSync } from "fs";
import { homedir } from "os";
import { delimiter, join } from "path";
import type { CliResult, CliRunner } from "./claude-cli";

/** places the Claude Code installer and package managers put the command */
export function claudeBinCandidates(home: string = homedir()): string[] {
  return [join(home, ".local", "bin", "claude"), join(home, ".claude", "local", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
}

/** An explicit path is used as is; a bare name is looked up on PATH and in the usual places. */
export function resolveClaudeBin(setting: string, env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): string {
  const name = setting.trim() || "claude";
  if (name.includes("/") || name.includes("\\")) return name;
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, name);
    if (exists(p)) return p;
  }
  for (const p of claudeBinCandidates()) if (exists(p)) return p;
  return name;
}

export class CliTimeoutError extends Error {
  constructor(minutes: number) {
    super(`Claude Code gave no reply within ${minutes} minutes`);
    this.name = "TimeoutError";
  }
}

export const nodeCli: CliRunner = (bin, argv, stdin, timeoutMs) =>
  new Promise<CliResult>((resolve, reject) => {
    const env = { ...process.env };
    // a `claude` started from inside Claude Code would refuse to nest; this call is headless and independent
    delete env.CLAUDECODE;
    delete env.CLAUDE_CODE_ENTRYPOINT;
    const child = spawn(resolveClaudeBin(bin), argv, { env, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      reject(new CliTimeoutError(Math.round(timeoutMs / 60000)));
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
