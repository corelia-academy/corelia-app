import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  countReviewRounds,
  isReviewRoundRecorded,
  reviewFingerprint,
} from "../../.claude/skills/course-author/scripts/course-status-lib.mjs";
import { runLintScript, runScript } from "../../.claude/skills/course-author/scripts/lint-runner.mjs";
import { appendRunLogEntry } from "../../.claude/skills/course-author/scripts/run-log-lib.mjs";
import { recordArtifacts } from "../../.claude/skills/course-author/scripts/provenance-lib.mjs";
import { checkResearchVideoEvidence } from "../../.claude/skills/course-author/scripts/research-video-gate.mjs";
import { recordReviewStamp } from "../../.claude/skills/course-author/scripts/verification-lib.mjs";
import {
  appendRunLog,
  applyJsonPatch,
  errorKindOf,
  executeWithProfile,
  formatTargetModel,
  isPlainObject,
  isTransientStartupError,
} from "./adapter.ts";
import {
  buildCourseStepBundle,
  buildPromptBundle,
  computeJsonDiffPaths,
  curriculumReviewAckPath,
  extractResearchIdSets,
  resolveResearchSupplementContext,
  stepNumber,
} from "./context.ts";
import {
  assertActivePhase,
  getPhaseLessonIds,
  mergeCurriculumPhases,
  mergeResearchPhases,
  resolveCoursePhaseState,
} from "./phase.ts";
import { loadProfile, resolveStepTarget } from "./profile.ts";
import { validateLessonSchema, validateStepSchema, type StepSchemaKey } from "./schema-validator.ts";
import { inspectCourse } from "./state.ts";
import type {
  AgentProfile,
  AgentTarget,
  CourseRunOutcome,
  CourseStepKind,
  CourseStepOutcome,
  JsonPatchOperation,
  LessonRunOutcome,
  PatchRecord,
  RunOptions,
  StepTrace,
} from "./types.ts";
import {
  TIER2_HEADING,
  findPendingTier2Steps,
  hasTier2Section,
  stripTier2Section,
  verifyLesson,
} from "./verify.ts";

const VALID_UPSTREAMS = new Set(["research", "curriculum", "frame"]);

function runScriptAndCollect(
  repoRoot: string,
  scriptName: string,
  args: readonly string[],
): string[] {
  const script = path.join(repoRoot, ".claude", "skills", "course-author", "scripts", scriptName);
  const res = runLintScript(script, args, { cwd: repoRoot });
  if (!res.ok) {
    throw new Error(res.error);
  }
  return res.lines;
}

function runHelperScript(
  repoRoot: string,
  scriptName: string,
  args: readonly string[],
): void {
  const script = path.join(repoRoot, ".claude", "skills", "course-author", "scripts", scriptName);
  const res = runScript(script, args, { cwd: repoRoot });
  if (!res.ok) {
    throw new Error(res.error);
  }
}

export function detectCoordinatorException(revJson: Record<string, unknown>): string | null {
  const issues = Array.isArray(revJson.issues) ? revJson.issues : [];
  const reasons: string[] = [];
  for (const item of issues) {
    if (!item || typeof item !== "object") continue;
    const rec = item as { severity?: unknown; upstream?: unknown; problem?: unknown };
    if (rec.severity !== "blocking") continue;
    if (typeof rec.upstream === "string" && VALID_UPSTREAMS.has(rec.upstream)) {
      const prob =
        typeof rec.problem === "string" && rec.problem.trim()
          ? rec.problem.trim()
          : "cần xử lý ở bước trước";
      reasons.push(`[upstream=${rec.upstream}] ${prob}`);
    }
  }
  return reasons.length > 0 ? reasons.join(" | ") : null;
}

export { countReviewRounds };

/**
 * Bản `reviews/<id>.json` hiện có mà không trùng nội dung với bất kỳ `<id>.r<N>.json` nào
 * là bản được ghi ngoài `cm` (không qua lịch sử vòng). Lưu nguyên byte của nó thành vòng kế tiếp
 * trước khi bị ghi đè, để không mất review và số vòng vẫn đếm đúng.
 * Không lưu khi bản hiện có trùng nội dung với `incomingRaw` (chính bản sắp ghi), để một review
 * đã ghi tay rồi mới đưa qua `cm record-review` không bị tính thành hai vòng.
 * Trả về đường dẫn bản đã lưu, hoặc null nếu không cần lưu.
 */
export function archiveUntrackedLatestReview(
  courseDir: string,
  id: string,
  incomingRaw?: string,
): string | null {
  const reviewsDir = path.join(courseDir, "reviews");
  const latestPath = path.join(reviewsDir, `${id}.json`);
  if (!fs.existsSync(latestPath)) return null;
  const latestRaw = fs.readFileSync(latestPath, "utf8");
  if (incomingRaw !== undefined && reviewFingerprint(incomingRaw) === reviewFingerprint(latestRaw)) {
    return null;
  }
  if (isReviewRoundRecorded(courseDir, id, latestRaw)) return null;
  const archivePath = path.join(reviewsDir, `${id}.r${countReviewRounds(courseDir, id) + 1}.json`);
  fs.writeFileSync(archivePath, latestRaw, "utf8");
  return archivePath;
}

