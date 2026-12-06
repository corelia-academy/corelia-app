// .claude/skills/course-author/scripts/course-status-lib.mjs
// Module logic phân loại trạng thái khóa học và bài học dùng chung cho course-status.mjs, state.ts và import-local.ts.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeLessonNeedsRun } from "./code-blocks.mjs";
import { runLintScript } from "./lint-runner.mjs";
import { evaluateLessonVerification } from "./verification-lib.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_MAX_CYCLES = 3;

export function normalizeMaxCycles(value) {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return DEFAULT_MAX_CYCLES;
}

const readJson = (p, isOptional = false) => {
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (err) {
    if (isOptional) return null;
    throw new Error(`File ${p} không hợp lệ (lỗi cú pháp JSON): ${err.message}`);
  }
};

const readJsonOptional = (p) => readJson(p, true);

function inferRepoRoot(dir, explicitRepoRoot) {
  if (explicitRepoRoot) return path.resolve(explicitRepoRoot);
  const parent = path.dirname(dir);
  if (path.basename(parent) === ".course-runs") {
    return path.dirname(parent);
  }
  return null;
}

function resolvePhaseStateLocal(dir, slug, repoRoot, providedPhase) {
  if (providedPhase && providedPhase.mode === "legacy") {
    return { mode: "legacy" };
  }
  if (providedPhase && providedPhase.mode === "phased") {
    const phases = Array.isArray(providedPhase.phases)
      ? providedPhase.phases
          .filter((p) => p && typeof p.id === "string" && p.id.trim())
          .map((p) => ({
            id: p.id.trim(),
            title: typeof p.title === "string" ? p.title : p.id.trim(),
          }))
      : [];
    const producedPhases = Array.isArray(providedPhase.produced_phases)
      ? providedPhase.produced_phases.filter((x) => typeof x === "string" && x.trim())
      : [];
    const currentPhase =
      providedPhase.current_phase && typeof providedPhase.current_phase.id === "string"
        ? {
            id: providedPhase.current_phase.id,
            title:
              typeof providedPhase.current_phase.title === "string"
                ? providedPhase.current_phase.title
                : providedPhase.current_phase.id,
          }
        : null;
    return {
      mode: "phased",
      phases,
      produced_phases: producedPhases,
      current_phase: currentPhase,
      all_done: Boolean(providedPhase.all_done),
      proposal_error: typeof providedPhase.proposal_error === "string" ? providedPhase.proposal_error : null,
    };
  }

  const handoff = readJsonOptional(path.join(dir, "handoff.json"));
  const rawPhases = handoff && Array.isArray(handoff.phases) ? handoff.phases : null;
  if (!handoff || !rawPhases || rawPhases.length === 0) {
    return { mode: "legacy" };
  }

  const phases = [];
  for (const item of rawPhases) {
    if (!item || typeof item !== "object") continue;
    const id = typeof item.id === "string" ? item.id.trim() : "";
    if (!id) continue;
    phases.push({
      id,
      title: typeof item.title === "string" ? item.title : id,
    });
  }
  if (phases.length === 0) {
    return { mode: "legacy" };
  }

  const phaseStatePath = path.join(dir, "phase-state.json");
  const phaseStateDoc = readJsonOptional(phaseStatePath);
  if (phaseStateDoc && Array.isArray(phaseStateDoc.produced_phases)) {
    const producedPhases = phaseStateDoc.produced_phases.filter(
      (x) => typeof x === "string" && x.trim().length > 0,
    );
    const producedSet = new Set(producedPhases);
    const currentPhase = phases.find((p) => !producedSet.has(p.id)) ?? null;
    return {
      mode: "phased",
      phases,
      produced_phases: producedPhases,
      current_phase: currentPhase,
      all_done: currentPhase === null,
      proposal_error: null,
    };
  }

  const backlogPath = repoRoot ? path.join(repoRoot, ".course-plan", "backlog.json") : null;
  if (backlogPath && fs.existsSync(backlogPath)) {
    const backlog = readJsonOptional(backlogPath);
    const proposals = backlog && Array.isArray(backlog.proposals) ? backlog.proposals : [];
    const proposal = proposals.find((p) => p && typeof p === "object" && p.slug === slug);
    if (!backlog || !proposal) {
      return {
        mode: "phased",
        phases,
        produced_phases: [],
        current_phase: null,
        all_done: false,
        proposal_error: `Backlog không có đề xuất slug "${slug}" tại ${backlogPath}`,
      };
    }

    const producedPhases = Array.isArray(proposal.produced_phases)
      ? proposal.produced_phases.filter((x) => typeof x === "string" && x.trim().length > 0)
      : [];
    const producedSet = new Set(producedPhases);
    const currentPhase = phases.find((p) => !producedSet.has(p.id)) ?? null;
    return {
      mode: "phased",
      phases,
      produced_phases: producedPhases,
      current_phase: currentPhase,
      all_done: currentPhase === null,
      proposal_error: null,
    };
  }

  // Fallback khi chạy độc lập không có .course-plan/backlog.json:
  // chọn phase mới nhất đã có curriculum/<id>.json hoặc reviews/course.<id>.json, mặc định phase đầu tiên.
  let activePhase = phases[0];
  for (let i = phases.length - 1; i >= 0; i--) {
    const ph = phases[i];
    if (
      fs.existsSync(path.join(dir, "curriculum", `${ph.id}.json`)) ||
      fs.existsSync(path.join(dir, "reviews", `course.${ph.id}.json`))
    ) {
      activePhase = ph;
      break;
    }
  }
  return {
    mode: "phased",
    phases,
    produced_phases: [],
    current_phase: activePhase,
    all_done: false,
    proposal_error: null,
  };
}

