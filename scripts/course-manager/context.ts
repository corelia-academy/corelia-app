import fs from "node:fs";
import path from "node:path";
import { getStepCapability, type StepCapabilityOptions } from "./adapter.ts";
import { findExecutable, runCmd } from "./exec.ts";
import {
  assertActivePhase,
  collectUsedCurriculumIds,
  collectUsedResearchIds,
  getPhaseLessonIds,
  mergeCurriculumPhases,
  resolveCoursePhaseState,
} from "./phase.ts";
import { normalizeContentLocale } from "../../.claude/skills/course-author/scripts/labels-lib.mjs";
import type { ContextMode, CourseStepKind, PatchDiffEntry, PatchRecord, PromptBundle } from "./types.ts";

export function resolveCourseLocale(courseDir: string): string {
  const briefPath = path.join(courseDir, "brief.json");
  if (!fs.existsSync(briefPath)) return "en";
  try {
    const raw = JSON.parse(fs.readFileSync(briefPath, "utf8")) as { language?: unknown };
    return normalizeContentLocale(typeof raw?.language === "string" ? raw.language : undefined, "vi");
  } catch {
    return "vi";
  }
}

export function readLocaleStyleGuide(skillDir: string, locale: string): string {
  const p = path.join(skillDir, "references", "locales", `${locale}.md`);
  if (fs.existsSync(p)) {
    return readOptional(p);
  }
  return "";
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function computeJsonDiffPaths(
  before: unknown,
  after: unknown,
  prefix = "",
): PatchDiffEntry[] {
  if (isPlainObj(before) && isPlainObj(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    const out: PatchDiffEntry[] = [];
    for (const k of keys) {
      const p = prefix ? `${prefix}.${k}` : k;
      const inBefore = Object.hasOwn(before, k);
      const inAfter = Object.hasOwn(after, k);
      if (inBefore && !inAfter) {
        out.push({ path: p, kind: "removed" });
      } else if (!inBefore && inAfter) {
        out.push({ path: p, kind: "added" });
      } else {
        out.push(...computeJsonDiffPaths(before[k], after[k], p));
      }
    }
    return out;
  }

  if (Array.isArray(before) && Array.isArray(after)) {
    if (JSON.stringify(before) === JSON.stringify(after)) return [];
    const maxLen = Math.max(before.length, after.length);
    const out: PatchDiffEntry[] = [];
    for (let i = 0; i < maxLen; i++) {
      const itemPath = prefix ? `${prefix}[${i}]` : `[${i}]`;
      if (i >= after.length) {
        out.push({ path: itemPath, kind: "removed" });
      } else if (i >= before.length) {
        out.push({ path: itemPath, kind: "added" });
      } else {
        out.push(...computeJsonDiffPaths(before[i], after[i], itemPath));
      }
    }
    return out;
  }

  if (!Object.is(before, after) && JSON.stringify(before) !== JSON.stringify(after)) {
    return [{ path: prefix || "(root)", kind: "modified" }];
  }
  return [];
}

function splitMarkdownSections(md: string): string[] {
  const lines = md.split(/\r?\n/);
  const sections: string[] = [];
  let current: string[] = [];
  let inFence = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:```|~~~)/.test(trimmed)) {
      inFence = !inFence;
    }
    if (!inFence && /^##\s+/.test(line)) {
      if (current.length > 0 && current.some((l) => l.trim() !== "")) {
        sections.push(current.join("\n"));
      }
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0 && current.some((l) => l.trim() !== "")) {
    sections.push(current.join("\n"));
  }
  return sections;
}

export function extractChangedMarkdownSections(beforeMd: string, afterMd: string): string {
  const afterSections = splitMarkdownSections(afterMd);
  if (afterSections.length === 0) return afterMd;
  const hasAnyH2 = afterSections.some((s) => /^##\s+/m.test(s));
  if (!hasAnyH2) return afterMd;

  const norm = (s: string) => s.replace(/\r\n/g, "\n").trim();
  const beforeCounts = new Map<string, number>();
  for (const s of splitMarkdownSections(beforeMd)) {
    const k = norm(s);
    beforeCounts.set(k, (beforeCounts.get(k) ?? 0) + 1);
  }

  const changed: string[] = [];
  for (const s of afterSections) {
    const k = norm(s);
    const cnt = beforeCounts.get(k) ?? 0;
    if (cnt > 0) {
      beforeCounts.set(k, cnt - 1);
    } else {
      changed.push(s);
    }
  }
  if (changed.length === 0) {
    return "(Nội dung markdown chỉ xóa/đổi chỗ mục hoặc khoảng trắng)";
  }
  return changed.join("\n\n");
}

function getByPath(root: unknown, dotPath: string): unknown {
  if (!dotPath || dotPath === "(root)") return root;
  const tokens: Array<string | number> = [];
  for (const seg of dotPath.split(".")) {
    const bracketRe = /([^[\]]+)|\[(\d+)\]/g;
    let m: RegExpExecArray | null;
    while ((m = bracketRe.exec(seg)) !== null) {
      if (m[1] !== undefined) tokens.push(m[1]);
      else if (m[2] !== undefined) tokens.push(Number(m[2]));
    }
  }
  let cur: unknown = root;
  for (const tok of tokens) {
    if (typeof tok === "number") {
      if (!Array.isArray(cur)) return undefined;
      cur = cur[tok];
    } else {
      if (!isPlainObj(cur)) return undefined;
      cur = cur[tok];
    }
  }
  return cur;
}

const MARKDOWN_FIELD_PATHS = new Set([
  "article.description_markdown",
  "video.description_markdown",
  "practice.instructions_markdown",
]);

function containerForPath(dotPath: string): { key: string; isMarkdown: boolean } {
  if (MARKDOWN_FIELD_PATHS.has(dotPath)) {
    return { key: dotPath, isMarkdown: true };
  }
  const qMatch = dotPath.match(/^quiz\.questions\[(\d+)\](?:\.|$)/);
  if (qMatch) return { key: `quiz.questions[${qMatch[1]}]`, isMarkdown: false };
  const pMatch = dotPath.match(/^practice\.checklist_items\[(\d+)\](?:\.|$)/);
  if (pMatch) return { key: `practice.checklist_items[${pMatch[1]}]`, isMarkdown: false };
  const dMatch = dotPath.match(/^article\.diagrams\[(\d+)\](?:\.|$)/);
  if (dMatch) return { key: `article.diagrams[${dMatch[1]}]`, isMarkdown: false };
  if (/^code(?:\.|\[|$)/.test(dotPath)) return { key: "code", isMarkdown: false };
  const vMatch = dotPath.match(/^verification_plan\[(\d+)\](?:\.|$)/);
  if (vMatch) return { key: `verification_plan[${vMatch[1]}]`, isMarkdown: false };
  return { key: dotPath, isMarkdown: false };
}

export function buildScopedPatchSection(
  beforeLesson: Record<string, unknown>,
  afterLesson: Record<string, unknown>,
  changedFields: readonly PatchDiffEntry[],
): string {
  if (changedFields.length === 0) {
    return "Không có field nào thay đổi trong patch vòng này (patch rỗng). Hãy kết luận từng issue cũ trong `previous_review` và trả kết quả.";
  }

  const lines: string[] = ["### Danh sách field path bị patch", ""];
  for (const entry of changedFields) {
    lines.push(`- \`${entry.path}\` (${entry.kind})`);
  }

  lines.push("", "### Nội dung sau patch tại các vùng thay đổi", "");
  const renderedKeys = new Set<string>();

  for (const entry of changedFields) {
    if (entry.kind === "removed") {
      lines.push(`#### \`${entry.path}\` (đã xóa)`, "", "_Field đã bị xóa trong JSON Patch._", "");
      continue;
    }
    const { key, isMarkdown } = containerForPath(entry.path);
    if (renderedKeys.has(key)) continue;
    renderedKeys.add(key);

    if (isMarkdown) {
      const beforeVal = getByPath(beforeLesson, key);
      const afterVal = getByPath(afterLesson, key);
      const beforeMd = typeof beforeVal === "string" ? beforeVal : "";
      const afterMd = typeof afterVal === "string" ? afterVal : "";
      const excerpt = extractChangedMarkdownSections(beforeMd, afterMd);
      lines.push(`#### \`${key}\` (các mục chứa đoạn sửa)`, "", excerpt, "");
    } else {
      const val = getByPath(afterLesson, key);
      lines.push(
        `#### \`${key}\``,
        "",
        "```json",
        JSON.stringify(val ?? null, null, 2),
        "```",
        "",
      );
    }
  }

  return lines.join("\n");
}

