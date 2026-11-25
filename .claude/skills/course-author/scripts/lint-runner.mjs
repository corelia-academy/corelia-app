// .claude/skills/course-author/scripts/lint-runner.mjs
// Shared fail-closed runner for course-author lint & helper scripts (Node and Deno).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_TIMEOUT_MS = 60_000;
const WARNING_PREFIX = "cảnh báo ";
const ERROR_LINE_REGEX = /^([A-Za-z0-9._-]+): ([^:\r\n]+): (.+)$/;

function summarizeOutputLines(stdout, stderr, maxLines = 10) {
  const combined = `${stdout}\n${stderr}`;
  return combined
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, maxLines)
    .join("\n");
}

function buildRuntimeArgs(scriptPath, args) {
  const isDeno =
    typeof Deno !== "undefined" ||
    (typeof process.execPath === "string" && process.execPath.toLowerCase().includes("deno"));
  return isDeno ? ["run", "-A", "--no-config", scriptPath, ...args] : [scriptPath, ...args];
}

function execScript(scriptPath, args = [], options = {}) {
  const timeoutMs =
    typeof options.timeoutMs === "number" && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  if (!scriptPath || !fs.existsSync(scriptPath)) {
    return {
      spawned: false,
      error: `Không tìm thấy script: ${scriptPath || "(trống)"}`,
      stdout: "",
      stderr: "",
      preview: "",
    };
  }

  const cmdArgs = buildRuntimeArgs(scriptPath, args);
  const res = spawnSync(process.execPath, cmdArgs, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: timeoutMs,
    ...(options.cwd ? { cwd: options.cwd } : {}),
  });

  const stdout = (res.stdout ?? "").toString();
  const stderr = (res.stderr ?? "").toString();
  const preview = summarizeOutputLines(stdout, stderr, 10);
  const name = path.basename(scriptPath);

  if (res.error) {
    const timedOut = res.error.code === "ETIMEDOUT";
    const base = timedOut
      ? `Script ${name} vượt quá timeout (${timeoutMs}ms)`
      : `Không chạy được ${name}: ${res.error.message}`;
    return {
      spawned: false,
      error: preview ? `${base}: ${preview}` : base,
      stdout,
      stderr,
      preview,
    };
  }

  return {
    spawned: true,
    exitCode: res.status,
    signal: res.signal,
    stdout,
    stderr,
    preview,
  };
}

/**
 * Runs a helper script (`labels.mjs`, etc.) and fails closed on missing script, timeout, spawn error, or exit != 0.
 */
export function runScript(scriptPath, args = [], options = {}) {
  const r = execScript(scriptPath, args, options);
  if (!r.spawned) {
    return { ok: false, error: r.error };
  }
  if (r.exitCode !== 0) {
    const codeLabel = r.exitCode !== null ? String(r.exitCode) : String(r.signal ?? "khác 0");
    const msg = `Script ${path.basename(scriptPath)} thất bại (exit ${codeLabel})`;
    return { ok: false, error: r.preview ? `${msg}: ${r.preview}` : msg };
  }
  return { ok: true, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Runs a lint script and parses `<id>: <rule>: <detail>` lines from stdout + stderr.
 * Fails closed (`ok: false`) if missing, timeout, spawn error, or exit != 0 with 0 parsed error lines.
 */
export function runLintScript(scriptPath, args = [], options = {}) {
  const r = execScript(scriptPath, args, options);
  if (!r.spawned) {
    return { ok: false, error: r.error };
  }

  const problems = new Map();
  const lines = [];
  const combined = `${r.stdout}\n${r.stderr}`;
  for (const rawLine of combined.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith(WARNING_PREFIX)) continue;
    const match = trimmed.match(ERROR_LINE_REGEX);
    if (!match) continue;
    const id = match[1];
    const msg = `${match[2]}: ${match[3]}`;
    const list = problems.get(id);
    if (list) list.push(msg);
    else problems.set(id, [msg]);
    lines.push(`${id}: ${msg}`);
  }

  if (r.exitCode === 0) {
    return { ok: true, problems: new Map(), lines: [] };
  }

  if (problems.size > 0) {
    return { ok: true, problems, lines };
  }

  const codeLabel = r.exitCode !== null ? String(r.exitCode) : String(r.signal ?? "khác 0");
  const msg = `Lint script ${path.basename(scriptPath)} thất bại (exit ${codeLabel})`;
  return { ok: false, error: r.preview ? `${msg}: ${r.preview}` : msg };
}
