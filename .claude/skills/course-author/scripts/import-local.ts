// Script import khóa học vào Supabase LOCAL stack qua Deno.
// Tái hiện đầy đủ hành vi kiểm chứng của Studio: validateLesson, validateQuestion, validateResources, checkDiagram, renderDiagramPng.
// Chỉ nhắm stack local (http://127.0.0.1:54321 và container supabase_db_corelia-app).
// Chạy: SERVICE_KEY=<local_service_role> deno run -A --no-config import-local.ts <thư-mục-khóa> [--dry-run]
import * as path from "jsr:@std/path@1";
import { getStuckLessons } from "./course-status-lib.mjs";
import { checkProvenance, formatProvenanceProblems } from "./provenance-lib.mjs";
import { validateCoverLabel } from "../../course-planner/scripts/constants.mjs";
import {
  appCoverPath,
  COVER_BUCKET,
  renderCoverPng,
} from "../../../../supabase/functions/corelia-api/studio/cover.tsx";
import {
  filterCurriculumByProducedPhases,
  planLocaleBackfill,
  planPhasedImport,
  resolveLocalSupabaseServiceKey,
} from "./import-plan-lib.mjs";
import {
  resolveCascadingStuckLessons,
  buildRelabeler,
  computeLabels,
  normalizeContentLocale,
  relabelObject,
} from "./labels-lib.mjs";
import {
  lintLocalizedCourseMeta,
  lintLocalizedLesson,
  SUPPORTED_LOCALES,
} from "./localize-lint.mjs";
import {
  checkDiagram,
  layoutIssues,
  wordingIssues,
  LESSON_DIAGRAM_WIDTH,
  type Diagram,
} from "../../../../supabase/functions/corelia-api/studio/diagram.ts";
import {
  appImagePath,
  diagramFile,
  publishMarkdown,
  renderDiagramPng,
  setFontResolver,
} from "../../../../supabase/functions/corelia-api/studio/diagram_render.ts";
import {
  validateLesson,
  validateQuestion,
  validateResources,
} from "../../../../supabase/functions/corelia-api/studio/lesson_ports.ts";
import { acquireLock, lockDir } from "../../course-planner/scripts/lock.mjs";

const rawArgs = Deno.args.filter((a) => !a.startsWith("--"));
const exportBundle = Deno.args.includes("--export-bundle");
const isDryRun = Deno.args.includes("--dry-run");
const hasNoLocalesFlag = Deno.args.includes("--no-locales");
if (Deno.args.includes("--locales")) {
  throw new Error("Dùng --locales=<vi,ja,...> (hoặc --no-locales) thay vì --locales tách rời.");
}
const localesFlagArg = Deno.args.find((a) => a.startsWith("--locales="));
if (hasNoLocalesFlag && localesFlagArg !== undefined) {
  throw new Error("Không thể dùng đồng thời --no-locales và --locales=...");
}
const targetDir = rawArgs[0] ? path.resolve(rawArgs[0]) : Deno.cwd();
const scriptDir = path.dirname(path.fromFileUrl(import.meta.url));
const repoRoot = path.resolve(scriptDir, "..", "..", "..", "..");

// Resolve CJK fonts locally for diagram rendering (custom dir -> bundled studio fonts -> OS fonts)
const LOCAL_CJK_FONT_CANDIDATES: Record<string, Array<{ file: string; family: string }>> = {
  "zh-CN": [
    { file: "NotoSansSC.ttf", family: "Noto Sans SC" },
    { file: "NotoSansSC-Regular.ttf", family: "Noto Sans SC" },
    { file: "C:/Windows/Fonts/msyh.ttc", family: "Microsoft YaHei" },
    { file: "C:/Windows/Fonts/simsun.ttc", family: "SimSun" },
    { file: "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", family: "Noto Sans CJK SC" },
    { file: "/System/Library/Fonts/PingFang.ttc", family: "PingFang SC" },
  ],
  "zh-TW": [
    { file: "NotoSansTC.ttf", family: "Noto Sans TC" },
    { file: "NotoSansTC-Regular.ttf", family: "Noto Sans TC" },
    { file: "C:/Windows/Fonts/msjh.ttc", family: "Microsoft JhengHei" },
    { file: "C:/Windows/Fonts/mingliub.ttc", family: "PMingLiU" },
    { file: "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", family: "Noto Sans CJK TC" },
    { file: "/System/Library/Fonts/PingFang.ttc", family: "PingFang TC" },
  ],
  ko: [
    { file: "NotoSansKR.ttf", family: "Noto Sans KR" },
    { file: "NotoSansKR-Regular.ttf", family: "Noto Sans KR" },
    { file: "C:/Windows/Fonts/malgun.ttf", family: "Malgun Gothic" },
    { file: "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", family: "Noto Sans CJK KR" },
    { file: "/System/Library/Fonts/AppleSDGothicNeo.ttc", family: "Apple SD Gothic Neo" },
  ],
  ja: [
    { file: "NotoSansJP.ttf", family: "Noto Sans JP" },
    { file: "NotoSansJP-Regular.ttf", family: "Noto Sans JP" },
    { file: "C:/Windows/Fonts/YuGothR.ttc", family: "Yu Gothic" },
    { file: "C:/Windows/Fonts/meiryo.ttc", family: "Meiryo" },
    { file: "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", family: "Noto Sans CJK JP" },
    { file: "/System/Library/Fonts/Hiragino Sans W3.ttc", family: "Hiragino Sans" },
  ],
};

setFontResolver(async (locale: string) => {
  const candidates = LOCAL_CJK_FONT_CANDIDATES[locale];
  if (!candidates) return null;
  const searchDirs = [
    Deno.env.get("CORELIA_CJK_FONTS_DIR"),
    path.join(repoRoot, "supabase", "functions", "corelia-api", "studio", "assets", "fonts"),
  ].filter((d): d is string => Boolean(d && d.trim()));

  for (const cand of candidates) {
    const resolvedPaths = path.isAbsolute(cand.file)
      ? [cand.file]
      : searchDirs.map((d) => path.join(d, cand.file));
    for (const p of resolvedPaths) {
      try {
        const buffer = await Deno.readFile(p);
        return { buffer, family: cand.family };
      } catch {
        // try next candidate
      }
    }
  }
  return null;
});

// Chặn import khi có file output không do cm ghi hoặc bị sửa sau lần cm ghi gần nhất (provenance.jsonl)
const provenanceCheck = checkProvenance(targetDir);
if (!provenanceCheck.ok) {
  console.error(`Không import: kiểm provenance của ${targetDir} chưa đạt:`);
  for (const prob of formatProvenanceProblems(provenanceCheck, path.basename(targetDir))) {
    console.error(`  - ${prob}`);
  }
  Deno.exit(1);
}
for (const m of provenanceCheck.manual) {
  console.log(`[provenance] sửa tay đã duyệt: ${m.path} (${m.reason})`);
}

// Tự động xác định danh sách bài bị kẹt bằng logic chung với course-status.mjs (mọi bài không ở trạng thái "đạt")
let autoStuckLessons: string[];
try {
  autoStuckLessons = getStuckLessons(targetDir);
} catch (err: any) {
  console.error(`Không thể xác định trạng thái bài học từ ${targetDir}: ${err.message}`);
  Deno.exit(1);
}
const stuckLessonSet = new Set<string>(autoStuckLessons);

// Cờ CLI --stuck-lessons=<id1,id2> nếu có thì cộng thêm vào danh sách, không thay thế
const stuckArg = Deno.args.find((a) => a.startsWith("--stuck-lessons="))?.slice("--stuck-lessons=".length);
if (stuckArg) {
  const cliStuckLessons = stuckArg.split(",").map((s) => s.trim()).filter(Boolean);
  for (const id of cliStuckLessons) {
    stuckLessonSet.add(id);
  }
}

let serviceKey = Deno.env.get("SERVICE_KEY");

if (!exportBundle && !isDryRun && !serviceKey) {
  serviceKey = await resolveLocalSupabaseServiceKey({
    repoRoot,
    envServiceKey: serviceKey,
    existsSync: undefined,
    platform: Deno.build.os === "windows" ? "win32" : Deno.build.os,
    targetDir,
    runCommand: async (cli: string, args: string[]) => {
      const cmd = new Deno.Command(cli, {
        args,
        stdout: "piped",
        stderr: "piped",
      });
      const output = await cmd.output();
      return {
        ok: output.success,
        stdout: output.success ? new TextDecoder().decode(output.stdout) : "",
      };
    },
  });
}

const read = async (relPath: string) => {
  const p = path.join(targetDir, relPath);
  try {
    return JSON.parse(await Deno.readTextFile(p));
  } catch (err: any) {
    throw new Error(`Lỗi đọc file ${relPath}: ${err.message}`);
  }
};

const readOptional = async (relPath: string): Promise<Record<string, unknown> | null> => {
  const p = path.join(targetDir, relPath);
  try {
    return JSON.parse(await Deno.readTextFile(p)) as Record<string, unknown>;
  } catch {
    return null;
  }
};

const handoff = await readOptional("handoff.json");
const isPhasedMode = Array.isArray(handoff?.phases) && handoff.phases.length > 0;

const brief = await read("brief.json");
const curriculum = await read("curriculum.json");
const finalAssignment = isPhasedMode
  ? await readOptional("final_assignment.json")
  : await read("final_assignment.json");
