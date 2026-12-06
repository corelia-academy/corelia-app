import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendRunLogEntry,
  RUN_LOG_ERROR_KINDS,
  type RunLogErrorKind,
} from "../../.claude/skills/course-author/scripts/run-log-lib.mjs";
import { findExecutable, runCmd } from "./exec.ts";
import { resolveStepTarget } from "./profile.ts";
import { getLessonSchemaPath } from "./schema-validator.ts";
import type { AgentProfile, AgentTarget } from "./types.ts";

export interface ExecutionResult {
  provider: string;
  model: string;
  raw_output: string;
  parsed_json: unknown;
  tokens: number | null;
  duration_ms: number;
  num_turns?: number | null;
  permission_denials?: string[];
  optional_permission_denials?: string[];
}

export const ERROR_KINDS = RUN_LOG_ERROR_KINDS;
export type ErrorKind = RunLogErrorKind;

export interface ExecutionError {
  message: string;
  /** True for every provider-capacity failure (`quota` or `rate_limit`); gates the profile fallback. */
  is_rate_limit: boolean;
  error_kind?: ErrorKind;
  permission_denials?: string[];
  is_transient_startup?: boolean;
  raw_output?: string;
  tokens?: number | null;
  duration_ms?: number | null;
  provider?: string;
  model?: string;
}

export interface StepCapability {
  allowed: readonly string[];
  required: readonly string[];
}

export interface StepCapabilityOptions {
  hasHandoff?: boolean;
  schemaKey?: string;
  lessonType?: string;
}

const BASE_TOOLS = ["Read", "Glob", "Grep"] as const;
const WEB_TOOLS = ["WebFetch", "WebSearch"] as const;
const YOUTUBE_SEARCH_BASH = "Bash(deno run -A --no-config scripts/studio/youtube-search.ts:*)";
const YOUTUBE_CAPTIONS_BASH = "Bash(deno run -A --no-config scripts/studio/youtube-captions.ts:*)";
const CLAUDE_DISALLOWED_WRITE_TOOLS = "Edit,Write,MultiEdit,NotebookEdit";
const FILE_WRITE_TOOL_NAMES = new Set([
  "Edit",
  "Write",
  "MultiEdit",
  "NotebookEdit",
  "edit_file",
  "write_file",
]);

const STEP_CAPABILITY_TABLE: Record<
  string,
  { allowed: readonly string[]; required: (opts?: StepCapabilityOptions) => readonly string[] }
> = {
  brief: {
    allowed: [...BASE_TOOLS, ...WEB_TOOLS],
    required: (opts) => (opts?.hasHandoff ? [] : [...WEB_TOOLS]),
  },
  research: {
    allowed: [...BASE_TOOLS, ...WEB_TOOLS, YOUTUBE_SEARCH_BASH, YOUTUBE_CAPTIONS_BASH],
    required: () => [...WEB_TOOLS, YOUTUBE_SEARCH_BASH, YOUTUBE_CAPTIONS_BASH],
  },
  curriculum: {
    allowed: [...BASE_TOOLS],
    required: () => [],
  },
  "curriculum-review": {
    allowed: [...BASE_TOOLS],
    required: () => [],
  },
  lesson: {
    allowed: [...BASE_TOOLS, YOUTUBE_CAPTIONS_BASH],
    required: () => [],
  },
  "lesson-patch": {
    allowed: [...BASE_TOOLS],
    required: () => [],
  },
  "lesson-review": {
    allowed: [...BASE_TOOLS],
    required: () => [],
  },
  "course-review": {
    allowed: [...BASE_TOOLS],
    required: () => [],
  },
  localize: {
    allowed: [...BASE_TOOLS],
    required: () => [],
  },
  "localize-glossary": {
    allowed: [...BASE_TOOLS],
    required: () => [],
  },
  "localize-review": {
    allowed: [...BASE_TOOLS],
    required: () => [],
  },
};

function canonicalCapabilityKey(
  stepKey: string,
  options?: StepCapabilityOptions,
): string {
  const roleKey = options?.schemaKey?.trim().toLowerCase();
  if (roleKey && Object.hasOwn(STEP_CAPABILITY_TABLE, roleKey)) {
    return roleKey;
  }
  const lower = stepKey.trim().toLowerCase();
  if (lower.startsWith("lesson:")) return "lesson";
  if (lower.startsWith("lesson-patch:")) return "lesson-patch";
  return lower;
}

/**
 * Resolves allowed and required tool capabilities for a cm step key.
 */
export function getStepCapability(
  stepKey: string,
  options?: StepCapabilityOptions,
): StepCapability {
  const key = canonicalCapabilityKey(stepKey, options);
  const entry = STEP_CAPABILITY_TABLE[key];
  if (!entry) {
    throw new Error(`Không có cấu hình capability cho bước '${stepKey}'.`);
  }
  let allowed = entry.allowed;
  if (key === "lesson") {
    const stepLower = stepKey.trim().toLowerCase();
    const effectiveLessonType =
      options?.lessonType?.trim().toLowerCase() ||
      (stepLower.startsWith("lesson:") ? stepLower.slice("lesson:".length).trim() : "");
    if (effectiveLessonType && effectiveLessonType !== "video") {
      allowed = [...BASE_TOOLS];
    }
  }
  return {
    allowed,
    required: entry.required(options),
  };
}

function isWebRule(rule: string): boolean {
  return rule === "WebFetch" || rule === "WebSearch";
}

function isBashRule(rule: string): boolean {
  return rule === "Bash" || rule.startsWith("Bash(");
}

/**
 * Blocks providers that cannot grant required web or shell capabilities before invoking them.
 */
export function assertProviderSupportsStep(
  provider: string,
  stepKey: string,
  options?: StepCapabilityOptions,
): void {
  const cap = getStepCapability(stepKey, options);
  const needsWeb = cap.required.some(isWebRule);
  const needsBash = cap.required.some(isBashRule);
  if (!needsWeb && !needsBash) return;

  if (provider === "agy" && cap.required.includes("WebFetch")) {
    const err: ExecutionError = {
      message: `Provider 'agy' không đáp ứng capability bắt buộc của bước '${stepKey}' (WebFetch): \`agy\` CLI hiện chỉ có \`search_web\` (search snippet), không có tool đọc trực tiếp URL (\`read_url_content\`/\`WebFetch\`).`,
      is_rate_limit: false,
    };
    throw err;
  }

  if (provider === "litellm" || provider === "codex") {
    const missingDesc = [
      needsWeb ? "mạng (WebFetch/WebSearch)" : "",
      needsBash ? "shell (Bash)" : "",
    ]
      .filter(Boolean)
      .join(" và ");
    const reason =
      provider === "litellm"
        ? "không hỗ trợ tool"
        : "chế độ `--sandbox read-only` không có mạng và không có allowlist theo lệnh";
    const err: ExecutionError = {
      message: `Provider '${provider}' không đáp ứng capability bắt buộc của bước '${stepKey}' (${missingDesc}): ${reason}.`,
      is_rate_limit: false,
    };
    throw err;
  }
}

