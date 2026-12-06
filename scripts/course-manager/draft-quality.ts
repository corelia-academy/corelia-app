import fs from "node:fs";
import path from "node:path";
import { getCourseStatus } from "../../.claude/skills/course-author/scripts/course-status-lib.mjs";
import { lintLocalizedCourse } from "../../.claude/skills/course-author/scripts/localize-lint.mjs";
import {
  checkReviewFreshness,
  evaluateLessonVerification,
} from "../../.claude/skills/course-author/scripts/verification-lib.mjs";

export interface DraftReviewScope {
  phases: { id: string; lessons: { id: string; published: boolean }[] }[];
  course_locales: { locale: string }[];
}

function formatStaleLabel(relPath: string): string {
  if (relPath.startsWith("lessons/") && relPath.endsWith(".json")) {
    return relPath.slice("lessons/".length, -".json".length);
  }
  return relPath;
}

export function checkDraftQuality(repoRoot: string, courseDir: string, bundle: DraftReviewScope) {
  const handoffPath = path.join(courseDir, "handoff.json");
  const handoff = fs.existsSync(handoffPath) ? JSON.parse(fs.readFileSync(handoffPath, "utf8")) : null;
  const phased = Array.isArray(handoff?.phases) && handoff.phases.length > 0;
  const phases = bundle.phases.map(({ id }) => ({ id }));
  const status = getCourseStatus(courseDir, { repoRoot, phase: phased ? {
    mode: "phased", all_done: true, phases, produced_phases: phases.map(({ id }) => id),
  } : { mode: "legacy" } });
  const byId = new Map(status.lessons.map((lesson) => [lesson.lesson_id, lesson]));
  const problems: string[] = [];
  const unverified: { lesson_id: string; evidence: string }[] = [];
  if (!bundle.phases.length || bundle.phases.some((phase) => !phase.lessons.length)) {
    problems.push("Gói draft cần có ít nhất một bài trong mỗi phase.");
  }
  if (status.curriculum_review !== "đạt") problems.push("Curriculum review của phạm vi xuất chưa đạt.");
  if (status.course_review !== "đạt") problems.push("Course review của phạm vi xuất chưa đạt.");

  const seenProblems = new Set<string>(problems);
  const pushProblem = (msg: string) => {
    if (!seenProblems.has(msg)) {
      seenProblems.add(msg);
      problems.push(msg);
    }
  };

  for (let phaseIdx = 0; phaseIdx < bundle.phases.length; phaseIdx++) {
    const phase = bundle.phases[phaseIdx];
    const isLastPhase = !phased || handoff.phases.at(-1)?.id === phase.id;

    // 1. Kiểm freshness cho curriculum review
    const currReviewId = phased ? `curriculum.${phase.id}` : "curriculum";
    const currReviewAbs = path.join(courseDir, "reviews", `${currReviewId}.json`);
    const currInputs = [
      "brief.json",
      "metadata.json",
      "frame.md",
      phased ? `research/${phase.id}.json` : "research.json",
      ...bundle.phases.slice(0, phaseIdx + 1).map((p) => (phased ? `curriculum/${p.id}.json` : "curriculum.json")),
    ];
    if (isLastPhase) currInputs.push("final_assignment.json");
    for (const staleInput of checkReviewFreshness(courseDir, currReviewId, currReviewAbs, Array.from(new Set(currInputs)))) {
      pushProblem(`${currReviewId}: review lại sau khi sửa ${formatStaleLabel(staleInput)}.`);
    }

    // 2. Kiểm freshness cho course review (bao gồm brief.json và tất cả bài của phase hiện tại + phase trước)
    const reviewId = phased ? `course.${phase.id}` : "course";
    const reviewAbs = path.join(courseDir, "reviews", `${reviewId}.json`);
    const reviewInputs = [
      "brief.json",
      "metadata.json",
      "frame.md",
      "curriculum.json",
      ...bundle.phases.slice(0, phaseIdx + 1).flatMap((p) => [
        phased ? `curriculum/${p.id}.json` : "curriculum.json",
        ...p.lessons.map((l) => `lessons/${l.id}.json`),
      ]),
    ];
    if (isLastPhase) reviewInputs.push("final_assignment.json");
    for (const staleInput of checkReviewFreshness(courseDir, reviewId, reviewAbs, Array.from(new Set(reviewInputs)))) {
      pushProblem(`${reviewId}: review lại sau khi sửa ${formatStaleLabel(staleInput)}.`);
    }

    // 3. Kiểm từng bài học + verification có cấu trúc + freshness của lesson review
    for (const lesson of phase.lessons) {
      const check = byId.get(lesson.id);
      if (!lesson.published || check?.status !== "đạt") {
        pushProblem(`${lesson.id}: ${check?.status ?? "thiếu trạng thái review"}. ${check?.next_step ?? ""}`.trim());
      }
      const lessonPath = path.join(courseDir, "lessons", `${lesson.id}.json`);
      const lessonObj = fs.existsSync(lessonPath) ? JSON.parse(fs.readFileSync(lessonPath, "utf8")) : null;
      const verEval = evaluateLessonVerification(courseDir, lesson.id, lessonObj, { checkLegacyMtime: true });
      for (const vp of verEval.problems) pushProblem(vp);
      for (const uv of verEval.unverified) unverified.push(uv);

      const lessonRevAbs = path.join(courseDir, "reviews", `${lesson.id}.json`);
      const lessonRevInputs = [
        "brief.json",
        `lessons/${lesson.id}.json`,
        `verification/${lesson.id}.md`,
        `verification/${lesson.id}.json`,
      ];
      for (const staleInput of checkReviewFreshness(courseDir, lesson.id, lessonRevAbs, lessonRevInputs)) {
        if (staleInput === `lessons/${lesson.id}.json`) {
          pushProblem(`${lesson.id}: review bài sau khi sửa nội dung.`);
        } else {
          pushProblem(`${lesson.id}: review bài sau khi sửa ${staleInput}.`);
        }
      }
    }
  }

  const lessonIds = bundle.phases.flatMap((phase) => phase.lessons.map((lesson) => lesson.id));
  const moduleIds = new Set(lessonIds.map((id) => byId.get(id)?.module_id).filter(Boolean));
  for (const { locale } of bundle.course_locales) {
    for (const lp of lintLocalizedCourse(courseDir, { locale, lessonIds })) {
      pushProblem(lp);
    }
    const localeDir = path.join(courseDir, "locales", locale);
    for (const moduleId of moduleIds) {
      const file = path.join(localeDir, "reviews", `${moduleId}.json`);
      if (!fs.existsSync(file) || JSON.parse(fs.readFileSync(file, "utf8")).verdict !== "pass") {
        pushProblem(`${locale}/${moduleId}: bản dịch chưa có review đạt.`);
        continue;
      }
      const modLessons = lessonIds.filter((id) => byId.get(id)?.module_id === moduleId);
      const locInputs = [
        ...modLessons.flatMap((id) => [`locales/${locale}/lessons/${id}.json`, `lessons/${id}.json`]),
        `locales/${locale}/glossary.json`,
        `locales/${locale}/course.json`,
        "metadata.json",
        "curriculum.json",
        "final_assignment.json",
      ];
      for (const staleInput of checkReviewFreshness(courseDir, `locale:${locale}:${moduleId}`, file, locInputs)) {
        const lessonMatch = staleInput.match(/^(?:locales\/[^/]+\/)?lessons\/([^/]+)\.json$/);
        if (lessonMatch) {
          pushProblem(`${locale}/${lessonMatch[1]}: review bản dịch sau khi nội dung thay đổi.`);
        } else {
          pushProblem(`${locale}/${moduleId}: review bản dịch sau khi ${staleInput} thay đổi.`);
        }
      }
    }
  }
  return { state: problems.length ? "quality_blocked" : "quality_checked", problems, unverified };
}