let research: any = { videos: [] };
try {
  research = await read("research.json");
} catch {}

// Quản lý courseId: đọc course_id.txt khi có; chế độ phased chỉ ghi sau khi kiểm DB thành công
let courseId: string;
let hasCourseIdFile = false;
const courseIdFile = path.join(targetDir, exportBundle ? "app-import-source-id.txt" : "course_id.txt");
try {
  const rawId = (await Deno.readTextFile(courseIdFile)).trim();
  if (!rawId) throw new Error("empty");
  courseId = rawId;
  hasCourseIdFile = true;
} catch {
  courseId = crypto.randomUUID();
  if (exportBundle) {
    try {
      await Deno.writeTextFile(courseIdFile, courseId + "\n", { createNew: true });
    } catch (error) {
      if (!(error instanceof Deno.errors.AlreadyExists)) throw error;
      courseId = (await Deno.readTextFile(courseIdFile)).trim();
    }
  } else if (!isPhasedMode && !isDryRun) {
    await Deno.writeTextFile(courseIdFile, courseId + "\n");
  }
}

const quote = (val: unknown) => `'${String(val ?? "").replaceAll("'", "''")}'`;
const json = (val: unknown) => `${quote(JSON.stringify(val))}::jsonb`;

type Data = Record<string, unknown>;
type SectionRow = { id: string; sort_order: number; data: Data };
type LessonRow = SectionRow & { section_id: string; published: boolean };
type QuestionRow = SectionRow & { lesson_id: string };
type LocaleRow = { locale: string; data: Data };
type SectionLocaleRow = LocaleRow & { section_id: string };
type LessonLocaleRow = LocaleRow & { lesson_id: string };

const sectionSql = (r: SectionRow) => `(${quote(courseId)},${quote(r.id)},${r.sort_order},${json(r.data)})`;
const lessonSql = (r: LessonRow) => `(${quote(courseId)},${quote(r.id)},${quote(r.section_id)},${r.sort_order},${json(r.data)},${r.published})`;
const questionSql = (r: QuestionRow) => `(${quote(r.id)},${quote(courseId)},${quote(r.lesson_id)},${r.sort_order},${json(r.data)})`;
const courseLocaleSql = (r: LocaleRow) => `(${quote(courseId)},${quote(r.locale)},${json(r.data)})`;
const sectionLocaleSql = (r: SectionLocaleRow) => `(${quote(courseId)},${quote(r.section_id)},${quote(r.locale)},${json(r.data)})`;
const lessonLocaleSql = (r: LessonLocaleRow) => `(${quote(courseId)},${quote(r.lesson_id)},${quote(r.locale)},${json(r.data)})`;

// Bước practice có thể kèm snippet {language, code}: dựng thành code fence, dùng fence dài hơn mọi dãy backtick trong code.
const renderSnippet = (snippet: any, lessonId: string, stepNo: number): string => {
  if (typeof snippet?.language !== "string" || !snippet.language.trim() || typeof snippet?.code !== "string" || !snippet.code.trim()) {
    throw new Error(`${lessonId}: bước ${stepNo}: snippet phải có language và code là chuỗi không rỗng`);
  }
  const longest = Math.max(0, ...(snippet.code.match(/`+/g) ?? []).map((m: string) => m.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `${fence}${snippet.language.trim()}\n${snippet.code.replace(/\n+$/, "")}\n${fence}`;
};

const PRACTICE_LABELS: Record<
  string,
  {
    sectionHeading: string;
    stepPrefix: string;
    doLabel: string;
    expectLabel: string;
    recordLabel: string;
    errorsLabel: string;
  }
> = {
  vi: {
    sectionHeading: "Các bước",
    stepPrefix: "Bước",
    doLabel: "Làm:",
    expectLabel: "Bạn sẽ thấy:",
    recordLabel: "Ghi vào ghi chú:",
    errorsLabel: "Lỗi hay gặp:",
  },
  en: {
    sectionHeading: "Steps",
    stepPrefix: "Step",
    doLabel: "Do:",
    expectLabel: "You will see:",
    recordLabel: "Note to record:",
    errorsLabel: "Common errors:",
  },
  ja: {
    sectionHeading: "手順",
    stepPrefix: "ステップ",
    doLabel: "手順:",
    expectLabel: "確認結果:",
    recordLabel: "メモに記録:",
    errorsLabel: "よくあるエラー:",
  },
  ko: {
    sectionHeading: "단계",
    stepPrefix: "단계",
    doLabel: "실행:",
    expectLabel: "예상 결과:",
    recordLabel: "메모 기록:",
    errorsLabel: "자주 발생하는 오류:",
  },
  "zh-CN": {
    sectionHeading: "步骤",
    stepPrefix: "步骤",
    doLabel: "操作:",
    expectLabel: "预期输出:",
    recordLabel: "记录要点:",
    errorsLabel: "常见错误:",
  },
  "zh-TW": {
    sectionHeading: "步驟",
    stepPrefix: "步驟",
    doLabel: "操作:",
    expectLabel: "預期結果:",
    recordLabel: "記錄要點:",
    errorsLabel: "常見錯誤:",
  },
  es: {
    sectionHeading: "Pasos",
    stepPrefix: "Paso",
    doLabel: "Haz esto:",
    expectLabel: "Verás:",
    recordLabel: "Anota:",
    errorsLabel: "Errores comunes:",
  },
};

function hasVerifiedCaptionProof(ev: any): boolean {
  return Boolean(
    ev &&
      typeof ev === "object" &&
      (Number(ev.cue_count) > 0 ||
        (typeof ev.cue_text_sha256 === "string" && ev.cue_text_sha256.trim().length > 0)),
  );
}

function resolveVerifiedSubtitleLocales(canonVideo: any, researchVideo: any): string[] {
  const verified = new Set<string>();
  const addLoc = (raw: unknown) => {
    if (typeof raw !== "string" || !raw.trim()) return;
    const norm = normalizeContentLocale(raw, "");
    if (norm && SUPPORTED_LOCALES.includes(norm)) verified.add(norm);
  };
  addLoc(canonVideo?.caption_evidence?.language);
  addLoc(researchVideo?.caption_evidence?.language);
  if (Array.isArray(researchVideo?.subtitle_locales)) {
    for (const l of researchVideo.subtitle_locales) addLoc(l);
  }
  let hasVerifiedEvidence =
    hasVerifiedCaptionProof(canonVideo?.caption_evidence) ||
    hasVerifiedCaptionProof(researchVideo?.caption_evidence);
  const normSec = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
  const targetStart = normSec(canonVideo?.start_seconds);
  const targetEnd = normSec(canonVideo?.end_seconds);
  if (Array.isArray(researchVideo?.segments)) {
    for (const seg of researchVideo.segments) {
      const segStart = normSec(seg?.start_seconds ?? seg?.caption_evidence?.start_seconds);
      const segEnd = normSec(seg?.end_seconds ?? seg?.caption_evidence?.end_seconds);
      const evStart = normSec(seg?.caption_evidence?.start_seconds ?? seg?.start_seconds);
      const evEnd = normSec(seg?.caption_evidence?.end_seconds ?? seg?.end_seconds);
      if (
        (segStart === targetStart && segEnd === targetEnd) ||
        (evStart === targetStart && evEnd === targetEnd)
      ) {
        addLoc(seg?.caption_evidence?.language);
        addLoc(seg?.language);
        if (hasVerifiedCaptionProof(seg?.caption_evidence)) hasVerifiedEvidence = true;
      }
    }
  }
  if (verified.size === 0 && hasVerifiedEvidence) {
    addLoc(researchVideo?.language ?? "en");
  }
  return Array.from(verified);
}

function buildPracticeMarkdownAndCopy(
  items: any[],
  canonicalItems: any[],
  locale: string,
  lessonId: string,
): {
  stepsMarkdownSuffix: string;
  checklistConfigItems: Array<{ id: string; label: string }>;
  practiceCopy: Record<string, { title?: string; label?: string }>;
} {
  const lbl = PRACTICE_LABELS[locale] ?? PRACTICE_LABELS.en;
  if (!Array.isArray(canonicalItems) || canonicalItems.length === 0) {
    return { stepsMarkdownSuffix: "", checklistConfigItems: [], practiceCopy: {} };
  }
  const checklistConfigItems: Array<{ id: string; label: string }> = [];
  const practiceCopy: Record<string, { title?: string; label?: string }> = {};
  const locById = new Map<string, any>(
    (items ?? []).filter((x: any) => x && typeof x.id === "string" && x.id.trim()).map((x: any) => [x.id, x]),
  );

  const steps = canonicalItems
    .map((canonStep: any, index: number) => {
      const stepId = String(canonStep?.id ?? `step-${index + 1}`);
      const s = items === canonicalItems ? canonStep : (locById.get(stepId) ?? items?.[index]);
      if (!s) {
        throw new Error(`${lessonId}: thiếu bước thực hành id="${stepId}" trong bản địa hóa`);
      }
      const label = `${lbl.stepPrefix} ${index + 1}: ${s.title ?? s.action}`;
      checklistConfigItems.push({ id: stepId, label });
      practiceCopy[stepId] = { ...(s.title ? { title: String(s.title) } : {}), label };
      return [
        `### ${label}`,
        `**${lbl.doLabel}** ${s.action}`,
        ...(canonStep?.snippet ? [renderSnippet(canonStep.snippet, lessonId, index + 1)] : []),
        `**${lbl.expectLabel}** ${s.expected}`,
        ...(s.record ? [`**${lbl.recordLabel}** ${s.record}`] : []),
        ...((s.common_errors ?? []).length
          ? [[`**${lbl.errorsLabel}**`, ...s.common_errors.map((e: string) => `- ${e}`)].join("\n")]
          : []),
      ].join("\n\n");
    })
    .join("\n\n");

  return {
    stepsMarkdownSuffix: `\n\n## ${lbl.sectionHeading}\n\n${steps}`,
    checklistConfigItems,
    practiceCopy,
  };
}