/**
 * Builds `claude -p` CLI arguments enforcing `dontAsk` with per-step `--allowedTools`.
 */
export function buildClaudeArgs(
  target: Pick<AgentTarget, "model" | "effort">,
  stepKey: string,
  options?: StepCapabilityOptions,
): string[] {
  const cap = getStepCapability(stepKey, options);
  const args = [
    "-p",
    "--model",
    target.model,
    "--output-format",
    "json",
    "--permission-mode",
    "dontAsk",
    "--disallowedTools",
    CLAUDE_DISALLOWED_WRITE_TOOLS,
    "--allowedTools",
    cap.allowed.join(","),
  ];
  if (target.effort) {
    args.push("--effort", target.effort);
  }
  return args;
}

function matchesToolRule(rule: string, toolName: string, toolInput: unknown): boolean {
  const bashPrefix = rule.match(/^Bash\((.+):\*\)$/);
  if (bashPrefix) {
    if (toolName !== "Bash") return false;
    if (isPlainObject(toolInput) && typeof toolInput.command === "string") {
      return toolInput.command.trimStart().startsWith(bashPrefix[1]);
    }
    return true;
  }
  return rule === toolName;
}

export interface PermissionDenialClassification {
  deniedTools: string[];
  blockingDenied: string[];
  optionalDenied: string[];
  infoDenied: string[];
}

/**
 * Classifies Claude `permission_denials` entries into blocking denials (required tools), optional allowed-tool denials, and log-only denials.
 */
export function classifyPermissionDenials(
  rawDenials: unknown,
  stepKey: string,
  options?: StepCapabilityOptions,
): PermissionDenialClassification {
  if (!Array.isArray(rawDenials) || rawDenials.length === 0) {
    return { deniedTools: [], blockingDenied: [], optionalDenied: [], infoDenied: [] };
  }

  const cap = getStepCapability(stepKey, options);
  const deniedSet = new Set<string>();
  const blockingSet = new Set<string>();
  const optionalSet = new Set<string>();
  const infoSet = new Set<string>();

  for (const item of rawDenials) {
    let toolName = "";
    let toolInput: unknown;
    if (typeof item === "string") {
      toolName = item.trim();
    } else if (isPlainObject(item)) {
      const candidate = item.tool_name ?? item.toolName ?? item.name;
      if (typeof candidate === "string") toolName = candidate.trim();
      toolInput = item.tool_input ?? item.toolInput ?? item.input;
    }
    if (!toolName) continue;

    deniedSet.add(toolName);

    if (FILE_WRITE_TOOL_NAMES.has(toolName)) {
      infoSet.add(toolName);
      continue;
    }

    const isRequired = cap.required.some((r) => matchesToolRule(r, toolName, toolInput));
    const isAllowed = cap.allowed.some((r) => matchesToolRule(r, toolName, toolInput));
    if (isRequired) {
      blockingSet.add(toolName);
    } else if (isAllowed) {
      optionalSet.add(toolName);
    } else {
      infoSet.add(toolName);
    }
  }

  return {
    deniedTools: Array.from(deniedSet),
    blockingDenied: Array.from(blockingSet),
    optionalDenied: Array.from(optionalSet),
    infoDenied: Array.from(infoSet),
  };
}

// Hết hạn mức: thử lại cùng provider trước khi quota reset chỉ tốn thêm lượt gọi.
const QUOTA_KEYWORDS = [
  "quota exceeded",
  "insufficient_quota",
  "hết quota",
  // agy/Gemini khi hết credit
  "resource_exhausted",
  "credit balance",
  // Codex khi workspace hết credit hoặc chạm hạn mức gói
  "usage_limit_exceeded",
  "usage limit",
  "out of credits",
];

// Giới hạn tốc độ tạm thời: thử lại sau ít phút có thể chạy được.
const RATE_LIMIT_KEYWORDS = ["rate limit", "rate_limit", "429", "too many requests", "overloaded"];

/**
 * Classifies a provider-capacity failure. Quota keywords win, since quota errors often also carry
 * HTTP 429 (e.g. `429 insufficient_quota`).
 */
export function classifyCapacityError(text: string): "quota" | "rate_limit" | null {
  const lower = text.toLowerCase();
  if (QUOTA_KEYWORDS.some((k) => lower.includes(k))) return "quota";
  if (RATE_LIMIT_KEYWORDS.some((k) => lower.includes(k))) return "rate_limit";
  return null;
}

export function isRateLimitError(text: string): boolean {
  return classifyCapacityError(text) !== null;
}

/**
 * Resolves the error kind of a thrown execution error: the explicit `error_kind` when an adapter set
 * one, otherwise derived from the legacy flags.
 */
export function errorKindOf(err: unknown): ErrorKind {
  if (!isPlainObject(err)) return "other";
  if (typeof err.error_kind === "string" && (ERROR_KINDS as readonly string[]).includes(err.error_kind)) {
    return err.error_kind as ErrorKind;
  }
  if (err.is_rate_limit === true) {
    return classifyCapacityError(typeof err.message === "string" ? err.message : "") ?? "rate_limit";
  }
  if (Array.isArray(err.permission_denials) && err.permission_denials.length > 0) return "permission";
  if (err.is_transient_startup === true) return "transient_startup";
  return "other";
}

const TRANSIENT_STARTUP_STDERR_RE =
  /failed to start conversation|backend returned an empty conversation id|session initialization failed|spawnSync .* EOF|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|socket hang up|connection reset/i;

const NON_STARTUP_STDERR_RE =
  /bị từ chối|permission_denials|auto-denied|Permission denied|không đáp ứng capability|vượt quá timeout|timed out|\btimeout\b|ETIMEDOUT/i;

/**
 * Verifies that CLI stdout produced zero model/session output (empty stdout, or stream-json with
 * no init/step_update/text/thinking events and only zero-turn error results).
 */
export function stdoutHasNoModelOutput(stdout: string, isStreamFormat: boolean): boolean {
  const trimmed = stdout.trim();
  if (!trimmed) return true;
  if (!isStreamFormat) return false;

  for (const rawLine of trimmed.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line === "spawnSync cmd EOF") continue;
    let obj: unknown;
    try {
      obj = JSON.parse(line);
    } catch {
      return false;
    }
    if (!isPlainObject(obj)) return false;

    if (
      obj.event === "init" ||
      obj.event === "step_update" ||
      obj.event === "text_delta" ||
      obj.event === "thinking_delta"
    ) {
      return false;
    }
    if (obj.event === "result" && isPlainObject(obj.result)) {
      const r = obj.result;
      if (r.status !== "ERROR") return false;
      if (typeof r.conversation_id === "string" && r.conversation_id.trim() !== "") return false;
      if (typeof r.num_turns === "number" && r.num_turns > 0) return false;
      if (typeof r.response === "string" && r.response.trim() !== "") return false;
      continue;
    }
    return false;
  }
  return true;
}

