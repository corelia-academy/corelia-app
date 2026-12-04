// Thư viện dùng chung cho ghi và đọc run-log.jsonl (.ts & .mjs).
import fs from "node:fs";
import path from "node:path";

export const RUN_LOG_RESULTS = ["ok", "needs_fix", "needs_coordinator", "error"];
const VALID_END_RESULTS = new Set(RUN_LOG_RESULTS);
// Loại lỗi của lượt `end` có result `error`; course-manager dùng lại danh sách này.
export const RUN_LOG_ERROR_KINDS = [
  "quota",
  "rate_limit",
  "timeout",
  "permission",
  "transient_startup",
  "schema",
  "other",
];

/**
 * Chuẩn hóa kết quả `end` về enum thống nhất (`ok | needs_fix | needs_coordinator | error`),
 * hỗ trợ map các giá trị lịch sử (`đạt`, `cần_sửa`, `rerun`, `fail`).
 */
export function normalizeRunLogResult(raw) {
  if (raw === null || raw === undefined) return null;
  const lower = String(raw).trim().toLowerCase();
  if (!lower) return null;
  if (lower === "ok" || lower === "đạt") return "ok";
  if (lower === "needs_fix" || lower === "cần_sửa" || lower === "rerun") return "needs_fix";
  if (lower === "needs_coordinator") return "needs_coordinator";
  if (lower === "error" || lower === "fail") return "error";
  return lower;
}

/**
 * Trả về true nếu kết quả lượt chạy biểu thị cần sửa hoặc lỗi thử lại.
 */
export function isRetryRunLogResult(raw) {
  const norm = normalizeRunLogResult(raw);
  return norm === "needs_fix" || norm === "error";
}

/**
 * Chuẩn hóa tên role trong run-log.jsonl về canonical step role.
 */
export function normalizeRunLogRole(raw) {
  const lower = String(raw ?? "").trim().toLowerCase();
  if (lower === "brief" || lower === "01-brief") return "brief";
  if (lower === "research" || lower === "02-research") return "research";
  if (lower === "curriculum" || lower === "03-curriculum") return "curriculum";
  if (lower === "curriculum-review" || lower === "04-curriculum-review") {
    return "curriculum-review";
  }
  if (lower === "lesson" || lower === "05-lesson" || lower === "lesson-patch") return "lesson";
  if (lower === "lesson-review" || lower === "06-lesson-review") return "lesson-review";
  if (lower === "course-review" || lower === "07-course-review") return "course-review";
  return lower || "unknown";
}

function normalizeStepValue(step) {
  if (typeof step === "number" && Number.isFinite(step)) return step;
  const s = String(step ?? "").trim();
  if (!s) return "-";
  if (/^\d+$/.test(s)) return Number(s);
  return s;
}

function normalizeLessonId(lessonId) {
  if (typeof lessonId !== "string") return null;
  const trimmed = lessonId.trim();
  if (!trimmed || trimmed === "-") return null;
  return trimmed;
}

/**
 * Ghi một dòng entry hợp lệ vào `<courseDir>/run-log.jsonl`.
 * Với `action === "end"`, bắt buộc `result` nằm trong `RUN_LOG_RESULTS` (sau normalize).
 * Bỏ qua các field đo lường (`tokens`, `tool_uses`, `duration_ms`) khi không có số liệu thật.
 */