const primaryLocale = normalizeContentLocale(brief?.language, "vi");

let explicitCliLocales: string[] | null = null;
if (localesFlagArg !== undefined) {
  const rawList = localesFlagArg
    .slice("--locales=".length)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (rawList.length === 0) {
    throw new Error("Cờ --locales= không được rỗng (dùng --no-locales để bỏ qua bản dịch).");
  }
  const parsed: string[] = [];
  for (const item of rawList) {
    const norm = normalizeContentLocale(item, "");
    if (!norm || !SUPPORTED_LOCALES.includes(norm)) {
      throw new Error(`Locale không hợp lệ trong --locales=: '${item}'. Hỗ trợ: ${SUPPORTED_LOCALES.join(", ")}`);
    }
    if (norm !== primaryLocale && !parsed.includes(norm)) {
      parsed.push(norm);
    }
  }
  if (parsed.length === 0) {
    throw new Error(`--locales= chỉ chứa ngôn ngữ chính '${primaryLocale}', không có locale dịch đích.`);
  }
  explicitCliLocales = parsed.sort();
}

let configuredBriefTargets: Set<string> | null = null;
if (brief?.target_locales !== undefined && brief?.target_locales !== null) {
  if (!Array.isArray(brief.target_locales)) {
    throw new Error("brief.target_locales phải là mảng mã ngôn ngữ hoặc null.");
  }
  configuredBriefTargets = new Set<string>();
  for (const item of brief.target_locales) {
    const raw = typeof item === "string" ? item.trim() : "";
    const norm = raw ? normalizeContentLocale(raw, "") : "";
    if (!norm || !SUPPORTED_LOCALES.includes(norm)) {
      throw new Error(`Locale không hợp lệ trong brief.target_locales: '${String(item)}'.`);
    }
    if (norm !== primaryLocale) configuredBriefTargets.add(norm);
  }
}

// Discover target localized directories under locales/<locale>/ containing course.json
const discoveredTargetLocales: string[] = [];
const localesRootDir = path.join(targetDir, "locales");
if (!hasNoLocalesFlag) {
  if (explicitCliLocales !== null) {
    for (const loc of explicitCliLocales) {
      try {
        await Deno.stat(path.join(localesRootDir, loc, "course.json"));
      } catch {
        throw new Error(`Thiếu locales/${loc}/course.json theo yêu cầu --locales=.`);
      }
      discoveredTargetLocales.push(loc);
    }
  } else {
    try {
      for await (const entry of Deno.readDir(localesRootDir)) {
        if (!entry.isDirectory) continue;
        if (!SUPPORTED_LOCALES.includes(entry.name) || entry.name === primaryLocale) continue;
        if (configuredBriefTargets !== null && !configuredBriefTargets.has(entry.name)) continue;
        try {
          await Deno.stat(path.join(localesRootDir, entry.name, "course.json"));
          discoveredTargetLocales.push(entry.name);
        } catch {
          // ignore incomplete locale directory
        }
      }
    } catch {
      // no locales/ directory — single-locale course
    }
  }
}
discoveredTargetLocales.sort();
const supportedLocales = [primaryLocale, ...discoveredTargetLocales];

const execSql = async (sql: string): Promise<string> => {
  const proc = new Deno.Command("docker", {
    args: ["exec", "-i", "supabase_db_corelia-app", "psql", "-U", "postgres", "-v", "ON_ERROR_STOP=1", "-At"],
    stdin: "piped",
    stdout: "piped",
    stderr: "piped",
  }).spawn();
  const writer = proc.stdin.getWriter();
  await writer.write(new TextEncoder().encode(sql));
  await writer.close();
  const result = await proc.output();
  if (!result.success) throw new Error(new TextDecoder().decode(result.stderr));
  return new TextDecoder().decode(result.stdout).trim();
};

const overlayDiagramStem = (id: string) =>
  id.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "x";

// Keep English overlay diagrams distinct from legacy Vietnamese suffix-less PNGs
function overlayDiagramFile(lessonId: string, diagramId: string, locale: string): string {
  if (locale === "en" && primaryLocale !== "en") {
    const locSuffix = "_en";
    const maxBase = Math.max(1, 60 - locSuffix.length);
    const base =
      `${overlayDiagramStem(lessonId)}-${overlayDiagramStem(diagramId)}`.slice(0, maxBase).replace(/-+$/, "") || "x";
    return `${base}${locSuffix}.png`;
  }
  return diagramFile(lessonId, diagramId, locale);
}

function publishOverlayMarkdown(markdown: string, cId: string, lessonId: string, locale: string): string {
  return markdown.replace(
    /(!\[[^\]]*\]\()diagram:([^)\s]+)\)/g,
    (_m, head: string, id: string) => `${head}/lesson-image/${cId}/${overlayDiagramFile(lessonId, id, locale)})`,
  );
}

const buildLessonArtifacts = async (
  cl: any,
  sectionId: string,
  sortOrder: number,
  rec: any,
  relabelText: (s: string) => string,
  effectiveStuckSet: Set<string>,
) => {
  const localImages: { path: string; bytes: Uint8Array }[] = [];
  const localQuestions: QuestionRow[] = [];
  const localDiagramHints: { lesson_id: string; diagram_id: string; hints: string[] }[] = [];

  // 1. Kiểm tra tài nguyên bổ trợ (resources + suggested_videos)
  const resources = [...(rec.resources ?? [])];
  for (const id of rec.suggested_videos ?? []) {
    const v = research.videos?.find((item: any) => item.video_id === id);
    if (!v) throw new Error(`Video ${id} not found in research`);
    const title = String(v.title).split(" | ")[0];
    resources.push({
      title: `Video: ${title} — ${v.channel}`,
      url: `https://www.youtube.com/watch?v=${id}`,
    });
  }
  const resErrors = validateResources(resources);
  if (resErrors.length) throw new Error(`${cl.lesson_id}: resources: ${resErrors.join(", ")}`);

  // 2. Dựng markdown bài học
  let markdown =
    rec.article?.description_markdown ??
    rec.video?.description_markdown ??
    rec.practice?.instructions_markdown ??
    rec.code?.instructions ??
    "";

  let canonicalChecklistConfigItems: Array<{ id: string; label: string }> = [];
  if (cl.type === "practice" && rec.practice?.checklist_items?.length) {
    const builtPractice = buildPracticeMarkdownAndCopy(
      rec.practice.checklist_items,
      rec.practice.checklist_items,
      primaryLocale,
      cl.lesson_id,
    );
    markdown += builtPractice.stepsMarkdownSuffix;
    canonicalChecklistConfigItems = builtPractice.checklistConfigItems;
  }

  // 3. Kiểm tra và render sơ đồ theo primaryLocale
  for (const diagram of rec.article?.diagrams ?? []) {
    const spec: Diagram = {
      title: "",
      nodes: (diagram.nodes ?? []).map((n: any) => ({ shape: "box", ...n })),
      edges: (diagram.edges ?? []).map((e: any) => ({ style: "solid", label: "", crossed: false, ...e })),
    };
    const blockingIssues = [
      ...new Set([
        ...checkDiagram(spec),
        ...checkDiagram(spec, { targetWidth: LESSON_DIAGRAM_WIDTH }),
      ]),
    ];
    if (blockingIssues.length) throw new Error(`${cl.lesson_id}/${diagram.id}: sơ đồ không hợp lệ: ${blockingIssues.join("; ")}`);
    const hints = [
      ...new Set([
        ...layoutIssues(spec),
        ...wordingIssues(spec),
      ]),
    ];
    if (hints.length) {
      localDiagramHints.push({
        lesson_id: cl.lesson_id,
        diagram_id: diagram.id,
        hints,
      });
    }
    const pngBytes = await renderDiagramPng(spec, primaryLocale, undefined, { targetWidth: LESSON_DIAGRAM_WIDTH });
    localImages.push({
      path: appImagePath(courseId, diagramFile(cl.lesson_id, diagram.id, primaryLocale)),
      bytes: pngBytes,
    });
  }

  // 4. Chuẩn bị payload bài học
  const data: Record<string, unknown> = {
    title: rec.title,
    short_description: rec.short_description,
    description_markdown: publishMarkdown(markdown, courseId, cl.lesson_id, primaryLocale),
    resources,
    lesson_format: cl.type,
    duration_seconds: rec.duration_seconds ?? 600,
  };

  if (cl.type === "video" && rec.video) {
    const researchVideo = research.videos?.find((v: any) => v.video_id === rec.video.video_id);
    const videoPrimaryLocale = normalizeContentLocale(researchVideo?.language ?? "en", "en");
    const verifiedSubs = resolveVerifiedSubtitleLocales(rec.video, researchVideo);
    Object.assign(data, {
      youtube_url: rec.video.youtube_url,
      youtube_start_seconds: rec.video.start_seconds,
      youtube_end_seconds: rec.video.end_seconds > 0 ? rec.video.end_seconds : null,
      video_primary_locale: videoPrimaryLocale,
      has_subtitle: verifiedSubs.length > 0,
      subtitle_locales: verifiedSubs,
    });
  }

  if (cl.type === "quiz") {
    data.quiz_config = {
      passing_ratio: (cl.pass_threshold ?? 60) / 100,
      allow_retry: true,
    };
  }

  if (cl.type === "practice" && canonicalChecklistConfigItems.length > 0) {
    data.practice_config = {
      mode: "checklist",
      revision: 1,
      checklist_items: canonicalChecklistConfigItems,
    };
  }

  if (cl.type === "code_exercise" && rec.code) {
    const code = rec.code;
    const base = {
      schema_version: 1,
      revision: 1,
      language: code.language,
      file: { path: code.file_path, starter_source: code.starter_source },
      reference_solution: code.reference_solution,
      hints: code.hints,
      mode: code.mode,
    };
    data.code_exercise_config =
      code.mode === "fill"
        ? { ...base, blanks: code.blanks }
        : { ...base, tests: (code.tests ?? []).map((t: any) => ({ ...t, type: t.type ?? t.kind })) };
  }

  if (cl.purpose === "final_check") data.is_final_check = true;

  const isLessonPublished = !effectiveStuckSet.has(cl.lesson_id);
  const finalData = isLessonPublished ? relabelObject(data, relabelText) : data;

  // 5. Validate bài học qua schema cổng Studio
  const problems = validateLesson(finalData);
  if (problems.length) {
    throw new Error(`${cl.lesson_id}: validateLesson: ${JSON.stringify(problems)}`);
  }

  const lessonRow: LessonRow = {
    id: cl.lesson_id, section_id: sectionId, sort_order: sortOrder, data: finalData, published: isLessonPublished,
  };

  // 6. Validate và chuẩn bị câu hỏi trắc nghiệm (bắt buộc options là object có id để hỗ trợ question_copy)
  for (const [qIndex, q] of (rec.quiz?.questions ?? []).entries()) {
    const options = Array.isArray(q.options) ? q.options : [];
    if (options.some((o: any) => !o || typeof o !== "object" || typeof o.id !== "string" || !o.id.trim() || typeof o.text !== "string")) {
      throw new Error(`${cl.lesson_id} q${qIndex + 1}: options phải là object { id, text } để hỗ trợ đa ngôn ngữ`);
    }
    const questionId = `${courseId}-${cl.lesson_id}-q${qIndex + 1}`.toLowerCase();
    let question = {
      id: questionId,
      type: "mcq" as const,
      question: q.prompt,
      options,
      correct_index: q.correct_index,
      explanation: q.explanation,
      locale: primaryLocale,
    };
    if (isLessonPublished) {
      question = relabelObject(question, relabelText);
    }
    const qIssues = validateQuestion(question);
    if (qIssues.length) {
      throw new Error(`${cl.lesson_id} q${qIndex + 1}: validateQuestion: ${qIssues.join(", ")}`);
    }
    localQuestions.push({ id: question.id, lesson_id: cl.lesson_id, sort_order: qIndex, data: question });
  }

  return { lessonRow, localQuestions, localImages, localDiagramHints };
};