function readOptional(filePath: string): string {
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return "";
  }
}

function compactJson(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    return JSON.stringify(JSON.parse(trimmed));
  } catch {
    return trimmed;
  }
}

function extractPhaseCurriculumMeta(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "{}";
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!isPlainObj(parsed)) return trimmed;
    const meta: Record<string, unknown> = {};
    for (const k of [
      "status",
      "no_video_reason",
      "no_code_reason",
      "unused_primary_videos",
      "missing",
    ]) {
      if (Object.hasOwn(parsed, k)) {
        meta[k] = parsed[k];
      }
    }
    return JSON.stringify(meta);
  } catch {
    return trimmed;
  }
}

function roleDocName(lessonType: string): string {
  switch (lessonType) {
    case "code_exercise":
    case "code":
      return "code.md";
    case "quiz":
      return "quiz.md";
    case "practice":
      return "practice.md";
    case "video":
      return "video.md";
    default:
      return "article.md";
  }
}

export function parseCourseStepKind(raw: string): CourseStepKind {
  switch (raw.trim().toLowerCase()) {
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
      return "curriculum-review";
    case "7":
    case "course-review":
      return "course-review";
    default:
      throw new Error(
        `Step '${raw}' không hợp lệ. Dùng: brief (1), research (2), curriculum (3), curriculum-review (4), course-review (7)`,
      );
  }
}

export function stepNumber(step: CourseStepKind): number {
  switch (step) {
    case "brief":
      return 1;
    case "research":
      return 2;
    case "curriculum":
      return 3;
    case "curriculum-review":
      return 4;
    case "course-review":
      return 7;
  }
}