function classifyReviewDoc(dir, revId, reviewLintProblems) {
  const revPath = path.join(dir, "reviews", `${revId}.json`);
  if (!fs.existsSync(revPath)) return "chưa_chạy";
  const doc = readJsonOptional(revPath);
  if (!doc) return "cần_sửa";
  const lintErrs = reviewLintProblems.get(revId) ?? [];
  return doc.verdict === "pass" && lintErrs.length === 0 ? "đạt" : "cần_sửa";
}

function aggregatePhaseReviews(dir, phases, prefix, reviewLintProblems) {
  if (phases.length === 0) return "chưa_chạy";
  let hasPending = false;
  for (const ph of phases) {
    const st = classifyReviewDoc(dir, `${prefix}.${ph.id}`, reviewLintProblems);
    if (st === "cần_sửa") return "cần_sửa";
    if (st === "chưa_chạy") hasPending = true;
  }
  return hasPending ? "chưa_chạy" : "đạt";
}

function getPhaseLessonIdsLocal(dir, curriculum, phaseId) {
  const ids = [];
  const phaseFile = readJsonOptional(path.join(dir, "curriculum", `${phaseId}.json`));
  const sourceModules = Array.isArray(phaseFile?.modules)
    ? phaseFile.modules
    : (Array.isArray(curriculum?.modules) ? curriculum.modules : []).filter((m) => m?.phase_id === phaseId);

  for (const m of sourceModules) {
    if (!Array.isArray(m?.lessons)) continue;
    for (const l of m.lessons) {
      const lid = typeof l?.lesson_id === "string" ? l.lesson_id.trim() : "";
      if (lid) ids.push(lid);
    }
  }
  return ids;
}

export function shouldRunLintScript(courseDir, scriptName) {
  if (scriptName === "lesson-lint.mjs") {
    const lessonsDir = path.join(courseDir, "lessons");
    if (!fs.existsSync(lessonsDir)) return false;
    if (!fs.statSync(lessonsDir).isDirectory()) return true;
    return fs.readdirSync(lessonsDir).some((f) => f.endsWith(".json"));
  }
  if (scriptName === "review-lint.mjs") {
    return fs.existsSync(path.join(courseDir, "reviews"));
  }
  return true;
}

