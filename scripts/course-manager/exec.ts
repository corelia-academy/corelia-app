import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export interface CmdOutput {
  exitOk: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Finds an executable across `PATH` and common Windows portable install directories.
 */
export function findExecutable(names: readonly string[]): string | null {
  const searchDirs: string[] = [];
  const pathVar = process.env.PATH ?? "";
  for (const part of pathVar.split(path.delimiter)) {
    if (part.trim()) searchDirs.push(part.trim());
  }

  if (process.platform === "win32") {
    const extras = [
      "H:\\packages\\bin",
      process.env.APPDATA ? path.join(process.env.APPDATA, "npm") : "",
      process.env.USERPROFILE ? path.join(process.env.USERPROFILE, ".local", "bin") : "",
      process.env.LOCALAPPDATA
        ? path.join(process.env.LOCALAPPDATA, "Programs", "Ollama")
        : "",
    ].filter(Boolean);
    for (const extra of extras) {
      if (!searchDirs.includes(extra)) searchDirs.push(extra);
    }
  }

  for (const dir of searchDirs) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        if (fs.statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // ignore missing candidate
      }
    }
  }
  return null;
}

export function runWithTimeout(
  exe: string,
  args: readonly string[],
  timeoutMs: number,
): CmdOutput {
  return runCmd(exe, args, undefined, undefined, timeoutMs);
}

/**
 * On timeout `spawnSync` kills only the direct child (`cmd` for `.cmd` wrappers), so the real CLI and
 * its helpers keep running: they hold temp files open and, for model CLIs, keep spending quota.
 * Windows keeps the dead parent's PID in `ParentProcessId`, so the tree can still be walked; the
 * creation-time filter skips unrelated processes that inherited a reused PID.
 * POSIX re-parents orphans to init, so they cannot be found this way; there they are left running.
 */
function killOrphanedDescendants(rootPid: number, startedAt: Date): void {
  if (process.platform !== "win32") return;
  const since = startedAt.toISOString();
  const script = [
    `$since = [datetime]::Parse('${since}').ToUniversalTime().AddSeconds(-1)`,
    "function Stop-Tree([int]$ParentId) {",
    "  Get-CimInstance Win32_Process -Filter \"ParentProcessId=$ParentId\" |",
    "    Where-Object { $_.CreationDate.ToUniversalTime() -ge $since } |",
    "    ForEach-Object { Stop-Tree $_.ProcessId; Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }",
    "}",
    `Stop-Tree ${rootPid}`,
  ].join("\n");
  // SilentlyContinue only covers a process that exits between the query and the kill.
  spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    stdio: "ignore",
    timeout: 30_000,
    windowsHide: true,
  });
}

/**
 * Runs a binary or `.cmd`/`.bat` wrapper with optional working directory, stdin payload, and hard timeout.
 *
 * stdout/stderr go to temp files instead of pipes: some CLIs (e.g. `codex exec`) start background
 * processes that inherit the output handles and outlive the CLI itself. With pipes, `spawnSync`
 * waits for every holder to close them and only returns at the timeout; with files it returns as
 * soon as the direct child exits.
 */
export function runCmd(
  exe: string,
  args: readonly string[],
  cwd?: string,
  stdinData?: string,
  timeoutMs = 60_000,
): CmdOutput {
  const ext = path.extname(exe).toLowerCase();
  const isBatch = process.platform === "win32" && (ext === ".cmd" || ext === ".bat");

  const command = isBatch ? "cmd" : exe;
  const cmdArgs = isBatch ? ["/C", exe, ...args] : [...args];

  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-cmd-"));
  const outPath = path.join(outDir, "stdout");
  const errPath = path.join(outDir, "stderr");
  const outFd = fs.openSync(outPath, "w");
  const errFd = fs.openSync(errPath, "w");
  const startedAt = new Date();
  let res: ReturnType<typeof spawnSync>;
  try {
    res = spawnSync(command, cmdArgs, {
      cwd,
      input: stdinData,
      stdio: ["pipe", outFd, errFd],
      timeout: timeoutMs,
      windowsHide: true,
    });
  } finally {
    fs.closeSync(outFd);
    fs.closeSync(errFd);
  }

  const errCode = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = errCode === "ETIMEDOUT";
  if (timedOut && typeof res.pid === "number" && res.pid > 0) {
    killOrphanedDescendants(res.pid, startedAt);
  }

  const stdout = fs.readFileSync(outPath, "utf8");
  const capturedErr = fs.readFileSync(errPath, "utf8");
  try {
    fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 3 });
  } catch (err) {
    // A background process started by the CLI (not a timeout leftover) may still hold the files
    // open, and Windows refuses the deletion; the files live in the OS temp dir, so leaving them is harmless.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EBUSY" && code !== "EPERM") throw err;
  }
  const stderr = res.error && !timedOut ? `${capturedErr}\n${res.error.message}`.trim() : capturedErr;

  return {
    exitOk: !timedOut && !res.error && res.status === 0,
    exitCode: res.status,
    stdout,
    stderr,
    timedOut,
  };
}
