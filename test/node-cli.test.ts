import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLI_CWD, CLI_START_FAILED, childPath, claudeBinCandidates, nodeCli, pathKey, planSpawn, quoteCmdArg, resolveClaudeBin, windowsExtensions } from "../src/node-cli";

const set = (...paths: string[]) => {
  const s = new Set(paths);
  return (p: string): boolean => s.has(p);
};

test("resolveClaudeBin on Windows: claude.exe before claude.cmd on PATH, Path key, quoted entries", () => {
  const env = { Path: 'C:\\nowhere;"C:\\Tools";C:\\Users\\me\\AppData\\Roaming\\npm', PATHEXT: ".COM;.EXE;.BAT;.CMD" };
  assert.equal(resolveClaudeBin("claude", env, set("C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd"), "win32", "C:\\Users\\me"), "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd");
  assert.equal(resolveClaudeBin("claude", env, set("C:\\Tools\\claude.exe", "C:\\Tools\\claude.cmd"), "win32", "C:\\Users\\me"), "C:\\Tools\\claude.exe");
  // a name with an extension is not given another one
  assert.equal(resolveClaudeBin("claude.cmd", env, set("C:\\Tools\\claude.cmd"), "win32", "C:\\Users\\me"), "C:\\Tools\\claude.cmd");
  // explicit paths pass through, either slash
  assert.equal(resolveClaudeBin("D:\\apps\\claude.exe", env, () => false, "win32"), "D:\\apps\\claude.exe");
});

test("resolveClaudeBin on Windows: falls back to the native installer and the npm folder", () => {
  const env = { PATH: "C:\\Windows", USERPROFILE: "C:\\Users\\me", APPDATA: "C:\\Users\\me\\AppData\\Roaming" };
  assert.deepEqual(claudeBinCandidates("C:\\ignored", "win32", env), ["C:\\Users\\me\\.local\\bin\\claude.exe", "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd"]);
  assert.equal(resolveClaudeBin("claude", env, set("C:\\Users\\me\\.local\\bin\\claude.exe"), "win32"), "C:\\Users\\me\\.local\\bin\\claude.exe");
  assert.equal(resolveClaudeBin("claude", env, set("C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd"), "win32"), "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd");
  assert.equal(resolveClaudeBin("claude", env, () => false, "win32"), "claude");
});

test("resolveClaudeBin on macOS/Linux: never tries Windows extensions", () => {
  const seen: string[] = [];
  resolveClaudeBin("claude", { PATH: "/a:/b", PATHEXT: ".EXE" }, (p) => (seen.push(p), false), "darwin", "/Users/me");
  assert.ok(seen.includes("/a/claude") && seen.includes("/b/claude") && seen.includes("/Users/me/.local/bin/claude"));
  assert.ok(!seen.some((p) => /\.(exe|cmd)$/.test(p)));
});

test("windowsExtensions and pathKey", () => {
  assert.deepEqual(windowsExtensions({ PATHEXT: ".COM;.EXE;.BAT;.CMD;.PS1" }), [".exe", ".cmd", ".com", ".bat", ".ps1"]);
  assert.deepEqual(windowsExtensions({}), [".exe", ".cmd", ".com", ".bat"]);
  assert.equal(pathKey({ Path: "x" }, "win32"), "Path");
  assert.equal(pathKey({}, "win32"), "Path");
  assert.equal(pathKey({ Path: "x" }, "darwin"), "PATH");
});

test("childPath: adds the command's folder and the usual Node folders after the app's PATH", () => {
  const p = childPath("/usr/bin:/bin:/usr/sbin:/sbin", "/Users/me/.npm-global/bin/claude", "darwin", {}, "/Users/me", () => ["v18.2.0", "v22.10.1", "v9.9.9", ".cache"]);
  const parts = p.split(":");
  assert.deepEqual(parts.slice(0, 4), ["/usr/bin", "/bin", "/usr/sbin", "/sbin"]);
  for (const d of ["/Users/me/.npm-global/bin", "/opt/homebrew/bin", "/usr/local/bin", "/Users/me/.local/bin", "/Users/me/.nvm/versions/node/v22.10.1/bin"]) assert.ok(parts.includes(d), d);
  assert.equal(new Set(parts).size, parts.length, "no duplicates");
  // a bare (unresolved) name adds no folder of its own; an existing entry is not repeated
  assert.equal(childPath("/opt/homebrew/bin", "claude", "linux", {}, "/h", () => []).split(":").filter((d) => d === "/opt/homebrew/bin").length, 1);
  const w = childPath("C:\\Windows", "C:\\Users\\me\\AppData\\Roaming\\npm\\claude.cmd", "win32", { ProgramFiles: "C:\\Program Files" }, "C:\\Users\\me", () => []);
  assert.deepEqual(w.split(";"), ["C:\\Windows", "C:\\Users\\me\\AppData\\Roaming\\npm", "C:\\Program Files\\nodejs"]);
});