const FORBIDDEN_COURSE_LOCALE_KEYS = [
  "instructors",
  "has_certificate",
  "final_assignment_fields",
  "owner_type",
  "co_instructor_permissions",
  "published",
  "archived_at",
] as const;

const FORBIDDEN_LESSON_LOCALE_KEYS = [
  "lesson_format",
  "quiz_config",
  "practice_config",
  "code_exercise_config",
  "published",
  "archived_at",
] as const;

const buildLocaleImportArtifacts = async ({
  validationCurriculum,
  validationFinalAssignment,
  curriculumForLabels,
  writeFinalAssignment,
  localesToProcess,
  getSectionsForLocale,
  getLessonsForLocale,
  rawLessonsMap,
  effectiveStuckSet,
}: {
  validationCurriculum: any;
  validationFinalAssignment: any;
  curriculumForLabels: any;
  writeFinalAssignment: boolean;
  localesToProcess: string[];
  getSectionsForLocale: (loc: string) => Array<{ module_id: string }>;
  getLessonsForLocale: (loc: string) => Array<{ cl: any }>;
  rawLessonsMap: Map<string, any>;
  effectiveStuckSet: Set<string>;
}) => {
  const courseLocaleRows: LocaleRow[] = [];
  const sectionLocaleRows: SectionLocaleRow[] = [];
  const lessonLocaleRows: LessonLocaleRow[] = [];
  const localeImages: { path: string; bytes: Uint8Array }[] = [];
  const localeDiagramHints: { locale: string; lesson_id: string; diagram_id: string; hints: string[] }[] = [];

  if (localesToProcess.length === 0) {
    return { courseLocaleRows, sectionLocaleRows, lessonLocaleRows, localeImages, localeDiagramHints };
  }

  const nowIso = exportBundle ? undefined : new Date().toISOString();
  const targetOutcomeCount = Array.isArray(curriculumForLabels?.outcomes) ? curriculumForLabels.outcomes.length : 0;

  for (const loc of localesToProcess) {
    const validLabels = new Set<string>(
      Object.values(computeLabels(curriculumForLabels, { locale: loc }).lessons),
    );
    // Reject importing a locale while any committed module review in that locale is still needs_fix
    for (const mod of curriculumForLabels?.modules ?? []) {
      const reviewRec = await readOptional(`locales/${loc}/reviews/${mod.module_id}.json`);
      if (reviewRec && reviewRec.verdict === "needs_fix") {
        throw new Error(
          `locales/${loc}/reviews/${mod.module_id}.json vẫn ở trạng thái needs_fix; sửa xong mới được import.`,
        );
      }
    }

    const locCourse = await read(`locales/${loc}/course.json`);
    const metaErrors = lintLocalizedCourseMeta(validationCurriculum, validationFinalAssignment, locCourse, loc, {
      validLabels,
      requireDeclaredLocale: true,
    });
    if (metaErrors.length > 0) {
      throw new Error(`locales/${loc}/course.json không hợp lệ:\n${metaErrors.join("\n")}`);
    }
    const locRelabelText = buildRelabeler(curriculumForLabels, effectiveStuckSet, { locale: loc });

    const c = locCourse.course;
    const courseLocaleData: Record<string, unknown> = {
      title: c.title,
      short_description: c.short_description,
      description: c.description,
      learning_outcomes: (c.learning_outcomes ?? []).slice(0, targetOutcomeCount),
      updated_at: nowIso,
    };
    if (writeFinalAssignment && validationFinalAssignment && c.final_assignment_title) {
      courseLocaleData.final_assignment_title = c.final_assignment_title;
      courseLocaleData.final_assignment_description = c.final_assignment_description;
      courseLocaleData.final_assignment_instructions = c.final_assignment_instructions;
    }
    for (const k of FORBIDDEN_COURSE_LOCALE_KEYS) delete courseLocaleData[k];
    courseLocaleRows.push({ locale: loc, data: courseLocaleData });

    const locSectionsById = new Map<string, any>((locCourse.sections ?? []).map((s: any) => [s.module_id, s]));
    for (const sec of getSectionsForLocale(loc)) {
      const lSec = locSectionsById.get(sec.module_id);
      if (!lSec) {
        throw new Error(`locales/${loc}/course.json thiếu section "${sec.module_id}"`);
      }
      const secLocaleData = {
        title: locRelabelText(lSec.title),
        description: locRelabelText(lSec.description),
        updated_at: nowIso,
      };
      sectionLocaleRows.push({ section_id: sec.module_id, locale: loc, data: secLocaleData });
    }

    for (const { cl } of getLessonsForLocale(loc)) {
      const canonRec = rawLessonsMap.get(cl.lesson_id);
      const locRec = await read(`locales/${loc}/lessons/${cl.lesson_id}.json`);
      const lessonErrs = lintLocalizedLesson(canonRec, locRec, loc, { validLabels });
      if (lessonErrs.length > 0) {
        throw new Error(`locales/${loc}/lessons/${cl.lesson_id}.json không hợp lệ:\n${lessonErrs.join("\n")}`);
      }

      const locResources = [...(locRec.resources ?? [])];
      for (const vid of canonRec.suggested_videos ?? []) {
        const v = research.videos?.find((item: any) => item.video_id === vid);
        if (v) {
          const title = String(v.title).split(" | ")[0];
          locResources.push({
            title: `Video: ${title} — ${v.channel}`,
            url: `https://www.youtube.com/watch?v=${vid}`,
          });
        }
      }
      const resErrs = validateResources(locResources);
      if (resErrs.length) {
        throw new Error(`[${loc}] ${cl.lesson_id}: resources: ${resErrs.join(", ")}`);
      }

      const lessonLocaleData: Record<string, unknown> = {
        title: locRec.title,
        short_description: locRec.short_description,
        resources: locResources,
        updated_at: nowIso,
      };

      if (cl.type === "article" && locRec.article) {
        const canonDiagramsById = new Map<string, any>((canonRec.article?.diagrams ?? []).map((d: any) => [d.id, d]));
        for (const locDiag of locRec.article.diagrams ?? []) {
          const canonDiag = canonDiagramsById.get(locDiag.id);
          const canonNodesById = new Map<string, any>((canonDiag?.nodes ?? []).map((n: any) => [n.id, n]));
          const canonEdges = canonDiag?.edges ?? [];
          const locEdges = locDiag.edges ?? [];
          const usedCanonEdges = new Set<number>();
          const spec: Diagram = {
            title: "",
            nodes: (locDiag.nodes ?? []).map((n: any) => {
              const cn = canonNodesById.get(n.id) ?? {};
              return { shape: "box", ...cn, id: n.id, label: n.label };
            }),
            edges: locEdges.map((e: any, idx: number) => {
              let matchIdx = canonEdges.findIndex(
                (x: any, ci: number) => !usedCanonEdges.has(ci) && x.from === e.from && x.to === e.to,
              );
              if (matchIdx < 0 && !usedCanonEdges.has(idx)) matchIdx = idx;
              if (matchIdx >= 0) usedCanonEdges.add(matchIdx);
              const ce = matchIdx >= 0 ? canonEdges[matchIdx] : {};
              return { style: "solid", crossed: false, ...ce, from: e.from, to: e.to, label: e.label ?? "" };
            }),
          };
          const blocking = [
            ...new Set([
              ...checkDiagram(spec),
              ...checkDiagram(spec, { targetWidth: LESSON_DIAGRAM_WIDTH }),
            ]),
          ];
          if (blocking.length) {
            throw new Error(`[${loc}] ${cl.lesson_id}/${locDiag.id}: sơ đồ không hợp lệ: ${blocking.join("; ")}`);
          }
          const hints = [...new Set([...layoutIssues(spec), ...wordingIssues(spec)])];
          if (hints.length) {
            localeDiagramHints.push({ locale: loc, lesson_id: cl.lesson_id, diagram_id: locDiag.id, hints });
          }
          const pngBytes = await renderDiagramPng(spec, loc, undefined, { targetWidth: LESSON_DIAGRAM_WIDTH });
          localeImages.push({
            path: appImagePath(courseId, overlayDiagramFile(cl.lesson_id, locDiag.id, loc)),
            bytes: pngBytes,
          });
        }
        lessonLocaleData.description_markdown = publishOverlayMarkdown(
          locRec.article.description_markdown,
          courseId,
          cl.lesson_id,
          loc,
        );
      } else if (cl.type === "video" && locRec.video) {
        const researchVideo = research.videos?.find((v: any) => v.video_id === canonRec.video?.video_id);
        const verifiedSubs = resolveVerifiedSubtitleLocales(canonRec.video, researchVideo);
        lessonLocaleData.description_markdown = locRec.video.description_markdown;
        if (canonRec.video?.youtube_url) {
          lessonLocaleData.youtube_url = canonRec.video.youtube_url;
          lessonLocaleData.youtube_start_seconds = canonRec.video.start_seconds ?? 0;
          lessonLocaleData.youtube_end_seconds = canonRec.video.end_seconds > 0 ? canonRec.video.end_seconds : null;
        }
        lessonLocaleData.video_primary_locale = normalizeContentLocale(researchVideo?.language ?? "en", "en");
        lessonLocaleData.has_subtitle = verifiedSubs.length > 0;
        lessonLocaleData.subtitle_locales = verifiedSubs;
      } else if (cl.type === "quiz" && locRec.quiz) {
        const questionCopy: Record<string, unknown> = {};
        for (const [qIndex, lq] of (locRec.quiz.questions ?? []).entries()) {
          const questionId = `${courseId}-${cl.lesson_id}-q${qIndex + 1}`.toLowerCase();
          questionCopy[questionId] = {
            question: lq.prompt,
            explanation: lq.explanation,
            options: Object.fromEntries((lq.options ?? []).map((o: any) => [o.id, o.text])),
          };
        }
        lessonLocaleData.question_copy = questionCopy;
      } else if (cl.type === "code_exercise" && locRec.code) {
        const cLocale: Record<string, unknown> = {
          instructions: locRec.code.instructions,
          ...(Array.isArray(locRec.code.hints) && locRec.code.hints.length > 0 ? { hints: locRec.code.hints } : {}),
        };
        if (canonRec.code?.mode === "fill") {
          cLocale.blank_feedback = Object.fromEntries(
            (locRec.code.blanks ?? []).map((b: any) => [b.id, b.feedback]),
          );
        } else {
          cLocale.test_copy = Object.fromEntries(
            (locRec.code.tests ?? []).map((t: any) => [
              t.id,
              {
                description: t.description,
                ...(t.failure_message ? { failure_message: t.failure_message } : {}),
                ...(t.hint ? { hint: t.hint } : {}),
              },
            ]),
          );
        }
        lessonLocaleData.code_exercise_locale = cLocale;
      } else if (cl.type === "practice" && locRec.practice) {
        const builtPractice = buildPracticeMarkdownAndCopy(
          locRec.practice.checklist_items ?? [],
          canonRec.practice?.checklist_items ?? [],
          loc,
          cl.lesson_id,
        );
        lessonLocaleData.description_markdown = `${locRec.practice.instructions_markdown ?? ""}${builtPractice.stepsMarkdownSuffix}`;
        lessonLocaleData.practice_copy = builtPractice.practiceCopy;
      }

      const isPublished = !effectiveStuckSet.has(cl.lesson_id);
      const finalLocData = isPublished ? relabelObject(lessonLocaleData, locRelabelText) : lessonLocaleData;
      for (const k of FORBIDDEN_LESSON_LOCALE_KEYS) delete finalLocData[k];
      lessonLocaleRows.push({ lesson_id: cl.lesson_id, locale: loc, data: finalLocData });
    }
  }

  return { courseLocaleRows, sectionLocaleRows, lessonLocaleRows, localeImages, localeDiagramHints };
};

