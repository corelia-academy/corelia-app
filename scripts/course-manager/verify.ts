import fs from "node:fs";
import { isBuiltin } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  extractMarkdownCodeBlocks,
  extractVisibleMarkdownFields,
} from "../../.claude/skills/course-author/scripts/code-blocks.mjs";
import { runLintScript } from "../../.claude/skills/course-author/scripts/lint-runner.mjs";
import {
  parseVerificationMarkdown,
  readVerificationJson,
  sha256File,
  sha256Text,
  VERIFICATION_SCHEMA_VERSION,
  writeVerificationJson,
} from "../../.claude/skills/course-author/scripts/verification-lib.mjs";
import { findExecutable, runCmd } from "./exec.ts";
import type { VerifyCheck, VerifyReport } from "./types.ts";

export interface VerifyDepsInstallResult {
  ok: boolean;
  error?: string;
  installed?: Record<string, string>;
}

export type NpmDepsInstaller = (
  verifyDepsDir: string,
  packages: readonly { name: string; spec: string }[],
) => VerifyDepsInstallResult;

export interface VerifyLessonOptions {
  installNpmDeps?: NpmDepsInstaller;
}

interface VerifyDepsContext {
  verifyDepsDir: string;
  installer: NpmDepsInstaller;
}

const VALID_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/;
const SPECIFIER_UNSAFE_RE = /[\s;&|$<>()"`'\\]/;

const MAX_FILL_COMBOS = 2000;
export const TIER2_HEADING = "## Tầng 2";
const RUST_EXTERNAL_CODES = new Set([
  "E0405",
  "E0412",
  "E0422",
  "E0423",
  "E0425",
  "E0432",
  "E0433",
  "E0463",
  "E0531",
  "E0532",
  "E0583",
]);
const RUST_UNCODED_UNRESOLVED_RE =
  /^error:\s+cannot find (?:attribute|derive macro|macro)\b.*\bin this scope\b/i;

function normCode(s: string): string {
  return s.replace(/\r\n/g, "\n").trim();
}

export function classifyRustcOutput(
  output: string,
): { kind: "not_run_rust"; codes: string[]; modules: string[] } | { kind: "fail"; detail: string } {
  const codes: string[] = [];
  const unresolvedNames = new Set<string>();
  let unresolvedCount = 0;
  let hasNonExternalError = false;

  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    const codeErr = trimmed.match(/^error\[(E\d+)\]:(.*)$/);
    if (codeErr) {
      const code = codeErr[1];
      if (!RUST_EXTERNAL_CODES.has(code)) {
        hasNonExternalError = true;
      } else {
        unresolvedCount += 1;
        codes.push(code);
        for (const m of codeErr[2].matchAll(/`([^`]+)`/g)) {
          unresolvedNames.add(m[1]);
        }
      }
      continue;
    }
    if (/^error(?:\[[^\]]+\])?:/i.test(trimmed)) {
      if (
        /^error:\s+aborting due to \d+ previous error/i.test(trimmed) ||
        /^error:\s+could not compile/i.test(trimmed)
      ) {
        continue;
      }
      if (RUST_UNCODED_UNRESOLVED_RE.test(trimmed)) {
        unresolvedCount += 1;
        for (const m of trimmed.matchAll(/`([^`]+)`/g)) {
          unresolvedNames.add(m[1]);
        }
      } else {
        hasNonExternalError = true;
      }
    }
  }

  if (unresolvedCount > 0 && !hasNonExternalError) {
    return { kind: "not_run_rust", codes: [...new Set(codes)], modules: [...unresolvedNames] };
  }

  return {
    kind: "fail",
    detail: `rustc lỗi: ${output.trim().slice(0, 400)}`,
  };
}

const TS2307_MODULE_RE =
  /TS2307:\s*Cannot find module (?:'([^\r\n]+?)'(?=\s+or its corresponding type declarations|\s*$|\.)|"([^\r\n]+?)"(?=\s+or its corresponding type declarations|\s*$|\.))/g;

const TS7016_MODULE_RE =
  /TS7016:\s*Could not find a declaration file for module (?:'([^\r\n]+?)'|"([^\r\n]+?)")(?=\.|;|\s|$)/g;

const TS_UNRESOLVED_CASCADE_CODES = new Set([
  "TS7006",
  "TS7018",
  "TS7019",
  "TS7031",
  "TS7034",
  "TS7053",
]);

function extractModulesByRegex(output: string, re: RegExp): string[] {
  const modules = new Set<string>();
  const globalRe = new RegExp(re.source, re.flags.includes("g") ? re.flags : `${re.flags}g`);
  for (const m of output.matchAll(globalRe)) {
    const mod = m[1] ?? m[2];
    if (mod) modules.add(mod);
  }
  return [...modules];
}

export function extractTs2307Modules(output: string): string[] {
  return extractModulesByRegex(output, TS2307_MODULE_RE);
}

export function extractTs7016Modules(output: string): string[] {
  return extractModulesByRegex(output, TS7016_MODULE_RE);
}

function collectTscErrorCodes(output: string): string[] {
  return [...output.matchAll(/\berror\s+(TS\d+)\s*:/g)].map((m) => m[1]);
}

export function classifyTscOutput(
  output: string,
): { kind: "not_run_ts2307"; modules: string[] } | { kind: "fail"; detail: string } {
  const codeMatches = collectTscErrorCodes(output);
  if (codeMatches.length > 0 && codeMatches.every((code) => code === "TS2307")) {
    return { kind: "not_run_ts2307", modules: extractTs2307Modules(output) };
  }
  return {
    kind: "fail",
    detail: `tsc lỗi: ${output.trim().slice(0, 400)}`,
  };
}

function findTscExecutable(repoRoot: string): string | null {
  const tscLocal = path.join(
    repoRoot,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "tsc.cmd" : "tsc",
  );
  return fs.existsSync(tscLocal) ? tscLocal : findExecutable(["tsc.cmd", "tsc"]);
}

export function classifyNpmSpecifier(
  specifier: string,
):
  | { kind: "relative"; raw: string }
  | { kind: "invalid"; raw: string }
  | { kind: "npm"; pkgName: string } {
  const raw = specifier.trim();
  if (!raw) return { kind: "invalid", raw: specifier };
  if (raw.startsWith(".") || raw.startsWith("/")) {
    return { kind: "relative", raw };
  }
  if (SPECIFIER_UNSAFE_RE.test(raw)) {
    return { kind: "invalid", raw };
  }
  if (isBuiltin(raw)) {
    return { kind: "npm", pkgName: "@types/node" };
  }
  if (raw.startsWith("node:")) {
    return { kind: "invalid", raw };
  }
  let pkgName: string;
  if (raw.startsWith("@")) {
    const parts = raw.split("/");
    if (parts.length < 2 || !parts[0] || !parts[1]) {
      return { kind: "invalid", raw };
    }
    pkgName = `${parts[0]}/${parts[1]}`;
  } else {
    pkgName = raw.split("/")[0];
  }
  if (pkgName.length > 214 || pkgName.includes("..") || !VALID_NPM_PKG_RE.test(pkgName)) {
    return { kind: "invalid", raw };
  }
  return { kind: "npm", pkgName };
}

