import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import AjvImport, { type ErrorObject, type ValidateFunction } from "ajv";
import { normalizeLessonTypeKey } from "./profile.ts";

const AjvConstructor =
  typeof AjvImport === "function"
    ? AjvImport
    : (AjvImport as unknown as { default: typeof AjvImport }).default;

const ajv = new AjvConstructor({ allErrors: true, strict: false });

const SCHEMAS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "schemas");
const validatorCache = new Map<string, ValidateFunction>();

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Resolves the strict JSON Schema file path for a normalized lesson type (`article`, `video`,
 * `quiz`, `code_exercise`, `practice`), or `null` if the type is unknown.
 */
export function getLessonSchemaPath(lessonType: string): string | null {
  const norm = normalizeLessonTypeKey(lessonType);
  if (!norm) return null;
  const candidate = path.join(SCHEMAS_DIR, `lesson-${norm}.json`);
  return fs.existsSync(candidate) ? candidate : null;
}

function getCompiledLessonValidator(lessonType: string): {
  normType: string;
  validate: ValidateFunction;
} | null {
  const norm = normalizeLessonTypeKey(lessonType);
  if (!norm) return null;
  const cacheKey = `lesson:${norm}`;
  const cached = validatorCache.get(cacheKey);
  if (cached) return { normType: norm, validate: cached };

  const schemaPath = getLessonSchemaPath(norm);
  if (!schemaPath) return null;
  const schemaJson = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  const compiled = ajv.compile(schemaJson);
  validatorCache.set(cacheKey, compiled);
  return { normType: norm, validate: compiled };
}

export type StepSchemaKey =
  | "brief"
  | "research"
  | "curriculum"
  | "curriculum-review"
  | "lesson-review"
  | "course-review"
  | "localize-glossary"
  | "localize-lesson"
  | "localize-review";

/**
 * Resolves the JSON Schema file path for a pipeline step (`brief`, `research`,
 * `curriculum`, `curriculum-review`, `lesson-review`, `course-review`,
 * `localize-glossary`, `localize-lesson`, `localize-review`).
 */
export function getStepSchemaPath(stepKey: string): string | null {
  const key = stepKey.trim().toLowerCase();
  const allowed = new Set([
    "brief",
    "research",
    "curriculum",
    "curriculum-review",
    "lesson-review",
    "course-review",
    "localize-glossary",
    "localize-lesson",
    "localize-review",
  ]);
  if (!allowed.has(key)) return null;
  const candidate = path.join(SCHEMAS_DIR, `${key}.json`);
  return fs.existsSync(candidate) ? candidate : null;
}

function getCompiledStepValidator(stepKey: StepSchemaKey): ValidateFunction | null {
  const cacheKey = `step:${stepKey}`;
  const cached = validatorCache.get(cacheKey);
  if (cached) return cached;
  const schemaPath = getStepSchemaPath(stepKey);
  if (!schemaPath) return null;
  const schemaJson = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  const compiled = ajv.compile(schemaJson);
  validatorCache.set(cacheKey, compiled);
  return compiled;
}

function hasNonEmptyStringItems(arr: unknown): boolean {
  return Array.isArray(arr) && arr.some((item) => typeof item === "string" && item.trim().length > 0);
}

/**
 * Validates step output (`brief`, `research`, `curriculum`, `curriculum-review`,
 * `lesson-review`, `course-review`) against its Draft-07 JSON Schema and `needs_research` invariants.
 */
