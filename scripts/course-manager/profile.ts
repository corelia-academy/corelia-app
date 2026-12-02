import fs from "node:fs";
import path from "node:path";
import type { AgentProfile, AgentTarget, StepOverride } from "./types.ts";

export function defaultAgentProfile(): AgentProfile {
  return {
    coordinator: {
      provider: "agy",
      model: "gemini-3.8-flash-medium",
    },
    default_child: {
      provider: "claude",
      model: "haiku",
      effort: "xhigh",
    },
    steps: {
      brief: { provider: "claude", model: "haiku", effort: "low" },
      research: { provider: "claude", model: "haiku", effort: "medium" },
      curriculum: { provider: "claude", model: "sonnet", effort: "high" },
      "curriculum-review": { provider: "claude", model: "sonnet", effort: "high" },
      lesson: { provider: "claude", model: "haiku", effort: "xhigh" },
      "lesson:quiz": { effort: "high" },
      "lesson:practice": { effort: "high" },
      "lesson-review": { provider: "claude", model: "sonnet", effort: "medium" },
      "course-review": { provider: "claude", model: "sonnet", effort: "medium" },
      localize: { effort: "medium" },
      "localize-review": { provider: "claude", model: "sonnet", effort: "medium" },
    },
    fallback: {
      enabled: false,
      provider: "litellm",
      model: "claude-sonnet",
      on_rate_limit: true,
    },
    litellm_url: "http://127.0.0.1:4000",
  };
}

const VALID_LESSON_TYPES = new Set([
  "article",
  "video",
  "quiz",
  "code_exercise",
  "practice",
]);

export function normalizeLessonTypeKey(rawType: string): string | null {
  const lower = rawType.trim().toLowerCase();
  if (lower === "code") return "code_exercise";
  return VALID_LESSON_TYPES.has(lower) ? lower : null;
}

export function normalizeStepKey(raw: string): string | null {
  const lower = raw.trim().toLowerCase();
  if (lower.includes(":")) {
    const [baseRaw, typeRaw, ...rest] = lower.split(":");
    if (rest.length > 0) return null;
    const base = normalizeStepKey(baseRaw);
    if (base !== "lesson" && base !== "lesson-patch") return null;
    const normType = normalizeLessonTypeKey(typeRaw);
    return normType ? `${base}:${normType}` : null;
  }
  switch (lower) {
    case "1":
    case "brief":
      return "brief";
    case "2":
    case "research":
      return "research";
    case "3":
    case "curriculum":
      return "curriculum";
    case "4":
    case "curriculum-review":
    case "curriculum_review":
      return "curriculum-review";
    case "5":
    case "lesson":
    case "write":
      return "lesson";
    case "lesson-patch":
    case "lesson_patch":
    case "patch":
      return "lesson-patch";
    case "6":
    case "lesson-review":
    case "lesson_review":
    case "review":
      return "lesson-review";
    case "7":
    case "course-review":
    case "course_review":
      return "course-review";
    case "8":
    case "localize":
      return "localize";
    case "localize-glossary":
    case "localize_glossary":
    case "glossary":
      return "localize-glossary";
    case "9":
    case "localize-review":
    case "localize_review":
      return "localize-review";
    default:
      return null;
  }
}

export function parseAgentTarget(spec: string): AgentTarget {
  const parts = spec.trim().split(":");
  const provider = (parts[0] ?? "").trim();
  const model = (parts[1] ?? "").trim();
  if (!provider || !model) {
    throw new Error(
      `Spec không hợp lệ '${spec}'. Dùng định dạng <provider>:<model>[:<effort>] (vd: codex:gpt-6-luna:xhigh)`,
    );
  }
  const effort = parts[2]?.trim() || undefined;
  return effort ? { provider, model, effort } : { provider, model };
}

export function globalProfilePath(repoRoot: string): string {
  return path.join(repoRoot, ".course-runs", "agent-profile.json");
}

export function courseProfilePath(repoRoot: string, slug: string): string {
  return path.join(repoRoot, ".course-runs", slug, "agent-profile.json");
}