/**
 * Classifies whether a failed CLI call died during startup before producing any model output.
 * Matches transient error patterns against stderr ONLY, and never triggers if stdout has model output.
 */
export function classifyTransientStartupFailure(
  stderr: string,
  stdout: string,
  isStreamFormat: boolean,
): boolean {
  if (!stderr.trim()) return false;
  if (isRateLimitError(stderr)) return false;
  if (NON_STARTUP_STDERR_RE.test(stderr)) return false;
  if (!stdoutHasNoModelOutput(stdout, isStreamFormat)) return false;
  return TRANSIENT_STARTUP_STDERR_RE.test(stderr);
}

/**
 * Constructs an ExecutionError from a non-zero CLI exit, marking `is_transient_startup` only when
 * no model output was produced and stderr matches a transient startup failure.
 */
export function buildCliFailureError(
  provider: string,
  exitCode: number | null,
  stdout: string,
  stderr: string,
  isStreamFormat: boolean,
): ExecutionError {
  const combined = `${stderr}\n${stdout}`;
  const capacityKind = classifyCapacityError(combined);
  if (capacityKind) {
    return {
      message: `${provider} lỗi (${exitCode ?? -1}): ${combined.trim()}`,
      is_rate_limit: true,
      error_kind: capacityKind,
    };
  }
  const isTransient = classifyTransientStartupFailure(stderr, stdout, isStreamFormat);
  return {
    message: `${provider} lỗi (${exitCode ?? -1}): ${combined.trim()}`,
    is_rate_limit: false,
    is_transient_startup: isTransient,
    error_kind: isTransient ? "transient_startup" : "other",
  };
}

/**
 * Reads the adapter-supplied `is_transient_startup` flag for retry gating in the orchestrator.
 */
export function isTransientStartupError(err: unknown): boolean {
  if (!isPlainObject(err)) return false;
  if (err.is_rate_limit === true) return false;
  if (Array.isArray(err.permission_denials) && err.permission_denials.length > 0) return false;
  return err.is_transient_startup === true;
}

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parsePlainObject(text: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(text);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Extracts a root JSON plain object from raw CLI text, fenced code block, or top-level balanced braces.
 */
export function extractJson(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Model trả về chuỗi rỗng.");
  }

  const direct = parsePlainObject(trimmed);
  if (direct) return direct;

  // Try closing fences from farthest to nearest so nested code fences inside JSON strings do not truncate the object.
  let searchStart = 0;
  while (searchStart < trimmed.length) {
    const startIdx = trimmed.indexOf("```", searchStart);
    if (startIdx < 0) break;
    const afterStart = trimmed.slice(startIdx + 3);
    const nl = afterStart.indexOf("\n");
    if (nl < 0) break;
    const bodyStart = startIdx + 3 + nl + 1;
    const firstClose = trimmed.indexOf("```", bodyStart);
    if (firstClose < 0) break;

    const closePositions: number[] = [];
    let scan = firstClose;
    while (scan >= 0) {
      closePositions.push(scan);
      scan = trimmed.indexOf("```", scan + 3);
    }
    for (let i = closePositions.length - 1; i >= 0; i--) {
      const candidate = trimmed.slice(bodyStart, closePositions[i]).trim();
      const obj = parsePlainObject(candidate);
      if (obj) return obj;
    }

    searchStart = firstClose + 3;
  }

  // Only inspect top-level `{...}` spans; if a span fails to parse, skip past its closing `}` rather than descending into nested fragments.
  for (let idx = 0; idx < trimmed.length; idx++) {
    if (trimmed[idx] !== "{") continue;
    let depth = 0;
    let inStr = false;
    let escaped = false;
    let closedAt = -1;

    for (let pos = idx; pos < trimmed.length; pos++) {
      const c = trimmed[pos];
      if (inStr) {
        if (escaped) {
          escaped = false;
        } else if (c === "\\") {
          escaped = true;
        } else if (c === '"') {
          inStr = false;
        }
        continue;
      }
      if (c === '"') {
        inStr = true;
      } else if (c === "{") {
        depth += 1;
      } else if (c === "}") {
        depth -= 1;
        if (depth === 0) {
          closedAt = pos;
          break;
        }
      }
    }

    if (closedAt < 0) {
      break;
    }
    const slice = trimmed.slice(idx, closedAt + 1);
    const obj = parsePlainObject(slice);
    if (obj) return obj;
    idx = closedAt;
  }

  throw new Error("Không trích xuất được JSON object hợp lệ từ output của model.");
}

function parseJsonPointer(pointer: string): { ok: true; tokens: string[] } | { ok: false; error: string } {
  if (pointer === "") {
    return { ok: true, tokens: [] };
  }
  if (!pointer.startsWith("/")) {
    return { ok: false, error: `JSON Pointer '${pointer}' phải rỗng hoặc bắt đầu bằng '/'.` };
  }
  const rawSegments = pointer.slice(1).split("/");
  const tokens: string[] = [];
  for (const seg of rawSegments) {
    if (/~(?![01])/.test(seg)) {
      return { ok: false, error: `JSON Pointer '${pointer}' có escape '~' không hợp lệ (chỉ dùng ~0 hoặc ~1).` };
    }
    tokens.push(seg.replace(/~1/g, "/").replace(/~0/g, "~"));
  }
  return { ok: true, tokens };
}

function parseArrayIndex(token: string, len: number, allowDash: boolean): number | null {
  if (allowDash && token === "-") {
    return len;
  }
  if (!/^(?:0|[1-9]\d*)$/.test(token)) {
    return null;
  }
  return Number(token);
}

/**
 * Applies RFC 6902 JSON Patch operations (`add`, `remove`, `replace`) atomically on a deep clone.
 * Any invalid operation, pointer, index, or missing target rejects the whole patch with no partial mutation.
 */
