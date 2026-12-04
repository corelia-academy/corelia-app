import fs from "node:fs";
import path from "node:path";
import {
  getCourseStatus,
  normalizeMaxCycles,
} from "../../.claude/skills/course-author/scripts/course-status-lib.mjs";
import { runLintScript } from "../../.claude/skills/course-author/scripts/lint-runner.mjs";
import {
  normalizeRunLogRole,
  summarizeRunLog,
} from "../../.claude/skills/course-author/scripts/run-log-lib.mjs";
import {
  checkProvenance,
  formatProvenanceProblems,
} from "../../.claude/skills/course-author/scripts/provenance-lib.mjs";
import { getPhaseLessonIds, resolveCoursePhaseState } from "./phase.ts";
import type {
  CourseStatusReport,
  GateSummary,
  LessonSummary,
  PhaseGateStatus,
  PhaseStatusInfo,
  StatusCounts,
} from "./types.ts";

export function listCourseDirs(repoRoot: string): string[] {
  const runsDir = path.join(repoRoot, ".course-runs");
  if (!fs.existsSync(runsDir)) return [];
  const entries = fs.readdirSync(runsDir, { withFileTypes: true });
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => path.join(runsDir, e.name))
    .sort();
}

export function normalizeRole(raw: string): string {
  return normalizeRunLogRole(raw);
}