function readVerifyDepsManifest(verifyDepsDir: string): {
  name?: string;
  private?: boolean;
  dependencies: Record<string, string>;
} {
  const pkgPath = path.join(verifyDepsDir, "package.json");
  if (!fs.existsSync(pkgPath)) {
    return { name: "cm-verify-deps", private: true, dependencies: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
      name?: string;
      private?: boolean;
      dependencies?: Record<string, unknown>;
    };
    const deps: Record<string, string> = {};
    if (parsed.dependencies && typeof parsed.dependencies === "object") {
      for (const [k, v] of Object.entries(parsed.dependencies)) {
        if (typeof v === "string" && v.trim()) {
          deps[k] = v.trim();
        }
      }
    }
    return {
      name: typeof parsed.name === "string" ? parsed.name : "cm-verify-deps",
      private: parsed.private ?? true,
      dependencies: deps,
    };
  } catch {
    return { name: "cm-verify-deps", private: true, dependencies: {} };
  }
}

function getInstalledPackageVersion(verifyDepsDir: string, pkgName: string): string | null {
  const pkgJsonPath = path.join(verifyDepsDir, "node_modules", ...pkgName.split("/"), "package.json");
  if (!fs.existsSync(pkgJsonPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8")) as { version?: unknown };
    return typeof parsed.version === "string" && parsed.version.trim() ? parsed.version.trim() : null;
  } catch {
    return null;
  }
}

function pinPackageVersions(verifyDepsDir: string, versions: Record<string, string>): void {
  if (Object.keys(versions).length === 0) return;
  fs.mkdirSync(verifyDepsDir, { recursive: true });
  const manifest = readVerifyDepsManifest(verifyDepsDir);
  for (const [name, ver] of Object.entries(versions)) {
    manifest.dependencies[name] = ver.replace(/^[~^]/, "");
  }
  fs.writeFileSync(
    path.join(verifyDepsDir, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
    "utf8",
  );
}

export function defaultNpmDepsInstaller(
  verifyDepsDir: string,
  packages: readonly { name: string; spec: string }[],
): VerifyDepsInstallResult {
  const npmExe = findExecutable(["npm.cmd", "npm"]);
  if (!npmExe) {
    return { ok: false, error: "Không tìm thấy `npm` trong PATH." };
  }
  for (const pkg of packages) {
    const baseName = pkg.name;
    if (!VALID_NPM_PKG_RE.test(baseName) || SPECIFIER_UNSAFE_RE.test(pkg.spec)) {
      return { ok: false, error: `Tên package không hợp lệ: '${pkg.spec}'` };
    }
  }
  fs.mkdirSync(verifyDepsDir, { recursive: true });
  const pkgJsonPath = path.join(verifyDepsDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    fs.writeFileSync(
      pkgJsonPath,
      `${JSON.stringify({ name: "cm-verify-deps", private: true, dependencies: {} }, null, 2)}\n`,
      "utf8",
    );
  }
  const out = runCmd(
    npmExe,
    [
      "install",
      "--save-exact",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefix",
      verifyDepsDir,
      ...packages.map((p) => p.spec),
    ],
    verifyDepsDir,
    undefined,
    90_000,
  );
  if (out.timedOut) {
    return { ok: false, error: "npm install vượt quá timeout" };
  }
  if (!out.exitOk) {
    const msg = (out.stderr || out.stdout).trim().replace(/\s+/g, " ").slice(0, 300);
    return { ok: false, error: msg || `npm install thoát mã ${out.exitCode ?? -1}` };
  }
  const manifest = readVerifyDepsManifest(verifyDepsDir);
  const installed: Record<string, string> = {};
  for (const pkg of packages) {
    const ver =
      getInstalledPackageVersion(verifyDepsDir, pkg.name) ??
      manifest.dependencies[pkg.name]?.replace(/^[~^]/, "");
    if (ver) installed[pkg.name] = ver;
  }
  return { ok: true, installed };
}

function ensurePackagesInstalled(
  verifyDepsDir: string,
  specifiers: readonly string[],
  installer: NpmDepsInstaller,
): { ok: true; resolved: Record<string, string> } | { ok: false; reason: string } {
  const relativeSpecs: string[] = [];
  const invalidSpecs: string[] = [];
  const pkgNames = new Set<string>();

  for (const spec of specifiers) {
    const cls = classifyNpmSpecifier(spec);
    if (cls.kind === "relative") relativeSpecs.push(cls.raw);
    else if (cls.kind === "invalid") invalidSpecs.push(cls.raw);
    else pkgNames.add(cls.pkgName);
  }

  if (invalidSpecs.length > 0) {
    return {
      ok: false,
      reason: `Tên package npm không hợp lệ (${invalidSpecs.join(", ")})`,
    };
  }
  if (relativeSpecs.length > 0) {
    return {
      ok: false,
      reason: `Không resolve được module tương đối ngoài môi trường cô lập (TS2307: ${relativeSpecs.join(", ")})`,
    };
  }

  const manifest = readVerifyDepsManifest(verifyDepsDir);
  const resolved: Record<string, string> = {};
  const toInstall: Array<{ name: string; spec: string }> = [];
  const newlyPinned: Record<string, string> = {};

  for (const pkgName of pkgNames) {
    const pinned = manifest.dependencies[pkgName]?.replace(/^[~^]/, "");
    const diskVer = getInstalledPackageVersion(verifyDepsDir, pkgName);
    if (diskVer) {
      const ver = pinned || diskVer;
      resolved[pkgName] = ver;
      if (!pinned) newlyPinned[pkgName] = diskVer;
    } else {
      toInstall.push({ name: pkgName, spec: pinned ? `${pkgName}@${pinned}` : pkgName });
    }
  }
  if (Object.keys(newlyPinned).length > 0) {
    pinPackageVersions(verifyDepsDir, newlyPinned);
  }

  if (toInstall.length > 0) {
    const res = installer(verifyDepsDir, toInstall);
    if (!res.ok) {
      return {
        ok: false,
        reason: `Không cài được package verify (${toInstall.map((p) => p.name).join(", ")}): ${res.error || "lỗi không xác định"}`,
      };
    }
    const postManifest = readVerifyDepsManifest(verifyDepsDir);
    const toPin: Record<string, string> = {};
    for (const pkg of toInstall) {
      const ver =
        res.installed?.[pkg.name] ??
        getInstalledPackageVersion(verifyDepsDir, pkg.name) ??
        postManifest.dependencies[pkg.name]?.replace(/^[~^]/, "");
      if (ver) {
        const clean = ver.replace(/^[~^]/, "");
        resolved[pkg.name] = clean;
        toPin[pkg.name] = clean;
      }
    }
    if (Object.keys(toPin).length > 0) {
      pinPackageVersions(verifyDepsDir, toPin);
    }
  }

  return { ok: true, resolved };
}

function linkVerifyDepsNodeModules(tmpDir: string, verifyDepsDir: string | undefined): void {
  if (!verifyDepsDir) return;
  const depsNm = path.join(verifyDepsDir, "node_modules");
  if (!fs.existsSync(depsNm)) return;
  const linkPath = path.join(tmpDir, "node_modules");
  if (fs.existsSync(linkPath)) return;
  fs.symlinkSync(depsNm, linkPath, process.platform === "win32" ? "junction" : "dir");
}

function unlinkVerifyDepsNodeModules(tmpDir: string): void {
  const linkPath = path.join(tmpDir, "node_modules");
  try {
    const st = fs.lstatSync(linkPath);
    if (st.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
    }
  } catch {
    // link absent or already removed
  }
}

function collectUsedPinnedDeps(sources: readonly string[], verifyDepsDir: string | undefined): string[] {
  if (!verifyDepsDir) return [];
  const manifest = readVerifyDepsManifest(verifyDepsDir);
  const found = new Map<string, string>();
  const importRe = /\b(?:from|import)\s+['"]([^'"]+)['"]|\brequire\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const src of sources) {
    for (const m of src.matchAll(importRe)) {
      const spec = m[1] || m[2];
      if (!spec) continue;
      const cls = classifyNpmSpecifier(spec);
      if (cls.kind !== "npm") continue;
      const ver =
        manifest.dependencies[cls.pkgName] ??
        getInstalledPackageVersion(verifyDepsDir, cls.pkgName);
      if (ver) {
        found.set(cls.pkgName, ver.replace(/^[~^]/, ""));
      }
    }
  }
  return [...found.entries()].map(([name, ver]) => `${name}@${ver}`);
}

function classifyUntypedInstalledModules(
  output: string,
  verifyDepsDir: string | undefined,
): string[] {
  if (!verifyDepsDir) return [];
  const codes = collectTscErrorCodes(output);
  if (
    codes.length === 0 ||
    !codes.every(
      (c) => c === "TS7016" || c === "TS2307" || TS_UNRESOLVED_CASCADE_CODES.has(c),
    )
  ) {
    return [];
  }
  const ts7016Mods = extractTs7016Modules(output);
  if (ts7016Mods.length === 0) return [];
  const manifest = readVerifyDepsManifest(verifyDepsDir);
  const untypedPkgs: string[] = [];
  for (const mod of ts7016Mods) {
    const cls = classifyNpmSpecifier(mod);
    if (cls.kind !== "npm") continue;
    if (manifest.dependencies[cls.pkgName] || getInstalledPackageVersion(verifyDepsDir, cls.pkgName)) {
      if (!untypedPkgs.includes(cls.pkgName)) untypedPkgs.push(cls.pkgName);
    }
  }
  return untypedPkgs;
}

function formatTscNotRunOrFail(
  label: string,
  lang: string,
  output: string,
  verifyDepsDir: string | undefined,
): VerifyCheck {
  const untypedPkgs = classifyUntypedInstalledModules(output, verifyDepsDir);
  if (untypedPkgs.length > 0) {
    return {
      id: label,
      status: "not_run",
      kind: "static",
      language: lang,
      detail: `package không có khai báo kiểu: ${untypedPkgs.join(", ")}`,
    };
  }
  const classified = classifyTscOutput(output);
  if (classified.kind === "not_run_ts2307") {
    const modList =
      classified.modules.length > 0
        ? `: ${classified.modules.join(", ")}`
        : "";
    return {
      id: label,
      status: "not_run",
      kind: "static",
      language: lang,
      detail: `Không resolve được module ngoài môi trường cô lập (TS2307${modList})`,
    };
  }
  return {
    id: label,
    status: "fail",
    kind: "static",
    language: lang,
    detail: classified.detail,
  };
}

function compileSource(
  repoRoot: string,
  lang: string,
  code: string,
  label: string,
  depsCtx?: VerifyDepsContext,
): VerifyCheck {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-verify-"));
  const l = lang.trim().toLowerCase();
  try {
    if (l === "ts" || l === "typescript" || l === "tsx") {
      const file = path.join(tmpDir, l === "tsx" ? "check.tsx" : "check.ts");
      fs.writeFileSync(file, code, "utf8");
      const exe = findTscExecutable(repoRoot);
      if (!exe) {
        return { id: label, status: "not_run", kind: "static", language: l, detail: "Không tìm thấy `tsc`." };
      }
      const tscArgs = ["--noEmit", "--strict", "--target", "ES2022", "--moduleResolution", "bundler", file];
      linkVerifyDepsNodeModules(tmpDir, depsCtx?.verifyDepsDir);
      let out = runCmd(exe, tscArgs, repoRoot, undefined, 20_000);
      if (out.exitOk) {
        const usedDeps = collectUsedPinnedDeps([code], depsCtx?.verifyDepsDir);
        const depsTag = usedDeps.length > 0 ? ` (deps: ${usedDeps.join(", ")})` : "";
        return {
          id: label,
          status: "pass",
          kind: "static",
          language: l,
          detail: `tsc --noEmit --strict: exit 0${depsTag}`,
        };
      }
      let combined = `${out.stderr}\n${out.stdout}`;
      const rawTs2307 = extractTs2307Modules(combined);
      const npmSpecs = rawTs2307.filter((s) => classifyNpmSpecifier(s).kind === "npm");
      if (npmSpecs.length > 0 && depsCtx) {
        const inst = ensurePackagesInstalled(depsCtx.verifyDepsDir, npmSpecs, depsCtx.installer);
        if (!inst.ok) {
          const codes = collectTscErrorCodes(combined);
          const allUnresolvedOrCascade =
            codes.length > 0 &&
            codes.every((c) => c === "TS2307" || TS_UNRESOLVED_CASCADE_CODES.has(c));
          if (allUnresolvedOrCascade) {
            return {
              id: label,
              status: "not_run",
              kind: "static",
              language: l,
              detail: inst.reason,
            };
          }
          return formatTscNotRunOrFail(label, l, combined, depsCtx.verifyDepsDir);
        }
        linkVerifyDepsNodeModules(tmpDir, depsCtx.verifyDepsDir);
        out = runCmd(exe, tscArgs, repoRoot, undefined, 20_000);
        if (out.exitOk) {
          const usedDeps = collectUsedPinnedDeps([code], depsCtx.verifyDepsDir);
          const depsTag = usedDeps.length > 0 ? ` (deps: ${usedDeps.join(", ")})` : "";
          return {
            id: label,
            status: "pass",
            kind: "static",
            language: l,
            detail: `tsc --noEmit --strict: exit 0${depsTag}`,
          };
        }
        combined = `${out.stderr}\n${out.stdout}`;
        return formatTscNotRunOrFail(label, l, combined, depsCtx.verifyDepsDir);
      }
      if (rawTs2307.length > 0 && depsCtx) {
        const classified = classifyTscOutput(combined);
        if (classified.kind === "not_run_ts2307") {
          const inst = ensurePackagesInstalled(depsCtx.verifyDepsDir, classified.modules, depsCtx.installer);
          if (!inst.ok) {
            return {
              id: label,
              status: "not_run",
              kind: "static",
              language: l,
              detail: inst.reason,
            };
          }
        }
      }
      return formatTscNotRunOrFail(label, l, combined, depsCtx?.verifyDepsDir);
    }
    if (l === "js" || l === "javascript") {
      const file = path.join(tmpDir, "check.mjs");
      fs.writeFileSync(file, code, "utf8");
      const node = findExecutable(["node.exe", "node.cmd", "node"]);
      if (!node) return { id: label, status: "not_run", kind: "static", language: l, detail: "Không tìm thấy `node`." };
      const out = runCmd(node, ["--check", file], tmpDir, undefined, 10_000);
      return {
        id: label,
        status: out.exitOk ? "pass" : "fail",
        kind: "static",
        language: l,
        detail: out.exitOk ? "node --check: exit 0" : out.stderr.trim().slice(0, 400),
      };
    }
    if (l === "py" || l === "python") {
      const file = path.join(tmpDir, "check.py");
      fs.writeFileSync(file, code, "utf8");
      const py = findExecutable(["python.exe", "python.cmd", "python", "python3"]);
      if (!py) return { id: label, status: "not_run", kind: "static", language: l, detail: "Không tìm thấy `python`." };
      const out = runCmd(py, ["-m", "py_compile", file], tmpDir, undefined, 10_000);
      return {
        id: label,
        status: out.exitOk ? "pass" : "fail",
        kind: "static",
        language: l,
        detail: out.exitOk ? "py_compile: exit 0" : out.stderr.trim().slice(0, 400),
      };
    }
    if (l === "rs" || l === "rust") {
      const file = path.join(tmpDir, "check.rs");
      fs.writeFileSync(file, code, "utf8");
      const rustc = findExecutable(["rustc.exe", "rustc.cmd", "rustc"]);
      if (!rustc) return { id: label, status: "not_run", kind: "static", language: l, detail: "thiếu rustc" };
      const out = runCmd(
        rustc,
        ["--crate-type", "lib", "--emit=metadata", file, "-o", path.join(tmpDir, "libcheck.rmeta")],
        tmpDir,
        undefined,
        20_000,
      );
      if (out.exitOk) {
        return {
          id: label,
          status: "pass",
          kind: "static",
          language: l,
          detail: "rustc metadata check: exit 0",
        };
      }
      const rustClassified = classifyRustcOutput(`${out.stderr}\n${out.stdout}`);
      if (rustClassified.kind === "not_run_rust") {
        const shownNames = rustClassified.modules.slice(0, 8);
        const overflow = rustClassified.modules.length - shownNames.length;
        const suffix = overflow > 0 ? `, ... (+${overflow})` : "";
        const deps = shownNames.length > 0 ? `: ${shownNames.join(", ")}${suffix}` : "";
        const reasonTag =
          rustClassified.codes.length > 0
            ? rustClassified.codes.join(", ")
            : "macro/attribute ngoài";
        return {
          id: label,
          status: "not_run",
          kind: "static",
          language: l,
          detail: `Không resolve được crate/tên ngoài (${reasonTag}${deps})`,
        };
      }
      return {
        id: label,
        status: "fail",
        kind: "static",
        language: l,
        detail: rustClassified.detail,
      };
    }
    return {
      id: label,
      status: "not_run",
      kind: "static",
      language: l,
      detail: `Chưa hỗ trợ kiểm chứng tĩnh cho ngôn ngữ '${lang}'.`,
    };
  } finally {
    unlinkVerifyDepsNodeModules(tmpDir);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

const SCRIPT_SCOPE_CONFLICT_CODES = new Set(["TS2300", "TS2451", "TS2393"]);

export function classifyBatchTscOutput(
  output: string,
  comboCount: number,
): {
  perFileErrors: Map<number, Array<{ code: string; message: string }>>;
  needsIsolatedFallback: boolean;
  ts2307Modules: string[];
} {
  const perFileErrors = new Map<number, Array<{ code: string; message: string }>>();
  const ts2307Modules = new Set<string>();
  let needsIsolatedFallback = false;
  let errorLineCount = 0;

  for (const line of output.split(/\r?\n/)) {
    const errMatch = line.match(/\berror\s+(TS\d+)\s*:(.*)$/);
    if (!errMatch) continue;
    errorLineCount += 1;
    const code = errMatch[1];
    const message = errMatch[2].trim();

    if (SCRIPT_SCOPE_CONFLICT_CODES.has(code)) {
      needsIsolatedFallback = true;
    }

    const fileMatch = line.match(/(?:^|[\\/])c(\d+)\.tsx?\(\d+,\d+\):\s*error\s+TS\d+\s*:/);
    if (!fileMatch) {
      needsIsolatedFallback = true;
      continue;
    }

    const idx = Number(fileMatch[1]);
    if (!Number.isInteger(idx) || idx < 0 || idx >= comboCount) {
      needsIsolatedFallback = true;
      continue;
    }

    if (code === "TS2307") {
      for (const mod of extractTs2307Modules(line)) {
        ts2307Modules.add(mod);
      }
    }

    const existing = perFileErrors.get(idx) ?? [];
    existing.push({ code, message });
    perFileErrors.set(idx, existing);
  }

  if (errorLineCount === 0) {
    needsIsolatedFallback = true;
  }

  return {
    perFileErrors,
    needsIsolatedFallback,
    ts2307Modules: [...ts2307Modules],
  };
}

function compileFillCombos(
  repoRoot: string,
  lang: string,
  sources: readonly string[],
  depsCtx?: VerifyDepsContext,
): VerifyCheck {
  const l = lang.trim().toLowerCase();
  if (l === "ts" || l === "typescript" || l === "tsx") {
    const exe = findTscExecutable(repoRoot);
    if (!exe) {
      return {
        id: "fill_combinations_compile",
        status: "not_run",
        kind: "static",
        language: l,
        detail: "Không tìm thấy `tsc`.",
      };
    }
    if (sources.length > 1) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-verify-batch-"));
      try {
        const ext = l === "tsx" ? "tsx" : "ts";
        const files: string[] = [];
        for (let i = 0; i < sources.length; i++) {
          const fname = `c${i}.${ext}`;
          fs.writeFileSync(path.join(tmpDir, fname), sources[i], "utf8");
          files.push(fname);
        }
        const tsconfigPath = path.join(tmpDir, "tsconfig.json");
        fs.writeFileSync(
          tsconfigPath,
          JSON.stringify({
            compilerOptions: {
              noEmit: true,
              strict: true,
              target: "ES2022",
              moduleResolution: "bundler",
            },
            files,
          }),
          "utf8",
        );
        linkVerifyDepsNodeModules(tmpDir, depsCtx?.verifyDepsDir);
        let out = runCmd(exe, ["-p", tsconfigPath], repoRoot, undefined, 60_000);
        if (out.exitOk) {
          const usedDeps = collectUsedPinnedDeps(sources, depsCtx?.verifyDepsDir);
          const depsTag = usedDeps.length > 0 ? ` (deps: ${usedDeps.join(", ")})` : "";
          return {
            id: "fill_combinations_compile",
            status: "pass",
            kind: "static",
            language: l,
            detail: `${sources.length}/${sources.length} tổ hợp thoát mã 0${depsTag}`,
          };
        }
        let combined = `${out.stderr}\n${out.stdout}`;
        let batch = classifyBatchTscOutput(combined, sources.length);
        let installFailureReason: string | null = null;
        if (!batch.needsIsolatedFallback && batch.ts2307Modules.length > 0 && depsCtx) {
          const inst = ensurePackagesInstalled(depsCtx.verifyDepsDir, batch.ts2307Modules, depsCtx.installer);
          if (!inst.ok) {
            installFailureReason = inst.reason;
          } else {
            linkVerifyDepsNodeModules(tmpDir, depsCtx.verifyDepsDir);
            out = runCmd(exe, ["-p", tsconfigPath], repoRoot, undefined, 60_000);
            if (out.exitOk) {
              const usedDeps = collectUsedPinnedDeps(sources, depsCtx.verifyDepsDir);
              const depsTag = usedDeps.length > 0 ? ` (deps: ${usedDeps.join(", ")})` : "";
              return {
                id: "fill_combinations_compile",
                status: "pass",
                kind: "static",
                language: l,
                detail: `${sources.length}/${sources.length} tổ hợp thoát mã 0${depsTag}`,
              };
            }
            combined = `${out.stderr}\n${out.stdout}`;
            batch = classifyBatchTscOutput(combined, sources.length);
          }
        }
        if (!batch.needsIsolatedFallback) {
          let passCount = 0;
          let failCount = 0;
          let notRunCount = 0;
          let firstFailDetail = "";
          for (let i = 0; i < sources.length; i++) {
            const errs = batch.perFileErrors.get(i) ?? [];
            if (errs.length === 0) {
              passCount += 1;
            } else if (errs.every((e) => e.code === "TS2307")) {
              notRunCount += 1;
            } else {
              failCount += 1;
              if (!firstFailDetail) {
                const non2307 = errs.find((e) => e.code !== "TS2307") ?? errs[0];
                firstFailDetail = `c${i}.${ext} ${non2307.code}: ${non2307.message}`.slice(0, 300);
              }
            }
          }
          if (passCount === sources.length) {
            const usedDeps = collectUsedPinnedDeps(sources, depsCtx?.verifyDepsDir);
            const depsTag = usedDeps.length > 0 ? ` (deps: ${usedDeps.join(", ")})` : "";
            return {
              id: "fill_combinations_compile",
              status: "pass",
              kind: "static",
              language: l,
              detail: `${passCount}/${sources.length} tổ hợp thoát mã 0${depsTag}`,
            };
          }
          if (notRunCount === sources.length) {
            const modList =
              batch.ts2307Modules.length > 0 ? `: ${batch.ts2307Modules.join(", ")}` : "";
            return {
              id: "fill_combinations_compile",
              status: "not_run",
              kind: "static",
              language: l,
              detail:
                installFailureReason ??
                `Không resolve được module ngoài môi trường cô lập (TS2307${modList}) (${sources.length} tổ hợp)`,
            };
          }
          return {
            id: "fill_combinations_compile",
            status: "fail",
            kind: "static",
            language: l,
            detail: `${passCount}/${sources.length} tổ hợp pass (${failCount} fail, ${notRunCount} not_run)${firstFailDetail ? `; mẫu lỗi: ${firstFailDetail}` : ""}`,
          };
        }
        // Fallback to isolated per-combo checks when errors cannot be mapped cleanly per file (e.g. script-mode global conflicts)
      } finally {
        unlinkVerifyDepsNodeModules(tmpDir);
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }
  }

  let passCount = 0;
  let failCount = 0;
  let notRunCount = 0;
  let firstFailDetail = "";
  let firstNotRunDetail = "";

  for (let i = 0; i < sources.length; i++) {
    const res = compileSource(repoRoot, lang, sources[i], `combo_${i}`, depsCtx);
    if (res.status === "pass") {
      passCount += 1;
    } else if (res.status === "not_run") {
      notRunCount += 1;
      if (!firstNotRunDetail) firstNotRunDetail = res.detail;
      // Unsupported lang / missing tool affects every combo identically
      if (
        i === 0 &&
        (res.detail.startsWith("Không tìm thấy") ||
          res.detail.startsWith("thiếu ") ||
          res.detail.startsWith("Chưa hỗ trợ"))
      ) {
        return {
          id: "fill_combinations_compile",
          status: "not_run",
          kind: "static",
          language: l,
          detail: res.detail,
        };
      }
    } else {
      failCount += 1;
      if (!firstFailDetail) firstFailDetail = res.detail;
    }
  }

  if (passCount === sources.length) {
    return {
      id: "fill_combinations_compile",
      status: "pass",
      kind: "static",
      language: l,
      detail: `${passCount}/${sources.length} tổ hợp thoát mã 0`,
    };
  }
  if (notRunCount === sources.length) {
    return {
      id: "fill_combinations_compile",
      status: "not_run",
      kind: "static",
      language: l,
      detail: `${firstNotRunDetail} (0/${sources.length} chạy được)`,
    };
  }
  return {
    id: "fill_combinations_compile",
    status: "fail",
    kind: "static",
    language: l,
    detail: `${passCount}/${sources.length} tổ hợp pass (${failCount} fail, ${notRunCount} not_run)${firstFailDetail ? `; mẫu lỗi: ${firstFailDetail}` : ""}`,
  };
}

function evalEditTestPredicate(
  source: string,
  kind: string,
  value: string,
): { ok: boolean; error?: string } {
  const ns = normCode(source);
  const nv = normCode(value);
  if (kind === "contains") return { ok: ns.includes(nv) };
  if (kind === "not_contains") return { ok: !ns.includes(nv) };
  if (kind === "equals") return { ok: ns === nv };
  return { ok: false, error: `kind test không hợp lệ '${kind}'` };
}

export function evaluateEditTests(codeObj: Record<string, unknown>): VerifyCheck | null {
  const testsRaw = codeObj.tests;
  if (!Array.isArray(testsRaw) || testsRaw.length === 0) return null;

  const requiredTests = testsRaw.filter(
    (t): t is Record<string, unknown> =>
      Boolean(t) && typeof t === "object" && (t as { required?: unknown }).required === true,
  );
  if (requiredTests.length === 0) {
    return {
      id: "edit_tests",
      status: "pass",
      detail: `0/0 test required: true (bỏ qua ${testsRaw.length} test required: false)`,
    };
  }

  const starterSource =
    typeof codeObj.starter_source === "string" ? codeObj.starter_source : "";
  const refCode =
    typeof codeObj.reference_solution === "string" ? codeObj.reference_solution : "";

  if (!refCode) {
    return {
      id: "edit_tests",
      status: "fail",
      detail: "Có tests required: true nhưng thiếu code.reference_solution.",
    };
  }
  if (typeof codeObj.starter_source !== "string") {
    return {
      id: "edit_tests",
      status: "fail",
      detail: "Có tests required: true nhưng thiếu code.starter_source.",
    };
  }

  const failures: string[] = [];
  for (let idx = 0; idx < requiredTests.length; idx++) {
    const tc = requiredTests[idx];
    const tid =
      typeof tc.id === "string" && tc.id.trim() ? tc.id.trim() : `t${idx + 1}`;
    const kind = typeof tc.kind === "string" ? tc.kind.trim() : "";
    const value = typeof tc.value === "string" ? tc.value : "";

    const starterEval = evalEditTestPredicate(starterSource, kind, value);
    if (starterEval.error) {
      failures.push(`${tid}: ${starterEval.error}`);
      continue;
    }
    if (starterEval.ok) {
      failures.push(`${tid} (${kind}) không được phép pass trên starter_source`);
    }

    const refEval = evalEditTestPredicate(refCode, kind, value);
    if (!refEval.ok) {
      failures.push(`${tid} (${kind}) fail trên reference_solution`);
    }
  }

  return {
    id: "edit_tests",
    status: failures.length === 0 ? "pass" : "fail",
    detail:
      failures.length === 0
        ? `Đạt ${requiredTests.length}/${requiredTests.length} tests required (fail starter, pass reference)`
        : failures.join("; "),
  };
}

function readLessonTypeFromCurriculum(courseDir: string, lessonId: string): string {
  const curriculumPath = path.join(courseDir, "curriculum.json");
  if (!fs.existsSync(curriculumPath)) {
    throw new Error(`Không tìm thấy curriculum.json để xác định loại bài: ${curriculumPath}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(curriculumPath, "utf8"));
  } catch (err) {
    throw new Error(
      `Lỗi đọc curriculum.json (${curriculumPath}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const modules =
    parsed && typeof parsed === "object" && Array.isArray((parsed as { modules?: unknown }).modules)
      ? (parsed as { modules: unknown[] }).modules
      : [];
  for (const mod of modules) {
    if (!mod || typeof mod !== "object") continue;
    const lessons = Array.isArray((mod as { lessons?: unknown }).lessons)
      ? (mod as { lessons: unknown[] }).lessons
      : [];
    for (const l of lessons) {
      if (!l || typeof l !== "object") continue;
      const item = l as { lesson_id?: unknown; id?: unknown; type?: unknown };
      const id =
        typeof item.lesson_id === "string"
          ? item.lesson_id
          : typeof item.id === "string"
            ? item.id
            : "";
      if (id === lessonId) {
        if (typeof item.type === "string" && item.type.trim()) {
          return item.type.trim();
        }
        throw new Error(`Bài '${lessonId}' trong curriculum.json thiếu trường type.`);
      }
    }
  }
  throw new Error(`Không tìm thấy bài '${lessonId}' trong curriculum.json (${curriculumPath}).`);
}

export function extractTier2Section(content: string): string | null {
  const m = content.match(/(?:^|\r?\n)(## Tầng 2[ \t]*(?=\r?\n|$))/);
  if (!m || m.index === undefined) return null;
  const eolLen = m[0].startsWith("\r\n") ? 2 : m[0].startsWith("\n") ? 1 : 0;
  const start = m.index + eolLen;
  const afterHeading = start + m[1].length;
  const rest = content.slice(afterHeading);
  const nextH2 = rest.match(/\r?\n## (?!Tầng 2(?:[ \t]*(?:\r?\n|$)))/);
  const end = nextH2 && nextH2.index !== undefined ? afterHeading + nextH2.index : content.length;
  return content.slice(start, end);
}

export function hasTier2Section(verFilePath: string): boolean {
  if (!fs.existsSync(verFilePath)) return false;
  return extractTier2Section(fs.readFileSync(verFilePath, "utf8")) !== null;
}

export function stripTier2Section(verFilePath: string): boolean {
  if (!fs.existsSync(verFilePath)) return false;
  const raw = fs.readFileSync(verFilePath, "utf8");
  const m = raw.match(/(?:^|\r?\n)(## Tầng 2[ \t]*(?=\r?\n|$))/);
  if (!m || m.index === undefined) return false;
  const eolLen = m[0].startsWith("\r\n") ? 2 : m[0].startsWith("\n") ? 1 : 0;
  const start = m.index + eolLen;
  const afterHeading = start + m[1].length;
  const rest = raw.slice(afterHeading);
  const nextH2 = rest.match(/\r?\n## (?!Tầng 2(?:[ \t]*(?:\r?\n|$)))/);
  const end = nextH2 && nextH2.index !== undefined ? afterHeading + nextH2.index : raw.length;
  const before = raw.slice(0, m.index).replace(/[\r\n]+$/, "");
  const after = raw.slice(end).replace(/^[\r\n]+/, "");
  const updated = after ? `${before}\n\n${after}` : `${before}\n`;
  fs.writeFileSync(verFilePath, updated, "utf8");
  const jsonFilePath = verFilePath.replace(/\.md$/i, ".json");
  if (fs.existsSync(jsonFilePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(jsonFilePath, "utf8")) as Record<string, unknown>;
      parsed.tier2_section_sha256 = null;
      parsed.tier2_results = [];
      fs.writeFileSync(jsonFilePath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
    } catch {
      // ignore corrupt sidecar
    }
  }
  return true;
}

export function findPendingTier2Steps(lesson: Record<string, unknown>): string[] {
  const plan = lesson.verification_plan;
  if (!Array.isArray(plan)) return [];
  const pending: string[] = [];
  for (let i = 0; i < plan.length; i++) {
    const raw = plan[i];
    if (!raw || typeof raw !== "object") continue;
    const step = raw as { id?: unknown; tier?: unknown; not_run_reason?: unknown };
    const tier = step.tier === 1 || step.tier === 2 ? step.tier : 2;
    if (tier !== 2) continue;
    const hasReason =
      step.not_run_reason !== null &&
      step.not_run_reason !== undefined &&
      String(step.not_run_reason).trim() !== "";
    if (!hasReason) {
      const sid = typeof step.id === "string" && step.id.trim() ? step.id.trim() : `v${i + 1}`;
      pending.push(sid);
    }
  }
  return pending;
}

export interface DiagramLintReport {
  status: "ok" | "issues" | "not_run";
  blocking: string[];
  hints: string[];
  not_run_reason?: string;
}

/**
 * Returns true for non-blocking layout/wording advice lines emitted by `diagram-lint.ts`.
 */
export function isDiagramHintLine(msg: string): boolean {
  const t = msg.trim();
  return (
    /^node\s+".+"\s+đứng một mình ở hàng\s+\d+\s+chỉ vì rơi thẳng xuống từ\s+/i.test(t) ||
    /^nhãn cạnh\s+".+"\s+lặp\s+\d+\s+lần;/i.test(t)
  );
}

/**
 * Splits `diagram-lint.ts` output into blocking drawability errors vs non-blocking layout hints.
 */
export function parseDiagramLintOutput(
  stdout: string,
  stderr: string,
  exitOk: boolean,
): DiagramLintReport {
  const blocking: string[] = [];
  const hints: string[] = [];
  let currentDiagram = "";

  for (const rawLine of stdout.split(/\r?\n/)) {
    const headerMatch = rawLine.match(/·\s*([^:\r\n]+):\s*(?:ok)?\s*$/i);
    if (headerMatch) {
      currentDiagram = headerMatch[1].trim();
      continue;
    }
    const bulletMatch = rawLine.match(/^\s*-\s+(.+)$/);
    if (!bulletMatch) continue;
    const msg = bulletMatch[1].trim();
    const formatted = currentDiagram ? `${currentDiagram}: ${msg}` : msg;
    if (isDiagramHintLine(msg)) {
      hints.push(formatted);
    } else {
      blocking.push(formatted);
    }
  }

  if (!exitOk && blocking.length === 0 && hints.length === 0) {
    const fallbackLines = `${stderr}\n${stdout}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    blocking.push(...(fallbackLines.length > 0 ? fallbackLines : ["diagram-lint.ts thoát mã lỗi."]));
  }

  return {
    status: blocking.length > 0 || hints.length > 0 ? "issues" : "ok",
    blocking,
    hints,
  };
}

export function formatVerificationMarkdown(
  lessonId: string,
  lessonType: string,
  checks: readonly VerifyCheck[],
  lintProblems: readonly string[],
  diagramLint?: DiagramLintReport | null,
  lintError?: string | null,
): string {
  const diagramBlockingCount = diagramLint?.blocking.length ?? 0;
  const passed =
    !checks.some((c) => c.status === "fail") &&
    lintProblems.length === 0 &&
    diagramBlockingCount === 0 &&
    !lintError;
  const lines = [
    `# Verification Report: ${lessonId}`,
    "",
    `- Type: \`${lessonType}\``,
    `- Checked at: \`${new Date().toISOString()}\``,
    `- Passed: \`${passed}\``,
    "",
    "## Tier-1 Checks",
    "",
  ];
  if (checks.length === 0) {
    lines.push("- Không có check biên dịch tự động cho loại bài này.");
  } else {
    for (const c of checks) {
      const tag =
        c.kind === "tier2"
          ? " [Tầng 2]"
          : c.kind === "static" && c.language
            ? ` [kiểm tĩnh: ${c.language}]`
            : c.kind === "static"
              ? " [kiểm tĩnh]"
              : "";
      if (c.status === "not_run") {
        lines.push(`- \`${c.id}\`${tag} — not_run: ${c.detail || "chưa rõ lý do"}`);
      } else {
        lines.push(`- \`${c.id}\`${tag} — status: ${c.status} (${c.detail})`);
      }
    }
  }

  lines.push("", "## Lesson Lint", "");
  if (lintError) {
    lines.push(`- status: fail — lint không chạy được: ${lintError}`);
    for (const p of lintProblems) {
      lines.push(`- status: fail — ${p}`);
    }
  } else if (lintProblems.length === 0) {
    lines.push("- Không phát hiện lỗi `lesson-lint.mjs`.");
  } else {
    for (const p of lintProblems) {
      lines.push(`- status: fail — ${p}`);
    }
  }

  if (diagramLint) {
    lines.push("", "## Diagram Lint", "");
    if (diagramLint.status === "not_run") {
      lines.push(
        `- \`diagram-lint\` [kiểm tĩnh] — not_run: ${diagramLint.not_run_reason || "chưa rõ lý do"}`,
      );
    } else if (diagramLint.blocking.length === 0 && diagramLint.hints.length === 0) {
      lines.push("- Không phát hiện lỗi `diagram-lint.ts`.");
    } else {
      for (const b of diagramLint.blocking) {
        lines.push(`- status: fail — ${b}`);
      }
      for (const h of diagramLint.hints) {
        lines.push(`- gợi ý bố cục — ${h}`);
      }
    }
  }

  lines.push("");
  return lines.join("\n");
}

export function verifyLesson(
  repoRoot: string,
  slug: string,
  lessonId: string,
  write: boolean,
  options?: VerifyLessonOptions,
): VerifyReport {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const depsCtx: VerifyDepsContext = {
    verifyDepsDir: path.join(courseDir, ".cm-cache", "verify-deps"),
    installer: options?.installNpmDeps ?? defaultNpmDepsInstaller,
  };
  const lessonPath = path.join(courseDir, "lessons", `${lessonId}.json`);
  if (!fs.existsSync(lessonPath)) {
    throw new Error(`Không tìm thấy bài học: ${lessonPath}`);
  }
  const lessonType = readLessonTypeFromCurriculum(courseDir, lessonId);
  const lesson = JSON.parse(fs.readFileSync(lessonPath, "utf8")) as Record<string, unknown>;

  const checks: VerifyCheck[] = [];
  if (lessonType === "code_exercise") {
    const codeObj =
      lesson.code && typeof lesson.code === "object"
        ? (lesson.code as Record<string, unknown>)
        : null;
    if (!codeObj) {
      checks.push({
        id: "code_schema",
        status: "fail",
        detail: "Bài code_exercise thiếu khối lesson.code.",
      });
    } else {
      const lang = typeof codeObj.language === "string" ? codeObj.language.trim() : "";
      const mode = typeof codeObj.mode === "string" ? codeObj.mode.trim() : "";
      const starterSource =
        typeof codeObj.starter_source === "string" ? codeObj.starter_source : "";
      const refCode =
        typeof codeObj.reference_solution === "string" ? codeObj.reference_solution : "";

      if (!lang) {
        checks.push({
          id: "tier1_reference_compile",
          status: "fail",
          detail: "Thiếu code.language.",
        });
      } else if (!refCode.trim()) {
        checks.push({
          id: "tier1_reference_compile",
          status: "fail",
          detail: "Thiếu code.reference_solution.",
        });
      } else {
        checks.push(compileSource(repoRoot, lang, refCode, "tier1_reference_compile", depsCtx));
      }

      if (mode === "fill") {
        const blanksRaw = Array.isArray(codeObj.blanks) ? codeObj.blanks : [];
        const parsedBlanks: Array<{ id: string; accepted_answers: string[] }> = [];
        const seenBlankIds = new Set<string>();
        const duplicateBlankIds: string[] = [];
        const emptyAnswerIds: string[] = [];

        for (const raw of blanksRaw) {
          if (!raw || typeof raw !== "object") continue;
          const b = raw as { id?: unknown; accepted_answers?: unknown };
          const id = typeof b.id === "string" ? b.id.trim() : "";
          const accepted = Array.isArray(b.accepted_answers)
            ? b.accepted_answers.filter((a): a is string => typeof a === "string")
            : [];
          if (!id) continue;
          if (seenBlankIds.has(id)) duplicateBlankIds.push(id);
          seenBlankIds.add(id);
          if (accepted.length === 0) emptyAnswerIds.push(id);
          parsedBlanks.push({ id, accepted_answers: accepted });
        }

        const markerIds = new Set<string>();
        for (const m of starterSource.matchAll(/\{\{blank:([^}]+)\}\}/g)) {
          markerIds.add(m[1]);
        }

        const missingInBlanks = [...markerIds].filter((id) => !seenBlankIds.has(id));
        const missingInStarter = [...seenBlankIds].filter((id) => !markerIds.has(id));
        const bijectionProblems: string[] = [];
        if (!starterSource.trim()) bijectionProblems.push("thiếu starter_source");
        if (parsedBlanks.length === 0) bijectionProblems.push("code.blanks rỗng");
        if (duplicateBlankIds.length > 0)
          bijectionProblems.push(`trùng blank id: ${duplicateBlankIds.join(", ")}`);
        if (emptyAnswerIds.length > 0)
          bijectionProblems.push(`blank thiếu accepted_answers: ${emptyAnswerIds.join(", ")}`);
        if (missingInBlanks.length > 0)
          bijectionProblems.push(`marker không có trong blanks: ${missingInBlanks.join(", ")}`);
        if (missingInStarter.length > 0)
          bijectionProblems.push(`blank không có marker trong starter_source: ${missingInStarter.join(", ")}`);

        checks.push({
          id: "fill_marker_bijection",
          status: bijectionProblems.length === 0 ? "pass" : "fail",
          detail:
            bijectionProblems.length === 0
              ? `Khớp song ánh ${parsedBlanks.length} marker {{blank:<id>}} và blanks`
              : bijectionProblems.join("; "),
        });

        if (bijectionProblems.length === 0 && refCode) {
          let filledFirst = starterSource;
          for (const b of parsedBlanks) {
            filledFirst = filledFirst.replaceAll(`{{blank:${b.id}}}`, b.accepted_answers[0]);
          }
          const matched = normCode(filledFirst) === normCode(refCode);
          checks.push({
            id: "fill_reference_match",
            status: matched ? "pass" : "fail",
            detail: matched
              ? "starter_source điền accepted_answers[0] khớp reference_solution"
              : "starter_source điền accepted_answers[0] không khớp reference_solution",
          });

          const totalCombos = parsedBlanks.reduce(
            (acc, b) => acc * b.accepted_answers.length,
            1,
          );
          if (totalCombos > MAX_FILL_COMBOS) {
            checks.push({
              id: "fill_combinations_compile",
              status: "fail",
              detail: `${totalCombos} tổ hợp vượt trần ${MAX_FILL_COMBOS}, không thể kiểm chứng đầy đủ`,
            });
          } else if (lang) {
            let combos: Array<Record<string, string>> = [{}];
            for (const b of parsedBlanks) {
              const next: Array<Record<string, string>> = [];
              for (const existing of combos) {
                for (const ans of b.accepted_answers) {
                  next.push({ ...existing, [b.id]: ans });
                }
              }
              combos = next;
            }
            const sources = combos.map((combo) => {
              let code = starterSource;
              for (const [k, v] of Object.entries(combo)) {
                code = code.replaceAll(`{{blank:${k}}}`, v);
              }
              return code;
            });
            checks.push(compileFillCombos(repoRoot, lang, sources, depsCtx));
          }
        }
      } else if (mode === "edit") {
        const editCheck = evaluateEditTests(codeObj);
        if (editCheck) checks.push(editCheck);
      }
    }
  }

  const practice = lesson.practice as { checklist_items?: unknown[] } | null | undefined;
  if (practice && Array.isArray(practice.checklist_items)) {
    for (const [idx, item] of practice.checklist_items.entries()) {
      const step = item as { id?: unknown; snippet?: { language?: unknown; code?: unknown } };
      if (!step?.snippet || typeof step.snippet !== "object") continue;
      const lang = typeof step.snippet.language === "string" ? step.snippet.language.trim() : "";
      const code = typeof step.snippet.code === "string" ? step.snippet.code : "";
      const stepId =
        typeof step.id === "string" && step.id.trim() ? step.id.trim() : `p${idx + 1}`;
      if (!lang || !code.trim()) {
        checks.push({
          id: `practice_${stepId}_snippet`,
          status: "fail",
          kind: "static",
          detail: "snippet thiếu language hoặc code",
        });
        continue;
      }
      checks.push(compileSource(repoRoot, lang, code, `practice_${stepId}_snippet`, depsCtx));
    }
  }

  for (const { fieldKey, text } of extractVisibleMarkdownFields(lesson)) {
    const blocks = extractMarkdownCodeBlocks(text);
    let nonOutputIdx = 0;
    for (const block of blocks) {
      if (block.isOutput) continue;
      nonOutputIdx += 1;
      const checkId = `md_${fieldKey}_${nonOutputIdx}_${block.lang}`;
      if (block.isIllustrative) {
        checks.push({
          id: checkId,
          status: "not_run",
          kind: "static",
          language: block.lang,
          detail: `Dòng ${block.startLine}: minh họa (illustrative)`,
        });
        continue;
      }
      if (block.normalizedStaticLang) {
        const res = compileSource(repoRoot, block.normalizedStaticLang, block.code, checkId, depsCtx);
        checks.push({
          ...res,
          kind: "static",
          language: block.lang,
          detail: `Dòng ${block.startLine}: ${res.detail}`,
        });
      } else {
        checks.push({
          id: checkId,
          status: "not_run",
          kind: "static",
          language: block.lang,
          detail: `Dòng ${block.startLine}: chưa hỗ trợ kiểm chứng tĩnh cho ngôn ngữ '${block.lang}'`,
        });
      }
    }
  }

  const planRaw = Array.isArray(lesson.verification_plan) ? lesson.verification_plan : [];
  for (let idx = 0; idx < planRaw.length; idx++) {
    const raw = planRaw[idx];
    if (!raw || typeof raw !== "object") continue;
    const step = raw as { id?: unknown; tier?: unknown; not_run_reason?: unknown };
    const tier = step.tier === 1 || step.tier === 2 ? step.tier : 2;
    if (
      tier === 2 &&
      step.not_run_reason !== null &&
      step.not_run_reason !== undefined &&
      String(step.not_run_reason).trim() !== ""
    ) {
      const stepId = typeof step.id === "string" && step.id.trim() ? step.id.trim() : `v${idx + 1}`;
      checks.push({
        id: `plan_${stepId}`,
        status: "not_run",
        kind: "tier2",
        detail: String(step.not_run_reason).trim(),
      });
    }
  }

  const articleDiagrams =
    lesson.article &&
    typeof lesson.article === "object" &&
    Array.isArray((lesson.article as { diagrams?: unknown }).diagrams)
      ? ((lesson.article as { diagrams: unknown[] }).diagrams)
      : [];
  let diagramLint: DiagramLintReport | null = null;
  if (articleDiagrams.length > 0) {
    const diagramScript = path.join(repoRoot, "scripts", "studio", "diagram-lint.ts");
    if (!fs.existsSync(diagramScript)) {
      const reason = "Không tìm thấy scripts/studio/diagram-lint.ts.";
      diagramLint = { status: "not_run", blocking: [], hints: [], not_run_reason: reason };
      checks.push({ id: "diagram_lint", status: "not_run", kind: "static", detail: reason });
    } else {
      const deno = findExecutable(["deno.exe", "deno.cmd", "deno"]);
      if (!deno) {
        const reason = "Không tìm thấy `deno` để chạy diagram-lint.ts.";
        diagramLint = { status: "not_run", blocking: [], hints: [], not_run_reason: reason };
        checks.push({ id: "diagram_lint", status: "not_run", kind: "static", detail: reason });
      } else {
        const diagOut = runCmd(
          deno,
          ["run", "-A", "--no-config", diagramScript, lessonPath],
          repoRoot,
          undefined,
          25_000,
        );
        if (diagOut.timedOut) {
          diagramLint = {
            status: "issues",
            blocking: ["diagram-lint.ts vượt quá timeout."],
            hints: [],
          };
        } else {
          diagramLint = parseDiagramLintOutput(diagOut.stdout, diagOut.stderr, diagOut.exitOk);
        }
      }
    }
  }

  const verDir = path.join(courseDir, "verification");
  const verFilePath = path.join(verDir, `${lessonId}.md`);
  const preservedTier2 =
    write && fs.existsSync(verFilePath)
      ? extractTier2Section(fs.readFileSync(verFilePath, "utf8"))
      : null;
  const priorJson = write ? readVerificationJson(courseDir, lessonId) : null;

  const appendTier2 = (md: string): string => {
    if (preservedTier2 === null) return md;
    const prefix = md.endsWith("\n") ? md : `${md}\n`;
    return `${prefix}\n${preservedTier2}`;
  };

  let written_path: string | null = null;
  if (write) {
    fs.mkdirSync(verDir, { recursive: true });
    written_path = verFilePath;
    fs.writeFileSync(
      written_path,
      appendTier2(formatVerificationMarkdown(lessonId, lessonType, checks, [], diagramLint)),
      "utf8",
    );
  }

  const lintScript = path.join(
    repoRoot,
    ".claude",
    "skills",
    "course-author",
    "scripts",
    "lesson-lint.mjs",
  );
  const lintProblems: string[] = [];
  let lintError: string | null = null;
  const lintRes = runLintScript(lintScript, [courseDir, lessonId], { cwd: repoRoot });
  if (!lintRes.ok) {
    lintError = lintRes.error;
  } else {
    lintProblems.push(...(lintRes.problems.get(lessonId) ?? []));
    if (lintRes.problems.size > 0 && lintProblems.length === 0) {
      lintError = `lesson-lint.mjs báo lỗi ngoài '${lessonId}': ${lintRes.lines.slice(0, 10).join(" | ")}`;
    }
  }

  const diagramProblems = diagramLint?.blocking ?? [];
  const passed =
    !checks.some((c) => c.status === "fail") &&
    lintProblems.length === 0 &&
    diagramProblems.length === 0 &&
    lintError === null;
  const notRun = checks.filter((c) => c.status === "not_run");
  const verification_markdown = appendTier2(
    formatVerificationMarkdown(lessonId, lessonType, checks, lintProblems, diagramLint, lintError),
  );

  if (write && written_path) {
    fs.writeFileSync(written_path, verification_markdown, "utf8");
    const currentLessonSha = sha256File(lessonPath);
    const tier2SectionSha = preservedTier2 !== null ? sha256Text(preservedTier2) : null;
    let tier2Results: unknown[] = [];
    if (preservedTier2 !== null) {
      if (
        priorJson &&
        priorJson.tier2_section_sha256 === tier2SectionSha &&
        Array.isArray(priorJson.tier2_results)
      ) {
        tier2Results = priorJson.tier2_results;
      } else {
        const parsedTier2 = parseVerificationMarkdown(preservedTier2);
        const deduped = new Map<string, Record<string, unknown>>();
        for (const [rawId, info] of parsedTier2.step_results.entries()) {
          const id = rawId.replace(/^plan_/, "");
          if (!deduped.has(id)) {
            deduped.set(id, {
              id,
              status: info.status,
              reason: info.reason,
              lesson_sha256: currentLessonSha,
            });
          }
        }
        tier2Results = Array.from(deduped.values());
      }
    }
    writeVerificationJson(courseDir, lessonId, {
      version: VERIFICATION_SCHEMA_VERSION,
      lesson_id: lessonId,
      lesson_type: lessonType,
      lesson_sha256: currentLessonSha,
      checked_at: new Date().toISOString(),
      tier1_passed: passed,
      checks,
      lint_problems: lintProblems,
      lint_error: lintError,
      diagram_problems: diagramProblems,
      tier2_section_sha256: tier2SectionSha,
      tier2_results: tier2Results,
    });
  }

  return {
    slug,
    lesson_id: lessonId,
    lesson_type: lessonType,
    passed,
    checks,
    not_run: notRun,
    lint_problems: lintProblems,
    lint_error: lintError,
    diagram_problems: diagramProblems,
    verification_markdown,
    written_path,
  };
}