export function applyJsonPatch(
  target: unknown,
  ops: readonly unknown[],
): { ok: true; value: unknown } | { ok: false; errors: string[] } {
  if (!Array.isArray(ops) || ops.length === 0) {
    return { ok: false, errors: ["JSON Patch phải là mảng chứa ít nhất một operation."] };
  }

  let doc = structuredClone(target);
  for (let i = 0; i < ops.length; i++) {
    const rawOp = ops[i];
    if (!isPlainObject(rawOp)) {
      return { ok: false, errors: [`patch[${i}]: operation phải là JSON object.`] };
    }
    const op = rawOp.op;
    if (op !== "add" && op !== "remove" && op !== "replace") {
      return { ok: false, errors: [`patch[${i}]: op '${String(op)}' không được hỗ trợ (chỉ cho phép add, remove, replace).`] };
    }
    const keys = Object.keys(rawOp);
    const badKey = keys.find((k) => k !== "op" && k !== "path" && k !== "value");
    if (badKey) {
      return { ok: false, errors: [`patch[${i}]: không hỗ trợ trường '${badKey}' (chỉ cho phép op, path, value).`] };
    }
    if (typeof rawOp.path !== "string") {
      return { ok: false, errors: [`patch[${i}]: path phải là chuỗi JSON Pointer.`] };
    }
    const needsValue = op === "add" || op === "replace";
    if (needsValue && (!Object.hasOwn(rawOp, "value") || rawOp.value === undefined)) {
      return { ok: false, errors: [`patch[${i}] (${op} ${rawOp.path}): thiếu trường value.`] };
    }

    const parsedPtr = parseJsonPointer(rawOp.path);
    if (!parsedPtr.ok) {
      return { ok: false, errors: [`patch[${i}]: ${parsedPtr.error}`] };
    }
    const tokens = parsedPtr.tokens;
    const clonedVal = needsValue ? structuredClone(rawOp.value) : undefined;

    if (tokens.length === 0) {
      if (op === "remove") {
        return { ok: false, errors: [`patch[${i}]: không thể remove node gốc (path="").`] };
      }
      doc = clonedVal;
      continue;
    }

    let parent: unknown = doc;
    for (let t = 0; t < tokens.length - 1; t++) {
      const seg = tokens[t];
      if (Array.isArray(parent)) {
        const idx = parseArrayIndex(seg, parent.length, false);
        if (idx === null || idx >= parent.length) {
          return { ok: false, errors: [`patch[${i}] (${op} ${rawOp.path}): index mảng '${seg}' ngoài phạm vi tại segment ${t}.`] };
        }
        parent = parent[idx];
      } else if (isPlainObject(parent)) {
        if (!Object.hasOwn(parent, seg)) {
          return { ok: false, errors: [`patch[${i}] (${op} ${rawOp.path}): path trung gian '${seg}' không tồn tại.`] };
        }
        parent = parent[seg];
      } else {
        return { ok: false, errors: [`patch[${i}] (${op} ${rawOp.path}): node cha không phải object/array tại '${seg}'.`] };
      }
    }

    const leaf = tokens[tokens.length - 1];
    if (Array.isArray(parent)) {
      const idx = parseArrayIndex(leaf, parent.length, op === "add");
      if (idx === null) {
        return { ok: false, errors: [`patch[${i}] (${op} ${rawOp.path}): index mảng '${leaf}' không hợp lệ.`] };
      }
      if (op === "add") {
        if (idx < 0 || idx > parent.length) {
          return { ok: false, errors: [`patch[${i}] (add ${rawOp.path}): index ${idx} ngoài phạm vi 0..${parent.length}.`] };
        }
        parent.splice(idx, 0, clonedVal);
      } else if (op === "replace") {
        if (idx < 0 || idx >= parent.length) {
          return { ok: false, errors: [`patch[${i}] (replace ${rawOp.path}): index ${idx} không tồn tại (độ dài ${parent.length}).`] };
        }
        parent[idx] = clonedVal;
      } else {
        if (idx < 0 || idx >= parent.length) {
          return { ok: false, errors: [`patch[${i}] (remove ${rawOp.path}): index ${idx} không tồn tại (độ dài ${parent.length}).`] };
        }
        parent.splice(idx, 1);
      }
    } else if (isPlainObject(parent)) {
      if (op === "add") {
        parent[leaf] = clonedVal;
      } else if (op === "replace") {
        if (!Object.hasOwn(parent, leaf) || parent[leaf] === undefined) {
          return { ok: false, errors: [`patch[${i}] (replace ${rawOp.path}): path không tồn tại để replace.`] };
        }
        parent[leaf] = clonedVal;
      } else {
        if (!Object.hasOwn(parent, leaf) || parent[leaf] === undefined) {
          return { ok: false, errors: [`patch[${i}] (remove ${rawOp.path}): path không tồn tại để remove.`] };
        }
        delete parent[leaf];
      }
    } else {
      return { ok: false, errors: [`patch[${i}] (${op} ${rawOp.path}): node cha không phải object hoặc array.`] };
    }
  }

  return { ok: true, value: doc };
}

export interface ParsedClaudeOutput {
  rawText: string;
  tokens: number | null;
  permissionDenials: PermissionDenialClassification;
}

/**
 * Parses `claude -p --output-format json` stdout, extracting result text, token sum, and classified `permission_denials`.
 */
export function parseClaudeJsonOutput(
  stdout: string,
  stepKey: string,
  options?: StepCapabilityOptions,
): ParsedClaudeOutput {
  let rawText = stdout;
  let tokens: number | null = null;
  let rawDenials: unknown;

  try {
    const outer = JSON.parse(stdout) as {
      result?: unknown;
      usage?: { input_tokens?: number; output_tokens?: number };
      permission_denials?: unknown;
    };
    if (typeof outer.result === "string") {
      rawText = outer.result;
    } else if (outer.result !== undefined) {
      rawText = JSON.stringify(outer.result);
    }
    if (
      outer.usage &&
      (typeof outer.usage.input_tokens === "number" ||
        typeof outer.usage.output_tokens === "number")
    ) {
      tokens = (outer.usage.input_tokens ?? 0) + (outer.usage.output_tokens ?? 0);
    }
    rawDenials = outer.permission_denials;
  } catch {
    // plain text fallback
  }

  return {
    rawText,
    tokens,
    permissionDenials: classifyPermissionDenials(rawDenials, stepKey, options),
  };
}

function runClaude(
  target: AgentTarget,
  cwd: string,
  prompt: string,
  timeoutMs: number,
  stepKey: string,
  options?: StepCapabilityOptions,
): ExecutionResult {
  const exe = findExecutable(["claude.exe", "claude.cmd", "claude"]);
  if (!exe) {
    throw { message: "Không tìm thấy `claude` CLI trong PATH.", is_rate_limit: false };
  }
  const args = buildClaudeArgs(target, stepKey, options);

  const started = Date.now();
  const out = runCmd(exe, args, cwd, prompt, timeoutMs);
  const duration_ms = Date.now() - started;

  if (out.timedOut) {
    throw {
      message: "`claude` vượt quá timeout.",
      is_rate_limit: false,
      error_kind: "timeout",
      duration_ms,
      provider: "claude",
      model: target.model,
    };
  }
  if (!out.exitOk) {
    throw buildCliFailureError("claude", out.exitCode, out.stdout, out.stderr, false);
  }

  const parsedOuter = parseClaudeJsonOutput(out.stdout, stepKey, options);
  const { deniedTools, blockingDenied, optionalDenied } = parsedOuter.permissionDenials;

  if (blockingDenied.length > 0) {
    const err: ExecutionError = {
      message: `Tool bắt buộc bị từ chối ở bước '${stepKey}' (claude dontAsk): ${blockingDenied.join(", ")}.`,
      is_rate_limit: false,
      permission_denials: deniedTools,
      tokens: parsedOuter.tokens,
      duration_ms,
      provider: "claude",
      model: target.model,
    };
    throw err;
  }

  let parsed_json: unknown;
  try {
    parsed_json = extractJson(parsedOuter.rawText);
  } catch (err) {
    const execErr: ExecutionError = {
      message: err instanceof Error ? err.message : String(err),
      is_rate_limit: false,
      raw_output: parsedOuter.rawText,
      tokens: parsedOuter.tokens,
      duration_ms,
      provider: "claude",
      model: target.model,
      ...(deniedTools.length > 0 ? { permission_denials: deniedTools } : {}),
    };
    throw execErr;
  }

  if (optionalDenied.length > 0) {
    console.warn(
      `[course-manager] Cảnh báo (${stepKey}/claude): tool tùy chọn bị từ chối (${optionalDenied.join(", ")}); một phần có thể chưa được kiểm chứng.`,
    );
  }

  return {
    provider: "claude",
    model: target.model,
    raw_output: parsedOuter.rawText,
    parsed_json,
    tokens: parsedOuter.tokens,
    duration_ms,
    ...(deniedTools.length > 0 ? { permission_denials: deniedTools } : {}),
    ...(optionalDenied.length > 0 ? { optional_permission_denials: optionalDenied } : {}),
  };
}