function collectLintProblems(scriptName, dir, scriptsDir, validLessonIds, cwd) {
  if (!shouldRunLintScript(dir, scriptName)) {
    return new Map();
  }
  const scriptPath = path.join(scriptsDir, scriptName);
  const res = runLintScript(scriptPath, [dir], cwd ? { cwd } : undefined);
  if (!res.ok) {
    throw new Error(res.error);
  }
  if (validLessonIds) {
    const allowCourseScope = scriptName === "review-lint.mjs";
    for (const [id, errs] of res.problems.entries()) {
      if (validLessonIds.has(id)) continue;
      if (allowCourseScope && /^(?:curriculum|course)(?:\..+)?$/.test(id)) continue;
      throw new Error(`Lint script ${scriptName} báo lỗi cấp khóa (${id}): ${errs.join(" | ")}`);
    }
  }
  return res.problems;
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Dấu vân tay nội dung review để so hai bản không phụ thuộc định dạng/thứ tự key.
 * File không parse được thì so nguyên văn.
 */
export function reviewFingerprint(raw) {
  try {
    return `json:${canonicalJson(JSON.parse(raw))}`;
  } catch {
    return `raw:${raw}`;
  }
}

function reviewRoundFiles(courseDir, id) {
  const reviewsDir = path.join(courseDir, "reviews");
  if (!fs.existsSync(reviewsDir)) return [];
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped}\\.r(\\d+)\\.json$`, "i");
  return fs.readdirSync(reviewsDir).filter((f) => re.test(f)).map((f) => path.join(reviewsDir, f));
}

/** True nếu nội dung `raw` trùng một bản `reviews/<id>.r<N>.json` đã lưu. */
export function isReviewRoundRecorded(courseDir, id, raw) {
  const key = reviewFingerprint(raw);
  return reviewRoundFiles(courseDir, id).some((f) => reviewFingerprint(fs.readFileSync(f, "utf8")) === key);
}

/**
 * Cảnh báo khi `reviews/<id>.json` không có trong lịch sử vòng (bị ghi ngoài `cm`), hoặc trường
 * `round` lớn hơn số bản vòng đã lưu. Chỉ là cảnh báo: không đổi status của bài.
 */
export function reviewHistoryWarning(courseDir, id) {
  const latest = path.join(courseDir, "reviews", `${id}.json`);
  if (!fs.existsSync(latest)) return null;
  const raw = fs.readFileSync(latest, "utf8");
  const rounds = reviewRoundFiles(courseDir, id).length;
  if (rounds === 0) {
    return `reviews/${id}.json chưa có bản vòng .r<N>.json (ghi ngoài cm; số vòng đang đếm thiếu)`;
  }
  if (!isReviewRoundRecorded(courseDir, id, raw)) {
    return `reviews/${id}.json khác mọi bản .r<N>.json (bị ghi ngoài cm; bản vòng trước có thể đã mất)`;
  }
  let declaredRound = null;
  try {
    const parsed = JSON.parse(raw);
    if (Number.isInteger(parsed?.round)) declaredRound = parsed.round;
  } catch {
    // không parse được đã bị bắt ở nhánh trên
  }
  if (declaredRound !== null && declaredRound > rounds) {
    return `reviews/${id}.json ghi round=${declaredRound} nhưng chỉ có ${rounds} bản .r<N>.json`;
  }
  return null;
}

export function countReviewRounds(courseDir, id) {
  const reviewsDir = path.join(courseDir, "reviews");
  if (!fs.existsSync(reviewsDir)) return 0;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped}\\.r(\\d+)\\.json$`, "i");
  let count = 0;
  for (const f of fs.readdirSync(reviewsDir)) {
    if (re.test(f)) count += 1;
  }
  return count;
}