export function filterPlatformForStep(
  platformMd: string,
  stepKey: string,
  options?: StepCapabilityOptions,
): string {
  if (!platformMd.trim()) return platformMd;
  const headingMatch = platformMd.match(/^##\s+Công cụ cục bộ[ \t]*(?:\r?$)/m);
  if (!headingMatch || headingMatch.index === undefined) return platformMd;

  const cap = getStepCapability(stepKey, options);
  const allowYtSearch = cap.allowed.some((r) => r.includes("youtube-search.ts"));
  const allowYtCaptions = cap.allowed.some((r) => r.includes("youtube-captions.ts"));

  const headingStart = headingMatch.index;
  const afterHeading = platformMd.slice(headingStart + headingMatch[0].length);
  const nextSectionMatch = afterHeading.match(/\r?\n##\s+/);
  const sectionEnd =
    nextSectionMatch && nextSectionMatch.index !== undefined
      ? headingStart + headingMatch[0].length + nextSectionMatch.index
      : platformMd.length;

  const sectionBody = platformMd.slice(headingStart + headingMatch[0].length, sectionEnd);
  const allowedBullets: string[] = [];
  for (const rawLine of sectionBody.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed.startsWith("- ")) continue;
    if (trimmed.includes("youtube-search.ts")) {
      if (allowYtSearch) allowedBullets.push(trimmed);
    } else if (trimmed.includes("youtube-captions.ts")) {
      if (allowYtCaptions) allowedBullets.push(trimmed);
    }
  }

  const lines: string[] = [
    headingMatch[0].trimEnd(),
    "",
    ...allowedBullets,
    "- Các kiểm tra lint (`diagram-lint`, `curriculum-lint`, `lesson-lint`, `review-lint`) do `cm` tự chạy, child không chạy lệnh shell.",
  ];
  if (allowedBullets.length > 0) {
    lines.push("", "Cần `yt-dlp`. Không tự cài package; không tải video hoặc audio.");
  }

  const before = platformMd.slice(0, headingStart).replace(/\s+$/, "");
  const tail = platformMd.slice(sectionEnd);
  return `${before}\n\n${lines.join("\n")}${tail ? `\n${tail.replace(/^\s+/, "")}` : "\n"}`;
}

export interface CurriculumFixContext {
  currPath: string;
  currRaw: string;
  revPath: string;
  revRaw: string;
  revMtimeMs: number;
}

export function curriculumReviewAckPath(courseDir: string, phaseId: string | null): string {
  const scopeKey = phaseId ?? "legacy";
  return path.join(courseDir, ".cm-cache", `curriculum-review-ack.${scopeKey}.json`);
}

export function resolveCurriculumFixContext(
  courseDir: string,
  phaseId: string | null,
): CurriculumFixContext | null {
  const currPath = phaseId
    ? path.join(courseDir, "curriculum", `${phaseId}.json`)
    : path.join(courseDir, "curriculum.json");
  const revPath = phaseId
    ? path.join(courseDir, "reviews", `curriculum.${phaseId}.json`)
    : path.join(courseDir, "reviews", "curriculum.json");
  if (!fs.existsSync(currPath) || !fs.existsSync(revPath)) return null;

  const currRaw = fs.readFileSync(currPath, "utf8");
  const revRaw = fs.readFileSync(revPath, "utf8");
  if (!currRaw.trim() || !revRaw.trim()) return null;

  let revObj: Record<string, unknown>;
  try {
    JSON.parse(currRaw);
    const parsedRev = JSON.parse(revRaw);
    if (!isPlainObj(parsedRev)) return null;
    revObj = parsedRev;
  } catch {
    return null;
  }

  if (revObj.verdict === "pass") return null;

  const currStat = fs.statSync(currPath);
  const revStat = fs.statSync(revPath);
  if (currStat.mtimeMs > revStat.mtimeMs) return null;

  const ackPath = curriculumReviewAckPath(courseDir, phaseId);
  if (fs.existsSync(ackPath)) {
    try {
      const ack = JSON.parse(fs.readFileSync(ackPath, "utf8")) as {
        superseded_review_mtime_ms?: unknown;
      };
      if (ack.superseded_review_mtime_ms === revStat.mtimeMs) {
        return null;
      }
    } catch {
      // ignore corrupted ack file
    }
  }

  return {
    currPath,
    currRaw,
    revPath,
    revRaw,
    revMtimeMs: revStat.mtimeMs,
  };
}

function appendCurriculumFixSections(
  parts: string[],
  currLabel: string,
  fixCtx: CurriculumFixContext,
  finalAssignmentRaw: string,
  frameMdRaw: string,
): void {
  parts.push(
    `\n\n# CHẾ ĐỘ SỬA CURRICULUM THEO REVIEW\n`,
    `- Bắt buộc sửa toàn bộ issue \`blocking\` và xử lý các issue \`minor\` nêu trong \`# Review mới nhất cần sửa\` bên dưới.\n`,
    `- Giữ nguyên \`module_id\`, \`lesson_id\`, \`outcome_id\` và mọi phần không bị nêu trong review theo đúng quy tắc ID ổn định (\`roles/03-curriculum.md\`); chỉ thêm ID nối tiếp nếu review yêu cầu bổ sung bài/module mới.\n`,
    `- Nếu chạy theo phase, tuyệt đối không chỉnh sửa module/lesson/outcome của các phase trước.\n\n`,
    `# ${currLabel} hiện tại\n\`\`\`json\n`,
    fixCtx.currRaw.trim(),
    "\n```\n",
  );
  if (finalAssignmentRaw.trim()) {
    parts.push("\n\n# final_assignment.json hiện tại\n```json\n", finalAssignmentRaw.trim(), "\n```\n");
  }
  if (frameMdRaw.trim()) {
    parts.push("\n\n# frame.md hiện tại\n", frameMdRaw.trim(), "\n");
  }
  parts.push(
    "\n\n# Review mới nhất cần sửa (toàn bộ issues blocking và minor)\n```json\n",
    fixCtx.revRaw.trim(),
    "\n```\n",
  );
}

export interface ResearchSupplementContext {
  researchPath: string;
  researchRaw: string;
  existingSourceIds: string[];
  existingTopicIds: string[];
  referencedSourceIds: string[];
  referencedTopicIds: string[];
  upstreamRequests: string[];
}

export function extractResearchIdSets(data: Record<string, unknown>): {
  sourceIds: string[];
  topicIds: string[];
} {
  const sourceIds: string[] = [];
  const seenSources = new Set<string>();
  for (const s of Array.isArray(data.sources) ? data.sources : []) {
    if (!isPlainObj(s)) continue;
    const sid = typeof s.source_id === "string" ? s.source_id.trim() : "";
    if (sid && !seenSources.has(sid)) {
      seenSources.add(sid);
      sourceIds.push(sid);
    }
  }
  const topicIds: string[] = [];
  const seenTopics = new Set<string>();
  for (const t of Array.isArray(data.topics) ? data.topics : []) {
    if (!isPlainObj(t)) continue;
    const tid =
      typeof t.topic_id === "string" && t.topic_id.trim()
        ? t.topic_id.trim()
        : typeof t.id === "string" && t.id.trim()
          ? t.id.trim()
          : "";
    if (tid && !seenTopics.has(tid)) {
      seenTopics.add(tid);
      topicIds.push(tid);
    }
  }
  return { sourceIds, topicIds };
}

function collectUpstreamResearchRequests(revPath: string, label: string, out: string[]): void {
  if (!fs.existsSync(revPath)) return;
  try {
    const rev = JSON.parse(fs.readFileSync(revPath, "utf8")) as unknown;
    if (!isPlainObj(rev)) return;
    if (Array.isArray(rev.needs_research)) {
      for (const item of rev.needs_research) {
        if (typeof item === "string" && item.trim()) {
          out.push(`[${label}] ${item.trim()}`);
        } else if (isPlainObj(item)) {
          out.push(`[${label}] ${JSON.stringify(item)}`);
        }
      }
    }
    if (Array.isArray(rev.issues)) {
      for (const iss of rev.issues) {
        if (!isPlainObj(iss)) continue;
        if (iss.severity === "blocking" && iss.upstream === "research") {
          const prob =
            typeof iss.problem === "string" && iss.problem.trim()
              ? iss.problem.trim()
              : "thiếu nguồn/ngữ cảnh research";
          out.push(`[${label}] ${prob}`);
        }
      }
    }
  } catch {
    // ignore invalid review JSON
  }
}

/**
 * Resolves existing research and downstream references/upstream requests for Step 2 supplement mode.
 */
export function resolveResearchSupplementContext(
  courseDir: string,
  phaseId: string | null,
): ResearchSupplementContext | null {
  const researchPath = phaseId
    ? path.join(courseDir, "research", `${phaseId}.json`)
    : path.join(courseDir, "research.json");
  if (!fs.existsSync(researchPath)) return null;
  const researchRaw = fs.readFileSync(researchPath, "utf8");
  if (!researchRaw.trim()) return null;

  let researchObj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(researchRaw) as unknown;
    if (!isPlainObj(parsed)) return null;
    researchObj = parsed;
  } catch {
    return null;
  }

  const { sourceIds: existingSourceIds, topicIds: existingTopicIds } =
    extractResearchIdSets(researchObj);
  const existingSourceSet = new Set(existingSourceIds);
  const existingTopicSet = new Set(existingTopicIds);

  const refSourceSet = new Set<string>();
  const refTopicSet = new Set<string>();
  const scopedLessonIds = new Set<string>();

  const currPath = phaseId
    ? path.join(courseDir, "curriculum", `${phaseId}.json`)
    : path.join(courseDir, "curriculum.json");
  if (fs.existsSync(currPath)) {
    try {
      const currObj = JSON.parse(fs.readFileSync(currPath, "utf8")) as unknown;
      if (isPlainObj(currObj) && Array.isArray(currObj.modules)) {
        for (const mod of currObj.modules) {
          if (!isPlainObj(mod) || !Array.isArray(mod.lessons)) continue;
          for (const l of mod.lessons) {
            if (!isPlainObj(l)) continue;
            if (typeof l.lesson_id === "string" && l.lesson_id.trim()) {
              scopedLessonIds.add(l.lesson_id.trim());
            }
            if (Array.isArray(l.source_ids)) {
              for (const sid of l.source_ids) {
                if (typeof sid === "string" && existingSourceSet.has(sid.trim())) {
                  refSourceSet.add(sid.trim());
                }
              }
            }
            if (Array.isArray(l.topic_ids)) {
              for (const tid of l.topic_ids) {
                if (typeof tid === "string" && existingTopicSet.has(tid.trim())) {
                  refTopicSet.add(tid.trim());
                }
              }
            }
          }
        }
      }
    } catch {
      // ignore invalid curriculum JSON
    }
  }

  const lessonsDir = path.join(courseDir, "lessons");
  if (fs.existsSync(lessonsDir)) {
    for (const file of fs.readdirSync(lessonsDir)) {
      if (!file.endsWith(".json")) continue;
      const lid = file.slice(0, -".json".length);
      if (phaseId && scopedLessonIds.size > 0 && !scopedLessonIds.has(lid)) continue;
      try {
        const lessonObj = JSON.parse(
          fs.readFileSync(path.join(lessonsDir, file), "utf8"),
        ) as unknown;
        if (!isPlainObj(lessonObj)) continue;
        if (Array.isArray(lessonObj.source_ids)) {
          for (const sid of lessonObj.source_ids) {
            if (typeof sid === "string" && existingSourceSet.has(sid.trim())) {
              refSourceSet.add(sid.trim());
            }
          }
        }
      } catch {
        // ignore invalid lesson JSON
      }
    }
  }

  const upstreamRequests: string[] = [];
  const currRevPath = phaseId
    ? path.join(courseDir, "reviews", `curriculum.${phaseId}.json`)
    : path.join(courseDir, "reviews", "curriculum.json");
  collectUpstreamResearchRequests(currRevPath, phaseId ? `curriculum.${phaseId}` : "curriculum", upstreamRequests);
  const courseRevPath = phaseId
    ? path.join(courseDir, "reviews", `course.${phaseId}.json`)
    : path.join(courseDir, "reviews", "course.json");
  collectUpstreamResearchRequests(courseRevPath, phaseId ? `course.${phaseId}` : "course", upstreamRequests);

  const reviewsDir = path.join(courseDir, "reviews");
  if (fs.existsSync(reviewsDir)) {
    for (const lid of scopedLessonIds) {
      collectUpstreamResearchRequests(path.join(reviewsDir, `${lid}.json`), lid, upstreamRequests);
    }
  }

  return {
    researchPath,
    researchRaw,
    existingSourceIds,
    existingTopicIds,
    referencedSourceIds: Array.from(refSourceSet),
    referencedTopicIds: Array.from(refTopicSet),
    upstreamRequests: Array.from(new Set(upstreamRequests)),
  };
}

