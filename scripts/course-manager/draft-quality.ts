import fs from "node:fs";
import path from "node:path";
import { getCourseStatus } from "../../.claude/skills/course-author/scripts/course-status-lib.mjs";
import { computeLessonNeedsRun } from "../../.claude/skills/course-author/scripts/code-blocks.mjs";
import { lintLocalizedCourse } from "../../.claude/skills/course-author/scripts/localize-lint.mjs";

export interface DraftReviewScope {
  phases: { id: string; lessons: { id: string; published: boolean }[] }[];
  course_locales: { locale: string }[];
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

  for (const phase of bundle.phases) {
    const reviewId = phased ? `course.${phase.id}` : "course";
    const reviewTime = fs.statSync(path.join(courseDir, "reviews", `${reviewId}.json`), { throwIfNoEntry: false })?.mtimeMs;
    const curriculumPath = phased ? `curriculum/${phase.id}.json` : "curriculum.json";
    const reviewInputs = [curriculumPath];
    if (!phased || handoff.phases.at(-1)?.id === phase.id) reviewInputs.push("final_assignment.json");
    for (const input of reviewInputs) {
      const changedAt = fs.statSync(path.join(courseDir, input), { throwIfNoEntry: false })?.mtimeMs;
      if (changedAt !== undefined && reviewTime !== undefined && changedAt > reviewTime) {
        problems.push(`${reviewId}: review lại sau khi sửa ${input}.`);
      }
    }
    for (const lesson of phase.lessons) {
      const check = byId.get(lesson.id);
      if (!lesson.published || check?.status !== "đạt") {
        problems.push(`${lesson.id}: ${check?.status ?? "thiếu trạng thái review"}. ${check?.next_step ?? ""}`.trim());
      }
      const lessonPath = path.join(courseDir, "lessons", `${lesson.id}.json`);
      const lessonTime = fs.statSync(lessonPath, { throwIfNoEntry: false })?.mtimeMs;
      const lessonReviewTime = fs.statSync(path.join(courseDir, "reviews", `${lesson.id}.json`), { throwIfNoEntry: false })?.mtimeMs;
      if (lessonTime !== undefined && lessonReviewTime !== undefined && lessonTime > lessonReviewTime) {
        problems.push(`${lesson.id}: review bài sau khi sửa nội dung.`);
      }
      if (lessonTime !== undefined && reviewTime !== undefined && lessonTime > reviewTime) {
        problems.push(`${reviewId}: review lại sau khi sửa ${lesson.id}.`);
      }
      const evidenceFile = path.join(courseDir, "verification", `${lesson.id}.md`);
      const verifiedAt = fs.statSync(evidenceFile, { throwIfNoEntry: false })?.mtimeMs;
      if (verifiedAt !== undefined) {
        if (lessonTime !== undefined && verifiedAt < lessonTime && computeLessonNeedsRun(JSON.parse(fs.readFileSync(lessonPath, "utf8")))) {
          problems.push(`${lesson.id}: chạy lại verification sau khi sửa bài.`);
        }
        for (const line of fs.readFileSync(evidenceFile, "utf8").split(/\r?\n/)) {
          if (/^\s*[-*].*\bnot_run\b/.test(line)) unverified.push({ lesson_id: lesson.id, evidence: line.trim() });
        }
      }
    }
  }
  const lessonIds = bundle.phases.flatMap((phase) => phase.lessons.map((lesson) => lesson.id));
  const moduleIds = new Set(lessonIds.map((id) => byId.get(id)?.module_id).filter(Boolean));
  for (const { locale } of bundle.course_locales) {
    problems.push(...lintLocalizedCourse(courseDir, { locale, lessonIds }));
    const localeDir = path.join(courseDir, "locales", locale);
    for (const moduleId of moduleIds) {
      const file = path.join(localeDir, "reviews", `${moduleId}.json`);
      const reviewedAt = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
      if (reviewedAt === undefined || JSON.parse(fs.readFileSync(file, "utf8")).verdict !== "pass") {
        problems.push(`${locale}/${moduleId}: bản dịch chưa có review đạt.`);
        continue;
      }
      for (const id of lessonIds.filter((id) => byId.get(id)?.module_id === moduleId)) {
        const localizedAt = fs.statSync(path.join(localeDir, "lessons", `${id}.json`), { throwIfNoEntry: false })?.mtimeMs;
        const canonicalAt = fs.statSync(path.join(courseDir, "lessons", `${id}.json`), { throwIfNoEntry: false })?.mtimeMs;
        if (localizedAt !== undefined && (reviewedAt < localizedAt ||
          (canonicalAt !== undefined && reviewedAt < canonicalAt))) {
          problems.push(`${locale}/${id}: review bản dịch sau khi nội dung thay đổi.`);
        }
      }
    }
  }
  return { state: problems.length ? "quality_blocked" : "quality_checked", problems, unverified };
}