function collectReviewInputPaths(courseDir: string, id: string): string[] {
  if (id === "curriculum" || id.startsWith("curriculum.")) {
    const phaseId = id.startsWith("curriculum.") ? id.slice("curriculum.".length) : null;
    const inputs = ["brief.json", "metadata.json", "frame.md", "research.json", "curriculum.json", "final_assignment.json"];
    if (phaseId) {
      inputs.push(`research/${phaseId}.json`, `curriculum/${phaseId}.json`);
      const handoffPath = path.join(courseDir, "handoff.json");
      if (fs.existsSync(handoffPath)) {
        try {
          const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8")) as { phases?: Array<{ id?: string }> };
          for (const p of handoff.phases ?? []) {
            if (p?.id) {
              inputs.push(`curriculum/${p.id}.json`);
              if (p.id === phaseId) break;
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return Array.from(new Set(inputs));
  }
  if (id === "course" || id.startsWith("course.")) {
    const phaseId = id.startsWith("course.") ? id.slice("course.".length) : null;
    const inputs = ["brief.json", "metadata.json", "frame.md", "curriculum.json", "final_assignment.json"];
    const allowedPhases = new Set<string>();
    if (phaseId) {
      const handoffPath = path.join(courseDir, "handoff.json");
      if (fs.existsSync(handoffPath)) {
        try {
          const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8")) as { phases?: Array<{ id?: string }> };
          for (const p of handoff.phases ?? []) {
            if (p?.id) {
              allowedPhases.add(p.id);
              inputs.push(`curriculum/${p.id}.json`);
              if (p.id === phaseId) break;
            }
          }
        } catch {
          // ignore
        }
      }
      if (!allowedPhases.size) {
        allowedPhases.add(phaseId);
        inputs.push(`curriculum/${phaseId}.json`);
      }
    }
    const currPath = path.join(courseDir, "curriculum.json");
    if (fs.existsSync(currPath)) {
      try {
        const curr = JSON.parse(fs.readFileSync(currPath, "utf8")) as {
          modules?: Array<{ phase_id?: string; lessons?: Array<{ lesson_id?: string }> }>;
        };
        for (const m of curr.modules ?? []) {
          if (phaseId && m.phase_id && !allowedPhases.has(m.phase_id)) continue;
          for (const l of m.lessons ?? []) {
            if (l?.lesson_id) inputs.push(`lessons/${l.lesson_id}.json`);
          }
        }
      } catch {
        // ignore
      }
    }
    return Array.from(new Set(inputs));
  }
  return ["brief.json", `lessons/${id}.json`, `verification/${id}.md`, `verification/${id}.json`];
}

export function writeReviewWithHistory(
  courseDir: string,
  id: string,
  data: unknown,
): { latestPath: string; roundPath: string; round: number; archivedPath: string | null } {
  const reviewsDir = path.join(courseDir, "reviews");
  fs.mkdirSync(reviewsDir, { recursive: true });
  const payload = `${JSON.stringify(data, null, 2)}\n`;
  const archivedPath = archiveUntrackedLatestReview(courseDir, id, payload);
  const round = countReviewRounds(courseDir, id) + 1;
  const latestPath = path.join(reviewsDir, `${id}.json`);
  const roundPath = path.join(reviewsDir, `${id}.r${round}.json`);
  fs.writeFileSync(latestPath, payload, "utf8");
  fs.writeFileSync(roundPath, payload, "utf8");
  recordArtifacts(courseDir, [latestPath], { source: "cm", step: "review" });
  recordReviewStamp(courseDir, id, collectReviewInputPaths(courseDir, id));
  return { latestPath, roundPath, round, archivedPath };
}

export interface ExternalReviewMeta {
  /** Nhãn model của child đã sinh review, ví dụ `coordinator:codex-gpt-6.2`. */
  model: string;
  tokens?: number;
  duration_ms?: number;
}

export interface ExternalReviewOutcome {
  review_id: string;
  role: "lesson-review" | "curriculum-review" | "course-review";
  round: number;
  round_path: string;
  archived_path: string | null;
  verdict: string;
  lint_problems: string[];
  result: "ok" | "needs_fix";
}

/**
 * Ghi nhận một review do coordinator/child sinh ngoài `cm run-*` (đường ngoại lệ khi provider lỗi):
 * kiểm schema, lưu lịch sử vòng như `cm` tự chạy, chạy `review-lint.mjs`, rồi ghi cặp start/end vào
 * `run-log.jsonl`. Không chạy patch hay follow-up của course-review; việc đó vẫn do `cm run-*` làm.
 */
export function recordExternalReview(
  repoRoot: string,
  slug: string,
  reviewId: string,
  data: unknown,
  meta: ExternalReviewMeta,
): ExternalReviewOutcome {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  if (!fs.existsSync(courseDir)) {
    throw new Error(`Không tìm thấy khóa .course-runs/${slug}`);
  }
  const model = meta.model.trim();
  if (!model) throw new Error("Thiếu nhãn model (--model) của child đã sinh review.");

  let role: ExternalReviewOutcome["role"];
  let stepNum: number;
  let lessonId: string | null = null;
  let phaseId: string | null = null;
  if (reviewId === "curriculum" || reviewId.startsWith("curriculum.")) {
    role = "curriculum-review";
    stepNum = 4;
    phaseId = reviewId === "curriculum" ? null : reviewId.slice("curriculum.".length);
  } else if (reviewId === "course" || reviewId.startsWith("course.")) {
    role = "course-review";
    stepNum = 7;
  } else {
    role = "lesson-review";
    stepNum = 6;
    lessonId = reviewId;
    if (!fs.existsSync(path.join(courseDir, "lessons", `${reviewId}.json`))) {
      throw new Error(`Không có lessons/${reviewId}.json để gắn review.`);
    }
    const declared = isPlainObject(data) ? data.lesson_id : undefined;
    if (declared !== reviewId) {
      throw new Error(`lesson_id trong review (${String(declared)}) khác ${reviewId}.`);
    }
  }

  const schemaRes = validateStepSchema(role, data);
  if (!schemaRes.ok) {
    throw new Error(`Review '${reviewId}' vi phạm schema ${role}: ${schemaRes.errors.join(" | ")}`);
  }

  const saved = writeReviewWithHistory(courseDir, reviewId, data);
  if (role === "curriculum-review") clearCurriculumReviewAck(courseDir, phaseId);
  const lintProblems = runScriptAndCollect(repoRoot, "review-lint.mjs", [courseDir, reviewId]);
  const verdict = isPlainObject(data) && typeof data.verdict === "string" ? data.verdict : "needs_fix";
  const result = verdict === "pass" && lintProblems.length === 0 ? "ok" : "needs_fix";

  const endedAt = Date.now();
  const startedAt = meta.duration_ms !== undefined ? endedAt - meta.duration_ms : endedAt;
  appendRunLogEntry(courseDir, {
    timestamp: new Date(startedAt).toISOString(),
    step: stepNum,
    lesson_id: lessonId,
    role,
    model,
    action: "start",
  });
  appendRunLogEntry(courseDir, {
    timestamp: new Date(endedAt).toISOString(),
    step: stepNum,
    lesson_id: lessonId,
    role,
    model,
    action: "end",
    result,
    tokens: meta.tokens,
    duration_ms: meta.duration_ms,
  });

  return {
    review_id: reviewId,
    role,
    round: saved.round,
    round_path: saved.roundPath,
    archived_path: saved.archivedPath,
    verdict,
    lint_problems: lintProblems,
    result,
  };
}

function savePatchRecordForRound(
  courseDir: string,
  lessonId: string,
  round: number,
  beforePatch: Record<string, unknown>,
  afterPatch: Record<string, unknown>,
  patchOps?: JsonPatchOperation[] | Record<string, unknown>,
): string {
  const cacheDir = path.join(courseDir, ".cm-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const recordPath = path.join(cacheDir, `${lessonId}.patch.r${round}.json`);
  let baseline = beforePatch;
  if (fs.existsSync(recordPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(recordPath, "utf8")) as Partial<PatchRecord>;
      if (prev && typeof prev.before_lesson === "object" && prev.before_lesson !== null && !Array.isArray(prev.before_lesson)) {
        baseline = prev.before_lesson as Record<string, unknown>;
      }
    } catch {
      // keep current beforePatch as baseline if existing cache file is corrupted
    }
  }
  const record: PatchRecord = {
    round,
    changed_fields: computeJsonDiffPaths(baseline, afterPatch),
    before_lesson: baseline,
    ...(patchOps ? { patch: patchOps } : {}),
  };
  fs.writeFileSync(recordPath, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return recordPath;
}

function saveRawPatchTurnArtifact(
  courseDir: string,
  lessonId: string,
  round: number | null,
  patchOps: JsonPatchOperation[] | Record<string, unknown>,
  applied: boolean,
  guardErrors: readonly string[],
): string {
  const cacheDir = path.join(courseDir, ".cm-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  let seq = 1;
  while (fs.existsSync(path.join(cacheDir, `${lessonId}.patch.turn-${seq}.json`))) {
    seq += 1;
  }
  const outPath = path.join(cacheDir, `${lessonId}.patch.turn-${seq}.json`);
  const payload = {
    turn: seq,
    round,
    lesson_id: lessonId,
    applied,
    guard_errors: [...guardErrors],
    patch: patchOps,
  };
  fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return outPath;
}

const PROTECTED_OBJECT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "": [
    "lesson_id",
    "title",
    "short_description",
    "summary",
    "source_ids",
    "article",
    "video",
    "quiz",
    "practice",
    "code",
    "verification_plan",
  ],
  article: ["description_markdown", "diagrams"],
  video: ["video_id", "start_seconds", "end_seconds", "description_markdown"],
  quiz: ["questions"],
  practice: ["mode", "instructions_markdown", "checklist_items"],
  code: [
    "mode",
    "language",
    "file_path",
    "instructions",
    "starter_source",
    "solution_source",
    "reference_solution",
    "blanks",
    "hints",
    "tests",
  ],
};

const PROTECTED_ARRAY_ITEM_FIELDS: Readonly<Record<string, readonly string[]>> = {
  "practice.checklist_items": [
    "id",
    "title",
    "action",
    "expected",
    "record",
    "common_errors",
    "snippet",
  ],
  "quiz.questions": ["prompt", "options", "correct_index", "explanation"],
  "quiz.questions[].options": ["text"],
  "article.diagrams": ["id", "alt", "nodes", "edges"],
  "article.diagrams[].nodes": ["id", "label"],
  "article.diagrams[].edges": ["from", "to", "label"],
  "code.blanks": ["id", "accepted_answers", "feedback"],
  verification_plan: ["id", "kind", "tier", "action", "expected", "not_run_reason"],
};

function hasOwnNonUndefined(obj: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(obj, key) && obj[key] !== undefined;
}

function checkProtectedArrayStructure(
  beforeArr: readonly unknown[],
  afterArr: unknown,
  arrPath: string,
  violations: string[],
): void {
  if (beforeArr.length === 0 || !beforeArr.every((x) => isPlainObject(x))) {
    return;
  }
  const beforeObjs = beforeArr as Record<string, unknown>[];
  if (!Array.isArray(afterArr)) {
    violations.push(`${arrPath}: mảng object trước patch bị đổi kiểu thành ${typeof afterArr} sau patch.`);
    return;
  }
  const hasNonObj = afterArr.some((x) => !isPlainObject(x));
  if (hasNonObj) {
    afterArr.forEach((x, idx) => {
      if (!isPlainObject(x)) {
        violations.push(
          `${arrPath}[${idx}]: phần tử phải là JSON object (mọi phần tử trước patch là object), nhận được ${JSON.stringify(x)}.`,
        );
      }
    });
    return;
  }

  const afterObjs = afterArr as Record<string, unknown>[];
  const protectedFields = PROTECTED_ARRAY_ITEM_FIELDS[arrPath] ?? [];
  const beforeById = new Map<string, Record<string, unknown>>();
  for (const item of beforeObjs) {
    if (typeof item.id === "string" && item.id.trim()) {
      beforeById.set(item.id, item);
    }
  }
  const commonBeforeFields = protectedFields.filter((fk) =>
    beforeObjs.every((item) => hasOwnNonUndefined(item, fk)),
  );

  for (let i = 0; i < afterObjs.length; i++) {
    const afterItem = afterObjs[i];
    const matchedBefore =
      typeof afterItem.id === "string" && beforeById.has(afterItem.id)
        ? beforeById.get(afterItem.id)!
        : i < beforeObjs.length
          ? beforeObjs[i]
          : null;
    const reqFields = matchedBefore
      ? protectedFields.filter((fk) => hasOwnNonUndefined(matchedBefore, fk))
      : commonBeforeFields;

    for (const fk of reqFields) {
      if (!hasOwnNonUndefined(afterItem, fk)) {
        violations.push(`${arrPath}[${i}]: thiếu field '${fk}' đã có trước patch.`);
      } else if (
        fk !== "not_run_reason" &&
        matchedBefore &&
        matchedBefore[fk] !== null &&
        afterItem[fk] === null
      ) {
        violations.push(`${arrPath}[${i}].${fk}: không được đặt null cho field bắt buộc.`);
      }
    }

    const nestedBefore = matchedBefore ?? beforeObjs[0];
    for (const nk of Object.keys(nestedBefore)) {
      if (!hasOwnNonUndefined(afterItem, nk)) continue;
      const bVal = nestedBefore[nk];
      const aVal = afterItem[nk];
      if (Array.isArray(bVal)) {
        checkProtectedArrayStructure(bVal, aVal, `${arrPath}[].${nk}`, violations);
      } else if (isPlainObject(bVal)) {
        if (!isPlainObject(aVal)) {
          violations.push(`${arrPath}[${i}].${nk}: field object trước patch bị đổi sang ${typeof aVal}.`);
        } else if (arrPath === "practice.checklist_items" && nk === "snippet") {
          for (const sk of ["language", "code"]) {
            if (hasOwnNonUndefined(bVal, sk)) {
              if (!hasOwnNonUndefined(aVal, sk)) {
                violations.push(`${arrPath}[${i}].snippet.${sk}: thiếu field đã có trước patch.`);
              } else if (bVal[sk] !== null && aVal[sk] === null) {
                violations.push(`${arrPath}[${i}].snippet.${sk}: không được đặt null cho field bắt buộc.`);
              }
            }
          }
        }
      }
    }
  }
}

function checkProtectedObjectStructure(
  beforeObj: Record<string, unknown>,
  afterObj: Record<string, unknown>,
  objectPath: string,
  violations: string[],
): void {
  const fields = PROTECTED_OBJECT_FIELDS[objectPath] ?? [];
  for (const fk of fields) {
    if (hasOwnNonUndefined(beforeObj, fk)) {
      const full = objectPath ? `${objectPath}.${fk}` : fk;
      if (!hasOwnNonUndefined(afterObj, fk)) {
        violations.push(`${full}: thiếu field đã có trước patch (không được remove).`);
      } else if (beforeObj[fk] !== null && afterObj[fk] === null) {
        violations.push(`${full}: không được đặt null cho field bắt buộc.`);
      }
    }
  }

  for (const k of Object.keys(beforeObj)) {
    if (!hasOwnNonUndefined(afterObj, k)) continue;
    const childPath = objectPath ? `${objectPath}.${k}` : k;
    const beforeVal = beforeObj[k];
    const afterVal = afterObj[k];
    if (isPlainObject(beforeVal)) {
      if (!isPlainObject(afterVal)) {
        violations.push(`${childPath}: object trước patch bị đổi thành ${typeof afterVal} sau patch.`);
      } else {
        checkProtectedObjectStructure(beforeVal, afterVal, childPath, violations);
      }
    } else if (Array.isArray(beforeVal)) {
      checkProtectedArrayStructure(beforeVal, afterVal, childPath, violations);
    }
  }
}

/**
 * Validates post-patch lesson integrity: preserves array-of-objects elements and protected
 * fields checked by `lesson-lint.mjs` (rejecting removal or null-overwrite of protected fields).
 */
export function validatePatchedLessonStructure(
  beforeLesson: Record<string, unknown>,
  afterLesson: Record<string, unknown>,
): string[] {
  const violations: string[] = [];
  checkProtectedObjectStructure(beforeLesson, afterLesson, "", violations);
  return violations;
}

function recordCurriculumReviewAck(courseDir: string, phaseId: string | null): void {
  const revPath = phaseId
    ? path.join(courseDir, "reviews", `curriculum.${phaseId}.json`)
    : path.join(courseDir, "reviews", "curriculum.json");
  if (!fs.existsSync(revPath)) return;
  try {
    const revStat = fs.statSync(revPath);
    const ackPath = curriculumReviewAckPath(courseDir, phaseId);
    fs.mkdirSync(path.dirname(ackPath), { recursive: true });
    fs.writeFileSync(
      ackPath,
      `${JSON.stringify({ superseded_review_mtime_ms: revStat.mtimeMs }, null, 2)}\n`,
      "utf8",
    );
  } catch {
    // ignore cache write failure
  }
}

function clearCurriculumReviewAck(courseDir: string, phaseId: string | null): void {
  const ackPath = curriculumReviewAckPath(courseDir, phaseId);
  try {
    if (fs.existsSync(ackPath)) fs.unlinkSync(ackPath);
  } catch {
    // ignore cleanup failure
  }
}

function saveRawFailureArtifact(
  courseDir: string,
  idOrStep: string,
  role: string,
  rawText: string,
): string {
  const safeId = idOrStep.replace(/[\\/:*?"<>|]/g, "_");
  const safeRole = role.replace(/[\\/:*?"<>|]/g, "_");
  const rawPath = path.join(courseDir, ".cm-cache", `${safeId}.${safeRole}.raw.txt`);
  fs.mkdirSync(path.dirname(rawPath), { recursive: true });
  fs.writeFileSync(rawPath, rawText, "utf8");
  return rawPath;
}

async function executeLoggedAttempt(
  opts: RunOptions,
  profile: AgentProfile,
  courseDir: string,
  repoRoot: string,
  stepNum: number,
  lessonId: string | null,
  role: string,
  stepKey: string,
  prompt: string,
  lessonType?: string,
  validate?: (parsed: unknown) => string | null,
): Promise<{
  provider: string;
  model: string;
  raw_output: string;
  parsed_json: unknown;
  tokens: number | null;
  duration_ms: number;
  num_turns?: number | null;
  permission_denials?: string[];
}> {
  const executor = opts.execute ?? executeWithProfile;
  const fallbackTarget = resolveStepTarget(profile, stepKey, lessonType);
  const hasHandoff = fs.existsSync(path.join(courseDir, "handoff.json"));

  for (let attempt = 0; attempt < 2; attempt++) {
    let loggedStart = false;
    let erroredByHook = false;

    try {
      const res = await executor(profile, stepKey, repoRoot, prompt, opts.timeout_secs * 1000, {
        lessonType,
        hasHandoff,
        schemaKey: role,
        onAttemptStart: (target: AgentTarget) => {
          loggedStart = true;
          appendRunLog(
            courseDir,
            stepNum,
            lessonId,
            role,
            `${target.provider}:${formatTargetModel(target)}`,
            "start",
          );
        },
        onAttemptError: (target: AgentTarget, error) => {
          erroredByHook = true;
          appendRunLog(
            courseDir,
            stepNum,
            lessonId,
            role,
            `${target.provider}:${formatTargetModel(target)}`,
            "end",
            "error",
            error.tokens ?? null,
            error.duration_ms ?? null,
            error.permission_denials,
            errorKindOf(error),
          );
        },
      });
      if (!loggedStart) {
        loggedStart = true;
        appendRunLog(
          courseDir,
          stepNum,
          lessonId,
          role,
          `${res.provider}:${res.model}`,
          "start",
        );
      }
      const shapeErr = validate ? validate(res.parsed_json) : null;
      if (shapeErr) {
        const rawText =
          res.raw_output && res.raw_output.length > 0
            ? res.raw_output
            : (JSON.stringify(res.parsed_json, null, 2) ?? String(res.parsed_json));
        throw {
          message: shapeErr,
          is_rate_limit: false,
          error_kind: "schema",
          raw_output: rawText,
          tokens: res.tokens,
          duration_ms: res.duration_ms,
          provider: res.provider,
          model: res.model,
          ...(res.permission_denials && res.permission_denials.length > 0
            ? { permission_denials: res.permission_denials }
            : {}),
        };
      }
      return res;
    } catch (err) {
      const errDenials =
        typeof err === "object" &&
        err !== null &&
        "permission_denials" in err &&
        Array.isArray((err as { permission_denials?: unknown }).permission_denials)
          ? ((err as { permission_denials: unknown[] }).permission_denials.filter(
              (x): x is string => typeof x === "string",
            ))
          : undefined;
      const errTokens =
        typeof err === "object" &&
        err !== null &&
        "tokens" in err &&
        typeof (err as { tokens?: unknown }).tokens === "number"
          ? (err as { tokens: number }).tokens
          : null;
      const errDurationMs =
        typeof err === "object" &&
        err !== null &&
        "duration_ms" in err &&
        typeof (err as { duration_ms?: unknown }).duration_ms === "number"
          ? (err as { duration_ms: number }).duration_ms
          : null;
      const errModelLabel =
        typeof err === "object" &&
        err !== null &&
        typeof (err as { provider?: unknown }).provider === "string" &&
        typeof (err as { model?: unknown }).model === "string"
          ? `${(err as { provider: string }).provider}:${(err as { model: string }).model}`
          : `${fallbackTarget.provider}:${formatTargetModel(fallbackTarget)}`;
      if (!loggedStart) {
        appendRunLog(
          courseDir,
          stepNum,
          lessonId,
          role,
          errModelLabel,
          "start",
        );
      }
      if (!erroredByHook) {
        appendRunLog(
          courseDir,
          stepNum,
          lessonId,
          role,
          errModelLabel,
          "end",
          "error",
          errTokens,
          errDurationMs,
          errDenials,
          errorKindOf(err),
        );
      }
      if (attempt === 0 && isTransientStartupError(err)) {
        continue;
      }
      let msg =
        typeof err === "object" && err !== null && "message" in err
          ? String((err as { message: unknown }).message)
          : String(err);
      if (
        typeof err === "object" &&
        err !== null &&
        "raw_output" in err &&
        typeof (err as { raw_output?: unknown }).raw_output === "string"
      ) {
        const rawFile = saveRawFailureArtifact(
          courseDir,
          lessonId ?? stepKey,
          role,
          (err as { raw_output: string }).raw_output,
        );
        if (!msg.includes(rawFile)) {
          msg = `${msg} (raw output: ${rawFile})`;
        }
      }
      // Machine-readable tag: the coordinator stops on `quota` instead of substituting the step.
      throw new Error(`[error_kind=${errorKindOf(err)}] ${msg}`);
    }
  }

  throw new Error("Không thực thi được bước sau retry.");
}

function saveRawStepFailureArtifact(
  courseDir: string,
  step: string,
  problems: readonly string[],
  rawPayload: unknown,
): string {
  const cacheDir = path.join(courseDir, ".cm-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const safeName = step.replace(/[^a-zA-Z0-9._-]+/g, "_");
  let seq = 1;
  while (fs.existsSync(path.join(cacheDir, `${safeName}.failed-${seq}.json`))) {
    seq += 1;
  }
  const outPath = path.join(cacheDir, `${safeName}.failed-${seq}.json`);
  const payload = {
    step,
    attempt: seq,
    problems: [...problems],
    output: rawPayload,
  };
  fs.writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return outPath;
}

function lintCurriculumInStagingDir(
  repoRoot: string,
  courseDir: string,
  slug: string,
  curriculumData: unknown,
  candidateFiles: {
    finalAssignment?: unknown;
    frameMd?: string | null;
  },
): { labelsData: unknown; lintProblems: string[] } {
  const stageRoot = fs.mkdtempSync(path.join(os.tmpdir(), "cm-curr-stage-"));
  const stageCourseDir = path.join(stageRoot, ".course-runs", slug);
  try {
    fs.mkdirSync(stageCourseDir, { recursive: true });
    const backlogSrc = path.join(repoRoot, ".course-plan", "backlog.json");
    if (fs.existsSync(backlogSrc)) {
      fs.mkdirSync(path.join(stageRoot, ".course-plan"), { recursive: true });
      fs.copyFileSync(backlogSrc, path.join(stageRoot, ".course-plan", "backlog.json"));
    }
    for (const rel of [
      "brief.json",
      "research.json",
      "handoff.json",
      "phase-state.json",
      "map.json",
      "metadata.json",
      "final_assignment.json",
      "frame.md",
    ]) {
      const src = path.join(courseDir, rel);
      if (fs.existsSync(src)) {
        fs.copyFileSync(src, path.join(stageCourseDir, rel));
      }
    }
    fs.writeFileSync(
      path.join(stageCourseDir, "curriculum.json"),
      `${JSON.stringify(curriculumData, null, 2)}\n`,
      "utf8",
    );
    if (candidateFiles.finalAssignment !== undefined && candidateFiles.finalAssignment !== null) {
      fs.writeFileSync(
        path.join(stageCourseDir, "final_assignment.json"),
        `${JSON.stringify(candidateFiles.finalAssignment, null, 2)}\n`,
        "utf8",
      );
    }
    if (typeof candidateFiles.frameMd === "string" && candidateFiles.frameMd.trim()) {
      fs.writeFileSync(path.join(stageCourseDir, "frame.md"), candidateFiles.frameMd, "utf8");
    }
    runHelperScript(repoRoot, "labels.mjs", [stageCourseDir]);
    const labelsPath = path.join(stageCourseDir, "labels.json");
    const labelsData = fs.existsSync(labelsPath)
      ? (JSON.parse(fs.readFileSync(labelsPath, "utf8")) as unknown)
      : null;
    const lintProblems = runScriptAndCollect(repoRoot, "curriculum-lint.mjs", [stageCourseDir]);
    return { labelsData, lintProblems };
  } finally {
    fs.rmSync(stageRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  }
}

async function runLoggedStepWithSchemaRetry(
  opts: RunOptions,
  profile: AgentProfile,
  courseDir: string,
  repoRoot: string,
  stepNum: number,
  lessonId: string | null,
  role: string,
  capabilityStep: string,
  basePrompt: string,
  schemaKey: StepSchemaKey,
  lessonType?: string,
) {
  let prompt = basePrompt;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let lastSchemaErrors: string[] | null = null;
    try {
      return await executeLoggedAttempt(
        opts,
        profile,
        courseDir,
        repoRoot,
        stepNum,
        lessonId,
        role,
        capabilityStep,
        prompt,
        lessonType,
        (parsed) => {
          const schemaRes = validateStepSchema(schemaKey, parsed);
          if (!schemaRes.ok) {
            lastSchemaErrors = schemaRes.errors;
            return `Output '${schemaKey}' vi phạm schema: ${schemaRes.errors.join(" | ")}`;
          }
          lastSchemaErrors = null;
          return null;
        },
      );
    } catch (err) {
      if (attempt === 1 && lastSchemaErrors && lastSchemaErrors.length > 0) {
        prompt =
          `${basePrompt}\n\n# Lỗi schema ở lượt trước (bắt buộc sửa đúng theo schema)\n` +
          lastSchemaErrors.map((e) => `- ${e}`).join("\n");
        continue;
      }
      throw err;
    }
  }
  throw new Error(`Không thực thi được bước '${schemaKey}' sau retry schema.`);
}

function checkResearchIdStability(
  courseDir: string,
  phaseId: string | null,
  candidate: Record<string, unknown>,
  force: boolean,
): string[] {
  const supCtx = resolveResearchSupplementContext(courseDir, phaseId);
  if (!supCtx) return [];
  const { sourceIds: candSourceIds, topicIds: candTopicIds } = extractResearchIdSets(candidate);
  const candSourceSet = new Set(candSourceIds);
  const candTopicSet = new Set(candTopicIds);
  const refSourceSet = new Set(supCtx.referencedSourceIds);
  const refTopicSet = new Set(supCtx.referencedTopicIds);
  const problems: string[] = [];

  for (const sid of supCtx.existingSourceIds) {
    if (candSourceSet.has(sid)) continue;
    if (refSourceSet.has(sid)) {
      problems.push(
        `research-id-stability: source_id "${sid}" đang được curriculum/lesson tham chiếu nhưng bị xóa hoặc đổi`,
      );
    } else if (!force) {
      problems.push(
        `research-id-stability: source_id "${sid}" bị xóa hoặc đổi (bổ sung phải giữ ID cũ, hoặc dùng --force nếu chưa có bài tham chiếu)`,
      );
    }
  }

  for (const tid of supCtx.existingTopicIds) {
    if (candTopicSet.has(tid)) continue;
    if (refTopicSet.has(tid)) {
      problems.push(
        `research-id-stability: topic_id "${tid}" đang được curriculum tham chiếu nhưng bị xóa hoặc đổi`,
      );
    } else if (!force) {
      problems.push(
        `research-id-stability: topic_id "${tid}" bị xóa hoặc đổi (bổ sung phải giữ ID cũ, hoặc dùng --force nếu chưa có bài tham chiếu)`,
      );
    }
  }

  return problems;
}

export async function runCourseStep(
  repoRoot: string,
  slug: string,
  step: CourseStepKind,
  opts: RunOptions,
  reviewPhaseId?: string,
): Promise<CourseStepOutcome> {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const { profile } = loadProfile(repoRoot, slug);
  let reviewPhase: ReturnType<typeof resolveCoursePhaseState> | undefined;
  if (reviewPhaseId) {
    const phaseState = resolveCoursePhaseState(repoRoot, slug);
    if (step !== "course-review" || phaseState.mode !== "phased" ||
        !phaseState.produced_phases.includes(reviewPhaseId)) {
      throw new Error("--phase chỉ dùng cho course-review của một phase đã chốt.");
    }
    const index = phaseState.phases.findIndex((phase) => phase.id === reviewPhaseId);
    if (index < 0) throw new Error("Không tìm thấy phase cần review.");
    reviewPhase = {
      ...phaseState, current_phase: phaseState.phases[index], current_phase_index: index,
      all_done: false, is_last_phase: index === phaseState.phases.length - 1,
    };
  }
  const bundle = buildCourseStepBundle(repoRoot, slug, step, reviewPhase);
  const target = resolveStepTarget(profile, step);

  if (opts.dry_run) {
    return {
      slug,
      step,
      dry_run: true,
      provider: target.provider,
      model: target.model,
      result: "planned",
      written_files: [bundle.bundle_path],
      lint_problems: [],
    };
  }

  const sNum = stepNumber(step);
  const res = await runLoggedStepWithSchemaRetry(
    opts,
    profile,
    courseDir,
    repoRoot,
    sNum,
    null,
    step,
    step,
    bundle.prompt,
    step,
  );

  const writeJson = (filePath: string, val: unknown): string => {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, `${JSON.stringify(val, null, 2)}\n`, "utf8");
    recordArtifacts(courseDir, [filePath], { source: "cm", step });
    return filePath;
  };

  const parsed = res.parsed_json as Record<string, unknown>;
  const writtenFiles: string[] = [];
  let lintProblems: string[] = [];
  let logResult = "ok";

  const phaseState = reviewPhase ?? resolveCoursePhaseState(repoRoot, slug);
  const isPhasedStep = phaseState.mode === "phased" && step !== "brief";
  const activePhase = isPhasedStep ? assertActivePhase(phaseState, slug) : null;
  const phaseId = activePhase?.current_phase?.id ?? null;

  if (step === "brief") {
    if (!parsed.metadata || !parsed.brief) {
      throw new Error("Output bước 1 thiếu trường `metadata` hoặc `brief`.");
    }
    writtenFiles.push(writeJson(path.join(courseDir, "metadata.json"), parsed.metadata));
    writtenFiles.push(writeJson(path.join(courseDir, "brief.json"), parsed.brief));
  } else if (step === "research") {
    const idProblems = [
      ...checkResearchIdStability(courseDir, phaseId, parsed, opts.force),
      ...checkResearchVideoEvidence(parsed, phaseId ? `research/${phaseId}.json` : "research.json"),
    ];
    if (activePhase && phaseId) {
      const mergedRes = mergeResearchPhases(
        courseDir,
        activePhase.phases,
        new Map([[phaseId, parsed]]),
      );
      if (idProblems.length > 0 || !mergedRes.ok) {
        lintProblems = [...idProblems, ...(mergedRes.ok ? [] : mergedRes.problems)];
        logResult = "cần_sửa";
        saveRawStepFailureArtifact(courseDir, `research.${phaseId}`, lintProblems, parsed);
      } else {
        writtenFiles.push(writeJson(path.join(courseDir, "research", `${phaseId}.json`), parsed));
        writtenFiles.push(writeJson(path.join(courseDir, "research.json"), mergedRes.merged));
      }
    } else if (idProblems.length > 0) {
      lintProblems = idProblems;
      logResult = "cần_sửa";
      saveRawStepFailureArtifact(courseDir, "research", lintProblems, parsed);
    } else {
      writtenFiles.push(writeJson(path.join(courseDir, "research.json"), parsed));
    }
  } else if (step === "curriculum") {
    const curr = (parsed.curriculum ?? parsed) as Record<string, unknown>;
    if (activePhase && phaseId) {
      const phaseCurr: Record<string, unknown> = {
        ...(typeof curr.status === "string" ? { status: curr.status } : {}),
        outcomes: Array.isArray(curr.outcomes) ? curr.outcomes : [],
        modules: Array.isArray(curr.modules) ? curr.modules : [],
        unused_primary_videos: Array.isArray(curr.unused_primary_videos)
          ? curr.unused_primary_videos
          : [],
        no_video_reason: curr.no_video_reason ?? null,
        no_code_reason: curr.no_code_reason ?? null,
        missing: Array.isArray(curr.missing) ? curr.missing : [],
      };

      let faInvalid = false;
      const hasFa = parsed.final_assignment !== undefined && parsed.final_assignment !== null;
      if (!activePhase.is_last_phase && hasFa) {
        lintProblems.push(
          `final_assignment: phase "${phaseId}" chưa phải phase cuối nhưng trả về final_assignment khác null`,
        );
        faInvalid = true;
      } else if (activePhase.is_last_phase && !hasFa) {
        lintProblems.push(
          `final_assignment: phase cuối "${phaseId}" bắt buộc có final_assignment`,
        );
        faInvalid = true;
      }

      const mergedCurr = mergeCurriculumPhases(
        courseDir,
        activePhase.phases,
        new Map([[phaseId, phaseCurr]]),
      );
      let stagedLabels: unknown = null;
      if (!mergedCurr.ok) {
        lintProblems.push(...mergedCurr.problems);
      } else {
        const staged = lintCurriculumInStagingDir(repoRoot, courseDir, slug, mergedCurr.merged, {
          finalAssignment: activePhase.is_last_phase && hasFa ? parsed.final_assignment : undefined,
          frameMd: typeof parsed.frame_md === "string" ? parsed.frame_md : null,
        });
        stagedLabels = staged.labelsData;
        lintProblems.push(...staged.lintProblems);
      }

      if (faInvalid || !mergedCurr.ok || lintProblems.length > 0) {
        logResult = "cần_sửa";
        saveRawStepFailureArtifact(courseDir, `curriculum.${phaseId}`, lintProblems, parsed);
      } else {
        writtenFiles.push(writeJson(path.join(courseDir, "curriculum", `${phaseId}.json`), phaseCurr));
        if (activePhase.is_last_phase && hasFa) {
          writtenFiles.push(
            writeJson(path.join(courseDir, "final_assignment.json"), parsed.final_assignment),
          );
        }
        writtenFiles.push(writeJson(path.join(courseDir, "curriculum.json"), mergedCurr.merged));
        if (typeof parsed.frame_md === "string" && parsed.frame_md.trim()) {
          const fp = path.join(courseDir, "frame.md");
          fs.writeFileSync(fp, parsed.frame_md, "utf8");
          recordArtifacts(courseDir, [fp], { source: "cm", step });
          writtenFiles.push(fp);
        }
        if (stagedLabels !== null) {
          writeJson(path.join(courseDir, "labels.json"), stagedLabels);
        }
        recordCurriculumReviewAck(courseDir, phaseId);
      }
    } else {
      const hasFa = parsed.final_assignment !== undefined && parsed.final_assignment !== null;
      const staged = lintCurriculumInStagingDir(repoRoot, courseDir, slug, curr, {
        finalAssignment: hasFa ? parsed.final_assignment : undefined,
        frameMd: typeof parsed.frame_md === "string" ? parsed.frame_md : null,
      });
      lintProblems = staged.lintProblems;
      if (lintProblems.length > 0) {
        logResult = "cần_sửa";
        saveRawStepFailureArtifact(courseDir, "curriculum", lintProblems, parsed);
      } else {
        writtenFiles.push(writeJson(path.join(courseDir, "curriculum.json"), curr));
        if (hasFa) {
          writtenFiles.push(
            writeJson(path.join(courseDir, "final_assignment.json"), parsed.final_assignment),
          );
        }
        if (typeof parsed.frame_md === "string" && parsed.frame_md.trim()) {
          const fp = path.join(courseDir, "frame.md");
          fs.writeFileSync(fp, parsed.frame_md, "utf8");
          recordArtifacts(courseDir, [fp], { source: "cm", step });
          writtenFiles.push(fp);
        }
        if (staged.labelsData !== null) {
          writeJson(path.join(courseDir, "labels.json"), staged.labelsData);
        }
        recordCurriculumReviewAck(courseDir, null);
      }
    }
  } else if (step === "curriculum-review") {
    const revId = phaseId ? `curriculum.${phaseId}` : "curriculum";
    const saved = writeReviewWithHistory(courseDir, revId, parsed);
    clearCurriculumReviewAck(courseDir, phaseId);
    if (saved.archivedPath) writtenFiles.push(saved.archivedPath);
    writtenFiles.push(saved.latestPath, saved.roundPath);
    lintProblems = runScriptAndCollect(repoRoot, "review-lint.mjs", [courseDir, revId]);
    const verdict = typeof parsed.verdict === "string" ? parsed.verdict : "needs_fix";
    logResult = verdict === "pass" && lintProblems.length === 0 ? "đạt" : "cần_sửa";
  } else {
    const revId = phaseId ? `course.${phaseId}` : "course";
    const saved = writeReviewWithHistory(courseDir, revId, parsed);
    if (saved.archivedPath) writtenFiles.push(saved.archivedPath);
    writtenFiles.push(saved.latestPath, saved.roundPath);
    lintProblems = runScriptAndCollect(repoRoot, "review-lint.mjs", [courseDir, revId]);
    const verdict = typeof parsed.verdict === "string" ? parsed.verdict : "needs_fix";
    logResult = verdict === "pass" && lintProblems.length === 0 ? "đạt" : "cần_sửa";
  }

  let needsCoordinator = false;
  let coordinatorReason: string | null = null;
  let patchedLessons: string[] = [];
  let nextAction: string | null = null;

  if (step === "course-review" && logResult !== "đạt") {
    const followUp = await handleCourseReviewBlocking(
      repoRoot,
      slug,
      courseDir,
      profile,
      opts,
      parsed,
      lintProblems,
      writtenFiles,
      phaseId,
    );
    needsCoordinator = followUp.needsCoordinator;
    coordinatorReason = followUp.coordinatorReason;
    patchedLessons = followUp.patchedLessons;
    if (patchedLessons.length > 0) {
      nextAction = needsCoordinator
        ? `Cần coordinator xử lý các mục bị chặn ở trên rồi chạy lại \`pnpm cm run-step ${slug} course-review\` để cập nhật review (Gate 3 vẫn giữ bản needs_fix cũ).`
        : `Đã patch xong bài từ course-review; cần chạy lại \`pnpm cm run-step ${slug} course-review\` để cập nhật reviews/course sang pass trước khi chốt Gate 3.`;
    }
  }

  const endLogResult = needsCoordinator
    ? "needs_coordinator"
    : logResult === "ok" || logResult === "đạt"
      ? "ok"
      : "needs_fix";

  appendRunLog(
    courseDir,
    sNum,
    null,
    step,
    `${res.provider}:${res.model}`,
    "end",
    endLogResult,
    res.tokens,
    res.duration_ms,
    res.permission_denials,
  );

  return {
    slug,
    step,
    dry_run: false,
    provider: res.provider,
    model: res.model,
    result: logResult,
    written_files: writtenFiles,
    lint_problems: lintProblems,
    ...(res.permission_denials && res.permission_denials.length > 0
      ? { permission_denials: res.permission_denials }
      : {}),
    ...(patchedLessons.length > 0 ? { patched_lessons: patchedLessons } : {}),
    ...(nextAction ? { next_action: nextAction } : {}),
    ...(needsCoordinator ? { needs_coordinator: true, coordinator_reason: coordinatorReason } : {}),
  };
}

function lookupCurriculumCodeMode(courseDir: string, lessonId: string): string | null {
  const currPath = path.join(courseDir, "curriculum.json");
  if (!fs.existsSync(currPath)) return null;
  try {
    const curr = JSON.parse(fs.readFileSync(currPath, "utf8")) as {
      modules?: Array<{ lessons?: Array<Record<string, unknown>> }>;
    };
    for (const mod of curr.modules ?? []) {
      for (const l of mod.lessons ?? []) {
        if (l?.lesson_id === lessonId && (l.code_mode === "fill" || l.code_mode === "edit")) {
          return l.code_mode;
        }
      }
    }
  } catch {
    return null;
  }
  return null;
}

async function applyLessonPatchStep(params: {
  repoRoot: string;
  slug: string;
  courseDir: string;
  profile: AgentProfile;
  opts: RunOptions;
  lessonId: string;
  lessonType: string;
  lessonPath: string;
  verPath: string;
  patchNotes: readonly string[];
  savePatchForRound: number | null;
}): Promise<{
  applied: boolean;
  guardErrors: string[];
  rawPatchPath: string;
  provider: string;
  model: string;
  tokens: number | null;
  duration_ms: number;
  num_turns?: number | null;
  permission_denials?: string[];
}> {
  const {
    repoRoot,
    slug,
    courseDir,
    profile,
    opts,
    lessonId,
    lessonType,
    lessonPath,
    verPath,
    patchNotes,
    savePatchForRound,
  } = params;
  const beforePatch = JSON.parse(fs.readFileSync(lessonPath, "utf8")) as Record<string, unknown>;
  const patchBundle = buildPromptBundle(repoRoot, slug, lessonId, "patch", patchNotes);
  const patchRes = await executeLoggedAttempt(
    opts,
    profile,
    courseDir,
    repoRoot,
    5,
    lessonId,
    "lesson-patch",
    "lesson-patch",
    patchBundle.prompt,
    lessonType,
    (parsed) => {
      if (!isPlainObject(parsed)) {
        return `Output patch cho ${lessonId} phải là JSON object dạng {"patch": [<op>, ...]} ở cấp root.`;
      }
      const rootKeys = Object.keys(parsed);
      if (rootKeys.length !== 1 || rootKeys[0] !== "patch") {
        return `Output patch cho ${lessonId} chỉ được chứa key "patch" ở cấp root (nhận được: ${rootKeys.join(", ") || "rỗng"}).`;
      }
      if (!Array.isArray(parsed.patch) || parsed.patch.length === 0) {
        return `Output patch cho ${lessonId} phải có "patch" là mảng JSON Patch khác rỗng.`;
      }
      return null;
    },
  );
  const patchOps = (patchRes.parsed_json as { patch: JsonPatchOperation[] }).patch;
  const applyRes = applyJsonPatch(beforePatch, patchOps);
  let merged: Record<string, unknown> | null = null;
  let guardErrors: string[];
  if (!applyRes.ok) {
    guardErrors = applyRes.errors;
  } else if (!isPlainObject(applyRes.value)) {
    guardErrors = ["Output sau khi áp JSON Patch phải là JSON object ở cấp root."];
  } else {
    merged = applyRes.value;
    const structErrors = validatePatchedLessonStructure(beforePatch, merged);
    const schemaRes = validateLessonSchema(lessonType, merged, {
      lessonId,
      expectedCodeMode: lookupCurriculumCodeMode(courseDir, lessonId),
    });
    guardErrors = Array.from(new Set([...structErrors, ...schemaRes.errors]));
  }
  const applied = guardErrors.length === 0 && merged !== null;
  const rawPatchPath = saveRawPatchTurnArtifact(
    courseDir,
    lessonId,
    savePatchForRound,
    patchOps,
    applied,
    guardErrors,
  );

  if (!applied || merged === null) {
    return {
      ...patchRes,
      applied: false,
      guardErrors,
      rawPatchPath,
    };
  }

  fs.writeFileSync(lessonPath, `${JSON.stringify(merged, null, 2)}\n`, "utf8");
  recordArtifacts(courseDir, [lessonPath], { source: "cm", step: "lesson-patch" });

  if (savePatchForRound !== null) {
    savePatchRecordForRound(courseDir, lessonId, savePatchForRound, beforePatch, merged, patchOps);
  }
  if (
    JSON.stringify(beforePatch.verification_plan ?? null) !==
    JSON.stringify(merged.verification_plan ?? null)
  ) {
    stripTier2Section(verPath);
  }

  return {
    ...patchRes,
    applied: true,
    guardErrors: [],
    rawPatchPath,
  };
}

async function runLessonVerifyAndReviewLoop(params: {
  repoRoot: string;
  slug: string;
  courseDir: string;
  profile: AgentProfile;
  opts: RunOptions;
  lessonId: string;
  lessonType: string;
  lessonPath: string;
  verPath: string;
  initialCycles: number;
  initialStatus: string;
  traces: StepTrace[];
}): Promise<{
  cycles: number;
  finalStatus: string;
  needsCoordinator: boolean;
  coordinatorReason: string | null;
}> {
  const {
    repoRoot,
    slug,
    courseDir,
    profile,
    opts,
    lessonId,
    lessonType,
    lessonPath,
    verPath,
    traces,
  } = params;
  let cycles = params.initialCycles;
  let finalStatus = params.initialStatus;
  let needsCoordinator = false;
  let coordinatorReason: string | null = null;

  while (cycles < opts.max_cycles) {
    let vRep = verifyLesson(repoRoot, slug, lessonId, true);
    if (vRep.lint_error) {
      throw new Error(`Lint lỗi cho bài ${lessonId}: ${vRep.lint_error}`);
    }
    let machineErrors = [
      ...vRep.lint_problems,
      ...vRep.diagram_problems,
      ...vRep.checks.filter((c) => c.status === "fail").map((c) => `${c.id}: ${c.detail}`),
    ];
    traces.push({
      phase: "verify",
      provider: "local_ts",
      model: "0-token",
      result: vRep.passed ? "pass" : "fail",
      detail: vRep.passed ? "Tầng 1 & lint đạt" : machineErrors.join(" | "),
    });

    if (!vRep.passed) {
      const targetRound = countReviewRounds(courseDir, lessonId) + 1;
      for (let attempt = 1; attempt <= 2; attempt++) {
        const res = await applyLessonPatchStep({
          repoRoot,
          slug,
          courseDir,
          profile,
          opts,
          lessonId,
          lessonType,
          lessonPath,
          verPath,
          patchNotes: machineErrors,
          savePatchForRound: targetRound >= 2 ? targetRound : null,
        });

        const numTurnsSuffix = res.num_turns != null ? ` | num_turns=${res.num_turns}` : "";
        if (!res.applied) {
          machineErrors = Array.from(new Set([...res.guardErrors, ...machineErrors]));
          appendRunLog(
            courseDir,
            5,
            lessonId,
            "lesson-patch",
            `${res.provider}:${res.model}`,
            "end",
            "needs_fix",
            res.tokens,
            res.duration_ms,
            res.permission_denials,
          );
          traces.push({
            phase: `patch_lint_retry_${attempt}`,
            provider: res.provider,
            model: res.model,
            result: "fail",
            detail: `Patch bị chặn bởi guard cấu trúc (${attempt}/2): ${res.guardErrors.join(" | ")} | raw=${res.rawPatchPath}${numTurnsSuffix}`,
            ...(res.permission_denials && res.permission_denials.length > 0
              ? { permission_denials: res.permission_denials }
              : {}),
          });
          continue;
        }

        vRep = verifyLesson(repoRoot, slug, lessonId, true);
        if (vRep.lint_error) {
          throw new Error(`Lint lỗi cho bài ${lessonId}: ${vRep.lint_error}`);
        }
        machineErrors = [
          ...vRep.lint_problems,
          ...vRep.diagram_problems,
          ...vRep.checks.filter((c) => c.status === "fail").map((c) => `${c.id}: ${c.detail}`),
        ];
        appendRunLog(
          courseDir,
          5,
          lessonId,
          "lesson-patch",
          `${res.provider}:${res.model}`,
          "end",
          vRep.passed ? "ok" : "needs_fix",
          res.tokens,
          res.duration_ms,
          res.permission_denials,
        );
        const baseDetail = vRep.passed
          ? "Đã áp patch sửa lỗi lint/verify"
          : `Vẫn fail sau patch (${attempt}/2): ${machineErrors.join(" | ")}`;
        traces.push({
          phase: `patch_lint_retry_${attempt}`,
          provider: res.provider,
          model: res.model,
          result: vRep.passed ? "ok" : "fail",
          detail: `${baseDetail}${numTurnsSuffix}`,
          ...(res.permission_denials && res.permission_denials.length > 0
            ? { permission_denials: res.permission_denials }
            : {}),
        });
        if (vRep.passed) break;
      }

      if (!vRep.passed) {
        finalStatus = "cần_sửa";
        break;
      }
    }

    const latestLesson = JSON.parse(fs.readFileSync(lessonPath, "utf8")) as Record<string, unknown>;
    const pendingTier2 = findPendingTier2Steps(latestLesson);
    if (pendingTier2.length > 0 && !hasTier2Section(verPath)) {
      needsCoordinator = true;
      coordinatorReason = `Cần child kiểm chứng Tầng 2 cho các bước: ${pendingTier2.join(", ")} (ghi vào mục "${TIER2_HEADING}" của verification/${lessonId}.md theo dạng '- \`<step_id>\` — status: pass|fail|not_run (<bằng chứng/lý do>)' rồi chạy lại run-lesson hoặc verify --write).`;
      finalStatus = "chờ_kiểm_chứng";
      traces.push({
        phase: "tier2_gate",
        provider: "-",
        model: "-",
        result: "needs_coordinator",
        detail: coordinatorReason,
      });
      break;
    }

    const nextReviewRound = countReviewRounds(courseDir, lessonId) + 1;
    const revBundle = buildPromptBundle(repoRoot, slug, lessonId, "review", [], {
      reviewRound: nextReviewRound,
    });
    const revRes = await runLoggedStepWithSchemaRetry(
      opts,
      profile,
      courseDir,
      repoRoot,
      6,
      lessonId,
      "lesson-review",
      "lesson-review",
      revBundle.prompt,
      "lesson-review",
    );
    writeReviewWithHistory(courseDir, lessonId, revRes.parsed_json);

    const revObj = revRes.parsed_json as Record<string, unknown>;
    const verdict = typeof revObj.verdict === "string" ? revObj.verdict : "needs_fix";
    const revLint = runScriptAndCollect(repoRoot, "review-lint.mjs", [courseDir, lessonId]);
    const effectiveOk = verdict === "pass" && revLint.length === 0;
    appendRunLog(
      courseDir,
      6,
      lessonId,
      "lesson-review",
      `${revRes.provider}:${revRes.model}`,
      "end",
      effectiveOk ? "ok" : "needs_fix",
      revRes.tokens,
      revRes.duration_ms,
      revRes.permission_denials,
    );
    cycles += 1;
    const revBaseDetail =
      revLint.length === 0
        ? `verdict=${verdict}`
        : `verdict=${verdict}; review-lint: ${revLint.join(" | ")}`;
    traces.push({
      phase: `review_cycle_${cycles}`,
      provider: revRes.provider,
      model: revRes.model,
      result: effectiveOk ? "pass" : "needs_fix",
      detail: revRes.num_turns != null ? `${revBaseDetail} | num_turns=${revRes.num_turns}` : revBaseDetail,
      ...(revRes.permission_denials && revRes.permission_denials.length > 0
        ? { permission_denials: revRes.permission_denials }
        : {}),
    });

    if (effectiveOk) {
      finalStatus = "đạt";
      break;
    }

    const coord = detectCoordinatorException(revObj);
    if (coord) {
      needsCoordinator = true;
      coordinatorReason = coord;
      finalStatus = "cần_sửa";
      break;
    }

    if (cycles >= opts.max_cycles) {
      finalStatus = "quá_trần";
      break;
    }

    const upcomingRound = countReviewRounds(courseDir, lessonId) + 1;
    let patchApplied = false;
    let guardFeedback = [...revLint];
    for (let patchAttempt = 1; patchAttempt <= 2; patchAttempt++) {
      const patchRes = await applyLessonPatchStep({
        repoRoot,
        slug,
        courseDir,
        profile,
        opts,
        lessonId,
        lessonType,
        lessonPath,
        verPath,
        patchNotes: guardFeedback,
        savePatchForRound: upcomingRound,
      });
      const phaseName =
        patchAttempt === 1 ? `patch_cycle_${cycles}` : `patch_cycle_${cycles}_retry_${patchAttempt - 1}`;
      const numTurnsSuffix = patchRes.num_turns != null ? ` | num_turns=${patchRes.num_turns}` : "";
      if (!patchRes.applied) {
        guardFeedback = Array.from(new Set([...patchRes.guardErrors, ...guardFeedback]));
        appendRunLog(
          courseDir,
          5,
          lessonId,
          "lesson-patch",
          `${patchRes.provider}:${patchRes.model}`,
          "end",
          "needs_fix",
          patchRes.tokens,
          patchRes.duration_ms,
          patchRes.permission_denials,
        );
        traces.push({
          phase: phaseName,
          provider: patchRes.provider,
          model: patchRes.model,
          result: "fail",
          detail: `Patch bị chặn bởi guard cấu trúc (${patchAttempt}/2): ${patchRes.guardErrors.join(" | ")} | raw=${patchRes.rawPatchPath}${numTurnsSuffix}`,
          ...(patchRes.permission_denials && patchRes.permission_denials.length > 0
            ? { permission_denials: patchRes.permission_denials }
            : {}),
        });
        continue;
      }

      patchApplied = true;
      appendRunLog(
        courseDir,
        5,
        lessonId,
        "lesson-patch",
        `${patchRes.provider}:${patchRes.model}`,
        "end",
        "ok",
        patchRes.tokens,
        patchRes.duration_ms,
        patchRes.permission_denials,
      );
      traces.push({
        phase: phaseName,
        provider: patchRes.provider,
        model: patchRes.model,
        result: "ok",
        detail: `Đã áp patch sửa theo review${numTurnsSuffix}`,
        ...(patchRes.permission_denials && patchRes.permission_denials.length > 0
          ? { permission_denials: patchRes.permission_denials }
          : {}),
      });
      break;
    }

    if (!patchApplied) {
      finalStatus = "cần_sửa";
      break;
    }
  }

  return { cycles, finalStatus, needsCoordinator, coordinatorReason };
}

function loadHumanReviewNotes(repoRoot: string, notesFilePath: string): string[] {
  const resolved = path.isAbsolute(notesFilePath)
    ? notesFilePath
    : fs.existsSync(path.resolve(notesFilePath))
      ? path.resolve(notesFilePath)
      : path.resolve(repoRoot, notesFilePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`Không tìm thấy file --notes: ${notesFilePath}`);
  }
  const lines = fs
    .readFileSync(resolved, "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) {
    throw new Error(`File --notes rỗng (không có dòng ghi chú hợp lệ): ${resolved}`);
  }
  return lines.map((line) => `[human-review] ${line}`);
}

interface NoteDrivenPatchParams {
  repoRoot: string;
  slug: string;
  courseDir: string;
  profile: AgentProfile;
  opts: RunOptions;
  lessonId: string;
  lessonType: string;
  lessonPath: string;
  verPath: string;
  patchNotes: readonly string[];
  traces: StepTrace[];
  maxPatchAttempts: number;
  sourceLabel: "course-review" | "human-review";
}

interface NoteDrivenPatchOutcome {
  capExceeded: boolean;
  existingCycles: number;
  patched: boolean;
  guardBlocked: boolean;
  guardErrorSummary: string | null;
  finalStatus: string;
  cyclesUsed: number;
  needsCoordinator: boolean;
  coordinatorReason: string | null;
}

/**
 * Shared note-driven lesson fix path: enforces cycle cap, applies RFC 6902 patch (with optional guard retry),
 * writes run-log entries, and runs the verify/tier-2/review loop.
 */
async function runNoteDrivenLessonPatchAndReview(
  params: NoteDrivenPatchParams,
): Promise<NoteDrivenPatchOutcome> {
  const {
    repoRoot,
    slug,
    courseDir,
    profile,
    opts,
    lessonId,
    lessonType,
    lessonPath,
    verPath,
    patchNotes,
    traces,
    maxPatchAttempts,
    sourceLabel,
  } = params;
  const existingCycles = countReviewRounds(courseDir, lessonId);
  if (existingCycles >= opts.max_cycles) {
    const reason =
      sourceLabel === "course-review"
        ? `Bài ${lessonId} đã chạm trần ${opts.max_cycles} vòng review, cần coordinator xử lý issue course-review`
        : `Bài ${lessonId} đã chạm trần ${opts.max_cycles} vòng review (${existingCycles}/${opts.max_cycles}), không thể chạy thêm patch theo --notes`;
    traces.push({
      phase: "skip",
      provider: "-",
      model: "-",
      result: "stopped",
      detail: reason,
    });
    return {
      capExceeded: true,
      existingCycles,
      patched: false,
      guardBlocked: false,
      guardErrorSummary: null,
      finalStatus: "quá_trần",
      cyclesUsed: existingCycles,
      needsCoordinator: true,
      coordinatorReason: reason,
    };
  }

  const upcomingRound = existingCycles + 1;
  let currentNotes = [...patchNotes];
  let patchApplied = false;
  let guardSummary = "";

  for (let attempt = 1; attempt <= maxPatchAttempts; attempt++) {
    const patchRes = await applyLessonPatchStep({
      repoRoot,
      slug,
      courseDir,
      profile,
      opts,
      lessonId,
      lessonType,
      lessonPath,
      verPath,
      patchNotes: currentNotes,
      savePatchForRound: upcomingRound >= 2 ? upcomingRound : null,
    });
    const phaseName = attempt === 1 ? "note_patch" : `note_patch_retry_${attempt - 1}`;
    const numTurnsSuffix = patchRes.num_turns != null ? ` | num_turns=${patchRes.num_turns}` : "";
    if (!patchRes.applied) {
      guardSummary = `${patchRes.guardErrors.join(" | ")} (raw: ${patchRes.rawPatchPath})`;
      currentNotes = Array.from(new Set([...patchRes.guardErrors, ...currentNotes]));
      appendRunLog(
        courseDir,
        5,
        lessonId,
        "lesson-patch",
        `${patchRes.provider}:${patchRes.model}`,
        "end",
        "needs_fix",
        patchRes.tokens,
        patchRes.duration_ms,
        patchRes.permission_denials,
      );
      traces.push({
        phase: phaseName,
        provider: patchRes.provider,
        model: patchRes.model,
        result: "fail",
        detail: `Patch bị chặn bởi guard cấu trúc (${attempt}/${maxPatchAttempts}): ${patchRes.guardErrors.join(" | ")} | raw=${patchRes.rawPatchPath}${numTurnsSuffix}`,
        ...(patchRes.permission_denials && patchRes.permission_denials.length > 0
          ? { permission_denials: patchRes.permission_denials }
          : {}),
      });
      continue;
    }

    appendRunLog(
      courseDir,
      5,
      lessonId,
      "lesson-patch",
      `${patchRes.provider}:${patchRes.model}`,
      "end",
      "ok",
      patchRes.tokens,
      patchRes.duration_ms,
      patchRes.permission_denials,
    );
    // Invalidate current review pointer (`reviews/<id>.json`) while preserving `.r<N>.json` round history
    // so an interrupted Tầng 2 gate does not leave the newly patched lesson marked as `đạt`.
    const currentReviewFile = path.join(courseDir, "reviews", `${lessonId}.json`);
    if (fs.existsSync(currentReviewFile)) {
      fs.unlinkSync(currentReviewFile);
    }
    traces.push({
      phase: phaseName,
      provider: patchRes.provider,
      model: patchRes.model,
      result: "ok",
      detail: `Đã áp patch theo ${sourceLabel}${numTurnsSuffix}`,
      ...(patchRes.permission_denials && patchRes.permission_denials.length > 0
        ? { permission_denials: patchRes.permission_denials }
        : {}),
    });
    patchApplied = true;
    break;
  }

  if (!patchApplied) {
    return {
      capExceeded: false,
      existingCycles,
      patched: false,
      guardBlocked: true,
      guardErrorSummary: guardSummary,
      finalStatus: "cần_sửa",
      cyclesUsed: existingCycles,
      needsCoordinator: true,
      coordinatorReason: `Bài ${lessonId}: patch ${sourceLabel} bị chặn bởi guard cấu trúc: ${guardSummary}`,
    };
  }

  const loopRes = await runLessonVerifyAndReviewLoop({
    repoRoot,
    slug,
    courseDir,
    profile,
    opts,
    lessonId,
    lessonType,
    lessonPath,
    verPath,
    initialCycles: existingCycles,
    initialStatus: "chờ_review",
    traces,
  });

  return {
    capExceeded: false,
    existingCycles,
    patched: true,
    guardBlocked: false,
    guardErrorSummary: null,
    finalStatus: loopRes.finalStatus,
    cyclesUsed: loopRes.cycles,
    needsCoordinator: loopRes.needsCoordinator,
    coordinatorReason: loopRes.coordinatorReason,
  };
}

function collectValidCourseLessonIds(courseDir: string): Map<string, string> {
  const currPath = path.join(courseDir, "curriculum.json");
  const out = new Map<string, string>();
  if (!fs.existsSync(currPath)) return out;
  try {
    const curr = JSON.parse(fs.readFileSync(currPath, "utf8")) as {
      modules?: Array<{ lessons?: Array<{ lesson_id?: string; type?: string }> }>;
    };
    for (const m of curr.modules ?? []) {
      for (const l of m.lessons ?? []) {
        if (typeof l.lesson_id === "string" && l.lesson_id.trim()) {
          out.set(l.lesson_id.trim(), typeof l.type === "string" ? l.type : "article");
        }
      }
    }
  } catch {
    // ignore malformed curriculum.json
  }
  return out;
}

async function handleCourseReviewBlocking(
  repoRoot: string,
  slug: string,
  courseDir: string,
  profile: AgentProfile,
  opts: RunOptions,
  revJson: Record<string, unknown>,
  lintProblems: readonly string[],
  writtenFiles: string[],
  phaseId: string | null,
): Promise<{
  needsCoordinator: boolean;
  coordinatorReason: string | null;
  patchedLessons: string[];
}> {
  const validLessons = collectValidCourseLessonIds(courseDir);
  const currentPhaseLessons = phaseId ? getPhaseLessonIds(courseDir, phaseId) : null;
  const issues = Array.isArray(revJson.issues) ? revJson.issues : [];
  const coordinatorReasons: string[] = [];
  const lessonIssues = new Map<string, string[]>();

  for (const item of issues) {
    if (!item || typeof item !== "object") continue;
    const rec = item as {
      severity?: unknown;
      upstream?: unknown;
      location?: unknown;
      criterion?: unknown;
      problem?: unknown;
      fix?: unknown;
      rule_ref?: unknown;
    };
    if (rec.severity !== "blocking") continue;

    const prob =
      typeof rec.problem === "string" && rec.problem.trim()
        ? rec.problem.trim()
        : "issue blocking từ course-review";

    if (typeof rec.upstream === "string" && VALID_UPSTREAMS.has(rec.upstream)) {
      coordinatorReasons.push(`[upstream=${rec.upstream}] ${prob}`);
      continue;
    }

    const rawLocs = Array.isArray(rec.location)
      ? rec.location.filter((x): x is string => typeof x === "string").map((s) => s.trim()).filter(Boolean)
      : typeof rec.location === "string" && rec.location.trim()
        ? [rec.location.trim()]
        : [];

    if (rawLocs.length === 0) {
      coordinatorReasons.push(`[course-review] (không rõ vị trí) ${prob}`);
      continue;
    }

    const patchableIds: string[] = [];
    for (const loc of rawLocs) {
      if (currentPhaseLessons && validLessons.has(loc) && !currentPhaseLessons.has(loc)) {
        coordinatorReasons.push(
          `Bài ${loc} thuộc phase đã chốt trước đó, không tự sửa ở phase "${phaseId}": ${prob}`,
        );
      } else if (validLessons.has(loc) && fs.existsSync(path.join(courseDir, "lessons", `${loc}.json`))) {
        patchableIds.push(loc);
      } else {
        coordinatorReasons.push(`[course-review] (${loc}) không trỏ tới lesson hợp lệ: ${prob}`);
      }
    }

    if (patchableIds.length === 0) continue;

    const criterion = typeof rec.criterion === "string" && rec.criterion.trim() ? rec.criterion.trim() : "course-review";
    const fix = typeof rec.fix === "string" && rec.fix.trim() ? ` | Hướng sửa: ${rec.fix.trim()}` : "";
    const ruleRef = typeof rec.rule_ref === "string" && rec.rule_ref.trim() ? ` | Rule: ${rec.rule_ref.trim()}` : "";
    const note = `[course-review] (${criterion}) ${prob}${fix}${ruleRef}`;

    for (const lid of patchableIds) {
      const list = lessonIssues.get(lid) ?? [];
      list.push(note);
      lessonIssues.set(lid, list);
    }
  }

  const patchedLessons: string[] = [];
  for (const [lid, notes] of lessonIssues) {
    const lessonType = validLessons.get(lid) ?? "article";
    const lessonPath = path.join(courseDir, "lessons", `${lid}.json`);
    const verPath = path.join(courseDir, "verification", `${lid}.md`);
    const traces: StepTrace[] = [];

    const fixRes = await runNoteDrivenLessonPatchAndReview({
      repoRoot,
      slug,
      courseDir,
      profile,
      opts,
      lessonId: lid,
      lessonType,
      lessonPath,
      verPath,
      patchNotes: notes,
      traces,
      maxPatchAttempts: 1,
      sourceLabel: "course-review",
    });
    if (fixRes.capExceeded || fixRes.guardBlocked) {
      coordinatorReasons.push(fixRes.coordinatorReason!);
      continue;
    }

    writtenFiles.push(lessonPath);
    patchedLessons.push(lid);
    writtenFiles.push(path.join(courseDir, "reviews", `${lid}.json`));

    if (fixRes.needsCoordinator && fixRes.coordinatorReason) {
      coordinatorReasons.push(`${lid}: ${fixRes.coordinatorReason}`);
    } else if (fixRes.finalStatus === "quá_trần") {
      coordinatorReasons.push(
        `Bài ${lid} vượt trần ${opts.max_cycles} vòng sau khi sửa từ course-review`,
      );
    } else if (fixRes.finalStatus !== "đạt") {
      coordinatorReasons.push(`Bài ${lid} chưa đạt sau khi sửa từ course-review (${fixRes.finalStatus})`);
    }
  }

  if (coordinatorReasons.length === 0 && lessonIssues.size === 0) {
    const lintMsg =
      lintProblems.length > 0
        ? `review-lint lỗi: ${lintProblems.join("; ")}`
        : "course-review chưa đạt nhưng không có issue blocking trỏ tới lesson";
    coordinatorReasons.push(lintMsg);
  }

  return {
    needsCoordinator: coordinatorReasons.length > 0,
    coordinatorReason: coordinatorReasons.length > 0 ? coordinatorReasons.join(" | ") : null,
    patchedLessons,
  };
}

export async function runLesson(
  repoRoot: string,
  slug: string,
  lessonId: string,
  opts: RunOptions,
): Promise<LessonRunOutcome> {
  const humanNotes = opts.notes_file ? loadHumanReviewNotes(repoRoot, opts.notes_file) : null;
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const { profile } = loadProfile(repoRoot, slug);
  const report = inspectCourse(repoRoot, courseDir, false, { maxCycles: opts.max_cycles });
  const current = report.lessons.find((l) => l.lesson_id === lessonId);
  if (!current) {
    throw new Error(`Không tìm thấy bài ${lessonId} trong curriculum của ${slug}`);
  }

  const lessonType = current.lesson_type;
  const lessonPath = path.join(courseDir, "lessons", `${lessonId}.json`);
  const verPath = path.join(courseDir, "verification", `${lessonId}.md`);
  const traces: StepTrace[] = [];

  if (humanNotes) {
    if (!fs.existsSync(lessonPath)) {
      throw new Error(`Không thể chạy --notes cho bài ${lessonId}: chưa có file ${lessonPath}`);
    }
    const existingCycles = countReviewRounds(courseDir, lessonId);
    if (existingCycles >= opts.max_cycles) {
      const reason = `Bài ${lessonId} đã chạm trần ${opts.max_cycles} vòng review (${existingCycles}/${opts.max_cycles}), không thể chạy thêm patch theo --notes`;
      return {
        lesson_id: lessonId,
        final_status: current.status,
        dry_run: opts.dry_run,
        cycles_used: current.cycles,
        needs_coordinator: true,
        coordinator_reason: reason,
        traces: [
          {
            phase: "skip",
            provider: "-",
            model: "-",
            result: "stopped",
            detail: reason,
          },
        ],
      };
    }
  } else if (!opts.force && (current.status === "đạt" || current.status === "quá_trần")) {
    return {
      lesson_id: lessonId,
      final_status: current.status,
      dry_run: opts.dry_run,
      cycles_used: current.cycles,
      needs_coordinator: false,
      coordinator_reason: null,
      traces: [
        {
          phase: "skip",
          provider: "-",
          model: "-",
          result: "skipped",
          detail: `Bài đã ở trạng thái ${current.status}`,
        },
      ],
    };
  }

  if (opts.dry_run) {
    const mode = humanNotes || fs.existsSync(lessonPath) ? "patch" : "write";
    const reviewRound = countReviewRounds(courseDir, lessonId) + 1;
    const bundle = buildPromptBundle(repoRoot, slug, lessonId, mode, humanNotes ?? [], { reviewRound });
    const wt = resolveStepTarget(profile, "lesson", lessonType);
    const rt = resolveStepTarget(profile, "lesson-review");
    traces.push(
      {
        phase: `dry_run_${mode}`,
        provider: wt.provider,
        model: wt.model,
        result: "planned",
        detail: `type=${lessonType}, effort=${wt.effort ?? "-"}, bundle=${bundle.bundle_path} (${bundle.chars} chars)`,
      },
      {
        phase: "dry_run_verify",
        provider: "local_ts",
        model: "0-token",
        result: "planned",
        detail: "Chạy kiểm chứng Tầng 1 + lesson-lint.mjs",
      },
    );

    let dryNeedsCoordinator = false;
    let dryCoordReason: string | null = null;
    if (fs.existsSync(lessonPath)) {
      const existingLesson = JSON.parse(fs.readFileSync(lessonPath, "utf8")) as Record<string, unknown>;
      const pendingTier2 = findPendingTier2Steps(existingLesson);
      if (pendingTier2.length > 0 && !hasTier2Section(verPath)) {
        dryNeedsCoordinator = true;
        dryCoordReason = `Sẽ dừng trước review: cần child kiểm chứng Tầng 2 cho các bước ${pendingTier2.join(", ")} (thiếu mục "${TIER2_HEADING}" trong verification/${lessonId}.md; cần ghi dạng '- \`<step_id>\` — status: pass|fail|not_run (<bằng chứng/lý do>)').`;
        traces.push({
          phase: "dry_run_tier2_gate",
          provider: "-",
          model: "-",
          result: "needs_coordinator",
          detail: dryCoordReason,
        });
      }
    }

    traces.push({
      phase: "dry_run_review",
      provider: rt.provider,
      model: rt.model,
      result: dryNeedsCoordinator ? "blocked_by_tier2" : "planned",
      detail: `effort=${rt.effort ?? "-"}, Review bài học & chạy review-lint.mjs`,
    });

    return {
      lesson_id: lessonId,
      final_status: current.status,
      dry_run: true,
      cycles_used: current.cycles,
      needs_coordinator: dryNeedsCoordinator,
      coordinator_reason: dryCoordReason,
      traces,
    };
  }

  if (humanNotes) {
    const fixRes = await runNoteDrivenLessonPatchAndReview({
      repoRoot,
      slug,
      courseDir,
      profile,
      opts,
      lessonId,
      lessonType,
      lessonPath,
      verPath,
      patchNotes: humanNotes,
      traces,
      maxPatchAttempts: 2,
      sourceLabel: "human-review",
    });
    const allDenials = Array.from(
      new Set(traces.flatMap((t) => t.permission_denials ?? [])),
    );
    return {
      lesson_id: lessonId,
      final_status: fixRes.finalStatus,
      dry_run: false,
      cycles_used: fixRes.cyclesUsed,
      needs_coordinator: fixRes.needsCoordinator,
      coordinator_reason: fixRes.coordinatorReason,
      traces,
      ...(allDenials.length > 0 ? { permission_denials: allDenials } : {}),
    };
  }

  if (!fs.existsSync(lessonPath)) {
    const bundle = buildPromptBundle(repoRoot, slug, lessonId, "write", []);
    const expectedCodeMode = lookupCurriculumCodeMode(courseDir, lessonId);
    let writePrompt = bundle.prompt;
    let res: Awaited<ReturnType<typeof executeLoggedAttempt>> | null = null;

    for (let writeAttempt = 1; writeAttempt <= 2; writeAttempt++) {
      let lastSchemaErrors: string[] | null = null;
      try {
        res = await executeLoggedAttempt(
          opts,
          profile,
          courseDir,
          repoRoot,
          5,
          lessonId,
          "lesson",
          "lesson",
          writePrompt,
          lessonType,
          (parsed) => {
            if (!isPlainObject(parsed)) {
              lastSchemaErrors = null;
              return `Output lesson cho ${lessonId} phải là JSON object ở cấp root.`;
            }
            const schemaRes = validateLessonSchema(lessonType, parsed, {
              lessonId,
              expectedCodeMode,
            });
            if (!schemaRes.ok) {
              lastSchemaErrors = schemaRes.errors;
              return `Output lesson ${lessonId} vi phạm schema (${lessonType}): ${schemaRes.errors.join(" | ")}`;
            }
            lastSchemaErrors = null;
            return null;
          },
        );
        break;
      } catch (err) {
        if (writeAttempt === 1 && lastSchemaErrors && lastSchemaErrors.length > 0) {
          const wt = resolveStepTarget(profile, "lesson", lessonType);
          traces.push({
            phase: "write_schema_retry_1",
            provider: wt.provider,
            model: wt.model,
            result: "fail",
            detail: `Output write vi phạm schema (1/2): ${lastSchemaErrors.join(" | ")}`,
          });
          writePrompt =
            `${bundle.prompt}\n\n# Lỗi schema ở lượt viết trước (bắt buộc sửa đúng theo schema)\n` +
            lastSchemaErrors.map((e) => `- ${e}`).join("\n");
          continue;
        }
        throw err;
      }
    }

    if (!res) {
      throw new Error(`Không ghi được lesson ${lessonId} sau retry schema.`);
    }
    fs.mkdirSync(path.dirname(lessonPath), { recursive: true });
    fs.writeFileSync(lessonPath, `${JSON.stringify(res.parsed_json, null, 2)}\n`, "utf8");
    recordArtifacts(courseDir, [lessonPath], { source: "cm", step: "lesson" });
    appendRunLog(
      courseDir,
      5,
      lessonId,
      "lesson",
      `${res.provider}:${res.model}`,
      "end",
      "ok",
      res.tokens,
      res.duration_ms,
      res.permission_denials,
    );
    traces.push({
      phase: "write",
      provider: res.provider,
      model: res.model,
      result: "ok",
      detail:
        res.num_turns != null
          ? `Đã viết ${lessonPath} | num_turns=${res.num_turns}`
          : `Đã viết ${lessonPath}`,
      ...(res.permission_denials && res.permission_denials.length > 0
        ? { permission_denials: res.permission_denials }
        : {}),
    });
  }

  const loopRes = await runLessonVerifyAndReviewLoop({
    repoRoot,
    slug,
    courseDir,
    profile,
    opts,
    lessonId,
    lessonType,
    lessonPath,
    verPath,
    initialCycles: current.cycles,
    initialStatus: current.status,
    traces,
  });

  const allDenials = Array.from(
    new Set(traces.flatMap((t) => t.permission_denials ?? [])),
  );

  return {
    lesson_id: lessonId,
    final_status: loopRes.finalStatus,
    dry_run: false,
    cycles_used: loopRes.cycles,
    needs_coordinator: loopRes.needsCoordinator,
    coordinator_reason: loopRes.coordinatorReason,
    traces,
    ...(allDenials.length > 0 ? { permission_denials: allDenials } : {}),
  };
}

export async function runCourse(
  repoRoot: string,
  slug: string,
  limit: number | undefined,
  opts: RunOptions,
): Promise<CourseRunOutcome> {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const phaseState = resolveCoursePhaseState(repoRoot, slug);
  let phaseLessonIds: Set<string> | null = null;
  if (phaseState.mode === "phased") {
    const active = assertActivePhase(phaseState, slug);
    phaseLessonIds = getPhaseLessonIds(courseDir, active.current_phase!.id);
  }
  const report = inspectCourse(repoRoot, courseDir, false, { maxCycles: opts.max_cycles });
  const pendingIds = report.lessons
    .filter((l) => !phaseLessonIds || phaseLessonIds.has(l.lesson_id))
    .filter((l) => opts.force || (l.status !== "đạt" && l.status !== "quá_trần"))
    .map((l) => l.lesson_id)
    .slice(0, limit ?? Number.MAX_SAFE_INTEGER);

  const processed: LessonRunOutcome[] = [];
  let haltedReason: string | null = null;

  for (const id of pendingIds) {
    try {
      const outcome = await runLesson(repoRoot, slug, id, opts);
      processed.push(outcome);
      if (outcome.needs_coordinator) {
        haltedReason = outcome.coordinator_reason;
        break;
      }
    } catch (err) {
      haltedReason = `Dừng tại ${id}: ${err instanceof Error ? err.message : String(err)}`;
      break;
    }
  }

  return {
    slug,
    dry_run: opts.dry_run,
    processed,
    halted_reason: haltedReason,
  };
}