function runCodex(
  target: AgentTarget,
  cwd: string,
  prompt: string,
  timeoutMs: number,
): ExecutionResult {
  const exe = findExecutable(["codex.exe", "codex.cmd", "codex"]);
  if (!exe) {
    throw { message: "Không tìm thấy `codex` CLI trong PATH.", is_rate_limit: false };
  }
  const msgPath = path.join(os.tmpdir(), `cm-codex-${process.pid}-${Date.now()}.txt`);
  const args = [
    "exec",
    "--model",
    target.model,
    "--sandbox",
    "read-only",
    "--output-last-message",
    msgPath,
    "-",
  ];
  if (target.effort) {
    args.push("-c", `model_reasoning_effort="${target.effort}"`);
  }

  const started = Date.now();
  const out = runCmd(exe, args, cwd, prompt, timeoutMs);
  const duration_ms = Date.now() - started;

  let msgText = "";
  try {
    if (fs.existsSync(msgPath)) {
      msgText = fs.readFileSync(msgPath, "utf8");
      fs.unlinkSync(msgPath);
    }
  } catch {
    // ignore cleanup errors
  }

  if (out.timedOut) {
    throw {
      message: "`codex` vượt quá timeout.",
      is_rate_limit: false,
      error_kind: "timeout",
      duration_ms,
      provider: "codex",
      model: target.model,
    };
  }
  if (!out.exitOk) {
    throw buildCliFailureError("codex", out.exitCode, out.stdout, out.stderr, false);
  }

  const rawText = msgText.trim() ? msgText : out.stdout;
  let parsed_json: unknown;
  try {
    parsed_json = extractJson(rawText);
  } catch (err) {
    throw {
      message: err instanceof Error ? err.message : String(err),
      is_rate_limit: false,
      raw_output: rawText,
      duration_ms,
      provider: "codex",
      model: target.model,
    };
  }

  return {
    provider: "codex",
    model: target.model,
    raw_output: rawText,
    parsed_json,
    tokens: null,
    duration_ms,
  };
}

/**
 * Resolves the effective model identifier passed/recorded for an `agy` target (including effort level).
 */
export function resolveEffectiveAgyModel(
  target: Pick<AgentTarget, "model" | "effort">,
): string {
  if (target.effort && !target.model.endsWith(`-${target.effort}`)) {
    return `${target.model}-${target.effort}`;
  }
  return target.model;
}

/**
 * Formats provider:model string for run-log entries consistently with actual CLI execution.
 */
export function formatTargetModel(
  target: Pick<AgentTarget, "provider" | "model" | "effort">,
): string {
  return target.provider === "agy" ? resolveEffectiveAgyModel(target) : target.model;
}

/**
 * Selects the narrowest static repo `--settings` JSON file for an `agy` step based on capability rules.
 */
export function selectAgySettingsFile(
  stepKey: string,
  options?: StepCapabilityOptions,
): string {
  const cap = getStepCapability(stepKey, options);
  const hasYtCaptions = cap.allowed.some((r) => r.includes("youtube-captions.ts"));
  const filename = hasYtCaptions ? "agy-settings-lesson.json" : "agy-settings-readonly.json";
  return path.join(path.dirname(fileURLToPath(import.meta.url)), filename);
}

const AGY_SCHEMA_FILES: Readonly<Record<string, string>> = {
  brief: "brief.json",
  research: "research.json",
  curriculum: "curriculum.json",
  "curriculum-review": "curriculum-review.json",
  lesson: "lesson.json",
  "lesson-patch": "lesson-patch.json",
  "lesson-review": "lesson-review.json",
  "course-review": "course-review.json",
  "localize-glossary": "localize-glossary.json",
  "localize-lesson": "localize-lesson.json",
  "localize-review": "localize-review.json",
};

/**
 * Selects the JSON schema file for `agy --json-schema` when the step returns JSON.
 * Returns null when a step or explicit `options.schemaKey` has no JSON schema.
 */
export function selectAgySchemaFile(
  stepKey: string,
  options?: StepCapabilityOptions,
): string | null {
  const rawKey =
    options?.schemaKey !== undefined
      ? options.schemaKey.trim().toLowerCase()
      : canonicalCapabilityKey(stepKey);
  if (!rawKey) return null;
  if (rawKey === "lesson" || rawKey.startsWith("lesson:")) {
    const stepLower = stepKey.trim().toLowerCase();
    const candidateType =
      options?.lessonType?.trim() ||
      (rawKey.startsWith("lesson:")
        ? rawKey.slice("lesson:".length).trim()
        : stepLower.startsWith("lesson:")
          ? stepLower.slice("lesson:".length).trim()
          : "");
    if (candidateType) {
      const perTypePath = getLessonSchemaPath(candidateType);
      if (perTypePath) return perTypePath;
    }
  }
  const normalizedKey = rawKey.startsWith("lesson:") ? "lesson" : rawKey;
  const filename = Object.hasOwn(AGY_SCHEMA_FILES, normalizedKey)
    ? AGY_SCHEMA_FILES[normalizedKey]
    : undefined;
  if (!filename) return null;
  return path.join(path.dirname(fileURLToPath(import.meta.url)), "schemas", filename);
}

/**
 * Builds `agy` headless CLI arguments using stream-json transport and step-scoped `--settings`.
 */
export function buildAgyArgs(
  target: Pick<AgentTarget, "model" | "effort">,
  stepKey: string,
  options?: StepCapabilityOptions,
): string[] {
  const settingsFile = selectAgySettingsFile(stepKey, options);
  const schemaFile = selectAgySchemaFile(stepKey, options);
  const args = [
    "--model",
    target.model,
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--settings",
    settingsFile,
  ];
  if (schemaFile) {
    args.push("--json-schema", schemaFile);
  }
  if (target.effort && !target.model.endsWith(`-${target.effort}`)) {
    args.push("--effort", target.effort);
  }
  return args;
}