export function validateStepSchema(
  stepKey: StepSchemaKey,
  data: unknown,
): { ok: boolean; errors: string[] } {
  if (!isPlainObject(data)) {
    return {
      ok: false,
      errors: [`root: Output bước '${stepKey}' phải là JSON object ở cấp root.`],
    };
  }
  const compiled = getCompiledStepValidator(stepKey);
  if (!compiled) {
    return {
      ok: false,
      errors: [`Không tìm thấy schema cho bước "${stepKey}".`],
    };
  }

  const errors: string[] = [];
  const valid = compiled(data);
  if (!valid && Array.isArray(compiled.errors)) {
    for (const err of compiled.errors) {
      errors.push(formatAjvError(err));
    }
  }

  if (stepKey === "brief" && isPlainObject(data.brief) && data.brief.status === "needs_research") {
    if (!hasNonEmptyStringItems(data.brief.missing)) {
      errors.push("brief.missing: khi status=\"needs_research\" bắt buộc phải liệt kê ít nhất một mục thiếu.");
    }
  }
  if (stepKey === "research" && data.status === "needs_research") {
    if (!hasNonEmptyStringItems(data.missing)) {
      errors.push("missing: khi status=\"needs_research\" bắt buộc phải liệt kê ít nhất một mục thiếu.");
    }
  }
  if (
    stepKey === "curriculum" &&
    isPlainObject(data.curriculum) &&
    data.curriculum.status === "needs_research"
  ) {
    if (!hasNonEmptyStringItems(data.curriculum.missing)) {
      errors.push(
        "curriculum.missing: khi status=\"needs_research\" bắt buộc phải liệt kê ít nhất một mục thiếu.",
      );
    }
  }

  const unique = Array.from(new Set(errors));
  return { ok: unique.length === 0, errors: unique };
}