export function loadProfile(
  repoRoot: string,
  slug?: string,
): { path: string; profile: AgentProfile } {
  const base = defaultAgentProfile();
  const gPath = globalProfilePath(repoRoot);
  let activePath = gPath;

  const mergeFromFile = (filePath: string) => {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<AgentProfile>;
    if (parsed.coordinator) base.coordinator = parsed.coordinator;
    if (parsed.default_child) base.default_child = parsed.default_child;
    if (parsed.steps) base.steps = { ...base.steps, ...parsed.steps };
    if (parsed.fallback) base.fallback = parsed.fallback;
    if (parsed.litellm_url) base.litellm_url = parsed.litellm_url;
  };

  if (fs.existsSync(gPath)) {
    mergeFromFile(gPath);
  }

  if (slug) {
    const cPath = courseProfilePath(repoRoot, slug);
    if (fs.existsSync(cPath)) {
      mergeFromFile(cPath);
      activePath = cPath;
    }
  }

  return { path: activePath, profile: base };
}

export function pruneDefaultProfileFields(profile: AgentProfile): Partial<AgentProfile> {
  const defaults = defaultAgentProfile();
  const out: Partial<AgentProfile> = {};

  if (JSON.stringify(profile.coordinator) !== JSON.stringify(defaults.coordinator)) {
    out.coordinator = profile.coordinator;
  }
  if (JSON.stringify(profile.default_child) !== JSON.stringify(defaults.default_child)) {
    out.default_child = profile.default_child;
  }
  const diffSteps: Record<string, AgentTarget | StepOverride> = {};
  for (const [k, v] of Object.entries(profile.steps)) {
    if (JSON.stringify(v) !== JSON.stringify(defaults.steps[k])) {
      diffSteps[k] = v;
    }
  }
  if (Object.keys(diffSteps).length > 0) {
    out.steps = diffSteps;
  }
  if (
    profile.fallback !== undefined &&
    JSON.stringify(profile.fallback) !== JSON.stringify(defaults.fallback)
  ) {
    out.fallback = profile.fallback;
  }
  if (profile.litellm_url !== defaults.litellm_url) {
    out.litellm_url = profile.litellm_url;
  }
  return out;
}

export function saveProfile(
  repoRoot: string,
  slug: string | undefined,
  profile: AgentProfile,
  options?: { includeDefaults?: boolean },
): string {
  const target = slug ? courseProfilePath(repoRoot, slug) : globalProfilePath(repoRoot);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const payload = options?.includeDefaults ? profile : pruneDefaultProfileFields(profile);
  fs.writeFileSync(target, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return target;
}

function materializeTarget(
  entry: StepOverride | undefined,
  fallback: AgentTarget,
): AgentTarget {
  if (!entry) return fallback;
  const provider = entry.provider?.trim() || fallback.provider;
  const model = entry.model?.trim() || fallback.model;
  const effort = entry.effort?.trim() || fallback.effort;
  return effort ? { provider, model, effort } : { provider, model };
}

export function resolveStepTarget(
  profile: AgentProfile,
  stepKey: string,
  lessonType?: string,
): AgentTarget {
  if (!lessonType && stepKey.startsWith("lesson-patch:")) {
    return resolveStepTarget(profile, "lesson-patch", stepKey.slice("lesson-patch:".length));
  }
  if (!lessonType && stepKey.startsWith("lesson:")) {
    return resolveStepTarget(profile, "lesson", stepKey.slice("lesson:".length));
  }
  if (stepKey === "lesson-patch") {
    let target = resolveStepTarget(profile, "lesson", lessonType);
    if (profile.steps["lesson-patch"]) {
      target = materializeTarget(profile.steps["lesson-patch"], target);
    }
    if (lessonType) {
      const normType = normalizeLessonTypeKey(lessonType);
      const typeOverride = normType ? profile.steps[`lesson-patch:${normType}`] : undefined;
      if (typeOverride) {
        target = materializeTarget(typeOverride, target);
      }
    }
    return target;
  }
  if (stepKey === "localize-glossary") {
    const baseLoc = resolveStepTarget(profile, "localize");
    return materializeTarget(profile.steps["localize-glossary"], baseLoc);
  }
  const baseTarget = materializeTarget(profile.steps[stepKey], profile.default_child);
  if (stepKey === "lesson" && lessonType) {
    const normType = normalizeLessonTypeKey(lessonType);
    const typeOverride = normType ? profile.steps[`lesson:${normType}`] : undefined;
    if (typeOverride) {
      return materializeTarget(typeOverride, baseTarget);
    }
  }
  return baseTarget;
}
