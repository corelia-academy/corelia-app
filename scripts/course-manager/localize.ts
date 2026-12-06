import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  computeLabels,
  normalizeContentLocale,
} from "../../.claude/skills/course-author/scripts/labels-lib.mjs";
import {
  lintLocalizedCourseMeta,
  lintLocalizedLesson,
} from "../../.claude/skills/course-author/scripts/localize-lint.mjs";
import { recordReviewStamp } from "../../.claude/skills/course-author/scripts/verification-lib.mjs";
import {
  appendRunLog,
  executeWithProfile,
  formatTargetModel,
  type ExecuteProfileHooks,
  type ExecutionResult,
} from "./adapter.ts";
import { readLocaleStyleGuide } from "./context.ts";
import { loadProfile, resolveStepTarget } from "./profile.ts";
import { validateStepSchema } from "./schema-validator.ts";
import type { AgentProfile, AgentTarget } from "./types.ts";

interface CurriculumLessonRef {
  lesson_id?: string;
  title?: string;
  type?: string;
}

interface CurriculumModuleRef {
  module_id?: string;
  phase_id?: string;
  title?: string;
  description?: string;
  lessons?: CurriculumLessonRef[];
}

interface CurriculumData {
  outcomes?: unknown[];
  modules?: CurriculumModuleRef[];
}

interface GlossaryOutput {
  locale?: string;
  terms?: unknown[];
}

interface CourseMetaPayload {
  locale?: string;
  glossary?: GlossaryOutput;
  course?: unknown;
  sections?: unknown;
}

interface ReviewIssue extends Record<string, unknown> {
  lesson_id?: string;
}

interface ReviewOutput {
  locale?: string;
  module_id?: string;
  verdict?: string;
  issues?: ReviewIssue[];
}

export const SUPPORTED_CONTENT_LOCALES = [
  "en",
  "zh-CN",
  "ko",
  "es",
  "zh-TW",
  "vi",
  "ja",
] as const;

export type ContentLocale = (typeof SUPPORTED_CONTENT_LOCALES)[number];

const REVIEW_CRITERIA = [
  "native_phrasing",
  "register_and_glossary",
  "technical_accuracy",
  "pedagogical_clarity",
] as const;

export interface LocalizeBundle {
  bundle_path: string;
  chars: number;
  prompt: string;
}

export interface LocalizeRunOptions {
  locales?: readonly string[];
  moduleId?: string;
  phaseId?: string;
  maxReviewRounds?: number;
  skipReview?: boolean;
  dryRun?: boolean;
  force?: boolean;
  timeoutSecs?: number;
  executor?: (
    profile: AgentProfile,
    stepKey: string,
    cwd: string,
    prompt: string,
    timeoutMs: number,
    hooks?: ExecuteProfileHooks,
  ) => Promise<ExecutionResult>;
}

export interface LocalizeLocaleOutcome {
  locale: string;
  glossary_status: "generated" | "reused" | "dry_run";
  lessons_localized: string[];
  lessons_reused: string[];
  modules_reviewed: Array<{
    module_id: string;
    verdict: string;
    rounds: number;
    fixed_lessons: string[];
  }>;
  lint_problems: string[];
}

export interface LocalizeCourseOutcome {
  slug: string;
  primary_locale: string;
  target_locales: string[];
  dry_run: boolean;
  results: LocalizeLocaleOutcome[];
}

function sha256Text(text: string): string {
  return crypto.createHash("sha256").update(text, "utf8").digest("hex");
}