export function appendRunLogEntry(courseDir, rawEntry) {
  const dir = path.resolve(courseDir);
  fs.mkdirSync(dir, { recursive: true });
  const action =
    rawEntry?.action === "end" || rawEntry?.event === "end"
      ? "end"
      : rawEntry?.action === "start" || rawEntry?.event === "start"
        ? "start"
        : null;
  if (!action) {
    throw new Error(`action run-log không hợp lệ: "${String(rawEntry?.action ?? rawEntry?.event ?? "")}"`);
  }

  let normalizedResult = null;
  if (action === "end") {
    normalizedResult = normalizeRunLogResult(rawEntry?.result);
    if (!normalizedResult || !VALID_END_RESULTS.has(normalizedResult)) {
      throw new Error(
        `result cho action "end" phải thuộc [${RUN_LOG_RESULTS.join(", ")}] (nhận: ${String(rawEntry?.result ?? null)})`,
      );
    }
  }

  const role = String(rawEntry?.role ?? "").trim() || "-";
  const model = String(rawEntry?.model ?? "").trim() || "-";
  const entry = {
    timestamp:
      typeof rawEntry?.timestamp === "string" && rawEntry.timestamp.trim()
        ? rawEntry.timestamp
        : new Date().toISOString(),
    step: normalizeStepValue(rawEntry?.step),
    lesson_id: normalizeLessonId(rawEntry?.lesson_id ?? null),
    role,
    model,
    action,
    event: action,
    result: normalizedResult,
  };

  if (action === "end") {
    for (const key of ["tokens", "tool_uses", "duration_ms"]) {
      const val = rawEntry?.[key];
      if (typeof val === "number" && Number.isFinite(val) && val >= 0) {
        entry[key] = val;
      }
    }
    if (Array.isArray(rawEntry?.permission_denials) && rawEntry.permission_denials.length > 0) {
      entry.permission_denials = rawEntry.permission_denials;
    }
    if (rawEntry?.error_kind !== undefined && rawEntry?.error_kind !== null) {
      if (normalizedResult !== "error") {
        throw new Error(`error_kind chỉ hợp lệ khi result là "error" (nhận: ${normalizedResult})`);
      }
      if (!RUN_LOG_ERROR_KINDS.includes(rawEntry.error_kind)) {
        throw new Error(
          `error_kind phải thuộc [${RUN_LOG_ERROR_KINDS.join(", ")}] (nhận: ${String(rawEntry.error_kind)})`,
        );
      }
      entry.error_kind = rawEntry.error_kind;
    }
  }

  const logFile = path.join(dir, "run-log.jsonl");
  fs.appendFileSync(logFile, `${JSON.stringify(entry)}\n`, "utf8");
  return entry;
}

function readEntries(courseDir) {
  const file = path.join(path.resolve(courseDir), "run-log.jsonl");
  if (!fs.existsSync(file)) return [];
  const entries = [];
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        entries.push(parsed);
      }
    } catch {
      // bỏ dòng hỏng, không làm hỏng báo cáo
    }
  }
  return entries;
}

function stepLabel(step) {
  if (typeof step === "number" && Number.isFinite(step)) return String(step);
  if (typeof step === "string" && step.trim()) return step.trim();
  return "-";
}

/**
 * Đọc và tổng hợp toàn bộ `run-log.jsonl` theo `[step, normalized_role, model]`,
 * dùng chung cho `cost-lib.mjs` và `state.ts`.
 */