type UploadImage = { path: string; bytes: Uint8Array; bucket?: string; upsert?: boolean };

async function digestBytes(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

type BundlePhase = {
  id: string; digest: string; sections: SectionRow[]; lessons: LessonRow[]; questions: QuestionRow[];
};

async function writeAppBundle(
  course: Data, phases: BundlePhase[],
  translations: { courseLocaleRows: LocaleRow[]; sectionLocaleRows: SectionLocaleRow[]; lessonLocaleRows: LessonLocaleRow[] },
  images: UploadImage[], stuck: Set<string>,
) {
  const assets = images.map((image) => {
    let binary = "";
    for (let i = 0; i < image.bytes.length; i += 8192) {
      binary += String.fromCharCode(...image.bytes.subarray(i, i + 8192));
    }
    return { file: path.basename(image.path), cover: image.bucket === COVER_BUCKET, base64: btoa(binary) };
  });
  const bytes = new TextEncoder().encode(JSON.stringify({
    version: 1, source_id: courseId, slug: brief.slug, primary_locale: primaryLocale,
    course: { is_updating: false, ...course }, phases,
    course_locales: translations.courseLocaleRows, section_locales: translations.sectionLocaleRows,
    lesson_locales: translations.lessonLocaleRows, stuck_lessons: [...stuck], assets,
  }));
  if (bytes.length > 12 * 1024 * 1024) throw new Error("Gói import vượt quá 12 MiB");
  const file = path.join(targetDir, "app-import.json");
  const temp = `${file}.${crypto.randomUUID()}.tmp`;
  await Deno.writeFile(temp, bytes, { createNew: true });
  await Deno.rename(temp, file);
  console.log(JSON.stringify({ file, bytes: bytes.length, sha256: await digestBytes(bytes) }));
}

/**
 * Ảnh bìa khi import lần đầu: PNG chỉ có `handoff.cover_label` (nhãn tiếng Anh lấy từ map), dùng chung mọi ngôn ngữ.
 * Khóa không có handoff.json (không đi qua course-planner) không có map để lấy nhãn: không sinh ảnh.
 */
const buildSystemCover = async (cid: string) => {
  if (!handoff) return null;
  const labelError = validateCoverLabel(handoff.cover_label);
  if (labelError) {
    throw new Error(
      `handoff.json: ${labelError}. Thêm cover_label (lấy từ .course-plan/paths/<map>.json) trước khi import lần đầu.`,
    );
  }
  const label = handoff.cover_label as string;
  const coverPath = appCoverPath(cid);
  const image: UploadImage = {
    bucket: COVER_BUCKET,
    path: coverPath,
    bytes: await renderCoverPng({ kind: "text", text: label }),
    upsert: true,
  };
  return {
    label,
    image,
    thumbnailUrl: `http://127.0.0.1:54321/storage/v1/object/public/${COVER_BUCKET}/${coverPath}`,
  };
};

const uploadImagesAndExecTx = async (
  images: UploadImage[],
  fullSql: string,
  afterTx?: () => Promise<void>,
) => {
  const key = serviceKey!;
  const releaseDbLock = acquireLock(lockDir(path.resolve(targetDir, "..", ".."), "local-db"), {
    timeoutMs: 600_000,
    staleMs: 1_800_000,
    owner: `import-local ${brief.slug}`,
  });
  try {
    for (const image of images) {
      const response = await fetch(`http://127.0.0.1:54321/storage/v1/object/${image.bucket ?? "app"}/${image.path}`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          apikey: key,
          "Content-Type": "image/png",
          "x-upsert": image.upsert ? "true" : "false",
        },
        body: new Blob([new Uint8Array(image.bytes)]),
      });
      if (!response.ok) throw new Error(`Upload ảnh ${image.path} thất bại: ${response.status} ${await response.text()}`);
    }

    await execSql(fullSql);
    if (afterTx) await afterTx();
  } finally {
    releaseDbLock();
  }
};