export function formatAgyStreamInput(prompt: string): string {
  return `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
}

export interface ParsedAgyOutput {
  rawText: string;
  structuredOutput: Record<string, unknown> | null;
  rawStructuredOutput: string | null;
  tokens: number | null;
  numTurns: number | null;
  resultError: string | null;
  sawResult: boolean;
  permissionDenials: PermissionDenialClassification;
}

/**
 * Parses `agy --output-format stream-json` NDJSON output and stderr permission denials.
 */
export function parseAgyStreamOutput(
  stdout: string,
  stderr: string,
  stepKey: string,
  options?: StepCapabilityOptions,
): ParsedAgyOutput {
  let rawText = stdout;
  let structuredOutput: Record<string, unknown> | null = null;
  let rawStructuredOutput: string | null = null;
  let tokens: number | null = null;
  let numTurns: number | null = null;
  let resultError: string | null = null;
  const rawDenials: unknown[] = [];
  const activeCommands = new Map<number, string>();
  let lastCommand: string | undefined;
  let sawResult = false;
  let sawNonResultEvent = false;
  let hasBashDenial = false;

  const extractUsageTokens = (usage: unknown): number | null => {
    if (!isPlainObject(usage)) return null;
    if (typeof usage.total_tokens === "number") return usage.total_tokens;
    if (typeof usage.input_tokens === "number" || typeof usage.output_tokens === "number") {
      return (typeof usage.input_tokens === "number" ? usage.input_tokens : 0) +
        (typeof usage.output_tokens === "number" ? usage.output_tokens : 0);
    }
    return null;
  };

  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(trimmed);
      if (!isPlainObject(parsed)) continue;
      obj = parsed;
    } catch {
      continue;
    }

    if (obj.event === "step_update" && isPlainObject(obj.step_update)) {
      sawNonResultEvent = true;
      const su = obj.step_update;
      const stepIdx = typeof su.step_index === "number" ? su.step_index : -1;
      const toolName = typeof su.tool_name === "string" ? su.tool_name : "";
      const toolInfo = isPlainObject(su.tool_info) ? su.tool_info : undefined;
      if (su.step_type === "tool" && toolName === "run_command" && toolInfo && isPlainObject(toolInfo.parameters)) {
        const cmd = toolInfo.parameters.CommandLine;
        if (typeof cmd === "string") {
          lastCommand = cmd;
          if (stepIdx >= 0) activeCommands.set(stepIdx, cmd);
        }
      }
      if (su.step_type === "tool" && su.state === "ERROR" && toolName) {
        const errObj = toolInfo && isPlainObject(toolInfo.error) ? toolInfo.error : undefined;
        const errMsg = typeof errObj?.message === "string" ? errObj.message : "";
        if (/permission check failed|Permission denied/i.test(errMsg)) {
          if (toolName === "run_command") {
            const cmd = (stepIdx >= 0 ? activeCommands.get(stepIdx) : undefined) ?? lastCommand;
            rawDenials.push({
              tool_name: "Bash",
              ...(cmd ? { tool_input: { command: cmd } } : {}),
            });
            hasBashDenial = true;
          } else {
            rawDenials.push(toolName);
          }
        }
      }
      continue;
    }

    if (obj.event === "result" && isPlainObject(obj.result)) {
      sawResult = true;
      const res = obj.result;
      if (typeof res.response === "string") {
        rawText = res.response;
      } else if (typeof res.result === "string") {
        rawText = res.result;
      } else if (res.response !== undefined) {
        rawText = JSON.stringify(res.response);
      } else if (res.structured_output !== undefined) {
        rawText = "";
      }
      if (res.structured_output !== undefined) {
        if (isPlainObject(res.structured_output)) {
          structuredOutput = res.structured_output;
          rawStructuredOutput = null;
        } else {
          structuredOutput = null;
          rawStructuredOutput =
            typeof res.structured_output === "string"
              ? res.structured_output
              : JSON.stringify(res.structured_output);
        }
      }
      tokens = extractUsageTokens(res.usage) ?? tokens;
      if (typeof res.num_turns === "number") {
        numTurns = res.num_turns;
      }
      if (res.status === "ERROR") {
        resultError =
          typeof res.error === "string"
            ? res.error
            : res.error !== undefined
              ? JSON.stringify(res.error)
              : "agy trả về status ERROR.";
      }
      if (Array.isArray(res.permission_denials)) {
        rawDenials.push(...res.permission_denials);
      }
      continue;
    }

    if (typeof obj.event === "string" && obj.event !== "result") {
      sawNonResultEvent = true;
    }

    if (!sawResult && ("response" in obj || "result" in obj || "structured_output" in obj)) {
      sawResult = true;
      if (typeof obj.response === "string") rawText = obj.response;
      else if (typeof obj.result === "string") rawText = obj.result;
      if (obj.structured_output !== undefined) {
        if (isPlainObject(obj.structured_output)) {
          structuredOutput = obj.structured_output;
          rawStructuredOutput = null;
        } else {
          structuredOutput = null;
          rawStructuredOutput =
            typeof obj.structured_output === "string"
              ? obj.structured_output
              : JSON.stringify(obj.structured_output);
        }
      }
      tokens = extractUsageTokens(obj.usage) ?? tokens;
      if (Array.isArray(obj.permission_denials)) {
        rawDenials.push(...obj.permission_denials);
      }
    }
  }

  if (!sawResult && sawNonResultEvent) {
    rawText = "";
    resultError = resultError ?? "Stream agy kết thúc nhưng thiếu sự kiện result cuối cùng.";
  }

  const autoDeniedRe = /a tool required the "([^"]+)" permission that headless mode cannot prompt for, so it was auto-denied/gi;
  for (const m of stderr.matchAll(autoDeniedRe)) {
    const perm = (m[1] ?? "").trim();
    if (!perm) continue;
    if (perm.toLowerCase() === "command") {
      if (!hasBashDenial) {
        rawDenials.push({
          tool_name: "Bash",
          ...(lastCommand ? { tool_input: { command: lastCommand } } : {}),
        });
        hasBashDenial = true;
      }
    } else {
      rawDenials.push(perm);
    }
  }

  return {
    rawText,
    structuredOutput,
    rawStructuredOutput,
    tokens,
    numTurns,
    resultError,
    sawResult,
    permissionDenials: classifyPermissionDenials(rawDenials, stepKey, options),
  };
}

/**
 * Resolves `parsed_json` and diagnostic `raw_output` from parsed `agy` stream output,
 * preferring validated `structuredOutput` directly before falling back to `extractJson`.
 */
export function resolveAgyJsonResult(parsedOuter: ParsedAgyOutput): {
  parsed_json: unknown;
  raw_output: string;
} {
  const trimmedRawText = parsedOuter.rawText.trim();
  if (parsedOuter.structuredOutput !== null) {
    const serialized = JSON.stringify(parsedOuter.structuredOutput);
    const raw_output =
      trimmedRawText && trimmedRawText !== serialized
        ? `${serialized}\n${parsedOuter.rawText}`
        : serialized;
    return {
      parsed_json: parsedOuter.structuredOutput,
      raw_output,
    };
  }

  const fallbackInput = trimmedRawText
    ? parsedOuter.rawText
    : (parsedOuter.rawStructuredOutput ?? parsedOuter.rawText);
  const raw_output =
    parsedOuter.rawStructuredOutput && trimmedRawText
      ? `${parsedOuter.rawStructuredOutput}\n${parsedOuter.rawText}`
      : fallbackInput;
  try {
    return {
      parsed_json: extractJson(fallbackInput),
      raw_output,
    };
  } catch (err) {
    throw {
      message: err instanceof Error ? err.message : String(err),
      raw_output,
    };
  }
}

function runAgy(
  target: AgentTarget,
  cwd: string,
  prompt: string,
  timeoutMs: number,
  stepKey: string,
  options?: StepCapabilityOptions,
): ExecutionResult {
  const exe = findExecutable(["agy.exe", "agy.cmd", "agy"]);
  if (!exe) {
    throw { message: "Không tìm thấy `agy` CLI trong PATH.", is_rate_limit: false };
  }
  const args = buildAgyArgs(target, stepKey, options);
  const stdinPayload = formatAgyStreamInput(prompt);

  const started = Date.now();
  const out = runCmd(exe, args, cwd, stdinPayload, timeoutMs);
  const duration_ms = Date.now() - started;
  const effectiveModel = resolveEffectiveAgyModel(target);

  if (out.timedOut) {
    throw {
      message: "`agy` vượt quá timeout.",
      is_rate_limit: false,
      error_kind: "timeout",
      duration_ms,
      provider: "agy",
      model: effectiveModel,
    };
  }
  if (!out.exitOk) {
    throw buildCliFailureError("agy", out.exitCode, out.stdout, out.stderr, true);
  }

  const parsedOuter = parseAgyStreamOutput(out.stdout, out.stderr, stepKey, options);
  const { deniedTools, blockingDenied, optionalDenied } = parsedOuter.permissionDenials;

  if (blockingDenied.length > 0) {
    const err: ExecutionError = {
      message: `Tool bắt buộc bị từ chối ở bước '${stepKey}' (agy): ${blockingDenied.join(", ")}.`,
      is_rate_limit: false,
      permission_denials: deniedTools,
      tokens: parsedOuter.tokens,
      duration_ms,
      provider: "agy",
      model: effectiveModel,
    };
    throw err;
  }

  if (parsedOuter.resultError) {
    const capacityKind = classifyCapacityError(`${parsedOuter.resultError}\n${out.stderr}`);
    const isRateLimit = capacityKind !== null;
    const isSchemaError = parsedOuter.sawResult && /schema|json_schema|structured_output/i.test(parsedOuter.resultError);
    const isTransient =
      !isRateLimit &&
      !isSchemaError &&
      deniedTools.length === 0 &&
      classifyTransientStartupFailure(out.stderr, out.stdout, true);
    const rawOnError = parsedOuter.rawText.trim()
      ? parsedOuter.rawText
      : (parsedOuter.rawStructuredOutput ?? (out.stdout.trim() ? out.stdout : undefined));
    const err: ExecutionError = {
      message: `agy lỗi ở bước '${stepKey}': ${parsedOuter.resultError}`,
      is_rate_limit: isRateLimit,
      is_transient_startup: isTransient,
      error_kind:
        capacityKind ??
        (isSchemaError
          ? "schema"
          : deniedTools.length > 0
            ? "permission"
            : isTransient
              ? "transient_startup"
              : "other"),
      tokens: parsedOuter.tokens,
      duration_ms,
      provider: "agy",
      model: effectiveModel,
      ...(rawOnError ? { raw_output: rawOnError } : {}),
      ...(deniedTools.length > 0 ? { permission_denials: deniedTools } : {}),
    };
    throw err;
  }

  if (
    !parsedOuter.rawText.trim() &&
    !parsedOuter.structuredOutput &&
    !parsedOuter.rawStructuredOutput &&
    deniedTools.length > 0
  ) {
    const err: ExecutionError = {
      message: `Tool bị từ chối ở bước '${stepKey}' (agy headless auto-denied): ${deniedTools.join(", ")}.`,
      is_rate_limit: false,
      permission_denials: deniedTools,
      tokens: parsedOuter.tokens,
      duration_ms,
      provider: "agy",
      model: effectiveModel,
    };
    throw err;
  }

  let resolved: { parsed_json: unknown; raw_output: string };
  try {
    resolved = resolveAgyJsonResult(parsedOuter);
  } catch (err) {
    const rawOut =
      typeof err === "object" &&
      err !== null &&
      "raw_output" in err &&
      typeof (err as { raw_output?: unknown }).raw_output === "string"
        ? (err as { raw_output: string }).raw_output
        : parsedOuter.rawText;
    const msg =
      typeof err === "object" && err !== null && "message" in err
        ? String((err as { message: unknown }).message)
        : err instanceof Error
          ? err.message
          : String(err);
    const execErr: ExecutionError = {
      message: msg,
      is_rate_limit: false,
      raw_output: rawOut,
      tokens: parsedOuter.tokens,
      duration_ms,
      provider: "agy",
      model: effectiveModel,
      ...(deniedTools.length > 0 ? { permission_denials: deniedTools } : {}),
    };
    throw execErr;
  }

  if (optionalDenied.length > 0) {
    console.warn(
      `[course-manager] Cảnh báo (${stepKey}/agy): tool tùy chọn bị từ chối (${optionalDenied.join(", ")}); một phần có thể chưa được kiểm chứng.`,
    );
  }

  return {
    provider: "agy",
    model: resolveEffectiveAgyModel(target),
    raw_output: resolved.raw_output,
    parsed_json: resolved.parsed_json,
    tokens: parsedOuter.tokens,
    duration_ms,
    ...(parsedOuter.numTurns !== null ? { num_turns: parsedOuter.numTurns } : {}),
    ...(deniedTools.length > 0 ? { permission_denials: deniedTools } : {}),
    ...(optionalDenied.length > 0 ? { optional_permission_denials: optionalDenied } : {}),
  };
}

async function runLiteLlm(
  litellmUrl: string,
  target: AgentTarget,
  prompt: string,
  timeoutMs: number,
): Promise<ExecutionResult> {
  const url = `${litellmUrl.replace(/\/+$/, "")}/v1/chat/completions`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  const apiKey = process.env.LITELLM_API_KEY?.trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const started = Date.now();
  let resp: Response;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: target.model,
        messages: [{ role: "user", content: prompt }],
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw {
      message: `Không gọi được LiteLLM: ${err instanceof Error ? err.message : String(err)}`,
      is_rate_limit: false,
      duration_ms: Date.now() - started,
      provider: "litellm",
      model: target.model,
    };
  }

  const duration_ms = Date.now() - started;
  const text = await resp.text();
  if (!resp.ok) {
    throw {
      message: `LiteLLM HTTP ${resp.status}: ${text}`,
      is_rate_limit: resp.status === 429 || isRateLimitError(text),
      error_kind: classifyCapacityError(text) ?? (resp.status === 429 ? "rate_limit" : "other"),
      duration_ms,
      provider: "litellm",
      model: target.model,
    };
  }

  const body = JSON.parse(text) as {
    choices?: Array<{ message?: { content?: string } }>;
    usage?: { total_tokens?: number };
  };
  const content = body.choices?.[0]?.message?.content ?? "";
  let parsed_json: unknown;
  try {
    parsed_json = extractJson(content);
  } catch (err) {
    throw {
      message: err instanceof Error ? err.message : String(err),
      is_rate_limit: false,
      raw_output: content,
      tokens: body.usage?.total_tokens ?? null,
      duration_ms,
      provider: "litellm",
      model: target.model,
    };
  }

  return {
    provider: "litellm",
    model: target.model,
    raw_output: content,
    parsed_json,
    tokens: body.usage?.total_tokens ?? null,
    duration_ms,
  };
}

async function executeTarget(
  profile: AgentProfile,
  target: AgentTarget,
  cwd: string,
  prompt: string,
  timeoutMs: number,
  stepKey: string,
  options?: StepCapabilityOptions,
): Promise<ExecutionResult> {
  assertProviderSupportsStep(target.provider, stepKey, options);
  switch (target.provider) {
    case "claude":
      return runClaude(target, cwd, prompt, timeoutMs, stepKey, options);
    case "codex":
      return runCodex(target, cwd, prompt, timeoutMs);
    case "agy":
      return runAgy(target, cwd, prompt, timeoutMs, stepKey, options);
    case "litellm":
      return runLiteLlm(profile.litellm_url, target, prompt, timeoutMs);
    default:
      throw {
        message: `Provider '${target.provider}' chưa được hỗ trợ trực tiếp.`,
        is_rate_limit: false,
      };
  }
}

export interface ExecuteProfileHooks {
  lessonType?: string;
  hasHandoff?: boolean;
  schemaKey?: string;
  onAttemptStart?: (target: AgentTarget) => void;
  onAttemptError?: (target: AgentTarget, error: ExecutionError) => void;
}

export function getProviderCapabilityError(
  provider: string,
  stepKey: string,
  options?: StepCapabilityOptions,
): ExecutionError | null {
  try {
    assertProviderSupportsStep(provider, stepKey, options);
    return null;
  } catch (err) {
    return err as ExecutionError;
  }
}

export async function executeWithProfile(
  profile: AgentProfile,
  stepKey: string,
  cwd: string,
  prompt: string,
  timeoutMs: number,
  hooksOrLessonType?: string | ExecuteProfileHooks,
): Promise<ExecutionResult> {
  const hooks: ExecuteProfileHooks =
    typeof hooksOrLessonType === "string"
      ? { lessonType: hooksOrLessonType }
      : (hooksOrLessonType ?? {});
  const capOptions: StepCapabilityOptions = {
    hasHandoff: hooks.hasHandoff,
    schemaKey: hooks.schemaKey,
    lessonType: hooks.lessonType,
  };
  const primary = resolveStepTarget(profile, stepKey, hooks.lessonType);
  const fb = profile.fallback;
  // Retrying the very target that just failed would only spend the same exhausted quota again.
  const fbIsPrimary = !!fb && fb.provider === primary.provider && fb.model === primary.model;
  const fbTarget: AgentTarget | null =
    fb && fb.enabled && !fbIsPrimary
      ? { provider: fb.provider, model: fb.model, effort: fb.effort }
      : null;

  const primaryCapErr = getProviderCapabilityError(primary.provider, stepKey, capOptions);
  if (primaryCapErr) {
    hooks.onAttemptStart?.(primary);
    hooks.onAttemptError?.(primary, primaryCapErr);
    if (!fbTarget || fb?.on_rate_limit) {
      throw primaryCapErr;
    }
    const fbCapErr = getProviderCapabilityError(fbTarget.provider, stepKey, capOptions);
    if (fbCapErr) {
      hooks.onAttemptStart?.(fbTarget);
      hooks.onAttemptError?.(fbTarget, fbCapErr);
      throw {
        message: `Không có provider đủ capability cho bước '${stepKey}': [primary ${primary.provider}] ${primaryCapErr.message} | [fallback ${fbTarget.provider}] ${fbCapErr.message}`,
        is_rate_limit: false,
        error_kind: "other",
        provider: primary.provider,
        model: primary.model,
      } satisfies ExecutionError;
    }
    hooks.onAttemptStart?.(fbTarget);
    try {
      return await executeTarget(profile, fbTarget, cwd, prompt, timeoutMs, stepKey, capOptions);
    } catch (fbErr) {
      hooks.onAttemptError?.(fbTarget, fbErr as ExecutionError);
      throw fbErr;
    }
  }

  hooks.onAttemptStart?.(primary);
  try {
    return await executeTarget(profile, primary, cwd, prompt, timeoutMs, stepKey, capOptions);
  } catch (err) {
    const execErr = err as ExecutionError;
    hooks.onAttemptError?.(primary, execErr);
    if (fbTarget && (!fb?.on_rate_limit || execErr.is_rate_limit)) {
      const fbCapErr = getProviderCapabilityError(fbTarget.provider, stepKey, capOptions);
      if (fbCapErr) {
        hooks.onAttemptStart?.(fbTarget);
        hooks.onAttemptError?.(fbTarget, fbCapErr);
        throw {
          message: `${execErr.message} | [fallback ${fbTarget.provider}] ${fbCapErr.message}`,
          is_rate_limit: false,
          error_kind: execErr.error_kind ?? "other",
          provider: primary.provider,
          model: primary.model,
        } satisfies ExecutionError;
      }
      hooks.onAttemptStart?.(fbTarget);
      try {
        return await executeTarget(profile, fbTarget, cwd, prompt, timeoutMs, stepKey, capOptions);
      } catch (fbErr) {
        hooks.onAttemptError?.(fbTarget, fbErr as ExecutionError);
        throw fbErr;
      }
    }
    throw execErr;
  }
}

export function appendRunLog(
  courseDir: string,
  step: number,
  lessonId: string | null,
  role: string,
  model: string,
  event: "start" | "end",
  result?: string,
  tokens?: number | null,
  durationMs?: number | null,
  permissionDenials?: readonly string[],
  errorKind?: ErrorKind,
): void {
  appendRunLogEntry(courseDir, {
    step,
    lesson_id: lessonId,
    role,
    model,
    action: event,
    event,
    result: result ?? null,
    tokens,
    duration_ms: durationMs,
    permission_denials: permissionDenials,
    error_kind: errorKind,
  });
}