test("planSpawn: plain spawn except for a Windows .cmd", () => {
  const argv = ["-p", "--mcp-config", '{"mcpServers":{}}', "--system-prompt", "line 1\nline 2"];
  assert.deepEqual(planSpawn("/usr/local/bin/claude", argv, "darwin", {}, () => true), { command: "/usr/local/bin/claude", args: argv });
  assert.deepEqual(planSpawn("C:\\x\\claude.exe", argv, "win32", {}, () => true), { command: "C:\\x\\claude.exe", args: argv });
});

test("planSpawn for npm's claude.cmd: the package's native exe, else node + cli.js, without a shell", () => {
  const npm = "C:\\Users\\me\\AppData\\Roaming\\npm";
  const pkg = `${npm}\\node_modules\\@anthropic-ai\\claude-code`;
  const argv = ["-p", "--mcp-config", '{"mcpServers":{}}'];
  assert.deepEqual(planSpawn(`${npm}\\claude.cmd`, argv, "win32", {}, set(`${pkg}\\bin\\claude.exe`)), { command: `${pkg}\\bin\\claude.exe`, args: argv });
  const env = { Path: "C:\\Program Files\\nodejs" };
  assert.deepEqual(planSpawn(`${npm}\\claude.cmd`, argv, "win32", env, set(`${pkg}\\cli.js`, "C:\\Program Files\\nodejs\\node.exe")), {
    command: "C:\\Program Files\\nodejs\\node.exe",
    args: [`${pkg}\\cli.js`, ...argv],
  });
});

test("planSpawn shell fallback: system prompt goes to a file, every argument escaped for cmd.exe", () => {
  const argv = ["-p", "--tools", "", "--mcp-config", '{"mcpServers":{}}', "--system-prompt", "line 1\nline 2 & 100%"];
  let written = "";
  const plan = planSpawn("C:\\odd\\claude.cmd", argv, "win32", { ComSpec: "C:\\Windows\\system32\\cmd.exe" }, () => false, (c) => ((written = c), "C:\\tmp\\sys.txt"));
  assert.equal(written, "line 1\nline 2 & 100%");
  assert.equal(plan.command, "C:\\Windows\\system32\\cmd.exe");
  assert.equal(plan.windowsVerbatimArguments, true);
  assert.equal(plan.tempFile, "C:\\tmp\\sys.txt");
  assert.deepEqual(plan.args.slice(0, 3), ["/d", "/s", "/c"]);
  const line = plan.args[3] ?? "";
  assert.ok(!line.includes("\n"));
  assert.ok(line.includes("--system-prompt-file") && !line.includes("line 1"));
  // no unescaped cmd metacharacter survives inside the outer quotes
  const inner = line.slice(1, -1).replace(/\^./g, "");
  assert.doesNotMatch(inner, /[&|<>()%!^"]/);
  // the JSON reaches node intact once cmd has removed both levels of carets
  const once = (s: string): string => s.replace(/\^(.)/g, "$1");
  assert.equal(once(once(quoteCmdArg('{"mcpServers":{}}'))), '"{\\"mcpServers\\":{}}"');
  assert.equal(once(once(quoteCmdArg(""))), '""');
});

const unix = process.platform !== "win32";

test("nodeCli: runs in the fixed empty folder, passes argv untouched, feeds stdin", { skip: !unix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-fake-claude-"));
  try {
    const bin = join(dir, "claude");
    // prints the folder it runs in, then each argument on its own line, then stdin
    writeFileSync(bin, '#!/bin/sh\npwd -P\nfor a in "$@"; do printf "[%s]\\n" "$a"; done\ncat\n');
    chmodSync(bin, 0o755);
    const res = await nodeCli(bin, ["-p", "--tools", "", '{"mcpServers":{}}', "x"], "the note", 10_000);
    assert.equal(res.code, 0);
    assert.equal(res.stdout, `${realpathSync(CLI_CWD)}\n[-p]\n[--tools]\n[]\n[{"mcpServers":{}}]\n[x]\nthe note`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nodeCli: a command that exists but cannot start is not reported as missing", { skip: !unix }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "sl-fake-claude-"));
  try {
    const bin = join(dir, "claude");
    writeFileSync(bin, "#!/nonexistent/interpreter\n");
    chmodSync(bin, 0o755);
    await assert.rejects(nodeCli(bin, [], "", 10_000), (e: NodeJS.ErrnoException) => e.code === CLI_START_FAILED && e.message.includes(bin));
    await assert.rejects(nodeCli(join(dir, "missing", "claude"), [], "", 10_000), (e: NodeJS.ErrnoException) => e.code === "ENOENT");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
