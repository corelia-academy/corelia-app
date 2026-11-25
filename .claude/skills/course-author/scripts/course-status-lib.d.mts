export function shouldRunLintScript(courseDir: string, scriptName: string): boolean;

export function countReviewRounds(courseDir: string, id: string): number;

export function getCourseStatus(
  courseDir: string,
  options?: { scriptsDir?: string },
): {
  course_dir: string;
  status: string;
  next_step: string;
  summary: Record<string, unknown>;
  lessons: Array<Record<string, unknown>>;
};

export function getStuckLessons(
  courseDir: string,
  options?: { scriptsDir?: string },
): string[];