export function getCourseStatus(courseDir, options = {}) {
  const dir = path.resolve(courseDir ?? ".");
  const slug = path.basename(dir);
  const scriptsDir = options.scriptsDir ?? __dirname;
  const runLint = options.runLint !== false;
  const maxCycles = normalizeMaxCycles(options.maxCycles);
  const repoRoot = inferRepoRoot(dir, options.repoRoot);
  const cwd = options.cwd ?? repoRoot ?? undefined;

  if (!fs.existsSync(dir)) {
    throw new Error(`Không tìm thấy thư mục: ${dir}`);
  }

  const phaseState = resolvePhaseStateLocal(dir, slug, repoRoot, options.phase);
  const phaseSummary =
    phaseState.mode === "phased"
      ? {
          current_phase: phaseState.current_phase,
          phases_done: phaseState.produced_phases.length,
          phases_total: phaseState.phases.length,
          all_done: phaseState.all_done,
          proposal_error: phaseState.proposal_error,
        }
      : undefined;

  const currPath = path.join(dir, "curriculum.json");
  const briefPath = path.join(dir, "brief.json");

  if (!fs.existsSync(currPath)) {
    const next = fs.existsSync(briefPath)
      ? "nghiên cứu hoặc lập curriculum (bước 2 / bước 3)"
      : "tạo brief (bước 1)";
    return {
      course_dir: dir,
      status: fs.existsSync(briefPath) ? "chưa_có_curriculum" : "chưa_có_brief",
      next_step: next,
      max_cycles: maxCycles,
      curriculum_review: "chưa_chạy",
      course_review: "chưa_chạy",
      summary: {
        total: 0,
        chưa_viết: 0,
        chờ_kiểm_chứng: 0,
        chờ_review: 0,
        cần_sửa: 0,
        đạt: 0,
        quá_trần: 0,
        course_review: "chưa_chạy",
      },
      lessons: [],
      ...(phaseSummary ? { phase: phaseSummary } : {}),
    };
  }

  const curriculum = readJson(currPath);
  if (!curriculum || !Array.isArray(curriculum.modules)) {
    throw new Error("curriculum.json không hợp lệ hoặc thiếu modules");
  }

  const validLessonIds = new Set();
  for (const m of curriculum.modules) {
    for (const l of m.lessons ?? []) {
      if (l?.lesson_id) validLessonIds.add(l.lesson_id);
    }
  }

  // 1. Chạy lesson-lint và review-lint (khi runLint=true) để lấy danh sách lỗi theo ID
  const lessonLintProblems = runLint
    ? collectLintProblems("lesson-lint.mjs", dir, scriptsDir, validLessonIds, cwd)
    : new Map();
  const reviewLintProblems = runLint
    ? collectLintProblems("review-lint.mjs", dir, scriptsDir, validLessonIds, cwd)
    : new Map();

  // 2. Phân loại trạng thái từng lesson theo cùng một quy tắc
  const allLessons = [];
  for (const m of curriculum.modules) {
    const moduleId = typeof m.module_id === "string" && m.module_id ? m.module_id : "-";
    for (const l of m.lessons ?? []) {
      if (!l.lesson_id) continue;
      const id = l.lesson_id;
      const lessonType =
        typeof l.type === "string"
          ? l.type
          : typeof l.lesson_type === "string"
            ? l.lesson_type
            : "article";
      const lessonTitle = typeof l.title === "string" ? l.title : id;
      const lessonFile = path.join(dir, "lessons", `${id}.json`);
      const reviewFile = path.join(dir, "reviews", `${id}.json`);
      const verificationFile = path.join(dir, "verification", `${id}.md`);

      const hasLesson = fs.existsSync(lessonFile);
      const hasReview = fs.existsSync(reviewFile);
      const hasVerification = fs.existsSync(verificationFile);

      const cycles = countReviewRounds(dir, id);
      const lintProblems = lessonLintProblems.get(id) ?? [];
      const reviewProblems = reviewLintProblems.get(id) ?? [];

      let blockingIssues = 0;
      let minorIssues = 0;
      let rev = null;
      if (hasReview) {
        rev = readJson(reviewFile);
        const issuesList = Array.isArray(rev?.issues) ? rev.issues : [];
        for (const item of issuesList) {
          if (!item || typeof item !== "object") continue;
          if (item.severity === "blocking") blockingIssues += 1;
          else if (item.severity === "minor") minorIssues += 1;
        }
      }

      let status = "chưa_viết";
      let nextStep = "Viết bài học (bước 5)";
      let capped = false;

      if (!hasLesson) {
        status = "chưa_viết";
        nextStep = "Viết bài học (bước 5)";
      } else {
        const rec = readJson(lessonFile);
        const needsRun = computeLessonNeedsRun(rec);
        const verEval = evaluateLessonVerification(dir, id, rec);

        if (needsRun && !hasVerification && !fs.existsSync(path.join(dir, "verification", `${id}.json`))) {
          status = "chờ_kiểm_chứng";
          nextStep = "Chạy kiểm chứng và ghi verification (bước 5b)";
        } else if (!verEval.ok && (verEval.status === "missing" || verEval.status === "stale") && (!hasReview || rev === null)) {
          status = "chờ_kiểm_chứng";
          nextStep = verEval.problems[0] ?? "Chạy kiểm chứng và ghi verification (bước 5b)";
        } else if (!hasReview || rev === null) {
          if (!verEval.ok || lintProblems.length > 0) {
            status = verEval.status === "incomplete" ? "chờ_kiểm_chứng" : "cần_sửa";
            nextStep = !verEval.ok
              ? (verEval.problems[0] ?? "Hoàn tất verification trước khi review (bước 5b)")
              : "Sửa lỗi bài học theo lesson-lint (bước 5)";
          } else {
            status = "chờ_review";
            nextStep = "Review bài học (bước 6)";
          }
        } else {
          const isPass =
            verEval.ok &&
            rev?.verdict === "pass" &&
            blockingIssues === 0 &&
            lintProblems.length === 0 &&
            reviewProblems.length === 0;

          if (isPass) {
            status = "đạt";
            nextStep = "Hoàn thành";
          } else if (cycles >= maxCycles) {
            status = "quá_trần";
            capped = true;
            nextStep = `Dừng bài này (quá trần ${maxCycles} vòng viết–review); tiếp tục bài khác và báo user ở cuối`;
          } else {
            status = "cần_sửa";
            nextStep = !verEval.ok
              ? (verEval.problems[0] ?? "Sửa lỗi / chạy lại verification (bước 5b)")
              : "Sửa lỗi bài học theo review / lint (bước 5)";
          }
        }
      }

      allLessons.push({
        lesson_id: id,
        module_id: moduleId,
        title: lessonTitle,
        type: lessonType,
        lesson_type: lessonType,
        status,
        cycles,
        capped,
        blocking_issues: blockingIssues,
        minor_issues: minorIssues,
        next_step: nextStep,
        lesson_problems: lintProblems,
        lint_problems: lintProblems,
        review_problems: reviewProblems,
        review_history_warning: reviewHistoryWarning(dir, id),
      });
    }
  }

  // 3. Kiểm tra curriculum-review và course-review (hỗ trợ cả legacy và phased)
  let curriculumReviewStatus = "chưa_chạy";
  let courseReviewStatus = "chưa_chạy";
  if (phaseState.mode === "legacy") {
    curriculumReviewStatus = classifyReviewDoc(dir, "curriculum", reviewLintProblems);
    courseReviewStatus = classifyReviewDoc(dir, "course", reviewLintProblems);
  } else if (phaseState.all_done) {
    curriculumReviewStatus = aggregatePhaseReviews(dir, phaseState.phases, "curriculum", reviewLintProblems);
    courseReviewStatus = aggregatePhaseReviews(dir, phaseState.phases, "course", reviewLintProblems);
  } else if (phaseState.current_phase) {
    curriculumReviewStatus = classifyReviewDoc(
      dir,
      `curriculum.${phaseState.current_phase.id}`,
      reviewLintProblems,
    );
    courseReviewStatus = classifyReviewDoc(
      dir,
      `course.${phaseState.current_phase.id}`,
      reviewLintProblems,
    );
  }

  // 4. Tổng hợp counts rời nhau: tổng 6 bucket = total
  const summary = {
    total: allLessons.length,
    chưa_viết: allLessons.filter((l) => l.status === "chưa_viết").length,
    chờ_kiểm_chứng: allLessons.filter((l) => l.status === "chờ_kiểm_chứng").length,
    chờ_review: allLessons.filter((l) => l.status === "chờ_review").length,
    cần_sửa: allLessons.filter((l) => l.status === "cần_sửa").length,
    đạt: allLessons.filter((l) => l.status === "đạt").length,
    quá_trần: allLessons.filter((l) => l.status === "quá_trần").length,
    course_review: courseReviewStatus,
  };

  // 5. Phân loại trạng thái chung của khóa
  let overallStatus = "đang_chạy";
  if (summary.quá_trần > 0) {
    overallStatus = "có_bài_quá_trần";
  } else if (summary.cần_sửa > 0) {
    overallStatus = "cần_sửa";
  } else if (phaseState.mode === "phased" && !phaseState.all_done) {
    if (courseReviewStatus === "cần_sửa") {
      overallStatus = "cần_sửa";
    } else if (phaseState.current_phase) {
      const phaseLessonIds = getPhaseLessonIdsLocal(dir, curriculum, phaseState.current_phase.id);
      const byId = new Map(allLessons.map((l) => [l.lesson_id, l]));
      const allPhaseLessonsPassed =
        phaseLessonIds.length > 0 && phaseLessonIds.every((lid) => byId.get(lid)?.status === "đạt");
      if (allPhaseLessonsPassed && courseReviewStatus === "chưa_chạy") {
        overallStatus = "chờ_course_review";
      }
    }
  } else if (summary.total > 0 && summary.đạt === summary.total) {
    if (courseReviewStatus === "đạt") {
      overallStatus = "đạt";
    } else if (courseReviewStatus === "cần_sửa") {
      overallStatus = "cần_sửa";
    } else {
      overallStatus = "chờ_course_review";
    }
  }

  let overallNextStep = "Tiếp tục viết / kiểm chứng / review bài học";
  if (overallStatus === "có_bài_quá_trần") {
    overallNextStep = "Xử lý bài quá trần";
  } else if (overallStatus === "cần_sửa") {
    overallNextStep = summary.cần_sửa > 0 ? "Sửa bài học" : "Sửa lỗi theo course-review";
  } else if (overallStatus === "chờ_course_review") {
    overallNextStep = "Chạy review cấp khóa (bước 7)";
  } else if (overallStatus === "đạt") {
    overallNextStep = "Hoàn thành";
  }

  return {
    course_dir: dir,
    status: overallStatus,
    next_step: overallNextStep,
    max_cycles: maxCycles,
    curriculum_review: curriculumReviewStatus,
    course_review: courseReviewStatus,
    summary,
    lessons: allLessons,
    ...(phaseSummary ? { phase: phaseSummary } : {}),
  };
}

export function getStuckLessons(courseDir, options = {}) {
  const dir = path.resolve(courseDir ?? ".");
  const currPath = path.join(dir, "curriculum.json");
  if (!fs.existsSync(currPath)) {
    throw new Error(`Thư mục ${dir} không có curriculum.json hợp lệ`);
  }
  const result = getCourseStatus(courseDir, options);
  return (result.lessons || [])
    .filter((l) => l.status !== "đạt")
    .map((l) => l.lesson_id);
}
