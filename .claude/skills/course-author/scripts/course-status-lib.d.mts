export const DEFAULT_MAX_CYCLES: number;

export function normalizeMaxCycles(value: unknown): number;

export function shouldRunLintScript(courseDir: string, scriptName: string): boolean;

export function countReviewRounds(courseDir: string, id: string): number;

export function reviewFingerprint(raw: string): string;

export function isReviewRoundRecorded(courseDir: string, id: string, raw: string): boolean;

export function reviewHistoryWarning(courseDir: string, id: string): string | null;

export interface CoursePhaseInput {
  mode: "legacy" | "phased";
  phases?: Array<{ id: string; title?: string }>;
  produced_phases?: string[];
  current_phase?: { id: string; title?: string } | null;
  all_done?: boolean;
  proposal_error?: string | null;
}

export interface CourseStatusOptions {
  scriptsDir?: string;
  runLint?: boolean;
  maxCycles?: number;
  repoRoot?: string;
  cwd?: string;
  phase?: CoursePhaseInput;
}

export interface CourseStatusLessonEntry {
  lesson_id: string;
  module_id: string;
  title: string;
  type: string;
  lesson_type: string;
  status: string;
  cycles: number;
  capped: boolean;
  blocking_issues: number;
  minor_issues: number;
  next_step: string;
  lesson_problems: string[];
  lint_problems: string[];
  review_problems: string[];
  /** Cảnh báo review ghi ngoài cm / thiếu bản vòng; không ảnh hưởng `status`. */
  review_history_warning: string | null;
}

export interface CourseStatusSummary {
  total: number;
  chưa_viết: number;
  chờ_kiểm_chứng: number;
  chờ_review: number;
  cần_sửa: number;
  đạt: number;
  quá_trần: number;
  course_review: string;
}

export interface CourseStatusPhaseSummary {
  current_phase: { id: string; title: string } | null;
  phases_done: number;
  phases_total: number;
  all_done: boolean;
  proposal_error: string | null;
}

export interface CourseStatusResult {
  course_dir: string;
  status: string;
  next_step: string;
  max_cycles: number;
  curriculum_review: string;
  course_review: string;
  summary: CourseStatusSummary;
  lessons: CourseStatusLessonEntry[];
  phase?: CourseStatusPhaseSummary;
}

export function getCourseStatus(
  courseDir: string,
  options?: CourseStatusOptions,
): CourseStatusResult;

export function getStuckLessons(
  courseDir: string,
  options?: CourseStatusOptions,
): string[];
