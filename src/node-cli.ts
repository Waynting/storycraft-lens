/**
 * CliRunner on Node's child_process, for Obsidian (desktop, which exposes Node) and the Day 0 script.
 * Finds the `claude` command even when the app's PATH lacks the user's shell PATH (macOS apps
 * started from Finder get /usr/bin:/bin:/usr/sbin:/sbin), on macOS, Linux and Windows.
 */
import { spawn } from "child_process";
import { existsSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from "fs";
import { homedir, tmpdir } from "os";
import { join, posix, win32 } from "path";
import type { CliResult, CliRunner } from "./claude-cli";
import { clearTimer, setTimer } from "./timers";

type Exists = (p: string) => boolean;
type ListDir = (p: string) => string[];

function pathLib(platform: NodeJS.Platform): typeof posix {
  return platform === "win32" ? win32 : posix;
}

/** the PATH variable's key: Windows keeps it as "Path" and a copied env object is case-sensitive */
export function pathKey(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  if (platform !== "win32") return "PATH";
  return Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "Path";
}

/** places the Claude Code installer and package managers put the command */
export function claudeBinCandidates(home: string = homedir(), platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string[] {
  if (platform === "win32") {
    const out = [win32.join(env.USERPROFILE || home, ".local", "bin", "claude.exe")];
    if (env.APPDATA) out.push(win32.join(env.APPDATA, "npm", "claude.cmd"));
    return out;
  }
  return [join(home, ".local", "bin", "claude"), join(home, ".claude", "local", "claude"), "/opt/homebrew/bin/claude", "/usr/local/bin/claude"];
}

/** Windows file extensions to try for a bare name: .exe, then .cmd, then the rest of PATHEXT */
export function windowsExtensions(env: NodeJS.ProcessEnv): string[] {
  const fromEnv = (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.startsWith("."));
  return [...new Set([".exe", ".cmd", ...fromEnv])];
}

/**
 * An explicit path is used as is; a bare name is looked up on PATH and in the usual places.
 * On Windows a name without an extension is tried as name.exe, name.cmd and the other PATHEXT
 * extensions. Returns the name itself when nothing is found (spawn then fails with ENOENT).
 */
export function resolveClaudeBin(
  setting: string,
  env: NodeJS.ProcessEnv = process.env,
  exists: Exists = existsSync,
  platform: NodeJS.Platform = process.platform,
  home: string = homedir(),
): string {
  const name = setting.trim() || "claude";
  if (name.includes("/") || name.includes("\\")) return name;
  const p = pathLib(platform);
  const isWin = platform === "win32";
  const names = isWin && !p.extname(name) ? windowsExtensions(env).map((ext) => name + ext) : [name];
  const dirs = (env[pathKey(env, platform)] ?? "").split(p.delimiter);
  for (const dir of dirs) {
    if (!dir) continue;
    // Windows PATH entries may be quoted
    const d = isWin ? dir.replace(/^"(.*)"$/, "$1") : dir;
    for (const n of names) {
      const full = p.join(d, n);
      if (exists(full)) return full;
    }
  }
  for (const c of claudeBinCandidates(home, platform, env)) {
    if (name !== "claude" && p.basename(c, p.extname(c)) !== name) continue;
    if (exists(c)) return c;
  }
  return name;
}

/**
 * The child's PATH: the app's PATH plus the folder of the resolved command and the usual Node
 * folders, so an npm-installed `claude` (a `#!/usr/bin/env node` script) finds `node` even under
 * the minimal PATH an app started from Finder gets. Existing entries keep their order and come first.
 */
export function childPath(
  current: string | undefined,
  resolvedBin: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
  listDir: ListDir = safeReaddir,
): string {
  const p = pathLib(platform);
  const extra: string[] = [];
  if (p.isAbsolute(resolvedBin)) extra.push(p.dirname(resolvedBin));
  if (platform === "win32") {
    if (env.ProgramFiles) extra.push(win32.join(env.ProgramFiles, "nodejs"));
    if (env.APPDATA) extra.push(win32.join(env.APPDATA, "npm"));
    if (env.NVM_SYMLINK) extra.push(env.NVM_SYMLINK);
  } else {
    if (env.NVM_BIN) extra.push(env.NVM_BIN);
    extra.push("/opt/homebrew/bin", "/usr/local/bin", posix.join(home, ".local", "bin"), posix.join(home, ".volta", "bin"));
    // nvm without its shell hook: the newest installed version
    const nvmRoot = posix.join(home, ".nvm", "versions", "node");
    const newest = listDir(nvmRoot)
      .filter((v) => /^v\d+/.test(v))
      .sort((a, b) => compareVersions(b, a))[0];
    if (newest) extra.push(posix.join(nvmRoot, newest, "bin"));
  }
  const parts = (current ?? "").split(p.delimiter).filter(Boolean);
  const seen = new Set(parts.map((d) => (platform === "win32" ? d.toLowerCase() : d)));
  for (const d of extra) {
    const key = platform === "win32" ? d.toLowerCase() : d;
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(d);
  }
  return parts.join(p.delimiter);
}

function compareVersions(a: string, b: string): number {
  const pa = a.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = b.replace(/^v/, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** How to start the resolved command. Only a Windows .cmd/.bat needs more than `spawn(bin, argv)`. */
export interface SpawnPlan {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
  /** a temporary file the plan wrote (the system prompt for cmd.exe); delete it when the child exits */
  tempFile?: string;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** one argument for `cmd.exe /d /s /c "…"` running a batch file (the cross-spawn method: MSVCRT quoting, then ^-escaping twice because %* is parsed again) */
export function quoteCmdArg(arg: string): string {
  let a = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1");
  a = `"${a}"`;
  return a.replace(CMD_META, "^$1").replace(CMD_META, "^$1");
}

/**
 * Windows cannot spawn a .cmd without a shell, and cmd.exe mangles newlines, quotes and braces in
 * argv. So for an npm `claude.cmd`, prefer what it would run: the package's native claude.exe, or
 * node with the package's cli.js. Only when neither is found go through cmd.exe, with the system
 * prompt moved to a file (`--system-prompt-file`) and every argument escaped.
 */
export function planSpawn(
  bin: string,
  argv: string[],
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  exists: Exists = existsSync,
  writeTemp: (content: string) => string = writeTempPrompt,
): SpawnPlan {
  if (platform !== "win32" || !/\.(cmd|bat)$/i.test(bin)) return { command: bin, args: argv };
  const dir = win32.dirname(bin);
  const pkg = win32.join(dir, "node_modules", "@anthropic-ai", "claude-code");
  const nativeExe = win32.join(pkg, "bin", "claude.exe");
  if (exists(nativeExe)) return { command: nativeExe, args: argv };
  const cliJs = win32.join(pkg, "cli.js");
  if (exists(cliJs)) {
    const node = [win32.join(dir, "node.exe"), resolveClaudeBin("node.exe", env, exists, "win32", env.USERPROFILE ?? ""), env.ProgramFiles ? win32.join(env.ProgramFiles, "nodejs", "node.exe") : ""].find(
      (n) => win32.isAbsolute(n) && exists(n),
    );
    if (node) return { command: node, args: [cliJs, ...argv] };
  }
  const args = [...argv];
  let tempFile: string | undefined;
  const i = args.indexOf("--system-prompt");
  if (i >= 0 && i + 1 < args.length) {
    tempFile = writeTemp(args[i + 1] ?? "");
    args.splice(i, 2, "--system-prompt-file", tempFile);
  }
  const line = [bin.replace(CMD_META, "^$1"), ...args.map(quoteCmdArg)].join(" ");
  return { command: env.ComSpec || env.COMSPEC || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`], windowsVerbatimArguments: true, tempFile };
}

/** a fixed empty folder the CLI runs in, so no project's CLAUDE.md, MCP servers or settings apply, however Obsidian was started */
export const CLI_CWD = join(tmpdir(), "storycraft-lens-cli");

export function ensureCliCwd(): string {
  try {
    mkdirSync(CLI_CWD, { recursive: true });
    return CLI_CWD;
  } catch {
    return tmpdir();
  }
}

function writeTempPrompt(content: string): string {
  const file = join(ensureCliCwd(), `system-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`);
  writeFileSync(file, content, "utf8");
  return file;
}

/** the error code nodeCli rejects with when the command exists but could not be started (not "ENOENT", which means not installed) */
export const CLI_START_FAILED = "CLAUDE_START_FAILED";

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
    const resolved = resolveClaudeBin(bin, env);
    const key = pathKey(env);
    env[key] = childPath(env[key], resolved, process.platform, env);
    let plan: SpawnPlan;
    try {
      plan = planSpawn(resolved, argv, process.platform, env);
    } catch (e) {
      reject(e instanceof Error ? e : new Error(String(e)));
      return;
    }
    const cleanup = (): void => {
      if (!plan.tempFile) return;
      try {
        unlinkSync(plan.tempFile);
      } catch {
        // already gone
      }
    };
    const child = spawn(plan.command, plan.args, { env, cwd: ensureCliCwd(), stdio: ["pipe", "pipe", "pipe"], windowsVerbatimArguments: plan.windowsVerbatimArguments, windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const timer = setTimer(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      cleanup();
      reject(new CliTimeoutError(Math.round(timeoutMs / 60000)));
    }, timeoutMs);
    child.stdout.on("data", (c: Buffer) => out.push(c));
    child.stderr.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      cleanup();
      // ENOENT for a file that exists: its interpreter is missing (an npm script without `node` on PATH)
      if (e.code === "ENOENT" && pathLib(process.platform).isAbsolute(plan.command) && existsSync(plan.command)) {
        const wrapped = new Error(
          `${plan.command} was found but could not be started (${e.code}). If Claude Code was installed with npm, it needs Node.js; install the native Claude Code or put the full path of a working claude in the plugin settings`,
        ) as NodeJS.ErrnoException;
        wrapped.code = CLI_START_FAILED;
        reject(wrapped);
        return;
      }
      reject(e);
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      cleanup();
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") });
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(stdin);
  });