function readJsonOptional(filePath: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function evaluatePhaseGates(
  repoRoot: string,
  courseDir: string,
  phaseId: string,
  lessons: readonly LessonSummary[],
): { passed: boolean; missing: string[]; status: PhaseGateStatus } {
  const missing: string[] = [];

  // Gate 1: reviews/curriculum.<phase_id>.json có verdict pass và review-lint sạch
  const revId = `curriculum.${phaseId}`;
  const currRevPath = path.join(courseDir, "reviews", `${revId}.json`);
  const currRev = readJsonOptional(currRevPath);
  let curriculumReview: "đạt" | "cần_sửa" | "chưa_chạy" = "chưa_chạy";
  let curriculumReviewDetail = `Thiếu reviews/${revId}.json`;

  if (currRev !== null) {
    if (currRev.verdict !== "pass") {
      curriculumReview = "cần_sửa";
      curriculumReviewDetail = `reviews/${revId}.json có verdict="${String(currRev.verdict ?? "")}" (yêu cầu "pass")`;
    } else {
      const reviewLintScript = path.join(
        repoRoot,
        ".claude",
        "skills",
        "course-author",
        "scripts",
        "review-lint.mjs",
      );
      const revLintRes = runLintScript(reviewLintScript, [courseDir, revId], { cwd: repoRoot });
      const lintIssues = revLintRes.ok ? revLintRes.lines : [revLintRes.error];
      if (lintIssues.length > 0) {
        curriculumReview = "cần_sửa";
        curriculumReviewDetail = `review-lint lỗi (${revId}): ${lintIssues.join("; ")}`;
      } else {
        curriculumReview = "đạt";
        curriculumReviewDetail = "pass, review-lint sạch";
      }
    }
  }
  if (curriculumReview !== "đạt") {
    missing.push(`Gate 1 (curriculum-review ${phaseId}): ${curriculumReviewDetail}`);
  }

  // Gate 2: mọi lesson của phase ở trạng thái đạt hoặc quá_trần
  const phaseLessonIds = getPhaseLessonIds(courseDir, phaseId);
  const byId = new Map(lessons.map((l) => [l.lesson_id, l]));
  let lessonsStatus: "đạt" | "chưa_đạt" = "chưa_đạt";
  let lessonsDetail = "";

  if (phaseLessonIds.size === 0) {
    lessonsDetail = `Phase "${phaseId}" chưa có lesson nào trong curriculum`;
  } else {
    const pending: string[] = [];
    let okCount = 0;
    for (const lid of phaseLessonIds) {
      const item = byId.get(lid);
      if (!item) {
        pending.push(`${lid}(chưa có trong curriculum gộp)`);
      } else if (item.status === "đạt" || item.status === "quá_trần") {
        okCount += 1;
      } else {
        pending.push(`${lid}(${item.status})`);
      }
    }
    if (pending.length === 0) {
      lessonsStatus = "đạt";
      lessonsDetail = `${okCount}/${phaseLessonIds.size} đạt/quá_trần`;
    } else {
      lessonsDetail = `còn ${pending.length}/${phaseLessonIds.size} bài chưa xong: ${pending.join(", ")}`;
    }
  }
  if (lessonsStatus !== "đạt") {
    missing.push(`Gate 2 (lessons ${phaseId}): ${lessonsDetail}`);
  }

  // Gate 3: reviews/course.<phase_id>.json có verdict pass
  const courseRevId = `course.${phaseId}`;
  const courseRev = readJsonOptional(path.join(courseDir, "reviews", `${courseRevId}.json`));
  let courseReview: "đạt" | "cần_sửa" | "chưa_chạy" = "chưa_chạy";
  let courseReviewDetail = `Thiếu reviews/${courseRevId}.json`;

  if (courseRev !== null) {
    if (courseRev.verdict === "pass") {
      courseReview = "đạt";
      courseReviewDetail = "pass";
    } else {
      courseReview = "cần_sửa";
      courseReviewDetail = `reviews/${courseRevId}.json có verdict="${String(courseRev.verdict ?? "")}" (yêu cầu "pass")`;
    }
  }
  if (courseReview !== "đạt") {
    missing.push(`Gate 3 (course-review ${phaseId}): ${courseReviewDetail}`);
  }

  // Gate 4: mọi file output của khóa khớp hash do cm (hoặc human qua accept-manual) ghi gần nhất
  const provCheck = checkProvenance(courseDir);
  const provProblems = formatProvenanceProblems(provCheck, path.basename(courseDir));
  const provenance: "đạt" | "chưa_đạt" = provCheck.ok ? "đạt" : "chưa_đạt";
  const provenanceDetail = provCheck.ok
    ? `${provCheck.checked} file khớp${provCheck.manual.length > 0 ? `, ${provCheck.manual.length} file sửa tay đã duyệt` : ""}`
    : provProblems.join("; ");
  if (!provCheck.ok) {
    missing.push(`Gate 4 (provenance): ${provenanceDetail}`);
  }

  return {
    passed: missing.length === 0,
    missing,
    status: {
      curriculum_review: curriculumReview,
      curriculum_review_detail: curriculumReviewDetail,
      lessons: lessonsStatus,
      lessons_detail: lessonsDetail,
      course_review: courseReview,
      course_review_detail: courseReviewDetail,
      provenance,
      provenance_detail: provenanceDetail,
    },
  };
}

export function inspectCourse(
  repoRoot: string,
  courseDir: string,
  runLint: boolean,
  options?: { maxCycles?: number },
): CourseStatusReport {
  const slug = path.basename(courseDir);
  const maxCycles = normalizeMaxCycles(options?.maxCycles);
  const phaseRes = resolveCoursePhaseState(repoRoot, slug);
  const handoff = readJsonOptional(path.join(courseDir, "handoff.json"));
  const meta = readJsonOptional(path.join(courseDir, "metadata.json"));

  const title =
    (typeof meta?.title === "string" ? meta.title : null) ??
    (typeof handoff?.title === "string" ? handoff.title : null);

  if (!fs.existsSync(courseDir)) {
    const emptyGates: GateSummary = {
      has_handoff: false,
      has_metadata: false,
      has_brief: false,
      has_research: false,
      has_curriculum: false,
      has_frame: false,
      has_labels: false,
      has_final_assignment: false,
      curriculum_review: "chưa_chạy",
      course_review: "chưa_chạy",
    };
    const emptySummary: StatusCounts = {
      total: 0,
      chưa_viết: 0,
      chờ_kiểm_chứng: 0,
      chờ_review: 0,
      cần_sửa: 0,
      đạt: 0,
      quá_trần: 0,
    };
    let phaseInfo: PhaseStatusInfo | undefined;
    if (phaseRes.mode === "phased") {
      let gateStatus: PhaseGateStatus | null = null;
      if (phaseRes.current_phase) {
        const gateEval = evaluatePhaseGates(repoRoot, courseDir, phaseRes.current_phase.id, []);
        gateStatus = gateEval.status;
      }
      phaseInfo = {
        current_phase: phaseRes.current_phase
          ? { id: phaseRes.current_phase.id, title: phaseRes.current_phase.title }
          : null,
        phases_done: phaseRes.produced_phases.length,
        phases_total: phaseRes.phases.length,
        all_done: phaseRes.all_done,
        proposal_error: phaseRes.proposal_error,
        gates: gateStatus,
      };
    }
    return {
      slug,
      title,
      course_dir: courseDir,
      overall_status: "chưa_có_brief",
      gates: emptyGates,
      summary: emptySummary,
      lessons: [],
      cost_rows: [],
      cost_totals: { calls: 0, measured_calls: 0, tokens: 0, tool_uses: 0, duration_ms: 0, retries: 0 },
      open_calls: [],
      lint_checked: runLint,
      lint_error: null,
      provenance: null,
      ...(phaseInfo ? { phase: phaseInfo } : {}),
    };
  }

  const scriptsDir = path.join(repoRoot, ".claude", "skills", "course-author", "scripts");
  const statusResult = getCourseStatus(courseDir, {
    scriptsDir,
    runLint,
    maxCycles,
    repoRoot,
    cwd: repoRoot,
    phase: phaseRes,
  });

  const gates: GateSummary = {
    has_handoff: handoff !== null,
    has_metadata: meta !== null,
    has_brief: fs.existsSync(path.join(courseDir, "brief.json")),
    has_research: fs.existsSync(path.join(courseDir, "research.json")),
    has_curriculum: fs.existsSync(path.join(courseDir, "curriculum.json")),
    has_frame: fs.existsSync(path.join(courseDir, "frame.md")),
    has_labels: fs.existsSync(path.join(courseDir, "labels.json")),
    has_final_assignment: fs.existsSync(path.join(courseDir, "final_assignment.json")),
    curriculum_review: statusResult.curriculum_review,
    course_review: statusResult.course_review,
  };

  const logSummary = summarizeRunLog(courseDir, { nowMs: Date.now() });
  const lessons: LessonSummary[] = statusResult.lessons.map((l) => ({
    lesson_id: l.lesson_id,
    module_id: l.module_id,
    title: l.title,
    lesson_type: l.lesson_type,
    status: l.status,
    cycles: l.cycles,
    capped: l.capped,
    blocking_issues: l.blocking_issues,
    minor_issues: l.minor_issues,
    lint_problems: l.lint_problems,
    review_problems: l.review_problems,
    review_history_warning: l.review_history_warning,
    next_step: l.next_step,
  }));

  const summary: StatusCounts = {
    total: statusResult.summary.total,
    chưa_viết: statusResult.summary.chưa_viết,
    chờ_kiểm_chứng: statusResult.summary.chờ_kiểm_chứng,
    chờ_review: statusResult.summary.chờ_review,
    cần_sửa: statusResult.summary.cần_sửa,
    đạt: statusResult.summary.đạt,
    quá_trần: statusResult.summary.quá_trần,
  };

  let phaseInfo: PhaseStatusInfo | undefined;
  if (phaseRes.mode === "phased") {
    let gateStatus: PhaseGateStatus | null = null;
    if (phaseRes.current_phase) {
      const gateEval = evaluatePhaseGates(repoRoot, courseDir, phaseRes.current_phase.id, lessons);
      gateStatus = gateEval.status;
      gates.curriculum_review = gateEval.status.curriculum_review;
      gates.course_review = gateEval.status.course_review;
    }
    phaseInfo = {
      current_phase: phaseRes.current_phase
        ? { id: phaseRes.current_phase.id, title: phaseRes.current_phase.title }
        : null,
      phases_done: phaseRes.produced_phases.length,
      phases_total: phaseRes.phases.length,
      all_done: phaseRes.all_done,
      proposal_error: phaseRes.proposal_error,
      gates: gateStatus,
    };
  }

  return {
    slug,
    title,
    course_dir: courseDir,
    overall_status: statusResult.status,
    gates,
    summary,
    lessons,
    cost_rows: logSummary.rows,
    cost_totals: logSummary.totals,
    open_calls: logSummary.openCalls,
    lint_checked: runLint,
    lint_error: null,
    provenance: checkProvenance(courseDir),
    ...(phaseInfo ? { phase: phaseInfo } : {}),
  };
}