function appendResearchSupplementSections(
  parts: string[],
  researchLabel: string,
  supCtx: ResearchSupplementContext,
): void {
  parts.push(
    `\n\n# CHẾ ĐỘ BỔ SUNG / CẬP NHẬT RESEARCH (GIỮ ỔN ĐỊNH ID)\n`,
    `- Khóa đã có \`${researchLabel}\`. Bắt buộc giữ nguyên toàn bộ \`source_id\` và \`topic_id\` hiện có (tuyệt đối không đánh số lại hoặc đổi ID cũ).\n`,
    `- Chỉ bổ sung/cập nhật nội dung còn thiếu và đặt ID nối tiếp cho nguồn/chủ đề mới.\n\n`,
    `# ${researchLabel} hiện tại\n\`\`\`json\n`,
    supCtx.researchRaw.trim(),
    "\n```\n",
  );
  if (supCtx.referencedSourceIds.length > 0 || supCtx.referencedTopicIds.length > 0) {
    parts.push(
      "\n\n# ID đang được tham chiếu downstream (curriculum/lessons — KHÔNG ĐƯỢC XÓA)\n```json\n",
      JSON.stringify(
        {
          source_ids: supCtx.referencedSourceIds,
          topic_ids: supCtx.referencedTopicIds,
        },
        null,
        2,
      ),
      "\n```\n",
    );
  }
  if (supCtx.upstreamRequests.length > 0) {
    parts.push(
      "\n\n# Yêu cầu bổ sung research từ review\n",
      supCtx.upstreamRequests.map((r) => `- ${r}`).join("\n"),
      "\n",
    );
  }
}