function readOptional(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function readJsonRequired<T = Record<string, unknown>>(filePath: string): T {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Không tìm thấy file bắt buộc: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
}

function writeCacheBundle(courseDir: string, fileName: string, prompt: string): LocalizeBundle {
  const cacheDir = path.join(courseDir, ".cm-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const bundlePath = path.join(cacheDir, fileName);
  fs.writeFileSync(bundlePath, prompt, "utf8");
  return {
    bundle_path: bundlePath,
    chars: prompt.length,
    prompt,
  };
}

interface LocaleHashCache {
  course_meta_sha256?: string;
  lessons?: Record<string, string>;
}

function loadLocaleHashes(courseDir: string, locale: string): LocaleHashCache {
  const p = path.join(courseDir, ".cm-cache", `localize.${locale}.hashes.json`);
  try {
    if (fs.existsSync(p)) {
      const parsed = JSON.parse(fs.readFileSync(p, "utf8")) as LocaleHashCache;
      if (parsed && typeof parsed === "object") return parsed;
    }
  } catch {
    // treat corrupt cache as empty so stale artifacts regenerate
  }
  return { lessons: {} };
}

function saveLocaleHashes(courseDir: string, locale: string, cache: LocaleHashCache): void {
  const cacheDir = path.join(courseDir, ".cm-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const p = path.join(cacheDir, `localize.${locale}.hashes.json`);
  fs.writeFileSync(p, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
}

export interface CourseLanguagesState {
  slug: string;
  primary_locale: string;
  configured_target_locales: string[] | null;
  effective_target_locales: string[];
}

export interface UpdateCourseLanguagesOptions {
  primary?: string;
  targets?: "all" | "none" | readonly string[];
  reviewVi?: boolean;
}

function normalizeValidatedLocaleList(
  primaryLocale: string,
  entries: readonly unknown[],
  fieldLabel: string,
): string[] {
  const normPrimary = normalizeContentLocale(primaryLocale, "en");
  const out: string[] = [];
  for (const raw of entries) {
    if (typeof raw !== "string" || !raw.trim()) {
      throw new Error(`Locale không hợp lệ trong ${fieldLabel}: '${String(raw)}'`);
    }
    const trimmed = raw.trim();
    const norm = normalizeContentLocale(trimmed, "");
    if (!norm || !(SUPPORTED_CONTENT_LOCALES as readonly string[]).includes(norm)) {
      throw new Error(
        `Locale không hợp lệ trong ${fieldLabel}: '${trimmed}'. Hỗ trợ: ${SUPPORTED_CONTENT_LOCALES.join(", ")}`,
      );
    }
    if (norm !== normPrimary && !out.includes(norm)) {
      out.push(norm);
    }
  }
  return out;
}

export function resolveTargetLocales(
  primaryLocale: string,
  requested?: readonly string[],
): string[] {
  const normPrimary = normalizeContentLocale(primaryLocale, "en");
  if (requested === undefined) {
    return SUPPORTED_CONTENT_LOCALES.filter((l) => l !== normPrimary);
  }
  const out: string[] = [];
  for (const raw of requested) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const norm = normalizeContentLocale(trimmed, "");
    if (!norm || !(SUPPORTED_CONTENT_LOCALES as readonly string[]).includes(norm)) {
      throw new Error(
        `Locale không hợp lệ: '${trimmed}'. Hỗ trợ: ${SUPPORTED_CONTENT_LOCALES.join(", ")}`,
      );
    }
    if (norm !== normPrimary && !out.includes(norm)) {
      out.push(norm);
    }
  }
  if (out.length === 0) {
    throw new Error(
      `Danh sách --locales không chứa locale đích hợp lệ nào (primary="${normPrimary}").`,
    );
  }
  return out;
}

export function resolveCourseTargetLocales(
  primaryLocale: string,
  briefRecord: Record<string, unknown>,
  cliLocales?: readonly string[],
): string[] {
  if (cliLocales !== undefined) {
    return resolveTargetLocales(primaryLocale, cliLocales);
  }
  const configured = briefRecord.target_locales;
  if (configured === undefined || configured === null) {
    return resolveTargetLocales(primaryLocale);
  }
  if (!Array.isArray(configured)) {
    throw new Error("brief.target_locales phải là mảng mã ngôn ngữ hoặc null.");
  }
  return normalizeValidatedLocaleList(primaryLocale, configured, "brief.target_locales");
}

function readValidatedBriefObject(briefPath: string): {
  briefRaw: string;
  briefRecord: Record<string, unknown>;
  primaryLocale: string;
} {
  if (!fs.existsSync(briefPath)) {
    throw new Error(`Không tìm thấy file bắt buộc: ${briefPath}`);
  }
  const briefRaw = fs.readFileSync(briefPath, "utf8");
  let briefParsed: unknown;
  try {
    briefParsed = JSON.parse(briefRaw);
  } catch (err) {
    throw new Error(
      `brief.json không hợp lệ: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!briefParsed || typeof briefParsed !== "object" || Array.isArray(briefParsed)) {
    throw new Error("brief.json phải là JSON object");
  }
  const briefRecord = briefParsed as Record<string, unknown>;
  const primaryLocale = normalizeContentLocale(
    typeof briefRecord.language === "string" ? briefRecord.language : undefined,
    "vi",
  );
  return { briefRaw, briefRecord, primaryLocale };
}

function hasAuthoredCourseContent(courseDir: string): boolean {
  if (
    fs.existsSync(path.join(courseDir, "curriculum.json")) ||
    fs.existsSync(path.join(courseDir, "final_assignment.json"))
  ) {
    return true;
  }
  const lessonsDir = path.join(courseDir, "lessons");
  if (fs.existsSync(lessonsDir)) {
    return fs.readdirSync(lessonsDir).some((name) => name.endsWith(".json"));
  }
  return false;
}

export function updateCourseLanguages(
  repoRoot: string,
  slug: string,
  options: UpdateCourseLanguagesOptions = {},
): CourseLanguagesState {
  if (options.reviewVi && (options.primary !== undefined || options.targets !== undefined)) {
    throw new Error("Không dùng đồng thời --review-vi với --primary hoặc --targets.");
  }
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const briefPath = path.join(courseDir, "brief.json");
  const { briefRecord, primaryLocale } = readValidatedBriefObject(briefPath);
  const hasMutation =
    Boolean(options.reviewVi) || options.primary !== undefined || options.targets !== undefined;

  let nextPrimary = primaryLocale;
  if (options.reviewVi) {
    nextPrimary = "vi";
  } else if (options.primary !== undefined) {
    const trimmed = options.primary.trim();
    const norm = normalizeContentLocale(trimmed, "");
    if (!trimmed || !norm || !(SUPPORTED_CONTENT_LOCALES as readonly string[]).includes(norm)) {
      throw new Error(
        `Locale chính không hợp lệ: '${options.primary}'. Hỗ trợ: ${SUPPORTED_CONTENT_LOCALES.join(", ")}`,
      );
    }
    nextPrimary = norm;
  }

  if (nextPrimary !== primaryLocale && hasAuthoredCourseContent(courseDir)) {
    throw new Error(
      `Không thể đổi ngôn ngữ gốc từ '${primaryLocale}' sang '${nextPrimary}' vì khóa đã có nội dung soạn sẵn (curriculum.json / final_assignment.json / lessons/*.json). Chỉ đổi --primary / --review-vi ở Bước 1 trước khi soạn nội dung; hãy dùng --targets để bật/tắt ngôn ngữ dịch.`,
    );
  }

  if (options.reviewVi) {
    briefRecord.language = "vi";
    briefRecord.target_locales = [];
  } else {
    if (options.primary !== undefined) {
      briefRecord.language = nextPrimary;
    }
    if (options.targets === "all") {
      delete briefRecord.target_locales;
    } else if (options.targets === "none") {
      briefRecord.target_locales = [];
    } else if (Array.isArray(options.targets)) {
      const resolvedTargets = normalizeValidatedLocaleList(
        nextPrimary,
        options.targets,
        "--targets",
      );
      if (resolvedTargets.length === 0) {
        throw new Error(
          `Danh sách --targets không chứa locale đích nào khác primary='${nextPrimary}' (dùng --targets none để tắt dịch).`,
        );
      }
      briefRecord.target_locales = resolvedTargets;
    } else if (options.primary !== undefined && Array.isArray(briefRecord.target_locales)) {
      const prevTargets = normalizeValidatedLocaleList(
        primaryLocale,
        briefRecord.target_locales,
        "brief.target_locales",
      );
      const nextTargets = normalizeValidatedLocaleList(
        nextPrimary,
        briefRecord.target_locales,
        "brief.target_locales",
      );
      if (prevTargets.length > 0 && nextTargets.length === 0) {
        throw new Error(
          `Đổi --primary sang '${nextPrimary}' sẽ làm rỗng brief.target_locales hiện tại ([${prevTargets.join(", ")}]). Hãy truyền kèm --targets <locales|all|none> để xác nhận rõ.`,
        );
      }
      briefRecord.target_locales = nextTargets;
    }
  }

  const configured = Array.isArray(briefRecord.target_locales)
    ? resolveCourseTargetLocales(nextPrimary, briefRecord)
    : null;
  const effective = resolveCourseTargetLocales(nextPrimary, briefRecord);

  if (hasMutation) {
    fs.writeFileSync(briefPath, `${JSON.stringify(briefRecord, null, 2)}\n`, "utf8");
  }

  return {
    slug,
    primary_locale: nextPrimary,
    configured_target_locales: configured,
    effective_target_locales: effective,
  };
}

export function validateLocalizeReviewOutput(
  revJson: unknown,
  expectedLocale: string,
  expectedModuleId: string,
  allowedLessonIds: ReadonlySet<string>,
): string[] {
  const schemaRes = validateStepSchema("localize-review", revJson);
  if (!schemaRes.ok) {
    return schemaRes.errors;
  }
  const rec = revJson as {
    locale: string;
    module_id: string;
    verdict: "pass" | "needs_fix";
    checks: Array<{ criterion: string; result: "ok" | "issue"; basis: string }>;
    issues: Array<{ lesson_id: string; severity: "blocking" | "minor" }>;
  };
  const errors: string[] = [];

  if (normalizeContentLocale(rec.locale, "") !== expectedLocale) {
    errors.push(`review.locale "${rec.locale}" khác locale đang review "${expectedLocale}"`);
  }
  if (rec.module_id !== expectedModuleId) {
    errors.push(`review.module_id "${rec.module_id}" khác module đang review "${expectedModuleId}"`);
  }

  const seenCriteria = new Set<string>();
  for (const c of rec.checks) {
    if (seenCriteria.has(c.criterion)) {
      errors.push(`review.checks: trùng criterion "${c.criterion}"`);
    }
    seenCriteria.add(c.criterion);
  }
  if (seenCriteria.size !== REVIEW_CRITERIA.length || rec.checks.length !== REVIEW_CRITERIA.length) {
    const missing = REVIEW_CRITERIA.filter((cr) => !seenCriteria.has(cr));
    errors.push(`review.checks: phải có đủ đúng 4 tiêu chí duy nhất (thiếu: ${missing.join(", ") || "khác số lượng"})`);
  }

  for (const issue of rec.issues) {
    if (!allowedLessonIds.has(issue.lesson_id)) {
      errors.push(
        `review.issues: lesson_id "${issue.lesson_id}" không thuộc module "${expectedModuleId}"`,
      );
    }
  }

  const hasIssueCheck = rec.checks.some((c) => c.result === "issue");
  const hasBlockingIssue = rec.issues.some((i) => i.severity === "blocking");
  if (rec.verdict === "pass" && (hasIssueCheck || hasBlockingIssue)) {
    errors.push(
      `review.verdict là "pass" nhưng còn tiêu chí "issue" hoặc lỗi "blocking"`,
    );
  }
  if (rec.verdict === "needs_fix" && !hasBlockingIssue) {
    errors.push(
      `review.verdict là "needs_fix" nhưng không có lỗi "blocking" nào trong issues`,
    );
  }
  if (rec.verdict === "needs_fix" && rec.issues.length === 0) {
    errors.push(
      `review.verdict là "needs_fix" nhưng issues rỗng — phải chỉ rõ ít nhất một lesson_id cần sửa`,
    );
  }

  return errors;
}

interface LoggedLocalizeAttemptParams {
  courseDir: string;
  repoRoot: string;
  profile: AgentProfile;
  executor: NonNullable<LocalizeRunOptions["executor"]>;
  stepNum: number;
  stepKey: string;
  lessonId: string | null;
  role: string;
  schemaKey: string;
  prompt: string;
  timeoutMs: number;
}

async function executeLoggedLocalizeAttempt(
  params: LoggedLocalizeAttemptParams,
): Promise<ExecutionResult> {
  const {
    courseDir,
    repoRoot,
    profile,
    executor,
    stepNum,
    stepKey,
    lessonId,
    role,
    schemaKey,
    prompt,
    timeoutMs,
  } = params;
  let loggedStart = false;
  let erroredByHook = false;
  const fallbackTarget = resolveStepTarget(profile, stepKey);

  try {
    const res = await executor(profile, stepKey, repoRoot, prompt, timeoutMs, {
      schemaKey,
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
        );
      },
    });
    if (!loggedStart) {
      loggedStart = true;
      appendRunLog(courseDir, stepNum, lessonId, role, `${res.provider}:${res.model}`, "start");
    }
    return res;
  } catch (err) {
    if (!erroredByHook) {
      const errRec = typeof err === "object" && err !== null ? (err as Record<string, unknown>) : {};
      const modelStr =
        typeof errRec.provider === "string" && typeof errRec.model === "string"
          ? `${errRec.provider}:${errRec.model}`
          : `${fallbackTarget.provider}:${formatTargetModel(fallbackTarget)}`;
      if (!loggedStart) {
        appendRunLog(courseDir, stepNum, lessonId, role, modelStr, "start");
      }
      const tokens = typeof errRec.tokens === "number" ? errRec.tokens : null;
      const durationMs = typeof errRec.duration_ms === "number" ? errRec.duration_ms : null;
      const denials = Array.isArray(errRec.permission_denials)
        ? errRec.permission_denials.filter((x): x is string => typeof x === "string")
        : undefined;
      appendRunLog(
        courseDir,
        stepNum,
        lessonId,
        role,
        modelStr,
        "end",
        "error",
        tokens,
        durationMs,
        denials,
      );
    }
    throw err;
  }
}

function compactJsonText(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return trimmed;
  }
}

function projectBriefForGlossary(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "{}";
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    const projected: Record<string, unknown> = {};
    for (const k of [
      "slug",
      "title",
      "topic",
      "audience",
      "level",
      "language",
      "mental_models",
      "promise",
      "final_product",
      "goals",
      "prerequisites",
    ]) {
      if (obj[k] !== undefined) projected[k] = obj[k];
    }
    return JSON.stringify(projected);
  } catch {
    return trimmed;
  }
}

function projectCurriculumForGlossary(curriculum: CurriculumData): string {
  const outcomes = (Array.isArray(curriculum.outcomes) ? curriculum.outcomes : []).map((o) => {
    if (typeof o === "string") return o;
    if (o && typeof o === "object") {
      const rec = o as Record<string, unknown>;
      return typeof rec.text === "string" ? rec.text : rec;
    }
    return o;
  });
  const modules = (Array.isArray(curriculum.modules) ? curriculum.modules : []).map((m) => ({
    module_id: m.module_id,
    title: m.title,
    description: m.description,
    lessons: (m.lessons ?? []).map((l) => ({
      lesson_id: l.lesson_id,
      title: l.title,
      type: l.type,
    })),
  }));
  return JSON.stringify({ outcomes, modules });
}

function projectFinalAssignmentForGlossary(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const obj = JSON.parse(trimmed) as Record<string, unknown>;
    return JSON.stringify({
      title: obj.title ?? "",
      description: obj.description ?? "",
      instructions: obj.instructions ?? "",
    });
  } catch {
    return trimmed;
  }
}

function compactCanonicalLessonText(raw: string, mode: "translate" | "review"): string {
  const trimmed = raw.trim();
  if (!trimmed) return "{}";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    return JSON.stringify(projectCanonicalLessonForLocalize(parsed, mode));
  } catch {
    return trimmed;
  }
}

export function projectCanonicalLessonForLocalize(
  lesson: Record<string, unknown>,
  mode: "translate" | "review",
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(lesson)) {
    if (k === "verification_plan" || k === "suggested_videos" || k === "duration_seconds") {
      continue;
    }
    if (k === "article" && v && typeof v === "object" && !Array.isArray(v)) {
      const art = v as Record<string, unknown>;
      const diagrams = Array.isArray(art.diagrams)
        ? art.diagrams.map((d) => {
            if (!d || typeof d !== "object") return d;
            const diag = d as Record<string, unknown>;
            return {
              id: diag.id,
              alt: diag.alt,
              nodes: Array.isArray(diag.nodes)
                ? diag.nodes.map((n) => {
                    if (!n || typeof n !== "object") return n;
                    const node = n as Record<string, unknown>;
                    return { id: node.id, label: node.label };
                  })
                : diag.nodes,
              edges: Array.isArray(diag.edges)
                ? diag.edges.map((e) => {
                    if (!e || typeof e !== "object") return e;
                    const edge = e as Record<string, unknown>;
                    return { from: edge.from, to: edge.to, label: edge.label };
                  })
                : diag.edges,
            };
          })
        : art.diagrams;
      out[k] = { ...art, diagrams };
      continue;
    }
    if (k === "video" && v && typeof v === "object" && !Array.isArray(v)) {
      const vid = { ...(v as Record<string, unknown>) };
      delete vid.caption_evidence;
      delete vid.visual_evidence;
      out[k] = vid;
      continue;
    }
    if (k === "code" && v && typeof v === "object" && !Array.isArray(v) && mode === "review") {
      const codeObj = { ...(v as Record<string, unknown>) };
      delete codeObj.reference_solution;
      out[k] = codeObj;
      continue;
    }
    out[k] = v;
  }
  return out;
}

export function buildLocalizeGlossaryBundle(
  repoRoot: string,
  slug: string,
  targetLocale: string,
  extraErrors: readonly string[] = [],
): LocalizeBundle {
  const normLoc = normalizeContentLocale(targetLocale, "");
  if (!normLoc) throw new Error(`Locale không hợp lệ: ${targetLocale}`);
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const skillDir = path.join(repoRoot, ".claude", "skills", "course-author");

  const role = readOptional(path.join(skillDir, "roles", "08-localize-glossary.md"));
  const styleGuide = readLocaleStyleGuide(skillDir, normLoc);
  const briefRaw = readOptional(path.join(courseDir, "brief.json"));
  const currRaw = readOptional(path.join(courseDir, "curriculum.json"));
  const finalRaw = readOptional(path.join(courseDir, "final_assignment.json"));
  const curriculum = (currRaw ? JSON.parse(currRaw) : {}) as CurriculumData;
  const targetLabels = computeLabels(curriculum, { locale: normLoc });

  const parts: string[] = [
    `Target locale: \`${normLoc}\`. Produce \`glossary\` + \`course\` + \`sections\` directly from the canonical source below.\n\n`,
    role,
    "\n\n# Target Locale Style Guide\n",
    styleGuide,
    `\n\n# Target Locale Part/Lesson Labels (${normLoc})\n\`\`\`json\n`,
    JSON.stringify(targetLabels),
    "\n```\n\n# Canonical brief.json\n```json\n",
    projectBriefForGlossary(briefRaw),
    "\n```\n\n# Canonical curriculum.json\n```json\n",
    projectCurriculumForGlossary(curriculum),
    "\n```\n",
  ];
  const finalCompact = projectFinalAssignmentForGlossary(finalRaw);
  if (finalCompact) {
    parts.push("\n# Canonical final_assignment.json\n```json\n", finalCompact, "\n```\n");
  }
  if (extraErrors.length > 0) {
    parts.push("\n# Previous Validation Errors (FIX ALL)\n");
    for (const e of extraErrors) parts.push(`- ${e}\n`);
  }
  return writeCacheBundle(courseDir, `localize.${normLoc}.glossary.md`, parts.join(""));
}

export function buildLocalizeLessonBundle(
  repoRoot: string,
  slug: string,
  lessonId: string,
  targetLocale: string,
  extraErrors: readonly string[] = [],
): LocalizeBundle {
  const normLoc = normalizeContentLocale(targetLocale, "");
  if (!normLoc) throw new Error(`Locale không hợp lệ: ${targetLocale}`);
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const skillDir = path.join(repoRoot, ".claude", "skills", "course-author");

  const role = readOptional(path.join(skillDir, "roles", "09-localize-lesson.md"));
  const styleGuide = readLocaleStyleGuide(skillDir, normLoc);
  const glossaryRaw = readOptional(path.join(courseDir, "locales", normLoc, "glossary.json"));
  const curriculum = readJsonRequired<Record<string, unknown>>(path.join(courseDir, "curriculum.json"));
  const targetLabels = computeLabels(curriculum, { locale: normLoc });
  const canonLessonRaw = readOptional(path.join(courseDir, "lessons", `${lessonId}.json`));
  if (!canonLessonRaw.trim()) {
    throw new Error(`Không tìm thấy lesson gốc lessons/${lessonId}.json`);
  }

  const parts: string[] = [
    `Target locale: \`${normLoc}\`. Transcreate lesson \`${lessonId}\` directly from canonical source.\n\n`,
    role,
    "\n\n# Target Locale Style Guide\n",
    styleGuide,
    `\n\n# Course Glossary (${normLoc})\n\`\`\`json\n`,
    compactJsonText(glossaryRaw) || "{}",
    `\n\`\`\`\n\n# Target Locale Labels (${normLoc})\n\`\`\`json\n`,
    JSON.stringify(targetLabels),
    `\n\`\`\`\n\n# Canonical Lesson (${lessonId})\n\`\`\`json\n`,
    compactCanonicalLessonText(canonLessonRaw, "translate"),
    "\n```\n",
  ];
  if (extraErrors.length > 0) {
    parts.push("\n# Deterministic Validation Errors (FIX ALL)\n");
    for (const e of extraErrors) parts.push(`- ${e}\n`);
  }
  return writeCacheBundle(courseDir, `localize.${normLoc}.${lessonId}.md`, parts.join(""));
}

export function buildLocalizeModuleReviewBundle(
  repoRoot: string,
  slug: string,
  moduleId: string,
  targetLocale: string,
  previousReviewRaw = "",
  focusLessonIds?: ReadonlySet<string>,
): LocalizeBundle {
  const normLoc = normalizeContentLocale(targetLocale, "");
  if (!normLoc) throw new Error(`Locale không hợp lệ: ${targetLocale}`);
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const skillDir = path.join(repoRoot, ".claude", "skills", "course-author");

  const role = readOptional(path.join(skillDir, "roles", "10-localize-review.md"));
  const styleGuide = readLocaleStyleGuide(skillDir, normLoc);
  const glossaryRaw = readOptional(path.join(courseDir, "locales", normLoc, "glossary.json"));
  const curriculum = readJsonRequired<{
    modules?: Array<{ module_id: string; title: string; lessons?: Array<{ lesson_id: string; title?: string }> }>;
  }>(path.join(courseDir, "curriculum.json"));
  const mod = (curriculum.modules ?? []).find((m) => m.module_id === moduleId);
  if (!mod) throw new Error(`Không tìm thấy module '${moduleId}' trong curriculum.json`);

  const focusActive = Boolean(focusLessonIds && focusLessonIds.size > 0);
  const pairs = (mod.lessons ?? [])
    .filter((l): l is { lesson_id: string; title?: string } => Boolean(l.lesson_id))
    .map((l) => {
      const locParsed = JSON.parse(
        readOptional(path.join(courseDir, "locales", normLoc, "lessons", `${l.lesson_id}.json`)) || "{}",
      ) as Record<string, unknown>;
      if (focusActive && !focusLessonIds!.has(l.lesson_id)) {
        return {
          lesson_id: l.lesson_id,
          unchanged: true,
          localized: locParsed,
        };
      }
      const canonParsed = JSON.parse(
        readOptional(path.join(courseDir, "lessons", `${l.lesson_id}.json`)) || "{}",
      ) as Record<string, unknown>;
      return {
        lesson_id: l.lesson_id,
        canonical: projectCanonicalLessonForLocalize(canonParsed, "review"),
        localized: locParsed,
      };
    });

  const introLine = focusActive
    ? `Delta re-review module \`${moduleId}\` (${mod.title}) in locale \`${normLoc}\` focusing on updated lessons [${Array.from(focusLessonIds!).join(", ")}]; treat \`unchanged: true\` entries as consistency context only.\n\n`
    : `Review all localized lessons of module \`${moduleId}\` (${mod.title}) in locale \`${normLoc}\`.\n\n`;

  const parts: string[] = [
    introLine,
    role,
    "\n\n# Target Locale Style Guide\n",
    styleGuide,
    `\n\n# Course Glossary (${normLoc})\n\`\`\`json\n`,
    compactJsonText(glossaryRaw) || "{}",
    `\n\`\`\`\n\n# Module ${moduleId} Canonical vs Localized Lessons (${normLoc})\n\`\`\`json\n`,
    JSON.stringify(pairs),
    "\n```\n",
  ];
  const prevCompact = compactJsonText(previousReviewRaw);
  if (prevCompact) {
    parts.push("\n# Previous Module Review\n```json\n", prevCompact, "\n```\n");
  }
  return writeCacheBundle(courseDir, `localize.${normLoc}.review.${moduleId}.md`, parts.join(""));
}

export function buildLocalizeLessonFixBundle(
  repoRoot: string,
  slug: string,
  lessonId: string,
  targetLocale: string,
  reviewIssues: readonly Record<string, unknown>[],
  lintErrors: readonly string[] = [],
): LocalizeBundle {
  const normLoc = normalizeContentLocale(targetLocale, "");
  if (!normLoc) throw new Error(`Locale không hợp lệ: ${targetLocale}`);
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const skillDir = path.join(repoRoot, ".claude", "skills", "course-author");

  const role = readOptional(path.join(skillDir, "roles", "09-localize-lesson.md"));
  const styleGuide = readLocaleStyleGuide(skillDir, normLoc);
  const glossaryRaw = readOptional(path.join(courseDir, "locales", normLoc, "glossary.json"));
  const canonRaw = readOptional(path.join(courseDir, "lessons", `${lessonId}.json`));
  const currentLocRaw = readOptional(path.join(courseDir, "locales", normLoc, "lessons", `${lessonId}.json`));

  const parts: string[] = [
    `Rewrite flagged segments in localized lesson \`${lessonId}\` (${normLoc}) to resolve all style review issues below while preserving 100% of locked code/IDs.\n\n`,
    role,
    "\n\n# Target Locale Style Guide\n",
    styleGuide,
    `\n\n# Course Glossary (${normLoc})\n\`\`\`json\n`,
    compactJsonText(glossaryRaw) || "{}",
    "\n```\n\n# Style Review Issues to Resolve\n```json\n",
    JSON.stringify(reviewIssues),
    "\n```\n",
  ];
  if (lintErrors.length > 0) {
    parts.push("\n# Validation Errors\n");
    for (const e of lintErrors) parts.push(`- ${e}\n`);
  }
  parts.push(
    `\n# Canonical Lesson (${lessonId})\n\`\`\`json\n`,
    compactCanonicalLessonText(canonRaw, "translate"),
    `\n\`\`\`\n\n# Current Localized Lesson (${normLoc})\n\`\`\`json\n`,
    compactJsonText(currentLocRaw) || "{}",
    "\n```\n",
  );
  return writeCacheBundle(courseDir, `localize.${normLoc}.${lessonId}.fix.md`, parts.join(""));
}

export async function runLocalizeCourse(
  repoRoot: string,
  slug: string,
  options: LocalizeRunOptions = {},
): Promise<LocalizeCourseOutcome> {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const briefPath = path.join(courseDir, "brief.json");
  const currPath = path.join(courseDir, "curriculum.json");
  const finalPath = path.join(courseDir, "final_assignment.json");

  const { briefRaw, briefRecord, primaryLocale } = readValidatedBriefObject(briefPath);
  const currRaw = readOptional(currPath);
  const curriculum = readJsonRequired<CurriculumData>(currPath);
  const finalRaw = fs.existsSync(finalPath) ? readOptional(finalPath) : "";
  const finalAssignment: unknown = finalRaw ? JSON.parse(finalRaw) : null;

  const targetLocales = resolveCourseTargetLocales(primaryLocale, briefRecord, options.locales);
  if (targetLocales.length === 0) {
    return {
      slug,
      primary_locale: primaryLocale,
      target_locales: [],
      dry_run: Boolean(options.dryRun),
      results: [],
    };
  }
  const modules = Array.isArray(curriculum.modules) ? curriculum.modules : [];
  const selectedModules = modules.filter((module) =>
    (!options.moduleId || module.module_id === options.moduleId) &&
    (!options.phaseId || module.phase_id === options.phaseId)
  );
  if ((options.moduleId || options.phaseId) && selectedModules.length === 0) {
    throw new Error("Không tìm thấy module hoặc phase đã chọn trong curriculum.json");
  }

  // Fail early when any lesson in scope lacks canonical source JSON
  const missingCanonical: string[] = [];
  const canonRawMap = new Map<string, { raw: string; hash: string; json: Record<string, unknown> }>();
  for (const mod of selectedModules) {
    for (const cl of mod.lessons ?? []) {
      const lid = cl?.lesson_id;
      if (!lid) continue;
      const canonPath = path.join(courseDir, "lessons", `${lid}.json`);
      if (!fs.existsSync(canonPath)) {
        missingCanonical.push(lid);
      } else {
        const raw = fs.readFileSync(canonPath, "utf8");
        canonRawMap.set(lid, {
          raw,
          hash: sha256Text(raw),
          json: JSON.parse(raw) as Record<string, unknown>,
        });
      }
    }
  }
  if (missingCanonical.length > 0) {
    throw new Error(
      `Thiếu file bài học gốc trong lessons/: ${missingCanonical.join(", ")}`,
    );
  }

  const courseMetaHash = sha256Text(`${briefRaw}\n---\n${currRaw}\n---\n${finalRaw}`);

  const { profile } = loadProfile(repoRoot, slug);
  const executor = options.executor ?? executeWithProfile;
  const timeoutMs = (options.timeoutSecs ?? 600) * 1000;
  const maxReviewRounds = Math.max(1, options.maxReviewRounds ?? 2);

  const results: LocalizeLocaleOutcome[] = [];

  for (const loc of targetLocales) {
    const validLabels = new Set<string>(
      Object.values(computeLabels(curriculum, { locale: loc }).lessons),
    );
    const locRoot = path.join(courseDir, "locales", loc);
    const lessonsOutDir = path.join(locRoot, "lessons");
    const reviewsOutDir = path.join(locRoot, "reviews");

    const glossaryPath = path.join(locRoot, "glossary.json");
    const courseMetaPath = path.join(locRoot, "course.json");
    const hashes = loadLocaleHashes(courseDir, loc);
    hashes.lessons = hashes.lessons ?? {};

    const outcome: LocalizeLocaleOutcome = {
      locale: loc,
      glossary_status: "reused",
      lessons_localized: [],
      lessons_reused: [],
      modules_reviewed: [],
      lint_problems: [],
    };

    if (options.dryRun) {
      buildLocalizeGlossaryBundle(repoRoot, slug, loc);
      outcome.glossary_status = "dry_run";
      for (const mod of selectedModules) {
        for (const cl of mod.lessons ?? []) {
          buildLocalizeLessonBundle(repoRoot, slug, cl.lesson_id, loc);
          outcome.lessons_localized.push(cl.lesson_id);
        }
        if (!options.skipReview && (mod.lessons ?? []).length > 0) {
          buildLocalizeModuleReviewBundle(repoRoot, slug, mod.module_id, loc);
          outcome.modules_reviewed.push({
            module_id: mod.module_id,
            verdict: "dry_run",
            rounds: 0,
            fixed_lessons: [],
          });
        }
      }
      results.push(outcome);
      continue;
    }

    fs.mkdirSync(lessonsOutDir, { recursive: true });
    fs.mkdirSync(reviewsOutDir, { recursive: true });

    // 1. Glossary + Course Meta (reuse ONLY if hash fresh + locale match + schema/lint pass)
    let canReuseMeta = false;
    if (!options.force && fs.existsSync(glossaryPath) && fs.existsSync(courseMetaPath)) {
      if (hashes.course_meta_sha256 === courseMetaHash) {
        try {
          const exGlossary = JSON.parse(fs.readFileSync(glossaryPath, "utf8")) as GlossaryOutput;
          const exCourse = JSON.parse(fs.readFileSync(courseMetaPath, "utf8")) as CourseMetaPayload;
          const combinedOk = validateStepSchema("localize-glossary", {
            glossary: exGlossary,
            course: exCourse.course,
            sections: exCourse.sections,
          }).ok;
          const lintOk =
            lintLocalizedCourseMeta(curriculum, finalAssignment, exCourse, loc, {
              validLabels,
              requireDeclaredLocale: true,
            }).length === 0;
          const glossaryLocaleOk = normalizeContentLocale(exGlossary?.locale, "") === loc;
          canReuseMeta = combinedOk && glossaryLocaleOk && lintOk;
        } catch {
          canReuseMeta = false;
        }
      }
    }

    if (!canReuseMeta) {
      let errors: string[] = [];
      let accepted: Record<string, unknown> | null = null;
      for (let attempt = 1; attempt <= 3; attempt++) {
        const bundle = buildLocalizeGlossaryBundle(repoRoot, slug, loc, errors);
        const execRes = await executeLoggedLocalizeAttempt({
          courseDir,
          repoRoot,
          profile,
          executor,
          stepNum: 8,
          stepKey: "localize-glossary",
          lessonId: `${loc}:glossary`,
          role: "localize",
          schemaKey: "localize-glossary",
          prompt: bundle.prompt,
          timeoutMs,
        });
        const parsed = execRes.parsed_json as CourseMetaPayload;
        const schemaCheck = validateStepSchema("localize-glossary", parsed);
        let lintErrors: string[] = [];
        if (!schemaCheck.ok) {
          lintErrors = schemaCheck.errors;
        } else {
          if (normalizeContentLocale(parsed?.glossary?.locale, "") !== loc) {
            lintErrors.push(`glossary.locale "${parsed?.glossary?.locale}" khác "${loc}"`);
          }
          lintErrors.push(
            ...lintLocalizedCourseMeta(
              curriculum,
              finalAssignment,
              {
                locale: parsed?.glossary?.locale,
                course: parsed.course,
                sections: parsed.sections,
              },
              loc,
              { validLabels },
            ),
          );
        }
        appendRunLog(
          courseDir,
          8,
          `${loc}:glossary`,
          "localize",
          `${execRes.provider}:${execRes.model}`,
          "end",
          lintErrors.length === 0 ? "ok" : "needs_fix",
          execRes.tokens,
          execRes.duration_ms,
        );
        if (lintErrors.length === 0) {
          accepted = parsed;
          break;
        }
        errors = lintErrors;
      }
      if (!accepted) {
        throw new Error(`[${loc}] glossary/course localize thất bại sau 3 lượt: ${errors.join("; ")}`);
      }
      fs.writeFileSync(glossaryPath, `${JSON.stringify(accepted.glossary, null, 2)}\n`, "utf8");
      fs.writeFileSync(
        courseMetaPath,
        `${JSON.stringify({ locale: loc, course: accepted.course, sections: accepted.sections }, null, 2)}\n`,
        "utf8",
      );
      hashes.course_meta_sha256 = courseMetaHash;
      saveLocaleHashes(courseDir, loc, hashes);
      outcome.glossary_status = "generated";
    }

    // Lesson prompt depends on canonical lesson, glossary, and rendered target labels
    const glossaryHashInput = readOptional(glossaryPath);
    const targetLabelsHashInput = JSON.stringify(computeLabels(curriculum, { locale: loc }));
    const computeLessonCacheKey = (canonRaw: string) =>
      sha256Text(`${canonRaw}\n---\n${glossaryHashInput}\n---\n${targetLabelsHashInput}`);

    // 2. Lessons transcreation + deterministic lint retry (reuse ONLY if composite hash matches + valid)
    for (const mod of selectedModules) {
      const moduleId = mod.module_id;
      if (!moduleId) continue;
      const modLessonIds = new Set<string>(
        (mod.lessons ?? []).map((l) => String(l.lesson_id ?? "")).filter(Boolean),
      );

      for (const cl of mod.lessons ?? []) {
        const lid = cl.lesson_id;
        if (!lid) continue;
        const canonEntry = canonRawMap.get(lid)!;
        const expectedLessonHash = computeLessonCacheKey(canonEntry.raw);
        const outPath = path.join(lessonsOutDir, `${lid}.json`);

        let canReuseLesson = false;
        if (!options.force && fs.existsSync(outPath) && hashes.lessons?.[lid] === expectedLessonHash) {
          try {
            const exLesson = JSON.parse(fs.readFileSync(outPath, "utf8")) as Record<string, unknown>;
            const schemaOk = validateStepSchema("localize-lesson", exLesson).ok;
            const lintOk =
              lintLocalizedLesson(canonEntry.json, exLesson, loc, { validLabels }).length === 0;
            canReuseLesson = schemaOk && lintOk;
          } catch {
            canReuseLesson = false;
          }
        }
        if (canReuseLesson) {
          outcome.lessons_reused.push(lid);
          continue;
        }

        let errors: string[] = [];
        let acceptedLesson: Record<string, unknown> | null = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          const bundle = buildLocalizeLessonBundle(repoRoot, slug, lid, loc, errors);
          const execRes = await executeLoggedLocalizeAttempt({
            courseDir,
            repoRoot,
            profile,
            executor,
            stepNum: 8,
            stepKey: "localize",
            lessonId: `${loc}:${lid}`,
            role: "localize",
            schemaKey: "localize-lesson",
            prompt: bundle.prompt,
            timeoutMs,
          });
          const parsed = execRes.parsed_json as Record<string, unknown>;
          const schemaCheck = validateStepSchema("localize-lesson", parsed);
          const lintErrors = schemaCheck.ok
            ? lintLocalizedLesson(canonEntry.json, parsed, loc, { validLabels })
            : schemaCheck.errors;
          appendRunLog(
            courseDir,
            8,
            `${loc}:${lid}`,
            "localize",
            `${execRes.provider}:${execRes.model}`,
            "end",
            lintErrors.length === 0 ? "ok" : "needs_fix",
            execRes.tokens,
            execRes.duration_ms,
          );
          if (lintErrors.length === 0) {
            acceptedLesson = parsed;
            break;
          }
          errors = lintErrors;
        }
        if (!acceptedLesson) {
          throw new Error(`[${loc}/${lid}] localize-lesson thất bại: ${errors.join("; ")}`);
        }
        fs.writeFileSync(outPath, `${JSON.stringify(acceptedLesson, null, 2)}\n`, "utf8");
        hashes.lessons[lid] = expectedLessonHash;
        saveLocaleHashes(courseDir, loc, hashes);
        outcome.lessons_localized.push(lid);
      }

      // 3. Module-level native style review & targeted fixes
      if (options.skipReview || !(mod.lessons ?? []).length) continue;
      let prevReviewRaw = "";
      let reviewFocusIds: Set<string> | undefined;
      let finalVerdict = "pass";
      let rounds = 0;
      const fixedSet = new Set<string>();
      const unresolvedFixErrors = new Map<string, string[]>();

      for (let round = 1; round <= maxReviewRounds; round++) {
        rounds = round;
        const revBundle = buildLocalizeModuleReviewBundle(
          repoRoot,
          slug,
          moduleId,
          loc,
          prevReviewRaw,
          reviewFocusIds,
        );
        const revRes = await executeLoggedLocalizeAttempt({
          courseDir,
          repoRoot,
          profile,
          executor,
          stepNum: 9,
          stepKey: "localize-review",
          lessonId: `${loc}:${moduleId}`,
          role: "localize-review",
          schemaKey: "localize-review",
          prompt: revBundle.prompt,
          timeoutMs,
        });
        const revJson = revRes.parsed_json as ReviewOutput;
        const revErrors = validateLocalizeReviewOutput(revJson, loc, moduleId, modLessonIds);
        if (revErrors.length > 0) {
          appendRunLog(
            courseDir,
            9,
            `${loc}:${moduleId}`,
            "localize-review",
            `${revRes.provider}:${revRes.model}`,
            "end",
            "error",
            revRes.tokens,
            revRes.duration_ms,
          );
          throw new Error(
            `[${loc}/${moduleId}] localize-review không hợp lệ: ${revErrors.join("; ")}`,
          );
        }
        const revStr = `${JSON.stringify(revJson, null, 2)}\n`;
        fs.writeFileSync(path.join(reviewsOutDir, `${moduleId}.json`), revStr, "utf8");
        fs.writeFileSync(path.join(reviewsOutDir, `${moduleId}.r${round}.json`), revStr, "utf8");
        const stampInputs = [
          ...Array.from(modLessonIds).flatMap((lid) => [
            `locales/${loc}/lessons/${lid}.json`,
            `lessons/${lid}.json`,
          ]),
          `locales/${loc}/glossary.json`,
          `locales/${loc}/course.json`,
          "metadata.json",
          "curriculum.json",
          "final_assignment.json",
        ];
        recordReviewStamp(courseDir, `locale:${loc}:${moduleId}`, stampInputs);
        prevReviewRaw = revStr;

        const hasBlocking = revJson.verdict === "needs_fix";
        appendRunLog(
          courseDir,
          9,
          `${loc}:${moduleId}`,
          "localize-review",
          `${revRes.provider}:${revRes.model}`,
          "end",
          hasBlocking ? "needs_fix" : "ok",
          revRes.tokens,
          revRes.duration_ms,
        );

        if (!hasBlocking) {
          unresolvedFixErrors.clear();
          finalVerdict = "pass";
          break;
        }
        finalVerdict = "needs_fix";
        if (round >= maxReviewRounds) break;

        // Targeted fix ONLY for lessons that have at least one blocking issue
        // (attaching any minor issues of those same lessons to resolve in one pass).
        const blockingLessonIds = new Set<string>();
        for (const issue of revJson.issues ?? []) {
          if (
            issue?.lesson_id &&
            modLessonIds.has(issue.lesson_id) &&
            issue.severity === "blocking"
          ) {
            blockingLessonIds.add(issue.lesson_id);
          }
        }
        const issuesByLesson = new Map<string, Record<string, unknown>[]>();
        for (const issue of revJson.issues ?? []) {
          if (!issue?.lesson_id || !blockingLessonIds.has(issue.lesson_id)) continue;
          const arr = issuesByLesson.get(issue.lesson_id) ?? [];
          arr.push(issue);
          issuesByLesson.set(issue.lesson_id, arr);
        }
        if (issuesByLesson.size === 0) break;

        for (const [lid, issues] of issuesByLesson.entries()) {
          const canonEntry = canonRawMap.get(lid)!;
          const expectedLessonHash = computeLessonCacheKey(canonEntry.raw);
          let fixErrors: string[] = [];
          let fixedLesson: Record<string, unknown> | null = null;
          for (let attempt = 1; attempt <= 2; attempt++) {
            const fixBundle = buildLocalizeLessonFixBundle(
              repoRoot,
              slug,
              lid,
              loc,
              issues,
              fixErrors,
            );
            const fixRes = await executeLoggedLocalizeAttempt({
              courseDir,
              repoRoot,
              profile,
              executor,
              stepNum: 8,
              stepKey: "localize",
              lessonId: `${loc}:${lid}`,
              role: "localize-fix",
              schemaKey: "localize-lesson",
              prompt: fixBundle.prompt,
              timeoutMs,
            });
            const parsedFix = fixRes.parsed_json as Record<string, unknown>;
            const schemaCheck = validateStepSchema("localize-lesson", parsedFix);
            const lintErrs = schemaCheck.ok
              ? lintLocalizedLesson(canonEntry.json, parsedFix, loc, { validLabels })
              : schemaCheck.errors;
            appendRunLog(
              courseDir,
              8,
              `${loc}:${lid}`,
              "localize-fix",
              `${fixRes.provider}:${fixRes.model}`,
              "end",
              lintErrs.length === 0 ? "ok" : "needs_fix",
              fixRes.tokens,
              fixRes.duration_ms,
            );
            if (lintErrs.length === 0) {
              fixedLesson = parsedFix;
              break;
            }
            fixErrors = lintErrs;
          }
          if (fixedLesson) {
            fs.writeFileSync(
              path.join(lessonsOutDir, `${lid}.json`),
              `${JSON.stringify(fixedLesson, null, 2)}\n`,
              "utf8",
            );
            hashes.lessons[lid] = expectedLessonHash;
            saveLocaleHashes(courseDir, loc, hashes);
            unresolvedFixErrors.delete(lid);
            fixedSet.add(lid);
          } else {
            unresolvedFixErrors.set(lid, [...fixErrors]);
          }
        }
        reviewFocusIds = new Set(issuesByLesson.keys());
      }

      for (const errList of unresolvedFixErrors.values()) {
        outcome.lint_problems.push(...errList);
      }

      outcome.modules_reviewed.push({
        module_id: moduleId,
        verdict: finalVerdict,
        rounds,
        fixed_lessons: Array.from(fixedSet),
      });
    }

    results.push(outcome);
  }

  return {
    slug,
    primary_locale: primaryLocale,
    target_locales: targetLocales,
    dry_run: Boolean(options.dryRun),
    results,
  };
}