export function summarizeRunLog(courseDir, options = {}) {
  const nowMs =
    typeof options?.nowMs === "number" && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();
  const entries = readEntries(courseDir);
  const openExact = new Map();
  const openByRole = new Map();
  const groups = new Map();

  for (const e of entries) {
    const kind = String(e.action || e.event || "").trim().toLowerCase();
    const stepStr = stepLabel(e.step);
    const lid = normalizeLessonId(e.lesson_id ?? null);
    const rawRole = typeof e.role === "string" && e.role.trim() ? e.role.trim() : "unknown";
    const normRole = normalizeRunLogRole(rawRole);
    const model = typeof e.model === "string" && e.model.trim() ? e.model.trim() : "-";
    const exactKey = `${stepStr}|${lid ?? "-"}|${rawRole}|${model}`;
    const roleKey = `${stepStr}|${lid ?? "-"}|${rawRole}`;

    if (kind === "start") {
      const startedMs = e.timestamp ? Date.parse(e.timestamp) : nowMs;
      const elapsed_ms = Number.isFinite(startedMs) ? Math.max(0, nowMs - startedMs) : 0;
      const record = {
        step: stepStr,
        lesson_id: lid,
        raw_role: rawRole,
        normalized_role: normRole,
        model,
        started_at: typeof e.timestamp === "string" ? e.timestamp : "",
        started_ms: Number.isFinite(startedMs) ? startedMs : null,
        elapsed_ms,
        likely_orphan: elapsed_ms > 30 * 60 * 1000,
        exactKey,
        roleKey,
      };
      if (!openExact.has(exactKey)) openExact.set(exactKey, []);
      openExact.get(exactKey).push(record);
      if (!openByRole.has(roleKey)) openByRole.set(roleKey, []);
      openByRole.get(roleKey).push(record);
      continue;
    }

    if (kind !== "end") continue;

    let matched = null;
    const exactList = openExact.get(exactKey);
    if (exactList && exactList.length > 0) {
      matched = exactList.pop();
      const roleList = openByRole.get(roleKey);
      if (roleList) {
        const idx = roleList.lastIndexOf(matched);
        if (idx !== -1) roleList.splice(idx, 1);
      }
    } else {
      const roleList = openByRole.get(roleKey);
      if (roleList && roleList.length > 0) {
        matched = roleList.pop();
        const mExact = openExact.get(matched.exactKey);
        if (mExact) {
          const idx = mExact.lastIndexOf(matched);
          if (idx !== -1) mExact.splice(idx, 1);
        }
      }
    }

    const endedMs = e.timestamp ? Date.parse(e.timestamp) : Number.NaN;
    const wall =
      matched && matched.started_ms !== null && Number.isFinite(endedMs)
        ? Math.max(0, endedMs - matched.started_ms)
        : null;

    const gKey = `${stepStr}|${normRole}|${model}`;
    if (!groups.has(gKey)) {
      groups.set(gKey, {
        step: stepStr,
        role: normRole,
        normalized_role: normRole,
        raw_role: rawRole,
        model,
        calls: 0,
        measured_calls: 0,
        tokens: 0,
        tool_uses: 0,
        duration_ms: 0,
        retries: 0,
      });
    }
    const g = groups.get(gKey);
    g.calls += 1;
    if (typeof e.tokens === "number" && Number.isFinite(e.tokens)) {
      g.measured_calls += 1;
      g.tokens += e.tokens;
    }
    if (typeof e.tool_uses === "number" && Number.isFinite(e.tool_uses)) {
      g.tool_uses += e.tool_uses;
    }
    const duration =
      typeof e.duration_ms === "number" && Number.isFinite(e.duration_ms) && e.duration_ms >= 0
        ? e.duration_ms
        : wall;
    if (typeof duration === "number" && Number.isFinite(duration) && duration >= 0) {
      g.duration_ms += duration;
    }
    if (isRetryRunLogResult(e.result)) {
      g.retries += 1;
    }
  }

  const openCalls = [];
  for (const list of openByRole.values()) {
    for (const item of list) {
      openCalls.push({
        step: item.step,
        lesson_id: item.lesson_id,
        raw_role: item.raw_role,
        normalized_role: item.normalized_role,
        model: item.model,
        started_at: item.started_at,
        elapsed_ms: item.elapsed_ms,
        likely_orphan: item.likely_orphan,
      });
    }
  }

  const rows = [...groups.values()].sort(
    (a, b) =>
      String(a.step).localeCompare(String(b.step), "en", { numeric: true }) ||
      a.normalized_role.localeCompare(b.normalized_role),
  );
  const totals = rows.reduce(
    (t, r) => ({
      calls: t.calls + r.calls,
      measured_calls: t.measured_calls + r.measured_calls,
      tokens: t.tokens + r.tokens,
      tool_uses: t.tool_uses + r.tool_uses,
      duration_ms: t.duration_ms + r.duration_ms,
      retries: t.retries + r.retries,
    }),
    { calls: 0, measured_calls: 0, tokens: 0, tool_uses: 0, duration_ms: 0, retries: 0 },
  );

  return { rows, totals, open_calls: openCalls.length, openCalls };
}