export function buildCourseStepBundle(
  repoRoot: string,
  slug: string,
  step: CourseStepKind,
  phaseOverride?: ReturnType<typeof resolveCoursePhaseState>,
): PromptBundle {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const skillDir = path.join(repoRoot, ".claude", "skills", "course-author");

  const principles = readOptional(path.join(skillDir, "references", "principles.md"));
  const courseLocale = resolveCourseLocale(courseDir);
  const localeGuide = readLocaleStyleGuide(skillDir, courseLocale);
  const writingAndLocale = localeGuide;
  const platformRaw = readOptional(path.join(skillDir, "references", "platform.md"));
  const hasHandoff = fs.existsSync(path.join(courseDir, "handoff.json"));
  const platform = filterPlatformForStep(platformRaw, step, { hasHandoff });
  const phaseState = phaseOverride ?? resolveCoursePhaseState(repoRoot, slug);
  const isPhasedStep = phaseState.mode === "phased" && step !== "brief";

  let bundleName = `step-${step}.md`;
  const parts: string[] = [];

  if (isPhasedStep) {
    const active = assertActivePhase(phaseState, slug);
    const currentPhase = active.current_phase!;
    const phaseId = currentPhase.id;
    const previousPhases = active.phases.slice(0, active.current_phase_index);
    const isLastPhase = active.is_last_phase;
    bundleName = `step-${step}-${phaseId}.md`;

    if (step === "research") {
      const role = readOptional(path.join(skillDir, "roles", "02-research.md"));
      const brief = readOptional(path.join(courseDir, "brief.json"));
      if (!brief.trim()) throw new Error("Chưa có brief.json — cần chạy Bước 1 trước");
      const usedIds = collectUsedResearchIds(courseDir, previousPhases);
      const supCtx = resolveResearchSupplementContext(courseDir, phaseId);
      parts.push(
        `Bạn là child Bước 2 (Research${supCtx ? " — chế độ bổ sung giữ ID" : ""}) cho phase "${phaseId}" (${active.current_phase_index + 1}/${active.phases.length}). Chỉ research các topic thuộc phase hiện tại và đặt id nối tiếp các id đã dùng. Trả về DUY NHẤT JSON của \`research/${phaseId}.json\` (không ghi file trực tiếp).\n\n`,
        role,
        "\n\n# Chuẩn nguyên tắc & nền tảng\n",
        principles,
        "\n",
        platform,
        "\n\n# brief.json\n```json\n",
        brief.trim(),
        `\n\`\`\`\n\n# Phase hiện tại (${phaseId})\n\`\`\`json\n`,
        JSON.stringify(currentPhase, null, 2),
        "\n```\n\n# ID đã dùng ở các phase trước\n```json\n",
        JSON.stringify(usedIds, null, 2),
        "\n```\n",
      );
      if (supCtx) {
        appendResearchSupplementSections(parts, `research/${phaseId}.json`, supCtx);
      }
    } else if (step === "curriculum") {
      const role = readOptional(path.join(skillDir, "roles", "03-curriculum.md"));
      const brief = readOptional(path.join(courseDir, "brief.json"));
      const phaseResearch = readOptional(path.join(courseDir, "research", `${phaseId}.json`));
      if (!brief.trim() || !phaseResearch.trim()) {
        throw new Error(
          `Cần có brief.json và research/${phaseId}.json trước khi chạy Bước 3 (Curriculum) cho phase "${phaseId}"`,
        );
      }
      const prevMerged =
        previousPhases.length > 0 ? mergeCurriculumPhases(courseDir, previousPhases).merged : null;
      const usedIds = collectUsedCurriculumIds(courseDir, previousPhases);
      const fixCtx = resolveCurriculumFixContext(courseDir, phaseId);
      const finalAssignment = isLastPhase
        ? readOptional(path.join(courseDir, "final_assignment.json"))
        : "";
      const frameMd = readOptional(path.join(courseDir, "frame.md"));
      const scopedHandoff = {
        ...active.handoff,
        phases: [currentPhase],
        current_phase_id: phaseId,
        is_last_phase: isLastPhase,
      };
      parts.push(
        `Bạn là child Bước 3 (Curriculum${fixCtx ? " — chế độ sửa theo review" : ""}) cho phase "${phaseId}" (${active.current_phase_index + 1}/${active.phases.length}, is_last_phase=${isLastPhase}). Chỉ thiết kế module/lesson/outcome cho phase hiện tại; ${isLastPhase ? "đây là phase cuối nên bắt buộc trả về `final_assignment` và bài `final_check`" : "chưa phải phase cuối nên `final_assignment` phải là `null`"}. Trả về DUY NHẤT một JSON object có các key: \`{"curriculum": {...}, "final_assignment": ${isLastPhase ? "{...}" : "null"}, "frame_md": "..."}\` (không ghi file trực tiếp).\n\n`,
        role,
        "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
        principles,
        "\n",
        writingAndLocale,
        "\n",
        platform,
        "\n\n# handoff.json (phạm vi phase hiện tại)\n```json\n",
        JSON.stringify(scopedHandoff, null, 2),
        "\n```\n\n# brief.json\n```json\n",
        brief.trim(),
        `\n\`\`\`\n\n# research/${phaseId}.json\n\`\`\`json\n`,
        phaseResearch.trim(),
        "\n```\n",
      );
      if (prevMerged) {
        parts.push(
          "\n\n# curriculum.json của các phase trước (CHỈ ĐỌC — không sửa, dùng cho review_lesson_ids và recall)\n```json\n",
          JSON.stringify(prevMerged, null, 2),
          "\n```\n",
        );
      }
      parts.push(
        "\n\n# ID đã dùng ở các phase trước\n```json\n",
        JSON.stringify(usedIds, null, 2),
        "\n```\n",
      );
      if (fixCtx) {
        appendCurriculumFixSections(parts, `curriculum/${phaseId}.json`, fixCtx, finalAssignment, frameMd);
      }
    } else if (step === "curriculum-review") {
      const role = readOptional(path.join(skillDir, "roles", "04-curriculum-review.md"));
      const brief = readOptional(path.join(courseDir, "brief.json"));
      const phaseResearch =
        readOptional(path.join(courseDir, "research", `${phaseId}.json`)) ||
        readOptional(path.join(courseDir, "research.json"));
      const phaseCurriculum = readOptional(path.join(courseDir, "curriculum", `${phaseId}.json`));
      const prevMerged =
        previousPhases.length > 0 ? mergeCurriculumPhases(courseDir, previousPhases).merged : null;
      const finalAssignment = isLastPhase
        ? readOptional(path.join(courseDir, "final_assignment.json"))
        : "";
      const frameMd = readOptional(path.join(courseDir, "frame.md"));
      if (!phaseCurriculum.trim()) {
        throw new Error(`Chưa có curriculum/${phaseId}.json — cần chạy Bước 3 cho phase "${phaseId}" trước`);
      }
      parts.push(
        `Bạn là child Bước 4 (Curriculum Review) cho phase "${phaseId}" (is_last_phase=${isLastPhase}). Chỉ review module/lesson thuộc phase hiện tại; phần các phase trước là ngữ cảnh chỉ đọc. Trả về DUY NHẤT JSON của \`reviews/curriculum.${phaseId}.json\` (không ghi file trực tiếp).\n\n`,
        role,
        "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
        principles,
        "\n",
        writingAndLocale,
        "\n",
        platform,
        "\n\n# Phạm vi phase hiện tại\n```json\n",
        JSON.stringify({ phase_id: phaseId, is_last_phase: isLastPhase, phase: currentPhase }, null, 2),
        "\n```\n",
      );
      if (brief.trim()) {
        parts.push("\n\n# brief.json\n```json\n", brief.trim(), "\n```\n");
      }
      if (phaseResearch.trim()) {
        parts.push(`\n\n# research/${phaseId}.json\n\`\`\`json\n`, phaseResearch.trim(), "\n```\n");
      }
      if (frameMd.trim()) {
        parts.push("\n\n# frame.md\n", frameMd);
      }
      parts.push(`\n\n# curriculum/${phaseId}.json (phần cần review)\n\`\`\`json\n`, phaseCurriculum.trim(), "\n```\n");
      if (prevMerged) {
        parts.push(
          "\n\n# curriculum các phase trước (ngữ cảnh chỉ đọc)\n```json\n",
          JSON.stringify(prevMerged, null, 2),
          "\n```\n",
        );
      }
      if (finalAssignment.trim()) {
        parts.push("\n\n# final_assignment.json\n```json\n", finalAssignment.trim(), "\n```\n");
      }
    } else {
      const role = readOptional(path.join(skillDir, "roles", "07-course-review.md"));
      const brief = readOptional(path.join(courseDir, "brief.json"));
      const curriculum = readOptional(path.join(courseDir, "curriculum.json"));
      const phaseCurriculum = readOptional(path.join(courseDir, "curriculum", `${phaseId}.json`));
      const finalAssignment = isLastPhase
        ? readOptional(path.join(courseDir, "final_assignment.json"))
        : "";
      if (!curriculum.trim() || !phaseCurriculum.trim()) {
        throw new Error(
          `Chưa có curriculum/${phaseId}.json hoặc curriculum.json — không thể chạy Bước 7 cho phase "${phaseId}"`,
        );
      }

      let digest = "";
      const digestScript = path.join(skillDir, "scripts", "course-digest.mjs");
      if (fs.existsSync(digestScript)) {
        const node = findExecutable(["node.exe", "node.cmd", "node"]);
        if (node) {
          const out = runCmd(node, [digestScript, courseDir], repoRoot, undefined, 25_000);
          if (out.exitOk) digest = out.stdout;
        }
      }

      const phaseLessonIds = Array.from(getPhaseLessonIds(courseDir, phaseId));
      parts.push(
        `Bạn là child Bước 7 (Course Review) cho phase "${phaseId}" (is_last_phase=${isLastPhase}). Review các bài của phase hiện tại (${phaseLessonIds.join(", ") || "theo curriculum phase"}) và đối chiếu digest toàn bộ phần đã có để bắt mâu thuẫn/lệch thuật ngữ với phase trước${isLastPhase ? "; vì là phase cuối, kiểm tra thêm phạm vi toàn khóa (concept_order toàn khóa và bài cuối khóa)" : ""}. Trả về DUY NHẤT JSON của \`reviews/course.${phaseId}.json\` (không ghi file trực tiếp).\n\n`,
        role,
        "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
        principles,
        "\n",
        writingAndLocale,
        "\n",
        platform,
        "\n\n# Phạm vi phase hiện tại\n```json\n",
        JSON.stringify(
          { phase_id: phaseId, is_last_phase: isLastPhase, phase_lesson_ids: phaseLessonIds },
          null,
          2,
        ),
        "\n```\n",
      );
      if (brief.trim()) {
        parts.push("\n\n# brief.json\n```json\n", brief.trim(), "\n```\n");
      }
      parts.push(
        `\n\n# Ngoại lệ & metadata riêng của phase (${phaseId})\n\`\`\`json\n`,
        extractPhaseCurriculumMeta(phaseCurriculum),
        "\n```\n",
      );
      parts.push("\n\n# curriculum.json (gộp)\n```json\n", compactJson(curriculum), "\n```\n");
      if (finalAssignment.trim()) {
        parts.push("\n\n# final_assignment.json\n```json\n", finalAssignment.trim(), "\n```\n");
      }
      if (digest.trim()) {
        parts.push("\n\n# Course Digest\n", digest);
      }
    }
  } else if (step === "brief") {
    const role = readOptional(path.join(skillDir, "roles", "01-brief.md"));
    const handoff = readOptional(path.join(courseDir, "handoff.json"));
    parts.push(
      'Bạn là child Bước 1 (Metadata & Brief). Trả về DUY NHẤT một JSON object có đúng 2 key cấp 1: `{"metadata": {...}, "brief": {...}}` khớp theo role dưới đây (không ghi file trực tiếp).\n\n',
      role,
      "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
      principles,
      "\n",
      writingAndLocale,
      "\n",
      platform,
    );
    if (handoff.trim()) {
      parts.push("\n\n# handoff.json\n```json\n", handoff.trim(), "\n```\n");
    }
  } else if (step === "research") {
    const role = readOptional(path.join(skillDir, "roles", "02-research.md"));
    const brief = readOptional(path.join(courseDir, "brief.json"));
    if (!brief.trim()) throw new Error("Chưa có brief.json — cần chạy Bước 1 trước");
    const supCtx = resolveResearchSupplementContext(courseDir, null);
    parts.push(
      `Bạn là child Bước 2 (Research${supCtx ? " — chế độ bổ sung giữ ID" : ""}). Trả về DUY NHẤT JSON của \`research.json\` (không ghi file trực tiếp).\n\n`,
      role,
      "\n\n# Chuẩn nguyên tắc & nền tảng\n",
      principles,
      "\n",
      platform,
      "\n\n# brief.json\n```json\n",
      brief.trim(),
      "\n```\n",
    );
    if (supCtx) {
      appendResearchSupplementSections(parts, "research.json", supCtx);
    }
  } else if (step === "curriculum") {
    const role = readOptional(path.join(skillDir, "roles", "03-curriculum.md"));
    const brief = readOptional(path.join(courseDir, "brief.json"));
    const research = readOptional(path.join(courseDir, "research.json"));
    const handoff = readOptional(path.join(courseDir, "handoff.json"));
    const fixCtx = resolveCurriculumFixContext(courseDir, null);
    const finalAssignment = readOptional(path.join(courseDir, "final_assignment.json"));
    const frameMd = readOptional(path.join(courseDir, "frame.md"));
    if (!brief.trim() || !research.trim()) {
      throw new Error("Cần có brief.json và research.json trước khi chạy Bước 3 (Curriculum)");
    }
    parts.push(
      `Bạn là child Bước 3 (Curriculum${fixCtx ? " — chế độ sửa theo review" : ""}). Trả về DUY NHẤT một JSON object có các key: \`{"curriculum": {...}, "final_assignment": {...}, "frame_md": "..."}\` (\`frame_md\` có thể null nếu không dùng; không ghi file trực tiếp).\n\n`,
      role,
      "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
      principles,
      "\n",
      writingAndLocale,
      "\n",
      platform,
    );
    if (handoff.trim()) {
      parts.push("\n\n# handoff.json\n```json\n", handoff.trim(), "\n```\n");
    }
    parts.push(
      "\n\n# brief.json\n```json\n",
      brief.trim(),
      "\n```\n\n# research.json\n```json\n",
      research.trim(),
      "\n```\n",
    );
    if (fixCtx) {
      appendCurriculumFixSections(parts, "curriculum.json", fixCtx, finalAssignment, frameMd);
    }
  } else if (step === "curriculum-review") {
    const role = readOptional(path.join(skillDir, "roles", "04-curriculum-review.md"));
    const brief = readOptional(path.join(courseDir, "brief.json"));
    const research = readOptional(path.join(courseDir, "research.json"));
    const curriculum = readOptional(path.join(courseDir, "curriculum.json"));
    const finalAssignment = readOptional(path.join(courseDir, "final_assignment.json"));
    const frameMd = readOptional(path.join(courseDir, "frame.md"));
    if (!curriculum.trim()) {
      throw new Error("Chưa có curriculum.json — cần chạy Bước 3 trước");
    }
    parts.push(
      "Bạn là child Bước 4 (Curriculum Review). Trả về DUY NHẤT JSON của `reviews/curriculum.json` (không ghi file trực tiếp).\n\n",
      role,
      "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
      principles,
      "\n",
      writingAndLocale,
      "\n",
      platform,
    );
    if (brief.trim()) {
      parts.push("\n\n# brief.json\n```json\n", brief.trim(), "\n```\n");
    }
    if (research.trim()) {
      parts.push("\n\n# research.json\n```json\n", research.trim(), "\n```\n");
    }
    if (frameMd.trim()) {
      parts.push("\n\n# frame.md\n", frameMd);
    }
    parts.push("\n\n# curriculum.json\n```json\n", curriculum.trim(), "\n```\n");
    if (finalAssignment.trim()) {
      parts.push("\n\n# final_assignment.json\n```json\n", finalAssignment.trim(), "\n```\n");
    }
  } else {
    const role = readOptional(path.join(skillDir, "roles", "07-course-review.md"));
    const brief = readOptional(path.join(courseDir, "brief.json"));
    const curriculum = readOptional(path.join(courseDir, "curriculum.json"));
    const finalAssignment = readOptional(path.join(courseDir, "final_assignment.json"));
    if (!curriculum.trim()) {
      throw new Error("Chưa có curriculum.json — không thể chạy Bước 7 (Course Review)");
    }

    let digest = "";
    const digestScript = path.join(skillDir, "scripts", "course-digest.mjs");
    if (fs.existsSync(digestScript)) {
      const node = findExecutable(["node.exe", "node.cmd", "node"]);
      if (node) {
        const out = runCmd(node, [digestScript, courseDir], repoRoot, undefined, 25_000);
        if (out.exitOk) digest = out.stdout;
      }
    }

    parts.push(
      "Bạn là child Bước 7 (Course Review). Trả về DUY NHẤT JSON của `reviews/course.json` (không ghi file trực tiếp).\n\n",
      role,
      "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
      principles,
      "\n",
      writingAndLocale,
      "\n",
      platform,
    );
    if (brief.trim()) {
      parts.push("\n\n# brief.json\n```json\n", brief.trim(), "\n```\n");
    }
    parts.push("\n\n# curriculum.json\n```json\n", curriculum.trim(), "\n```\n");
    if (finalAssignment.trim()) {
      parts.push("\n\n# final_assignment.json\n```json\n", finalAssignment.trim(), "\n```\n");
    }
    if (digest.trim()) {
      parts.push("\n\n# Course Digest\n", digest);
    }
  }

  const prompt = parts.join("");
  const cacheDir = path.join(courseDir, ".cm-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const bundlePath = path.join(cacheDir, bundleName);
  fs.writeFileSync(bundlePath, prompt, "utf8");

  return {
    slug,
    lesson_id: "-",
    lesson_type: "course",
    mode: step,
    bundle_path: bundlePath,
    chars: prompt.length,
    prompt,
  };
}

function countExistingReviewRounds(reviewsDir: string, id: string): number {
  if (!fs.existsSync(reviewsDir)) return 0;
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const re = new RegExp(`^${escaped}\\.r(\\d+)\\.json$`, "i");
  let count = 0;
  for (const f of fs.readdirSync(reviewsDir)) {
    if (re.test(f)) count += 1;
  }
  return count;
}

export function buildPromptBundle(
  repoRoot: string,
  slug: string,
  lessonId: string,
  mode: ContextMode,
  extraErrors: readonly string[] = [],
  options?: { reviewRound?: number },
): PromptBundle {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const skillDir = path.join(repoRoot, ".claude", "skills", "course-author");
  const contextScript = path.join(skillDir, "scripts", "lesson-context.mjs");
  const node = findExecutable(["node.exe", "node.cmd", "node"]);
  if (!node) {
    throw new Error("Không tìm thấy `node` trong PATH để chạy lesson-context.mjs.");
  }

  const ctxOut = runCmd(node, [contextScript, courseDir, lessonId], repoRoot, undefined, 25_000);
  if (!ctxOut.exitOk) {
    throw new Error(
      `lesson-context.mjs lỗi: ${(ctxOut.stderr || ctxOut.stdout).trim()}`,
    );
  }

  let lessonType = "article";
  try {
    const parsed = JSON.parse(ctxOut.stdout) as { lesson?: { type?: string } };
    if (parsed.lesson?.type) lessonType = parsed.lesson.type;
  } catch {
    // fallback default
  }

  const roleFile = roleDocName(lessonType);
  const principles = readOptional(path.join(skillDir, "references", "principles.md"));
  const writing = readOptional(path.join(skillDir, "references", "writing.md"));
  const courseLocale = resolveCourseLocale(courseDir);
  const localeGuide = readLocaleStyleGuide(skillDir, courseLocale);
  const writingAndLocale = [writing, localeGuide].filter(Boolean).join("\n\n");
  const platformRaw = readOptional(path.join(skillDir, "references", "platform.md"));
  const platform = filterPlatformForStep(
    platformRaw,
    mode === "review" ? "lesson-review" : mode === "patch" ? "lesson-patch" : "lesson",
  );
  const frameMd = readOptional(path.join(courseDir, "frame.md"));

  const appendWriteRoleRules = (targetParts: string[]): void => {
    const common = readOptional(path.join(skillDir, "roles", "05-lesson", "common.md"));
    const specific = readOptional(path.join(skillDir, "roles", "05-lesson", roleFile));
    targetParts.push(
      "# Role chung\n",
      common,
      "\n\n# Role theo loại bài\n",
      specific,
      "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
      principles,
      "\n",
      writingAndLocale,
      "\n",
      platform,
    );
    if (lessonType === "article" || lessonType === "video") {
      const diagrams = readOptional(path.join(skillDir, "references", "platform-diagrams.md"));
      if (diagrams) targetParts.push("\n\n# Quy tắc sơ đồ\n", diagrams);
    }
  };

  const parts: string[] = [];
  if (mode === "write") {
    parts.push(
      "Bạn là child viết MỘT lesson Corelia. Toàn bộ ngữ cảnh đã được bơm sẵn bên dưới để hạn chế tool call dư thừa; CHỈ trả về JSON hợp lệ theo schema Output của lesson (không bọc giải thích thừa).\n\n",
    );
    appendWriteRoleRules(parts);
    if (frameMd) parts.push("\n\n# Khung chuẩn frame.md\n", frameMd);
    parts.push("\n\n# Lesson Context JSON\n```json\n", ctxOut.stdout.trim(), "\n```\n");
  } else if (mode === "review") {
    const common = readOptional(path.join(skillDir, "roles", "06-lesson-review", "common.md"));
    const specific = readOptional(path.join(skillDir, "roles", "06-lesson-review", roleFile));
    const lessonJsonRaw = readOptional(path.join(courseDir, "lessons", `${lessonId}.json`));
    const verificationMd = readOptional(path.join(courseDir, "verification", `${lessonId}.md`));
    const prevReview = readOptional(path.join(courseDir, "reviews", `${lessonId}.json`));

    const reviewRound =
      options?.reviewRound ?? countExistingReviewRounds(path.join(courseDir, "reviews"), lessonId) + 1;
    const patchRecordPath = path.join(courseDir, ".cm-cache", `${lessonId}.patch.r${reviewRound}.json`);
    let patchRecord: PatchRecord | null = null;
    if (reviewRound >= 2 && prevReview.trim() && fs.existsSync(patchRecordPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(patchRecordPath, "utf8")) as PatchRecord;
        if (
          parsed &&
          Array.isArray(parsed.changed_fields) &&
          isPlainObj(parsed.before_lesson)
        ) {
          patchRecord = parsed;
        }
      } catch {
        patchRecord = null;
      }
    }

    if (patchRecord) {
      let afterLesson: Record<string, unknown> = {};
      try {
        afterLesson = JSON.parse(lessonJsonRaw) as Record<string, unknown>;
      } catch {
        afterLesson = {};
      }
      const scopedPatchMd = buildScopedPatchSection(
        patchRecord.before_lesson,
        afterLesson,
        patchRecord.changed_fields,
      );
      parts.push(
        `Bạn là child REVIEW MỘT lesson Corelia (vòng ${reviewRound} — ngữ cảnh rút gọn theo patch). Không đọc lại toàn file lesson gốc nếu không cần. Trả về đúng JSON schema đầy đủ của \`reviews/<lesson_id>.json\` để vượt qua \`review-lint.mjs\`.\n\n`,
        `## Chỉ dẫn review vòng ${reviewRound}\n`,
        "- Kết luận rõ từng issue `blocking` trong `previous_review.issues` là đã sửa hay chưa (kể cả khi `location` của issue đó đã đổi hoặc bị xóa sau patch).\n",
        "- Chỉ nêu issue mới nằm trong vùng đã patch bên dưới.\n",
        "- Với các tiêu chí không bị patch chạm tới, chép lại kết quả `checks` tương ứng từ `previous_review`.\n",
        "- Vẫn giữ đầy đủ toàn bộ danh sách `checks` theo đúng loại bài và đúng schema `reviews/<lesson_id>.json`.\n\n",
        "# Role review chung\n",
        common,
        "\n\n# Role review loại bài\n",
        specific,
        "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
        principles,
        "\n",
        writingAndLocale,
        "\n",
        platform,
      );
      if (frameMd) parts.push("\n\n# Khung chuẩn frame.md\n", frameMd);
      parts.push(
        "\n\n# Lesson Context JSON\n```json\n",
        ctxOut.stdout.trim(),
        "\n```\n\n# Verification hiện tại\n",
        verificationMd,
        `\n\n# Phần đã patch (vòng ${reviewRound})\n`,
        scopedPatchMd,
        "\n\n# Review vòng trước (`previous_review`)\n```json\n",
        prevReview.trim(),
        "\n```\n",
      );
    } else {
      parts.push(
        "Bạn là child REVIEW MỘT lesson Corelia. Toàn bộ ngữ cảnh và bài học đã được bơm sẵn bên dưới; KHÔNG cần đọc lại từng file rời. Trả về đúng JSON schema `reviews/<lesson_id>.json`.\n\n",
        "# Role review chung\n",
        common,
        "\n\n# Role review loại bài\n",
        specific,
        "\n\n# Chuẩn nguyên tắc, văn phong & nền tảng\n",
        principles,
        "\n",
        writingAndLocale,
        "\n",
        platform,
      );
      if (frameMd) parts.push("\n\n# Khung chuẩn frame.md\n", frameMd);
      parts.push(
        "\n\n# Lesson Context JSON\n```json\n",
        ctxOut.stdout.trim(),
        "\n```\n\n# Nội dung bài học hiện tại\n```json\n",
        lessonJsonRaw.trim(),
        "\n```\n\n# Verification hiện tại\n",
        verificationMd,
      );
      if (prevReview.trim()) {
        parts.push("\n\n# Review vòng trước (`previous_review`)\n```json\n", prevReview.trim(), "\n```\n");
      }
    }
  } else {
    const lessonJson = readOptional(path.join(courseDir, "lessons", `${lessonId}.json`));
    const verificationMd = readOptional(path.join(courseDir, "verification", `${lessonId}.md`));
    const prevReview = readOptional(path.join(courseDir, "reviews", `${lessonId}.json`));

    parts.push(
      "Bạn đang chạy **PATCH MODE** để sửa lỗi có chủ đích cho MỘT lesson Corelia mà KHÔNG viết lại toàn bộ file. Hãy trả về một JSON object có dạng `{\"patch\": [<op>, ...]}`, trong đó `patch` là mảng JSON Patch (RFC 6902) chứa ít nhất một operation (`op` chỉ dùng `\"add\"`, `\"remove\"`, hoặc `\"replace\"`; `path` là JSON Pointer trỏ tới đúng field cần sửa, ví dụ `/code/blanks/2/feedback`, `/quiz/questions/1/explanation`, `/article/description_markdown`; trường không đổi thì bỏ qua, KHÔNG bọc chuỗi JSON vào field khác).\n",
      "Quy tắc JSON Pointer & mảng: khi sửa một field của phần tử trong mảng (như `practice.checklist_items`, `quiz.questions`, `code.blanks`, `article.diagrams`, `verification_plan`), hãy nhắm trực tiếp JSON Pointer vào field của phần tử đó (ví dụ `/quiz/questions/1/explanation` hoặc `/practice/checklist_items/-` để thêm cuối mảng), **KHÔNG** chép lại toàn bộ mảng. Escape `/` thành `~1` và `~` thành `~0` trong tên key nếu có. Khi `add` phần tử mảng mới phải truyền object đầy đủ mọi field bắt buộc; không `remove` hoặc gán `null` cho các field bắt buộc của bài học.\n",
      "Lưu ý hội tụ: kiểm tra lại riêng toàn bộ câu và đoạn vừa thêm hoặc viết lại — bảo đảm không đưa vào thuật ngữ, cú pháp, ký hiệu mới chưa giải thích tại lần xuất hiện đầu và mọi phát biểu mới đều có nguồn trong Lesson Context JSON hoặc kết quả chạy thật.\n\n",
    );
    if (extraErrors.length > 0) {
      parts.push("# Lỗi máy móc cần sửa ngay\n");
      for (const e of extraErrors) parts.push(`- ${e}\n`);
      parts.push("\n");
    }
    if (prevReview.trim()) {
      parts.push("# Review blocking/issues cần sửa\n```json\n", prevReview.trim(), "\n```\n\n");
    }
    parts.push("# Verification hiện tại\n", verificationMd, "\n\n");
    appendWriteRoleRules(parts);
    if (frameMd) parts.push("\n\n# Khung chuẩn frame.md\n", frameMd);
    parts.push(
      "\n\n# Lesson Context JSON\n```json\n",
      ctxOut.stdout.trim(),
      "\n```\n\n# Lesson JSON hiện tại\n```json\n",
      lessonJson.trim(),
      "\n```\n",
    );
  }

  const prompt = parts.join("");
  const cacheDir = path.join(courseDir, ".cm-cache");
  fs.mkdirSync(cacheDir, { recursive: true });
  const bundlePath = path.join(cacheDir, `${lessonId}.${mode}.md`);
  fs.writeFileSync(bundlePath, prompt, "utf8");

  return {
    slug,
    lesson_id: lessonId,
    lesson_type: lessonType,
    mode,
    bundle_path: bundlePath,
    chars: prompt.length,
    prompt,
  };
}
