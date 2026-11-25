// .claude/skills/course-author/scripts/course-status-lib.mjs
// Module logic phân loại trạng thái bài học dùng chung cho course-status.mjs và import-local.ts.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeLessonNeedsRun } from "./code-blocks.mjs";
import { runLintScript } from "./lint-runner.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const readJson = (p, isOptional = false) => {
  if (!fs.existsSync(p)) return null;
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch (err) {
    if (isOptional) return null;
    throw new Error(`File ${p} không hợp lệ (lỗi cú pháp JSON): ${err.message}`);
  }
};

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

function collectLintProblems(scriptName, dir, scriptsDir, validLessonIds) {
  if (!shouldRunLintScript(dir, scriptName)) {
    return new Map();
  }
  const scriptPath = path.join(scriptsDir, scriptName);
  const res = runLintScript(scriptPath, [dir]);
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
  const scriptsDir = options.scriptsDir ?? __dirname;

  if (!fs.existsSync(dir)) {
    throw new Error(`Không tìm thấy thư mục: ${dir}`);
  }

  const currPath = path.join(dir, "curriculum.json");
  const briefPath = path.join(dir, "brief.json");

  if (!fs.existsSync(currPath)) {
    const next = fs.existsSync(briefPath) ? "nghiên cứu hoặc lập curriculum (bước 2 / bước 3)" : "tạo brief (bước 1)";
    return {
      course_dir: dir,
      status: fs.existsSync(briefPath) ? "chưa_có_curriculum" : "chưa_có_brief",
      next_step: next,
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

  // 1. Chạy lesson-lint và review-lint để lấy danh sách lỗi theo lesson
  const lessonLintProblems = collectLintProblems("lesson-lint.mjs", dir, scriptsDir, validLessonIds);
  const reviewLintProblems = collectLintProblems("review-lint.mjs", dir, scriptsDir, validLessonIds);

  // 2. Phân loại trạng thái từng lesson
  const allLessons = [];
  for (const m of curriculum.modules) {
    for (const l of m.lessons ?? []) {
      if (!l.lesson_id) continue;
      const id = l.lesson_id;
      const lessonFile = path.join(dir, "lessons", `${id}.json`);
      const reviewFile = path.join(dir, "reviews", `${id}.json`);
      const verificationFile = path.join(dir, "verification", `${id}.md`);

      const hasLesson = fs.existsSync(lessonFile);
      const hasReview = fs.existsSync(reviewFile);
      const hasVerification = fs.existsSync(verificationFile);

      let status = "chưa_viết";
      let nextStep = "Viết bài học (bước 5)";
      const cycles = countReviewRounds(dir, id);
      let capped = false;

      if (!hasLesson) {
        status = "chưa_viết";
        nextStep = "Viết bài học (bước 5)";
      } else {
        const rec = readJson(lessonFile);
        const needsRun = computeLessonNeedsRun(rec);

        if (needsRun && !hasVerification) {
          status = "chờ_kiểm_chứng";
          nextStep = "Chạy kiểm chứng và ghi verification (bước 5b)";
        } else if (!hasReview) {
          const lProblems = lessonLintProblems.get(id) ?? [];
          if (lProblems.length > 0) {
            status = "cần_sửa";
            nextStep = "Sửa lỗi bài học theo lesson-lint (bước 5)";
          } else {
            status = "chờ_review";
            nextStep = "Review bài học (bước 6)";
          }
        } else {
          const rev = readJson(reviewFile);
          const lProblems = lessonLintProblems.get(id) ?? [];
          const rProblems = reviewLintProblems.get(id) ?? [];
          const isPass = rev?.verdict === "pass" && lProblems.length === 0 && rProblems.length === 0;

          if (isPass) {
            status = "đạt";
            nextStep = "Hoàn thành";
          } else {
            status = "cần_sửa";
            if (cycles >= 3) {
              capped = true;
              nextStep = "Dừng bài này (quá trần 3 vòng viết–review); tiếp tục bài khác và báo user ở cuối";
            } else {
              nextStep = "Sửa lỗi bài học theo review / lint (bước 5)";
            }
          }
        }
      }

      allLessons.push({
        lesson_id: id,
        title: l.title,
        type: l.type,
        status,
        cycles,
        capped,
        next_step: nextStep,
        lesson_problems: lessonLintProblems.get(id) ?? [],
        review_problems: reviewLintProblems.get(id) ?? [],
      });
    }
  }

  // 4. Kiểm tra cấp khóa (bước 7)
  const courseReviewFile = path.join(dir, "reviews", "course.json");
  let courseReviewStatus = "chưa_chạy";
  if (fs.existsSync(courseReviewFile)) {
    const cr = readJson(courseReviewFile);
    courseReviewStatus = cr?.verdict === "pass" ? "đạt" : "cần_sửa";
  }

  const summary = {
    total: allLessons.length,
    chưa_viết: allLessons.filter((l) => l.status === "chưa_viết").length,
    chờ_kiểm_chứng: allLessons.filter((l) => l.status === "chờ_kiểm_chứng").length,
    chờ_review: allLessons.filter((l) => l.status === "chờ_review").length,
    cần_sửa: allLessons.filter((l) => l.status === "cần_sửa").length,
    đạt: allLessons.filter((l) => l.status === "đạt").length,
    quá_trần: allLessons.filter((l) => l.capped).length,
    course_review: courseReviewStatus,
  };

  return {
    course_dir: dir,
    status: summary.quá_trần > 0 ? "có_bài_quá_trần" : summary.cần_sửa > 0 ? "cần_sửa" : "đạt",
    next_step: summary.cần_sửa > 0 ? "Sửa bài học" : "Hoàn thành",
    summary,
    lessons: allLessons,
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