function formatInstancePath(instancePath: string): string {
  if (!instancePath) return "root";
  return instancePath
    .replace(/^\//, "")
    .replace(/\//g, ".")
    .replace(/\.(\d+)(?=\.|$)/g, "[$1]");
}

function formatAjvError(err: ErrorObject): string {
  const loc = formatInstancePath(err.instancePath);
  if (err.keyword === "pattern" && (err.params as { pattern?: unknown })?.pattern === "\\S") {
    return `${loc}: không được rỗng hoặc chỉ chứa khoảng trắng`;
  }
  if (err.keyword === "additionalProperties") {
    const extra = (err.params as { additionalProperty?: unknown })?.additionalProperty;
    return `${loc}: không được chứa field thừa "${String(extra ?? "")}"`;
  }
  if (err.keyword === "required") {
    const missing = (err.params as { missingProperty?: unknown })?.missingProperty;
    return `${loc}: thiếu field bắt buộc "${String(missing ?? "")}"`;
  }
  if (err.keyword === "type") {
    const expected = (err.params as { type?: unknown })?.type;
    return `${loc}: sai kiểu dữ liệu (yêu cầu ${Array.isArray(expected) ? expected.join(" | ") : String(expected)})`;
  }
  if (err.keyword === "enum") {
    const allowed = (err.params as { allowedValues?: unknown[] })?.allowedValues;
    return `${loc}: giá trị phải thuộc [${Array.isArray(allowed) ? allowed.map((v) => JSON.stringify(v)).join(", ") : ""}]`;
  }
  if (err.keyword === "const") {
    const val = (err.params as { allowedValue?: unknown })?.allowedValue;
    return `${loc}: giá trị phải bằng ${JSON.stringify(val)}`;
  }
  if (err.keyword === "minLength") {
    return `${loc}: chuỗi không được rỗng`;
  }
  return `${loc}: ${err.message ?? "không hợp lệ"}`;
}

function filterAjvErrors(
  normType: string,
  data: Record<string, unknown>,
  rawErrors: readonly ErrorObject[],
): ErrorObject[] {
  let filtered = [...rawErrors];

  if (normType === "code_exercise" && isPlainObject(data.code)) {
    const mode = data.code.mode;
    if (mode === "fill") {
      filtered = filtered.filter((e) => !e.schemaPath.startsWith("#/properties/code/oneOf/1/"));
      if (filtered.some((e) => e.schemaPath.startsWith("#/properties/code/oneOf/0/"))) {
        filtered = filtered.filter((e) => e.schemaPath !== "#/properties/code/oneOf");
      }
    } else if (mode === "edit") {
      filtered = filtered.filter((e) => !e.schemaPath.startsWith("#/properties/code/oneOf/0/"));
      if (filtered.some((e) => e.schemaPath.startsWith("#/properties/code/oneOf/1/"))) {
        filtered = filtered.filter((e) => e.schemaPath !== "#/properties/code/oneOf");
      }
    }
  }

  if (normType === "video") {
    if (isPlainObject(data.video)) {
      filtered = filtered.filter((e) => e.schemaPath !== "#/properties/video/oneOf/0/type");
      if (filtered.some((e) => e.schemaPath.startsWith("#/properties/video/oneOf/1/"))) {
        filtered = filtered.filter((e) => e.schemaPath !== "#/properties/video/oneOf");
      }
      if (isPlainObject(data.video.caption_evidence)) {
        filtered = filtered.filter(
          (e) =>
            !e.schemaPath.endsWith("/properties/caption_evidence/oneOf/0/type") &&
            !e.schemaPath.endsWith("/properties/caption_evidence/oneOf"),
        );
      }
    }
    if (isPlainObject(data.article)) {
      filtered = filtered.filter((e) => e.schemaPath !== "#/properties/article/oneOf/0/type");
      if (filtered.some((e) => e.schemaPath.startsWith("#/properties/article/oneOf/1/"))) {
        filtered = filtered.filter((e) => e.schemaPath !== "#/properties/article/oneOf");
      }
    }
  }

  return filtered;
}

/**
 * Validates a lesson object against its strict per-type JSON Schema (`ajv`) plus
 * cross-field invariants (`lesson_id`, `video` vs `article` exclusivity, `code.mode`,
 * and `quiz` `correct_index` bounds).
 */
export function validateLessonSchema(
  lessonType: string,
  data: unknown,
  options?: { lessonId?: string; expectedCodeMode?: string | null },
): { ok: boolean; errors: string[] } {
  if (!isPlainObject(data)) {
    return {
      ok: false,
      errors: ["root: Output lesson phải là JSON object ở cấp root."],
    };
  }

  const compiled = getCompiledLessonValidator(lessonType);
  if (!compiled) {
    return {
      ok: false,
      errors: [`Loại bài học không hợp lệ: "${lessonType}".`],
    };
  }

  const errors: string[] = [];
  const valid = compiled.validate(data);
  if (!valid && Array.isArray(compiled.validate.errors)) {
    const relevant = filterAjvErrors(compiled.normType, data, compiled.validate.errors);
    for (const err of relevant) {
      errors.push(formatAjvError(err));
    }
  }

  if (options?.lessonId && data.lesson_id !== options.lessonId) {
    errors.push(
      `lesson_id: giá trị "${String(data.lesson_id ?? "(thiếu)")}" không khớp "${options.lessonId}".`,
    );
  }

  if (compiled.normType === "video") {
    const hasVideo = isPlainObject(data.video);
    const hasArticle = isPlainObject(data.article);
    if (hasVideo === hasArticle) {
      errors.push(
        "video/article: bài video phải có đúng một khối non-null (video hoặc article khi fallback).",
      );
    }
  }

  if (
    compiled.normType === "code_exercise" &&
    (options?.expectedCodeMode === "fill" || options?.expectedCodeMode === "edit") &&
    isPlainObject(data.code) &&
    data.code.mode !== options.expectedCodeMode
  ) {
    errors.push(
      `code.mode: phải là "${options.expectedCodeMode}" theo curriculum.json (nhận "${String(data.code.mode ?? "")}").`,
    );
  }

  if (compiled.normType === "quiz" && isPlainObject(data.quiz) && Array.isArray(data.quiz.questions)) {
    data.quiz.questions.forEach((q, idx) => {
      if (!isPlainObject(q)) return;
      if (
        typeof q.correct_index === "number" &&
        Array.isArray(q.options) &&
        q.correct_index >= q.options.length
      ) {
        errors.push(
          `quiz.questions[${idx}].correct_index: vượt quá số phương án (${q.options.length}).`,
        );
      }
    });
  }

  const unique = Array.from(new Set(errors));
  return { ok: unique.length === 0, errors: unique };
}