const fetchInstructor = async () => {
  const iId = await execSql("select id from auth.users where email='admin@corelia.academy'");
  if (!/^[0-9a-f-]{36}$/.test(iId)) throw new Error("Expected exactly one local instructor with email admin@corelia.academy");
  const iName =
    (await execSql(`select coalesce(nullif(btrim(full_name),''),'Corelia') from public.profiles where id=${quote(iId)}`)) ||
    "Corelia";
  return { instructorId: iId, instructorName: iName };
};

if (isPhasedMode) {
  let producedPhases: string[];
  const localPhaseState = await readOptional("phase-state.json");
  if (localPhaseState && Array.isArray(localPhaseState.produced_phases)) {
    producedPhases = (localPhaseState.produced_phases as unknown[]).filter(
      (x): x is string => typeof x === "string" && x.trim().length > 0,
    );
  } else {
    const repoRoot = path.resolve(targetDir, "..", "..");
    const backlogFile = path.join(repoRoot, ".course-plan", "backlog.json");
    let backlogData: { proposals?: Array<Record<string, unknown>> };
    try {
      backlogData = JSON.parse(await Deno.readTextFile(backlogFile)) as {
        proposals?: Array<Record<string, unknown>>;
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`Không đọc được phase-state.json hoặc backlog tại ${backlogFile}: ${msg}`);
    }
    const targetSlug = (typeof handoff?.slug === "string" && handoff.slug.trim()) || String(brief.slug);
    const proposal = (backlogData?.proposals ?? []).find((p) => p?.slug === targetSlug);
    if (!proposal) {
      throw new Error(`Backlog không có đề xuất slug "${targetSlug}"`);
    }
    producedPhases = Array.isArray(proposal.produced_phases)
      ? (proposal.produced_phases as string[])
      : [];
  }

  const outcomesByPhase: Record<string, unknown[]> = {};
  for (const pid of producedPhases) {
    const phaseCurr = await readOptional(`curriculum/${pid}.json`);
    if (!phaseCurr || !Array.isArray(phaseCurr.outcomes)) {
      throw new Error(`Thiếu file curriculum/${pid}.json hợp lệ cho phase đã chốt "${pid}"`);
    }
    outcomesByPhase[pid] = phaseCurr.outcomes;
  }

  const { committedCurriculum, committedPhaseIds, isLastPhase } = filterCurriculumByProducedPhases({
    curriculum,
    handoffPhases: handoff!.phases as Array<Record<string, unknown>>,
    producedPhases,
    outcomesByPhase,
  });

  const rawLessonsMap = new Map<string, Record<string, unknown>>();
  for (const mod of committedCurriculum.modules ?? []) {
    for (const cl of mod.lessons ?? []) {
      const rec = (await read(`lessons/${cl.lesson_id}.json`)) as Record<string, unknown>;
      if (rec.lesson_id && rec.lesson_id !== cl.lesson_id) {
        throw new Error(`Lesson ID mismatch: ${cl.lesson_id} vs ${String(rec.lesson_id)}`);
      }
      rawLessonsMap.set(cl.lesson_id, rec);
    }
  }

  // Luôn đọc DB local ở chế độ phased (kể cả --dry-run, không lấy khóa local-db)
  let dbState: Record<string, unknown> = {};
  if (!exportBundle) try {
    const stateSql = `select json_build_object(
      'courseBySlug', (select json_build_object('id', id, 'slug', slug, 'published', published, 'data', data) from public.courses where slug=${quote(brief.slug)} limit 1),
      'courseById', (select json_build_object('id', id, 'slug', slug, 'published', published, 'data', data) from public.courses where id=${quote(courseId)} limit 1),
      'sections', coalesce((select json_agg(json_build_object('id', id, 'sort_order', sort_order, 'data', data) order by sort_order) from public.course_sections where course_id=${quote(courseId)}), '[]'::json),
      'lessons', coalesce((select json_agg(json_build_object('id', id, 'section_id', section_id, 'sort_order', sort_order, 'published', published, 'data', data) order by sort_order) from public.course_lessons where course_id=${quote(courseId)}), '[]'::json),
      'courseLocales', coalesce((select json_agg(locale) from public.course_locales where course_id=${quote(courseId)}), '[]'::json),
      'sectionLocales', coalesce((select json_agg(json_build_object('locale', locale, 'section_id', section_id)) from public.course_section_locales where course_id=${quote(courseId)}), '[]'::json),
      'lessonLocales', coalesce((select json_agg(json_build_object('locale', locale, 'lesson_id', lesson_id)) from public.course_lesson_locales where course_id=${quote(courseId)}), '[]'::json)
    )::text;`;
    const rawState = await execSql(stateSql);
    dbState = JSON.parse(rawState) as Record<string, unknown>;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Không đọc được trạng thái khóa từ DB local: ${msg}`);
  }

  const plan = planPhasedImport({
    committedCurriculum,
    committedPhaseIds,
    isLastPhase,
    brief,
    courseId,
    hasCourseIdFile: !exportBundle && hasCourseIdFile,
    dbState,
    fileStuckIds: Array.from(stuckLessonSet),
    rawLessonsMap,
    hasFinalAssignment: finalAssignment !== null,
    locale: primaryLocale,
  });

  const localeBackfill = planLocaleBackfill({
    committedSections: plan.expectedSections,
    committedLessons: plan.expectedLessons,
    discoveredTargetLocales,
    dbCourseLocales: (dbState.courseLocales as string[] | undefined) ?? [],
    dbSectionLocales: (dbState.sectionLocales as Array<{ locale: string; section_id: string }> | undefined) ?? [],
    dbLessonLocales: (dbState.lessonLocales as Array<{ locale: string; lesson_id: string }> | undefined) ?? [],
    isFirstImport: plan.isFirstImport,
  });

  const nothingNew = plan.isNoop && !localeBackfill.hasPendingLocales;
  const effectiveCoursePublished = plan.isNoop
    ? Boolean((dbState.courseById as { published?: boolean } | null)?.published ?? false)
    : plan.coursePublished;

  const baseSummary = {
    ...(isDryRun ? { dry_run: true } : { success: true }),
    mode: "phased",
    nothing_new: nothingNew,
    course_id: courseId,
    slug: brief.slug,
    imported_phases: plan.importedPhaseIds,
    phases_to_import: plan.pendingPhaseIds,
    is_last_phase: plan.isLastPhase,
    published: effectiveCoursePublished,
    is_updating: plan.isUpdating,
    stuck_lessons: Array.from(plan.effectiveStuckSet),
    unverified_outcomes: plan.unverifiedOutcomes.map((u: { outcome_id: string }) => u.outcome_id),
    lessons_published: plan.totalCommittedLessons - plan.stuckCount,
    lessons_stuck: plan.stuckCount,
  };

  if (nothingNew) {
    console.log(
      JSON.stringify(
        {
          ...baseSummary,
          message: "Không có phase hoặc bản dịch mới nào cần import.",
          sections: 0,
          lessons: 0,
          questions: 0,
          images: 0,
        },
        null,
        2,
      ),
    );
    Deno.exit(0);
  }

  let instructorId = "00000000-0000-0000-0000-000000000001";
  let instructorName = "Corelia";
  if (!exportBundle && !isDryRun && plan.isFirstImport) {
    const fetched = await fetchInstructor();
    instructorId = fetched.instructorId;
    instructorName = fetched.instructorName;
  }

  const lessonRows: LessonRow[] = [];
  const questionRows: QuestionRow[] = [];
  const images: { path: string; bytes: Uint8Array }[] = [];
  const diagramHints: { lesson_id: string; diagram_id: string; hints: string[] }[] = [];

  for (const item of plan.lessonsToInsert) {
    const rec = rawLessonsMap.get(item.lesson_id)!;
    const built = await buildLessonArtifacts(
      item.cl,
      item.section_id,
      item.sort_order,
      rec,
      plan.relabelText,
      plan.effectiveStuckSet,
    );
    lessonRows.push(built.lessonRow);
    questionRows.push(...built.localQuestions);
    images.push(...built.localImages);
    diagramHints.push(...built.localDiagramHints);
  }

  const sections = plan.sectionsToInsert.map((sec: { module_id: string; sort_order: number; module: { title: string; description: string } }) => {
    const secData = {
      title: plan.relabelText(sec.module.title),
      description: plan.relabelText(sec.module.description),
    };
    return { id: sec.module_id, sort_order: sec.sort_order, data: secData };
  });

  const fullCourseFinal = await readOptional("final_assignment.json");
  const localeImport = await buildLocaleImportArtifacts({
    validationCurriculum: curriculum,
    validationFinalAssignment: fullCourseFinal,
    curriculumForLabels: committedCurriculum,
    writeFinalAssignment: Boolean(isLastPhase && finalAssignment),
    localesToProcess: localeBackfill.localesToUpsert,
    getSectionsForLocale: (loc) => localeBackfill.sectionsByLocale.get(loc) ?? [],
    getLessonsForLocale: (loc) => localeBackfill.lessonsByLocale.get(loc) ?? [],
    rawLessonsMap,
    effectiveStuckSet: plan.effectiveStuckSet,
  });
  images.push(...localeImport.localeImages);

  const dbI18nRaw = (dbState.courseById as { data?: { i18n?: Record<string, unknown> } } | null)?.data?.i18n;
  const dbEnabledLocales = Array.isArray(dbI18nRaw?.supported_locales)
    ? dbI18nRaw.supported_locales
        .map((l) => (typeof l === "string" ? normalizeContentLocale(l, "") : ""))
        .filter((l) => l && SUPPORTED_LOCALES.includes(l) && l !== primaryLocale)
    : [];
  const mergedSupportedLocales = [
    primaryLocale,
    ...Array.from(
      new Set([
        ...dbEnabledLocales,
        ...discoveredTargetLocales,
      ]),
    ).sort(),
  ];

  const sqlParts: string[] = ["BEGIN;"];
  const i18nConfig = { supported_locales: mergedSupportedLocales, primary_content_locale: primaryLocale };
  const cover = plan.isFirstImport ? await buildSystemCover(courseId) : null;
  if (plan.isFirstImport) {
    const courseData: Record<string, unknown> = {
      title: brief.title,
      slug: brief.slug,
      description: `${brief.topic}. ${brief.audience}.`,
      short_description: brief.topic,
      level: brief.level,
      learning_outcomes: plan.learningOutcomes,
      thumbnail_url: cover?.thumbnailUrl ?? "",
      i18n: i18nConfig,
      owner_type: "corelia",
      has_sections: true,
      instructor_name: instructorName,
      is_updating: plan.isUpdating,
    };
    if (isLastPhase && finalAssignment) {
      Object.assign(courseData, {
        final_assignment_title: finalAssignment.title,
        final_assignment_description: finalAssignment.description,
        final_assignment_instructions: finalAssignment.instructions,
        final_assignment_fields: finalAssignment.fields,
      });
    }
    if (exportBundle) {
      const phases: BundlePhase[] = [];
      const plannedPhases = handoff!.phases as Array<{ id: string }>;
      for (const id of committedPhaseIds) {
        // Leave room for earlier phases that may be imported after this one.
        const offset = plannedPhases.findIndex((phase) => phase.id === id) * 100_000;
        const modules = committedCurriculum.modules.filter((mod: { phase_id: string }) => mod.phase_id === id);
        const sectionIds = new Set(modules.map((mod: { module_id: string }) => mod.module_id));
        const phaseSections = sections.filter((row: SectionRow) => sectionIds.has(row.id))
          .map((row: SectionRow, index: number) => ({ ...row, sort_order: offset + index }));
        const phaseLessons = lessonRows.filter((row) => sectionIds.has(row.section_id))
          .map((row, index) => ({ ...row, sort_order: offset + index }));
        const lessonIds = new Set(phaseLessons.map((row) => row.id));
        const digest = await digestBytes(new TextEncoder().encode(JSON.stringify({
          modules, outcomes: outcomesByPhase[id], lessons: phaseLessons.map((row) => rawLessonsMap.get(row.id)),
        })));
        phases.push({
          id, digest, sections: phaseSections, lessons: phaseLessons,
          questions: questionRows.filter((row) => lessonIds.has(row.lesson_id)),
        });
      }
      await writeAppBundle(courseData, phases, localeImport, cover ? [...images, cover.image] : images, plan.effectiveStuckSet);
      Deno.exit(0);
    }
    sqlParts.push(
      `INSERT INTO public.courses (id,instructor_id,published,slug,data) VALUES (${quote(courseId)},${quote(instructorId)},${plan.coursePublished},${quote(brief.slug)},${json(courseData)});`,
    );
  } else if (plan.isNoop) {
    // Locale-only backfill: preserve existing published flag, canonical course data, and instructor i18n settings
    sqlParts.push(
      `UPDATE public.courses SET data=jsonb_set(coalesce(data,'{}'::jsonb),'{i18n}',coalesce(data->'i18n','{}'::jsonb)||${json(i18nConfig)},true) WHERE id=${quote(courseId)} AND slug=${quote(brief.slug)};`,
    );
  } else {
    const patchEntries = [
      `'learning_outcomes', ${json(plan.learningOutcomes)}`,
      `'is_updating', ${json(plan.isUpdating)}`,
      `'i18n', coalesce(data->'i18n','{}'::jsonb)||${json(i18nConfig)}`,
    ];
    if (isLastPhase && finalAssignment) {
      patchEntries.push(
        `'final_assignment_title', ${json(finalAssignment.title)}`,
        `'final_assignment_description', ${json(finalAssignment.description)}`,
        `'final_assignment_instructions', ${json(finalAssignment.instructions)}`,
        `'final_assignment_fields', ${json(finalAssignment.fields)}`,
      );
    }
    sqlParts.push(
      `UPDATE public.courses SET published=${plan.coursePublished}, data=coalesce(data,'{}'::jsonb)||jsonb_build_object(${patchEntries.join(", ")}) WHERE id=${quote(courseId)} AND slug=${quote(brief.slug)};`,
    );
  }

  if (sections.length > 0) {
    sqlParts.push(`INSERT INTO public.course_sections (course_id,id,sort_order,data) VALUES\n${sections.map(sectionSql).join(",\n")};`);
  }
  if (lessonRows.length > 0) {
    sqlParts.push(
      `INSERT INTO public.course_lessons (course_id,id,section_id,sort_order,data,published) VALUES\n${lessonRows.map(lessonSql).join(",\n")};`,
    );
  }
  if (questionRows.length > 0) {
    sqlParts.push(
      `INSERT INTO public.course_section_questions (id,course_id,lesson_id,sort_order,data) VALUES\n${questionRows.map(questionSql).join(",\n")};`,
    );
  }
  if (localeImport.courseLocaleRows.length > 0) {
    sqlParts.push(
      `INSERT INTO public.course_locales (course_id,locale,data) VALUES\n${localeImport.courseLocaleRows.map(courseLocaleSql).join(",\n")}\nON CONFLICT (course_id,locale) DO UPDATE SET data=EXCLUDED.data;`,
    );
  }
  if (localeImport.sectionLocaleRows.length > 0) {
    sqlParts.push(
      `INSERT INTO public.course_section_locales (course_id,section_id,locale,data) VALUES\n${localeImport.sectionLocaleRows.map(sectionLocaleSql).join(",\n")}\nON CONFLICT (course_id,section_id,locale) DO UPDATE SET data=EXCLUDED.data;`,
    );
  }
  if (localeImport.lessonLocaleRows.length > 0) {
    sqlParts.push(
      `INSERT INTO public.course_lesson_locales (course_id,lesson_id,locale,data) VALUES\n${localeImport.lessonLocaleRows.map(lessonLocaleSql).join(",\n")}\nON CONFLICT (course_id,lesson_id,locale) DO UPDATE SET data=EXCLUDED.data;`,
    );
  }
  sqlParts.push("COMMIT;");
  const fullSql = sqlParts.join("\n");

  const summary = {
    ...baseSummary,
    primary_locale: primaryLocale,
    imported_locales: localeBackfill.localesToUpsert,
    supported_locales: mergedSupportedLocales,
    sections: sections.length,
    lessons: lessonRows.length,
    questions: questionRows.length,
    images: images.length,
    ...(cover ? { cover_label: cover.label, thumbnail_url: cover.thumbnailUrl } : {}),
    ...(diagramHints.length > 0 ? { diagram_hints: diagramHints } : {}),
    ...(localeImport.localeDiagramHints.length > 0 ? { locale_diagram_hints: localeImport.localeDiagramHints } : {}),
  };

  if (isDryRun) {
    console.log(JSON.stringify(summary, null, 2));
    console.log("\n" + fullSql);
    Deno.exit(0);
  }

  await uploadImagesAndExecTx(cover ? [...images, cover.image] : images, fullSql, async () => {
    if (plan.isFirstImport && !hasCourseIdFile) {
      await Deno.writeTextFile(courseIdFile, courseId + "\n");
    }
  });
  console.log(JSON.stringify(summary, null, 2));
  Deno.exit(0);
}

// ===== LEGACY MODE (handoff không có phases[]) — giữ nguyên 100% hành vi =====
// Khi chạy thật vào DB: kiểm tra xem khóa đã tồn tại chưa. Mặc định DỪNG để không làm mất dữ liệu thử nghiệm.
if (!exportBundle && !isDryRun) {
  const checkCount = await execSql(
    `select count(*) from public.courses where slug=${quote(brief.slug)} or id=${quote(courseId)}`
  );
  if (checkCount !== "0") {
    throw new Error(`Khóa đã tồn tại trong database local (slug=${brief.slug} hoặc id=${courseId}); dừng để không làm mất dữ liệu thử nghiệm.`);
  }
}

let instructorId = "00000000-0000-0000-0000-000000000001";
let instructorName = "Corelia";
if (!exportBundle && !isDryRun) {
  const fetched = await fetchInstructor();
  instructorId = fetched.instructorId;
  instructorName = fetched.instructorName;
}

const lessonRows: LessonRow[] = [];
const questionRows: QuestionRow[] = [];
const images: { path: string; bytes: Uint8Array }[] = [];
const diagramHints: { lesson_id: string; diagram_id: string; hints: string[] }[] = [];
let order = 0;

// Đọc trước toàn bộ records bài học để phân tích lan truyền tham chiếu
const rawLessonsMap = new Map<string, any>();
for (const module of curriculum.modules ?? []) {
  for (const cl of module.lessons ?? []) {
    const rec = await read(`lessons/${cl.lesson_id}.json`);
    if (rec.lesson_id && rec.lesson_id !== cl.lesson_id) {
      throw new Error(`Lesson ID mismatch: ${cl.lesson_id} vs ${rec.lesson_id}`);
    }
    rawLessonsMap.set(cl.lesson_id, rec);
  }
}

// Lan truyền bài kẹt: bất kỳ bài nào tham chiếu tới bài kẹt cũng thành bài kẹt
const { stuckSet: cascadingStuckSet } = resolveCascadingStuckLessons(
  curriculum,
  stuckLessonSet,
  rawLessonsMap,
  { locale: primaryLocale },
);
for (const id of cascadingStuckSet) {
  stuckLessonSet.add(id);
}

// Khởi tạo hàm relabelText dựa trên các bài thực sự được publish
const relabelText = buildRelabeler(curriculum, stuckLessonSet, { locale: primaryLocale });

// Xác định các learning outcomes bị mất bài kiểm chứng
const unverifiedOutcomes: Array<{ outcome_id: string; text: string; check_lesson_ids: string[] }> = [];
for (const outcome of curriculum.outcomes ?? []) {
  if (
    typeof outcome === "object" &&
    outcome !== null &&
    Array.isArray(outcome.check_lesson_ids) &&
    outcome.check_lesson_ids.length > 0
  ) {
    const allStuck = outcome.check_lesson_ids.every((id: string) => stuckLessonSet.has(id));
    if (allStuck) {
      unverifiedOutcomes.push({
        outcome_id: outcome.outcome_id ?? "",
        text: outcome.text ?? "",
        check_lesson_ids: outcome.check_lesson_ids,
      });
    }
  }
}

for (const module of curriculum.modules ?? []) {
  for (const cl of module.lessons ?? []) {
    const rec = rawLessonsMap.get(cl.lesson_id)!;
    const built = await buildLessonArtifacts(
      cl,
      module.module_id,
      order++,
      rec,
      relabelText,
      stuckLessonSet,
    );
    lessonRows.push(built.lessonRow);
    questionRows.push(...built.localQuestions);
    images.push(...built.localImages);
    diagramHints.push(...built.localDiagramHints);
  }
}

const allLessonIds = (curriculum.modules ?? []).flatMap((m: any) => (m.lessons ?? []).map((l: any) => l.lesson_id)).filter(Boolean);
const stuckCount = allLessonIds.filter((id: string) => stuckLessonSet.has(id)).length;
const totalLessons = allLessonIds.length;
const hasAnyStuck = stuckCount > 0;
const isAllStuck = totalLessons > 0 && stuckCount === totalLessons;
const isCoursePublished = !isAllStuck;
const legacyCover = await buildSystemCover(courseId);

const courseData: Record<string, unknown> = {
  title: brief.title,
  slug: brief.slug,
  description: `${brief.topic}. ${brief.audience}.`,
  short_description: brief.topic,
  level: brief.level,
  learning_outcomes: (curriculum.outcomes ?? []).map((o: any) => (typeof o === "string" ? o : o.text)),
  thumbnail_url: legacyCover?.thumbnailUrl ?? "",
  i18n: { supported_locales: supportedLocales, primary_content_locale: primaryLocale },
  owner_type: "corelia",
  has_sections: true,
  instructor_name: instructorName,
  final_assignment_title: finalAssignment.title,
  final_assignment_description: finalAssignment.description,
  final_assignment_instructions: finalAssignment.instructions,
  final_assignment_fields: finalAssignment.fields,
};

if (hasAnyStuck) {
  courseData.is_updating = true;
}

const sections = (curriculum.modules ?? []).map(
  (m: any, i: number) => {
    const secData = {
      title: relabelText(m.title),
      description: relabelText(m.description),
    };
    return { id: m.module_id, sort_order: i, data: secData };
  }
);

const legacySectionList = (curriculum.modules ?? []).map((m: any) => ({ module_id: m.module_id }));
const legacyLessonItems = (curriculum.modules ?? []).flatMap((m: any) =>
  (m.lessons ?? []).map((cl: any) => ({ cl })),
);
const legacyLocaleImport = await buildLocaleImportArtifacts({
  validationCurriculum: curriculum,
  validationFinalAssignment: finalAssignment,
  curriculumForLabels: curriculum,
  writeFinalAssignment: Boolean(finalAssignment),
  localesToProcess: discoveredTargetLocales,
  getSectionsForLocale: () => legacySectionList,
  getLessonsForLocale: () => legacyLessonItems,
  rawLessonsMap,
  effectiveStuckSet: stuckLessonSet,
});
images.push(...legacyLocaleImport.localeImages);

if (exportBundle) {
  const digest = await digestBytes(new TextEncoder().encode(JSON.stringify({
    curriculum, finalAssignment, lessons: [...rawLessonsMap],
  })));
  await writeAppBundle(courseData, [{ id: "complete", digest, sections, lessons: lessonRows, questions: questionRows }],
    legacyLocaleImport, legacyCover ? [...images, legacyCover.image] : images, stuckLessonSet);
  Deno.exit(0);
}

const sqlParts = [
  "BEGIN;",
  `INSERT INTO public.courses (id,instructor_id,published,slug,data) VALUES (${quote(courseId)},${quote(instructorId)},${isCoursePublished},${quote(brief.slug)},${json(courseData)});`,
  `INSERT INTO public.course_sections (course_id,id,sort_order,data) VALUES\n${sections.map(sectionSql).join(",\n")};`,
  `INSERT INTO public.course_lessons (course_id,id,section_id,sort_order,data,published) VALUES\n${lessonRows.map(lessonSql).join(",\n")};`,
];

if (questionRows.length > 0) {
  sqlParts.push(
    `INSERT INTO public.course_section_questions (id,course_id,lesson_id,sort_order,data) VALUES\n${questionRows.map(questionSql).join(",\n")};`
  );
}
if (legacyLocaleImport.courseLocaleRows.length > 0) {
  sqlParts.push(
    `INSERT INTO public.course_locales (course_id,locale,data) VALUES\n${legacyLocaleImport.courseLocaleRows.map(courseLocaleSql).join(",\n")}\nON CONFLICT (course_id,locale) DO UPDATE SET data=EXCLUDED.data;`,
  );
}
if (legacyLocaleImport.sectionLocaleRows.length > 0) {
  sqlParts.push(
    `INSERT INTO public.course_section_locales (course_id,section_id,locale,data) VALUES\n${legacyLocaleImport.sectionLocaleRows.map(sectionLocaleSql).join(",\n")}\nON CONFLICT (course_id,section_id,locale) DO UPDATE SET data=EXCLUDED.data;`,
  );
}
if (legacyLocaleImport.lessonLocaleRows.length > 0) {
  sqlParts.push(
    `INSERT INTO public.course_lesson_locales (course_id,lesson_id,locale,data) VALUES\n${legacyLocaleImport.lessonLocaleRows.map(lessonLocaleSql).join(",\n")}\nON CONFLICT (course_id,lesson_id,locale) DO UPDATE SET data=EXCLUDED.data;`,
  );
}

sqlParts.push("COMMIT;");
const fullSql = sqlParts.join("\n");

const summary = {
  course_id: courseId,
  slug: brief.slug,
  published: isCoursePublished,
  is_updating: Boolean(hasAnyStuck),
  stuck_lessons: Array.from(stuckLessonSet),
  unverified_outcomes: unverifiedOutcomes.map((u) => u.outcome_id),
  primary_locale: primaryLocale,
  imported_locales: discoveredTargetLocales,
  supported_locales: supportedLocales,
  sections: sections.length,
  lessons: order,
  lessons_published: order - stuckCount,
  lessons_stuck: stuckCount,
  questions: questionRows.length,
  images: images.length,
  ...(legacyCover ? { cover_label: legacyCover.label, thumbnail_url: legacyCover.thumbnailUrl } : {}),
  ...(diagramHints.length > 0 ? { diagram_hints: diagramHints } : {}),
  ...(legacyLocaleImport.localeDiagramHints.length > 0 ? { locale_diagram_hints: legacyLocaleImport.localeDiagramHints } : {}),
};

if (isDryRun) {
  console.log(JSON.stringify({ dry_run: true, ...summary }, null, 2));
  console.log("\n" + fullSql);
  Deno.exit(0);
}

// 7. Chạy thật trên local stack, trong khóa "local-db" để hai app không import hay export catalog cùng lúc.
// Thư mục khóa nằm ở <repo>/.course-runs/<slug>, nên gốc repo là hai cấp trên.
await uploadImagesAndExecTx(legacyCover ? [...images, legacyCover.image] : images, fullSql);
console.log(JSON.stringify({ success: true, ...summary }, null, 2));
