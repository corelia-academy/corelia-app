export const VERIFICATION_SCHEMA_VERSION: 1;

export interface ExpectedTier2Step {
  id: string;
  not_run_reason: string | null;
}

export interface LessonVerificationEval {
  ok: boolean;
  status: "not_required" | "missing" | "pass" | "fail" | "stale" | "incomplete";
  problems: string[];
  unverified: Array<{ lesson_id: string; evidence: string }>;
  has_substantive_not_run: boolean;
}

export function sha256Text(text: string): string;
export function sha256File(absPath: string): string | null;
export function getExpectedTier2Steps(lesson: unknown): ExpectedTier2Step[];
export function parseVerificationMarkdown(content: string): {
  passed_flag: boolean | null;
  has_fail: boolean;
  fail_lines: string[];
  step_results: Map<string, { status: string; reason: string | null; line: string }>;
  substantive_not_run: string[];
  has_invalid_not_run: boolean;
};
export function verificationJsonPath(courseDir: string, lessonId: string): string;
export function verificationMdPath(courseDir: string, lessonId: string): string;
export function readVerificationJson(courseDir: string, lessonId: string): Record<string, unknown> | null;
export function writeVerificationJson(
  courseDir: string,
  lessonId: string,
  record: Record<string, unknown>,
): string;
export function evaluateLessonVerification(
  courseDir: string,
  lessonId: string,
  lessonObj?: unknown,
  options?: { checkLegacyMtime?: boolean },
): LessonVerificationEval;
export function recordReviewStamp(
  courseDir: string,
  reviewKey: string,
  inputRelPaths: readonly string[],
): void;
export function checkReviewFreshness(
  courseDir: string,
  reviewKey: string,
  reviewAbsPath: string,
  inputRelPaths: readonly string[],
): string[];
