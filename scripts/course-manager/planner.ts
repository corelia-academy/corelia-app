import fs from "node:fs";
import path from "node:path";
import { takeCatalogSnapshot } from "../../.claude/skills/course-planner/scripts/catalog-snapshot.mjs";
import {
  DEFAULT_FOCUS_PATHS,
  findDefaultFocusEntry,
  getFocusEntries,
  isOccupyingMapProposal,
  MAP_KINDS,
  matchRelatedCatalogCourses,
  validateCoverLabel,
} from "../../.claude/skills/course-planner/scripts/constants.mjs";
import { decideNext, generateHandoff } from "../../.claude/skills/course-planner/scripts/next.mjs";
import {
  lintEvaluationData,
  lintMapData,
} from "../../.claude/skills/course-planner/scripts/plan-lint.mjs";
import { markPhaseDone } from "../../.claude/skills/course-planner/scripts/plan-update.mjs";
import { findExecutable, runCmd } from "./exec.ts";
import { resolveCourseTargetLocales } from "./localize.ts";
import { runCourse, runCourseStep } from "./orchestrator.ts";
import {
  assertActivePhase,
  readCoursePhaseStateFile,
  initializeCoursePhaseState,
  resolveCoursePhaseState,
  writeCoursePhaseStateFile,
} from "./phase.ts";
import { evaluatePhaseGates, inspectCourse } from "./state.ts";
import type {
  BuildHandoffOutcome,
  CourseOrder,
  CourseQueueFile,
  CourseStepKind,
  PlannerMapStateRow,
  PlannerMapStatus,
  PlannerNextAction,
  PlannerStateReport,
  PlanReport,
  QueueCourseResult,
  QueueRunSummary,
  RankedProposal,
  RunOptions,
  StartCourseOutcome,
} from "./types.ts";

function queueFilePath(repoRoot: string): string {
  return path.join(repoRoot, ".course-runs", ".cm-queue.json");
}

export function extractQueueSlugs(val: Record<string, unknown>): string[] {
  const arr = Array.isArray(val.queue) ? val.queue : [];
  return arr
    .map((item) => {
      if (typeof item === "string") return item.trim();
      if (typeof item === "object" && item !== null && "slug" in item) {
        const s = (item as { slug?: unknown }).slug;
        return typeof s === "string" ? s.trim() : "";
      }
      return "";
    })
    .filter(Boolean);
}

function latestDecisionInfo(repoRoot: string): {
  decision_file: string | null;
  decision_pick: string | null;
  decision_queue: string[];
} {
  const dir = path.join(repoRoot, ".course-plan", "decisions");
  if (!fs.existsSync(dir)) {
    return { decision_file: null, decision_pick: null, decision_queue: [] };
  }
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".json") && !f.startsWith("."))
    .sort();
  const latest = files.pop();
  if (!latest) return { decision_file: null, decision_pick: null, decision_queue: [] };

  try {
    const val = JSON.parse(fs.readFileSync(path.join(dir, latest), "utf8")) as Record<
      string,
      unknown
    >;
    const pickRaw = val.pick as { slug?: unknown } | string | undefined;
    const pick =
      typeof pickRaw === "string"
        ? pickRaw
        : typeof pickRaw?.slug === "string"
          ? pickRaw.slug
          : null;
    return {
      decision_file: latest,
      decision_pick: pick,
      decision_queue: extractQueueSlugs(val),
    };
  } catch {
    return { decision_file: latest, decision_pick: null, decision_queue: [] };
  }
}

export function loadPlanReport(repoRoot: string): PlanReport {
  const planDir = path.join(repoRoot, ".course-plan");
  const backlog = path.join(planDir, "backlog.json");
  if (!fs.existsSync(backlog)) {
    throw new Error(`Không tìm thấy ${backlog} — repo chưa có backlog course-planner.`);
  }
  const script = path.join(
    repoRoot,
    ".claude",
    "skills",
    "course-planner",
    "scripts",
    "rank.mjs",
  );
  if (!fs.existsSync(script)) {
    throw new Error(`Không tìm thấy script xếp hạng: ${script}`);
  }
  const node = findExecutable(["node.exe", "node.cmd", "node"]);
  if (!node) throw new Error("Không tìm thấy `node` trong PATH.");

  const args = [script, backlog];
  const catalog = path.join(planDir, "catalog.json");
  if (fs.existsSync(catalog)) {
    args.push("--catalog", catalog);
  }
  const out = runCmd(node, args, repoRoot, undefined, 25_000);
  if (!out.exitOk) {
    throw new Error(`rank.mjs thất bại: ${(out.stderr || out.stdout).trim()}`);
  }

  const parsed = JSON.parse(out.stdout.trim()) as {
    total?: number;
    eligible_count?: number;
    envWarnings?: string[];
    rows?: Array<Record<string, unknown>>;
  };

  const rows: RankedProposal[] = (parsed.rows ?? []).map((item) => {
    const slug = String(item.slug ?? "");
    const courseDir = path.join(repoRoot, ".course-runs", slug);
    let courseRunStatus: string | null = null;
    if (fs.existsSync(courseDir)) {
      try {
        const rep = inspectCourse(repoRoot, courseDir, false);
        courseRunStatus = `${rep.overall_status} (${rep.summary.đạt}/${rep.summary.total})`;
      } catch {
        courseRunStatus = "đã có thư mục";
      }
    }

    const nextPhaseRaw = item.next_phase as { id?: unknown; title?: unknown } | null | undefined;
    const nextPhase =
      nextPhaseRaw && typeof nextPhaseRaw === "object" && typeof nextPhaseRaw.id === "string"
        ? { id: nextPhaseRaw.id, title: String(nextPhaseRaw.title ?? nextPhaseRaw.id) }
        : null;

    return {
      rank: typeof item.rank === "number" ? item.rank : null,
      slug,
      title: String(item.title ?? ""),
      map_slug: String(item.map ?? ""),
      kind: String(item.kind ?? ""),
      status: String(item.status ?? ""),
      phases_done: typeof item.phases_done === "number" ? item.phases_done : 0,
      phases_total: typeof item.phases_total === "number" ? item.phases_total : 0,
      next_phase: nextPhase,
      priority: typeof item.priority === "number" ? item.priority : null,
      eligible: Boolean(item.eligible),
      missing_tools: Array.isArray(item.missing_tools)
        ? item.missing_tools.map(String)
        : [],
      warnings: Array.isArray(item.warnings) ? item.warnings.map(String) : [],
      ineligible_reasons: Array.isArray(item.ineligible_reasons)
        ? item.ineligible_reasons.map(String)
        : [],
      course_run_status: courseRunStatus,
    };
  });

  const dec = latestDecisionInfo(repoRoot);
  return {
    total: parsed.total ?? rows.length,
    eligible_count: parsed.eligible_count ?? 0,
    env_warnings: parsed.envWarnings ?? [],
    rows,
    decision_file: dec.decision_file,
    decision_pick: dec.decision_pick,
    decision_queue: dec.decision_queue,
  };
}

export function loadQueue(repoRoot: string, report?: PlanReport): CourseQueueFile {
  const qPath = queueFilePath(repoRoot);
  if (fs.existsSync(qPath)) {
    try {
      return JSON.parse(fs.readFileSync(qPath, "utf8")) as CourseQueueFile;
    } catch {
      // fall through
    }
  }
  const items = (report?.decision_queue ?? []).map((slug) => ({
    slug,
    title: report?.rows.find((r) => r.slug === slug)?.title ?? slug,
    source: "decision",
    enabled: true,
  }));
  return { items };
}

export function saveQueue(repoRoot: string, queue: CourseQueueFile): void {
  const qPath = queueFilePath(repoRoot);
  fs.mkdirSync(path.dirname(qPath), { recursive: true });
  fs.writeFileSync(qPath, `${JSON.stringify(queue, null, 2)}\n`, "utf8");
}

export function initCourseRunFromBacklog(repoRoot: string, slug: string): string {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const handoffPath = path.join(courseDir, "handoff.json");
  if (fs.existsSync(handoffPath)) return handoffPath;

  const planDir = path.join(repoRoot, ".course-plan");
  const backlogPath = path.join(planDir, "backlog.json");
  const backlog = JSON.parse(fs.readFileSync(backlogPath, "utf8")) as {
    proposals?: Array<Record<string, unknown>>;
    shortlist?: Array<Record<string, unknown>>;
  };
  const list = backlog.proposals ?? backlog.shortlist ?? [];
  const prop = list.find((p) => p.slug === slug);
  if (!prop) {
    throw new Error(`Không tìm thấy proposal '${slug}' trong backlog.json`);
  }

  const mapSlug = typeof prop.map === "string" ? prop.map.trim() : "";
  if (!mapSlug) {
    throw new Error(`Proposal '${slug}' thiếu trường map (hoặc đang ở định dạng cũ).`);
  }

  const pathsDir = path.join(planDir, "paths");
  const mapPath = path.join(pathsDir, `${mapSlug}.json`);
  if (!fs.existsSync(mapPath)) {
    throw new Error(`Không tìm thấy file map '${mapSlug}' tại ${mapPath}`);
  }
  const mapData = JSON.parse(fs.readFileSync(mapPath, "utf8")) as Record<string, unknown>;
  const docPath = path.join(repoRoot, "docs", "learn", "learn-proposal.md");
  const proposalDocContent = fs.existsSync(docPath) ? fs.readFileSync(docPath, "utf8") : null;
  const mapLint = lintMapData(mapData, { proposalDocContent, pathsDir });
  if (!mapLint.ok) {
    throw new Error(`Map '${mapSlug}' không hợp lệ: ${mapLint.problems.join("; ")}`);
  }
  if (mapData.status !== "approved") {
    throw new Error(`Map '${mapSlug}' chưa được approved (status=${String(mapData.status ?? "")})`);
  }

  const evalPath = path.join(planDir, "evaluations", `${slug}.json`);
  if (!fs.existsSync(evalPath)) {
    throw new Error(`Thiếu file evaluation '${evalPath}' — không thể sinh handoff.json`);
  }
  const evaluation = JSON.parse(fs.readFileSync(evalPath, "utf8")) as Record<string, unknown>;
  const catalogPath = path.join(planDir, "catalog.json");
  const catalogData = fs.existsSync(catalogPath)
    ? (JSON.parse(fs.readFileSync(catalogPath, "utf8")) as Record<string, unknown>)
    : null;
  const evLint = lintEvaluationData(evaluation, {
    catalogData,
    mapData,
    pathsDir,
  });
  if (!evLint.ok) {
    throw new Error(`Evaluation '${slug}' không hợp lệ: ${evLint.problems.join("; ")}`);
  }

  const handoff = generateHandoff({ proposal: prop, map: mapData, evaluation });
  fs.mkdirSync(courseDir, { recursive: true });
  fs.writeFileSync(handoffPath, `${JSON.stringify(handoff, null, 2)}\n`, "utf8");
  return handoffPath;
}

export async function runQueuedCourses(
  repoRoot: string,
  slugs: readonly string[],
  lessonLimit: number | undefined,
  opts: RunOptions,
): Promise<QueueRunSummary> {
  const results: QueueCourseResult[] = [];
  let haltedReason: string | null = null;

  for (const slug of slugs) {
    const courseDir = path.join(repoRoot, ".course-runs", slug);
    if (
      !fs.existsSync(path.join(courseDir, "handoff.json")) &&
      !fs.existsSync(path.join(courseDir, "metadata.json"))
    ) {
      try {
        if (
          fs.existsSync(path.join(courseDir, "blueprint.json")) ||
          fs.existsSync(path.join(courseDir, "evaluation.json"))
        ) {
          buildHandoffFromRun(repoRoot, slug);
        } else {
          initCourseRunFromBacklog(repoRoot, slug);
        }
      } catch (err) {
        const reason = `Không khởi tạo được '${slug}': ${err instanceof Error ? err.message : String(err)}`;
        results.push({ slug, outcome: "error", detail: reason });
        haltedReason = reason;
        break;
      }
    }

    const report = inspectCourse(repoRoot, courseDir, false, { maxCycles: opts.max_cycles });
    const currPhaseId = report.phase?.current_phase?.id ?? null;
    const hasResearch = currPhaseId
      ? fs.existsSync(path.join(courseDir, "research", `${currPhaseId}.json`))
      : report.gates.has_research;
    const hasCurriculum = currPhaseId
      ? fs.existsSync(path.join(courseDir, "curriculum", `${currPhaseId}.json`))
      : report.gates.has_curriculum;
    const prepSteps: Array<[boolean, CourseStepKind]> = [
      [!report.gates.has_brief, "brief"],
      [!hasResearch, "research"],
      [!hasCurriculum, "curriculum"],
      [report.gates.curriculum_review !== "đạt", "curriculum-review"],
    ];

    let stepHalted = false;
    for (const [needed, step] of prepSteps) {
      if (!needed) continue;
      try {
        const out = await runCourseStep(repoRoot, slug, step, opts);
        if (opts.dry_run) {
          results.push({
            slug,
            outcome: "dry_run_step",
            detail: `Planned step ${out.step} (${out.provider}:${out.model})`,
          });
          stepHalted = true;
          break;
        }
        if (out.result === "cần_sửa" && step === "curriculum-review") {
          const reason = `'${slug}' curriculum-review trả về cần_sửa`;
          results.push({ slug, outcome: "needs_attention", detail: reason });
          haltedReason = reason;
          stepHalted = true;
          break;
        }
      } catch (err) {
        const reason = `'${slug}' bước ${step} lỗi: ${err instanceof Error ? err.message : String(err)}`;
        results.push({ slug, outcome: "error", detail: reason });
        haltedReason = reason;
        stepHalted = true;
        break;
      }
    }

    if (stepHalted) {
      if (haltedReason) break;
      continue;
    }

    const out = await runCourse(repoRoot, slug, lessonLimit, opts);
    if (out.halted_reason) {
      results.push({
        slug,
        outcome: "halted",
        detail: `Đã chạy ${out.processed.length} bài, dừng: ${out.halted_reason}`,
      });
      haltedReason = `'${slug}': ${out.halted_reason}`;
      break;
    }

    const updated = inspectCourse(repoRoot, courseDir, false, { maxCycles: opts.max_cycles });
    const readyFinal =
      updated.summary.total > 0 &&
      updated.summary.đạt === updated.summary.total &&
      updated.gates.course_review !== "đạt";
    if (readyFinal && !opts.dry_run) {
      const rev = await runCourseStep(repoRoot, slug, "course-review", opts);
      results.push({
        slug,
        outcome: rev.result,
        detail: `Hoàn tất ${out.processed.length} bài + course-review (${rev.result})`,
      });
    } else {
      results.push({
        slug,
        outcome: opts.dry_run ? "dry_run" : "ok",
        detail: `Đã xử lý ${out.processed.length} bài`,
      });
    }
  }

  return { results, halted_reason: haltedReason };
}

export interface PhaseDoneOutcome {
  ok: boolean;
  slug: string;
  phase_id: string;
  missing_gates: string[];
  next_phase: { id: string; title: string } | null;
  all_done: boolean;
}

export function completeCoursePhase(
  repoRoot: string,
  slug: string,
  options?: { maxCycles?: number },
): PhaseDoneOutcome {
  const active = assertActivePhase(resolveCoursePhaseState(repoRoot, slug), slug);
  const currentPhase = active.current_phase!;
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const report = inspectCourse(repoRoot, courseDir, true, { maxCycles: options?.maxCycles });
  const gate = evaluatePhaseGates(repoRoot, courseDir, currentPhase.id, report.lessons);

  if (!gate.passed) {
    return {
      ok: false,
      slug,
      phase_id: currentPhase.id,
      missing_gates: gate.missing,
      next_phase: null,
      all_done: false,
    };
  }

  const nextProduced = [...active.produced_phases, currentPhase.id];
  const backlogPath = path.join(repoRoot, ".course-plan", "backlog.json");
  const backlogObj = readJsonOptionalLocal(backlogPath);
  const backlogProposals = Array.isArray(backlogObj?.proposals)
    ? (backlogObj.proposals as Array<Record<string, unknown>>)
    : [];
  const matchingChosen = backlogProposals.find(
    (p) => p && typeof p === "object" && p.slug === slug && p.status === "chosen",
  );
  if (matchingChosen) {
    markPhaseDone(repoRoot, slug, currentPhase.id);
  }
  writeCoursePhaseStateFile(courseDir, nextProduced);

  const nextPhase = active.phases.find((phase) => !nextProduced.includes(phase.id)) ?? null;

  return {
    ok: true,
    slug,
    phase_id: currentPhase.id,
    missing_gates: [],
    next_phase: nextPhase ? { id: nextPhase.id, title: nextPhase.title } : null,
    all_done: nextPhase === null,
  };
}

const VALID_COURSE_LOCALES = new Set(["en", "vi", "ja", "ko", "zh-CN", "zh-TW", "es"]);
const SLUG_REGEX = /^[a-z0-9][a-z0-9-]*$/;

export interface StartCourseOptions {
  kind?: string;
  entry?: string;
  map?: string;
  language?: string;
  targets?: "all" | "none" | string[];
  scopeNote?: string;
  force?: boolean;
}

export function startCourseRun(
  repoRoot: string,
  slugRaw: string,
  options?: StartCourseOptions,
): StartCourseOutcome {
  const root = path.resolve(repoRoot);
  const slug = slugRaw.trim().toLowerCase();
  if (!SLUG_REGEX.test(slug)) {
    throw new Error(`Slug khóa học không hợp lệ: "${slugRaw}" (chỉ dùng chữ thường, số và dấu '-')`);
  }

  const mapSlug = (options?.map?.trim().toLowerCase() || slug);
  if (!SLUG_REGEX.test(mapSlug)) {
    throw new Error(`Map slug không hợp lệ: "${options?.map}"`);
  }

  const language = (options?.language?.trim() || "en");
  if (!VALID_COURSE_LOCALES.has(language)) {
    throw new Error(
      `Ngôn ngữ "${language}" không hợp lệ (hỗ trợ: ${Array.from(VALID_COURSE_LOCALES).join(", ")})`,
    );
  }

  let targetLocales: string[] | null = null;
  if (options?.targets === "none") {
    targetLocales = [];
  } else if (Array.isArray(options?.targets)) {
    const cleaned: string[] = [];
    for (const loc of options.targets) {
      const trimmed = loc.trim();
      if (!trimmed) continue;
      if (!VALID_COURSE_LOCALES.has(trimmed)) {
        throw new Error(
          `Target locale "${trimmed}" không hợp lệ (hỗ trợ: ${Array.from(VALID_COURSE_LOCALES).join(", ")})`,
        );
      }
      if (trimmed !== language && !cleaned.includes(trimmed)) {
        cleaned.push(trimmed);
      }
    }
    targetLocales = cleaned;
  }

  const courseDir = path.join(root, ".course-runs", slug);
  const orderPath = path.join(courseDir, "order.json");
  if (fs.existsSync(orderPath) && !options?.force) {
    throw new Error(`Khóa "${slug}" đã có order.json tại ${orderPath} (dùng --force để ghi đè)`);
  }

  const planDir = path.join(root, ".course-plan");
  const pathsDir = path.join(planDir, "paths");
  const sharedMapPath = path.join(pathsDir, `${mapSlug}.json`);
  const sharedMap = readJsonOptionalLocal(sharedMapPath);
  const defaultFocus = findDefaultFocusEntry(mapSlug);

  const kind =
    options?.kind?.trim() ||
    (typeof sharedMap?.kind === "string" && sharedMap.kind.trim() ? sharedMap.kind.trim() : null) ||
    defaultFocus?.kind ||
    null;
  if (kind !== null && !MAP_KINDS.has(kind)) {
    throw new Error(`Kind "${kind}" không hợp lệ (chỉ dùng: ecosystem, role, skill)`);
  }

  const entry =
    options?.entry?.trim() ||
    (typeof sharedMap?.entry === "string" && sharedMap.entry.trim() ? sharedMap.entry.trim() : null) ||
    defaultFocus?.entry ||
    null;

  const catalogData =
    readJsonOptionalLocal(path.join(planDir, "catalog.json")) ??
    readJsonOptionalLocal(path.join(planDir, "catalog-export.json"));
  const catalogCourses = Array.isArray(catalogData?.courses)
    ? (catalogData.courses as Array<Record<string, unknown>>)
    : [];
  const normalizedCourses = catalogCourses.map((c) =>
    typeof c.state === "string" ? c : { ...c, state: "in_catalog" },
  );
  const { db: relatedProdCourses } = matchRelatedCatalogCourses(normalizedCourses, mapSlug, {
    entry,
    excludeSlug: slug,
  });

  const order: CourseOrder = {
    slug,
    map: mapSlug,
    kind,
    entry,
    language,
    target_locales: targetLocales,
    scope_note: options?.scopeNote?.trim() || null,
    related_prod_courses: relatedProdCourses,
    created_on: new Date().toISOString().slice(0, 10),
  };

  fs.mkdirSync(courseDir, { recursive: true });
  fs.writeFileSync(orderPath, `${JSON.stringify(order, null, 2)}\n`, "utf8");

  const phaseStatePath = initializeCoursePhaseState(root, slug);

  const runMapPath = path.join(courseDir, "map.json");
  let mapReused = false;
  if (fs.existsSync(runMapPath)) {
    mapReused = true;
  } else if (sharedMap && sharedMap.status === "approved") {
    const docPath = path.join(root, "docs", "learn", "learn-proposal.md");
    const proposalDocContent = fs.existsSync(docPath) ? fs.readFileSync(docPath, "utf8") : null;
    const lintRes = lintMapData(sharedMap, { proposalDocContent, pathsDir });
    if (lintRes.ok) {
      fs.copyFileSync(sharedMapPath, runMapPath);
      mapReused = true;
    }
  }

  const nextStep = mapReused
    ? `Generator Step 0b: viết .course-runs/${slug}/blueprint.json rồi chạy pnpm cm build-handoff ${slug}`
    : `Generator Step 0a: dựng & duyệt .course-runs/${slug}/map.json, viết blueprint.json rồi chạy pnpm cm build-handoff ${slug}`;

  return {
    slug,
    map_slug: mapSlug,
    course_dir: courseDir,
    order_path: orderPath,
    phase_state_path: phaseStatePath,
    map_path: fs.existsSync(runMapPath) ? runMapPath : null,
    map_reused: mapReused,
    order,
    next_step: nextStep,
  };
}

export function buildHandoffFromRun(repoRoot: string, slugRaw: string): BuildHandoffOutcome {
  const root = path.resolve(repoRoot);
  const slug = slugRaw.trim();
  const courseDir = path.join(root, ".course-runs", slug);
  if (!fs.existsSync(courseDir)) {
    throw new Error(`Không tìm thấy thư mục khóa học tại ${courseDir} (hãy chạy pnpm cm start ${slug} trước)`);
  }

  const orderData = readJsonOptionalLocal(path.join(courseDir, "order.json"));
  const mapSlug =
    (typeof orderData?.map === "string" && orderData.map.trim()) || slug;

  const planDir = path.join(root, ".course-plan");
  const pathsDir = path.join(planDir, "paths");
  const docPath = path.join(root, "docs", "learn", "learn-proposal.md");
  const proposalDocContent = fs.existsSync(docPath) ? fs.readFileSync(docPath, "utf8") : null;

  const runMapPath = path.join(courseDir, "map.json");
  if (!fs.existsSync(runMapPath)) {
    const sharedMapPath = path.join(pathsDir, `${mapSlug}.json`);
    const sharedMap = readJsonOptionalLocal(sharedMapPath);
    if (sharedMap && sharedMap.status === "approved") {
      const sharedLint = lintMapData(sharedMap, { proposalDocContent, pathsDir });
      if (sharedLint.ok) {
        fs.copyFileSync(sharedMapPath, runMapPath);
      }
    }
  }
  if (!fs.existsSync(runMapPath)) {
    throw new Error(
      `Thiếu file map tại ${runMapPath} — Generator Step 0a cần dựng và duyệt map.json trước.`,
    );
  }
  const mapData = readJsonOptionalLocal(runMapPath);
  if (!mapData) {
    throw new Error(`Không đọc được JSON từ ${runMapPath}`);
  }
  const mapLint = lintMapData(mapData, { proposalDocContent, pathsDir });
  if (!mapLint.ok) {
    throw new Error(`Map '${slug}' không đạt plan-lint: ${mapLint.problems.join("; ")}`);
  }
  if (mapData.status !== "approved") {
    throw new Error(
      `Map '${slug}' chưa được duyệt (status="${String(mapData.status ?? "")}", yêu cầu "approved")`,
    );
  }

  const blueprintPath = path.join(courseDir, "blueprint.json");
  const evalPath = path.join(courseDir, "evaluation.json");
  const specPath = fs.existsSync(blueprintPath)
    ? blueprintPath
    : fs.existsSync(evalPath)
      ? evalPath
      : null;
  if (!specPath) {
    throw new Error(
      `Thiếu ${blueprintPath} (hoặc evaluation.json) — Generator Step 0b cần soạn blueprint trước khi sinh handoff.json.`,
    );
  }
  const rawSpec = readJsonOptionalLocal(specPath);
  if (!rawSpec) {
    throw new Error(`Không đọc được JSON từ ${specPath}`);
  }

  const isFullEval = rawSpec.handoff && typeof rawSpec.handoff === "object" && !Array.isArray(rawSpec.handoff);
  const handoffSpec: Record<string, unknown> = isFullEval
    ? { ...(rawSpec.handoff as Record<string, unknown>) }
    : {
        title: rawSpec.title,
        audience: rawSpec.audience,
        level: rawSpec.level,
        promise: rawSpec.promise,
        final_product: rawSpec.final_product,
        ...(rawSpec.differentiation !== undefined ? { differentiation: rawSpec.differentiation } : {}),
        ...(rawSpec.corelia_hook !== undefined ? { corelia_hook: rawSpec.corelia_hook } : {}),
        ...(rawSpec.out_of_scope !== undefined ? { out_of_scope: rawSpec.out_of_scope } : {}),
        ...(rawSpec.language !== undefined ? { language: rawSpec.language } : {}),
        ...(rawSpec.target_locales !== undefined ? { target_locales: rawSpec.target_locales } : {}),
      };

  if (
    (handoffSpec.language === undefined || handoffSpec.language === null) &&
    typeof orderData?.language === "string" &&
    orderData.language.trim()
  ) {
    handoffSpec.language = orderData.language.trim();
  }
  if (
    handoffSpec.target_locales === undefined &&
    Array.isArray(orderData?.target_locales)
  ) {
    handoffSpec.target_locales = [...orderData.target_locales];
  }

  const normalizedEval: Record<string, unknown> = isFullEval
    ? {
        ...rawSpec,
        slug: typeof rawSpec.slug === "string" && rawSpec.slug.trim() ? rawSpec.slug.trim() : slug,
        map: typeof rawSpec.map === "string" && rawSpec.map.trim() ? rawSpec.map.trim() : String(mapData.slug ?? mapSlug),
        handoff: handoffSpec,
      }
    : {
        slug,
        map: String(mapData.slug ?? mapSlug),
        catalog:
          rawSpec.catalog && typeof rawSpec.catalog === "object"
            ? rawSpec.catalog
            : { verdict: "new", basis: "Đối chiếu catalog trong Generator Step 0" },
        feasibility:
          rawSpec.feasibility && typeof rawSpec.feasibility === "object"
            ? rawSpec.feasibility
            : { verdict: "feasible", basis: "Đối chiếu platform.md trong Generator Step 0" },
        handoff: handoffSpec,
      };

  const catalogData = readJsonOptionalLocal(path.join(planDir, "catalog.json"));
  const evLint = lintEvaluationData(normalizedEval, {
    catalogData,
    mapData,
    pathsDir,
  });
  if (!evLint.ok) {
    throw new Error(`Blueprint/Evaluation '${slug}' không hợp lệ: ${evLint.problems.join("; ")}`);
  }

  const catVerdict = (normalizedEval.catalog as { verdict?: unknown })?.verdict;
  if (catVerdict !== "new") {
    throw new Error(
      `Blueprint '${slug}' bị chặn bởi catalog.verdict="${String(catVerdict ?? "")}" (yêu cầu "new")`,
    );
  }
  const feasVerdict = (normalizedEval.feasibility as { verdict?: unknown })?.verdict;
  if (feasVerdict === "not_feasible") {
    throw new Error(`Blueprint '${slug}' bị chặn bởi feasibility.verdict="not_feasible"`);
  }

  if ((orderData?.kind ?? mapData.kind) !== "complete_existing") {
    const coverError = validateCoverLabel(mapData.cover_label);
    if (coverError) throw new Error(`Map '${slug}': ${coverError}`);
  }

  const handoff = generateHandoff({
    proposal: {
      slug,
      map: String(mapData.slug ?? mapSlug),
      title: String(handoffSpec.title ?? mapData.title ?? slug),
    },
    map: mapData,
    evaluation: normalizedEval,
  });

  const handoffPath = path.join(courseDir, "handoff.json");
  fs.writeFileSync(handoffPath, `${JSON.stringify(handoff, null, 2)}\n`, "utf8");

  const phaseStatePath = initializeCoursePhaseState(root, slug);

  const phasesTotal = Array.isArray(handoff.phases) ? handoff.phases.length : 0;
  return {
    slug,
    map_slug: String(mapData.slug ?? mapSlug),
    handoff_path: handoffPath,
    phase_state_path: phaseStatePath,
    phases_total: phasesTotal,
    language: typeof handoff.language === "string" ? handoff.language : null,
    target_locales: Array.isArray(handoff.target_locales)
      ? (handoff.target_locales as string[])
      : null,
  };
}

function readJsonOptionalLocal(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

export function buildPlannerState(
  repoRoot: string,
  options?: { refreshCatalog?: boolean; remoteCatalog?: {
    courses: Array<Record<string, unknown>>; source: string; exported_at: string;
  } },
): PlannerStateReport {
  const root = path.resolve(repoRoot);
  const planDir = path.join(root, ".course-plan");
  const backlogPath = path.join(planDir, "backlog.json");
  const hasBacklog = fs.existsSync(backlogPath);

  let catalogData: Record<string, unknown> | null = null;
  if (options?.refreshCatalog !== false) {
    catalogData = takeCatalogSnapshot(root, { remoteCatalog: options?.remoteCatalog }) as unknown as Record<string, unknown>;
  } else {
    catalogData = readJsonOptionalLocal(path.join(planDir, "catalog.json"));
  }

  const backlog = hasBacklog ? (readJsonOptionalLocal(backlogPath) ?? {}) : {};
  const focusEntries =
    getFocusEntries(backlog.focus) ??
    DEFAULT_FOCUS_PATHS.map((e) => ({ path: e.path, kind: e.kind, entry: e.entry }));
  const proposals = Array.isArray(backlog.proposals)
    ? (backlog.proposals as Array<Record<string, unknown>>)
    : [];

  const pathsDir = path.join(planDir, "paths");
  const docPath = path.join(root, "docs", "learn", "learn-proposal.md");
  const proposalDocContent = fs.existsSync(docPath) ? fs.readFileSync(docPath, "utf8") : null;

  const catalogCourses = Array.isArray(catalogData?.courses)
    ? (catalogData.courses as Array<Record<string, unknown>>)
    : [];
  const exportMeta = (catalogData?.export_metadata && typeof catalogData.export_metadata === "object"
    ? catalogData.export_metadata
    : null) as { export_status?: unknown; exported_at?: unknown } | null;
  const rawExportStatus = exportMeta?.export_status;
  const catalogExportStatus: "fresh" | "stale" | "missing" =
    rawExportStatus === "stale"
      ? "stale"
      : rawExportStatus === "missing" || !exportMeta
        ? "missing"
        : "fresh";
  const catalogExportedAt =
    typeof exportMeta?.exported_at === "string" ? exportMeta.exported_at : null;

  // Quét các khóa V2 đã mở đơn (có order.json trong .course-runs/<slug>/)
  const runsRoot = path.join(root, ".course-runs");
  const orderRunsByMap = new Map<
    string,
    { slug: string; order: Record<string, unknown> }
  >();
  if (fs.existsSync(runsRoot)) {
    try {
      for (const ent of fs.readdirSync(runsRoot, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const orderObj = readJsonOptionalLocal(path.join(runsRoot, ent.name, "order.json"));
        if (!orderObj) continue;
        const mSlug =
          typeof orderObj.map === "string" && orderObj.map.trim()
            ? orderObj.map.trim()
            : ent.name;
        if (!orderRunsByMap.has(mSlug)) {
          orderRunsByMap.set(mSlug, { slug: ent.name, order: orderObj });
        }
      }
    } catch {
      // ignore scan error
    }
  }

  const mapQueue: Array<{ path: string; kind?: string; entry?: string }> = [...focusEntries];
  const seenMaps = new Set(focusEntries.map((e) => e.path));
  for (const p of proposals) {
    if (!isOccupyingMapProposal(p)) continue;
    const m = typeof p.map === "string" ? p.map.trim() : "";
    if (m && !seenMaps.has(m)) {
      seenMaps.add(m);
      mapQueue.push({ path: m });
    }
  }
  for (const [mSlug, info] of orderRunsByMap.entries()) {
    if (!seenMaps.has(mSlug)) {
      seenMaps.add(mSlug);
      mapQueue.push({
        path: mSlug,
        kind: typeof info.order.kind === "string" ? info.order.kind : undefined,
        entry: typeof info.order.entry === "string" ? info.order.entry : undefined,
      });
    }
  }

  const warnings: string[] = [];
  if (catalogExportStatus === "stale") {
    warnings.push(
      `catalog-export.json cũ từ ${catalogExportedAt || "không rõ"} (nên refresh export từ DB trước khi chốt khóa mới).`,
    );
  } else if (catalogExportStatus === "missing") {
    warnings.push(
      "Chưa có catalog-export.json từ DB local — chỉ đối chiếu được với các khóa trong .course-runs/.",
    );
  }

  const indexedRows: Array<{ index: number; row: PlannerMapStateRow }> = [];

  for (let idx = 0; idx < mapQueue.length; idx++) {
    const focusItem = mapQueue[idx];
    const mapSlug = focusItem.path;

    const occupyingProp = proposals.find((p) => isOccupyingMapProposal(p, mapSlug)) ?? null;
    const orderEntry = orderRunsByMap.get(mapSlug) ?? null;

    const propSlugFromBacklog =
      typeof occupyingProp?.slug === "string" ? occupyingProp.slug : null;
    const propStatusFromBacklog =
      typeof occupyingProp?.status === "string" ? occupyingProp.status : null;

    // Xác định thư mục run cục bộ: ưu tiên order.json (V2), rồi proposal backlog, rồi thư mục có handoff/phase-state khớp mapSlug
    let runSlug: string | null = orderEntry?.slug ?? propSlugFromBacklog ?? null;
    if (!runSlug) {
      const directDir = path.join(runsRoot, mapSlug);
      if (
        fs.existsSync(path.join(directDir, "handoff.json")) ||
        fs.existsSync(path.join(directDir, "phase-state.json")) ||
        fs.existsSync(path.join(directDir, "map.json"))
      ) {
        runSlug = mapSlug;
      }
    }

    const courseDir = runSlug ? path.join(runsRoot, runSlug) : null;
    const orderData = orderEntry?.order ?? (courseDir ? readJsonOptionalLocal(path.join(courseDir, "order.json")) : null);
    const runHandoff = courseDir ? readJsonOptionalLocal(path.join(courseDir, "handoff.json")) : null;
    const runBrief = courseDir ? readJsonOptionalLocal(path.join(courseDir, "brief.json")) : null;
    const runPhaseState = courseDir ? readCoursePhaseStateFile(courseDir) : null;

    // Ưu tiên đọc map tự chứa trong .course-runs/<runSlug>/map.json, fallback sang .course-plan/paths/<mapSlug>.json
    const runMapFile = courseDir ? path.join(courseDir, "map.json") : null;
    const sharedMapFile = path.join(pathsDir, `${mapSlug}.json`);
    const activeMapFile =
      runMapFile && fs.existsSync(runMapFile)
        ? runMapFile
        : fs.existsSync(sharedMapFile)
          ? sharedMapFile
          : null;

    const mapData = activeMapFile ? readJsonOptionalLocal(activeMapFile) : null;
    let mapStatus: PlannerMapStatus = "missing";
    let mapProblems: string[] = [];
    let phases: Array<{ id?: string; title?: string }> = [];

    if (!activeMapFile) {
      mapStatus = "missing";
    } else if (!mapData) {
      mapStatus = "invalid";
      mapProblems = [`File map "${path.basename(activeMapFile)}" không đọc được JSON`];
    } else {
      const lintRes = lintMapData(mapData, { proposalDocContent, pathsDir });
      mapProblems = [...lintRes.problems];
      if (mapProblems.some((p) => p.includes("legacy"))) {
        mapStatus = "legacy";
      } else if (!lintRes.ok) {
        mapStatus = "invalid";
      } else if (mapData.status === "approved") {
        mapStatus = "approved";
      } else {
        mapStatus = "draft";
      }
      phases = Array.isArray(mapData.phases)
        ? (mapData.phases as Array<{ id?: string; title?: string }>)
        : [];
    }

    if (Array.isArray(runHandoff?.phases) && runHandoff.phases.length > 0) {
      phases = runHandoff.phases as Array<{ id?: string; title?: string }>;
    }

    const kind =
      (typeof mapData?.kind === "string" && mapData.kind) ||
      (typeof orderData?.kind === "string" && orderData.kind) ||
      focusItem.kind ||
      null;
    const entry =
      (typeof mapData?.entry === "string" && mapData.entry) ||
      (typeof orderData?.entry === "string" && orderData.entry) ||
      focusItem.entry ||
      null;

    const doneIds = runPhaseState
      ? runPhaseState.produced_phases
      : Array.isArray(occupyingProp?.produced_phases)
        ? occupyingProp.produced_phases.filter((x): x is string => typeof x === "string")
        : [];
    const doneSet = new Set(doneIds);
    const phasesTotal = phases.length;
    const phasesDone =
      phasesTotal > 0 ? phases.filter((p) => typeof p.id === "string" && doneSet.has(p.id)).length : doneIds.length;
    const nextPhaseObj = phases.find((p) => typeof p.id === "string" && !doneSet.has(p.id)) ?? null;
    const nextPhase =
      nextPhaseObj && typeof nextPhaseObj.id === "string"
        ? { id: nextPhaseObj.id, title: String(nextPhaseObj.title ?? nextPhaseObj.id) }
        : null;

    let primaryLocale: string | null = null;
    let targetLocales: string[] | null = null;
    let localizedLocales: string[] = [];
    let courseRunStatus: string | null = null;

    if (runSlug && courseDir) {
      const rawLang =
        typeof runBrief?.language === "string" && runBrief.language.trim()
          ? runBrief.language.trim()
          : typeof runHandoff?.language === "string" && runHandoff.language.trim()
            ? runHandoff.language.trim()
            : typeof orderData?.language === "string" && orderData.language.trim()
              ? orderData.language.trim()
              : runBrief
                ? "vi"
                : null;
      primaryLocale = rawLang;
      if (rawLang) {
        const cfgObj = runBrief ?? runHandoff ?? orderData ?? {};
        try {
          targetLocales = resolveCourseTargetLocales(rawLang, cfgObj);
        } catch {
          targetLocales = null;
        }
      }
      const localesDir = path.join(courseDir, "locales");
      if (fs.existsSync(localesDir)) {
        try {
          localizedLocales = fs
            .readdirSync(localesDir, { withFileTypes: true })
            .filter(
              (d) =>
                d.isDirectory() &&
                fs.existsSync(path.join(localesDir, d.name, "course.json")),
            )
            .map((d) => d.name)
            .sort();
        } catch {
          localizedLocales = [];
        }
      }
      if (fs.existsSync(courseDir)) {
        try {
          const rep = inspectCourse(root, courseDir, false);
          courseRunStatus = `${rep.overall_status} (${rep.summary.đạt}/${rep.summary.total})`;
        } catch {
          courseRunStatus = "đã có thư mục";
        }
      }
    }

    const { db: relatedDbCourses, local: relatedLocalCourses } = matchRelatedCatalogCourses(
      catalogCourses,
      mapSlug,
      { entry, excludeSlug: runSlug },
    );

    const isV2ActiveRun = Boolean(orderData || (runHandoff && !occupyingProp));
    const isLegacyActiveProposal = Boolean(
      !isV2ActiveRun &&
        occupyingProp &&
        (propStatusFromBacklog === "chosen" || propStatusFromBacklog === "produced"),
    );

    let nextAction: PlannerNextAction;
    let displayRunSlug: string | null = null;
    let displayRunStatus: string | null = null;

    if (isV2ActiveRun && runSlug) {
      displayRunSlug = runSlug;
      if (!runHandoff) {
        nextAction = "blueprint";
        displayRunStatus = "blueprint";
      } else if (phasesTotal > 0 && phasesDone >= phasesTotal) {
        const missingTargets = (targetLocales ?? []).filter(
          (loc) => !localizedLocales.includes(loc),
        );
        nextAction = missingTargets.length > 0 ? "localize" : "done";
        displayRunStatus = nextAction === "done" ? "done" : "localize";
      } else {
        nextAction = "continue_phase";
        displayRunStatus = "active";
      }
    } else if (isLegacyActiveProposal && propSlugFromBacklog) {
      displayRunSlug = propSlugFromBacklog;
      displayRunStatus = propStatusFromBacklog;
      if (mapStatus === "draft" || mapStatus === "invalid") {
        nextAction = "fix_map";
      } else if (
        propStatusFromBacklog === "produced" ||
        (phasesTotal > 0 && phasesDone >= phasesTotal)
      ) {
        const missingTargets = (targetLocales ?? []).filter(
          (loc) => !localizedLocales.includes(loc),
        );
        nextAction = missingTargets.length > 0 ? "localize" : "done";
      } else {
        const decision = decideNext({ repoRoot: root, onlySlug: propSlugFromBacklog });
        if (decision.pick?.slug === propSlugFromBacklog) {
          nextAction = "continue_phase";
        } else {
          nextAction = "evaluate";
          const blockEntry =
            decision.needs_research[0] ?? decision.updates[0] ?? decision.rejected[0];
          const blockReason =
            typeof blockEntry?.reason === "string" && blockEntry.reason.trim()
              ? blockEntry.reason.trim()
              : "cần đánh giá lại evaluation";
          warnings.push(`Khóa ${propSlugFromBacklog} bị chặn ở gate next.mjs: ${blockReason}`);
        }
      }
    } else if (mapStatus === "draft" || mapStatus === "invalid") {
      nextAction = "fix_map";
    } else {
      // V2 Thin Planner: khóa chưa mở đơn luôn sẵn sàng chọn (`start`), bất kể đã có sẵn map tái sử dụng hay chưa.
      nextAction = "start";
    }

    if (nextAction === "continue_phase" && displayRunSlug) {
      warnings.push(
        `Khóa đang chạy dở: ${displayRunSlug} (phase ${phasesDone}/${phasesTotal}, tiếp theo: ${nextPhase?.id ?? "?"}).`,
      );
    } else if (nextAction === "blueprint" && displayRunSlug) {
      warnings.push(
        `Khóa đang ở Generator Step 0 (blueprint): ${displayRunSlug} (${mapStatus === "approved" ? "đã có map, cần blueprint.json + build-handoff" : "cần dựng map.json + blueprint.json + build-handoff"}).`,
      );
    }

    indexedRows.push({
      index: idx,
      row: {
        map_slug: mapSlug,
        kind,
        entry,
        map_status: mapStatus,
        map_problems: mapProblems,
        phases_total: phasesTotal,
        proposal_slug: displayRunSlug,
        proposal_status: displayRunStatus,
        phases_done: phasesDone,
        next_phase: nextPhase,
        primary_locale: primaryLocale,
        target_locales: targetLocales,
        localized_locales: localizedLocales,
        course_run_status: courseRunStatus,
        related_db_courses: relatedDbCourses,
        related_local_courses: relatedLocalCourses,
        next_action: nextAction,
      },
    });
  }

  // Xếp thứ tự ưu tiên theo trạng thái & độ phủ Prod (không phạt khóa thiếu map):
  // 0: đang chạy dở (continue_phase / blueprint / evaluate / localize / fix_map)
  // 1: chưa bắt đầu + chưa có khóa Prod liên quan (khoảng trống ưu tiên)
  // 2: chưa bắt đầu + đã có khóa Prod liên quan
  // 3: đã xong (done)
  const rankTier = (r: PlannerMapStateRow): number => {
    if (
      r.next_action === "continue_phase" ||
      r.next_action === "blueprint" ||
      r.next_action === "evaluate" ||
      r.next_action === "localize" ||
      r.next_action === "fix_map"
    ) {
      return 0;
    }
    if (r.next_action === "done") return 3;
    return r.related_db_courses.length === 0 ? 1 : 2;
  };

  indexedRows.sort((a, b) => {
    const tierDiff = rankTier(a.row) - rankTier(b.row);
    if (tierDiff !== 0) return tierDiff;
    return a.index - b.index;
  });

  return {
    focus_count: focusEntries.length,
    catalog_export_status: catalogExportStatus,
    catalog_exported_at: catalogExportedAt,
    rows: indexedRows.map((x) => x.row),
    warnings,
  };
}

export function formatPlannerStateTable(state: PlannerStateReport): string {
  const expTime = state.catalog_exported_at ? state.catalog_exported_at.slice(0, 10) : "none";
  const header = `### Planner State (catalog: ${state.catalog_export_status.toUpperCase()} @ ${expTime} | focus: ${state.focus_count} maps)`;
  const cols = [
    "Map",
    "Kind",
    "Map Status",
    "Run",
    "Phase",
    "Locales (runs)",
    "Related Courses",
    "Next Action",
  ];
  const lines = [
    header,
    "",
    `| ${cols.join(" | ")} |`,
    `| ${cols.map(() => "---").join(" | ")} |`,
  ];

  for (const r of state.rows) {
    const mapSt =
      r.map_status === "approved" && r.phases_total > 0
        ? `approved (${r.phases_total}p)`
        : r.map_status;
    const runStr = r.proposal_slug
      ? `${r.proposal_slug} (${r.proposal_status ?? "active"})`
      : "—";
    const phaseStr =
      r.phases_total > 0 && r.proposal_slug
        ? r.next_phase
          ? `${r.phases_done}/${r.phases_total} (next: ${r.next_phase.id})`
          : `${r.phases_done}/${r.phases_total}`
        : "—";
    let locStr = "—";
    if (r.primary_locale) {
      const targetCnt = r.target_locales ? r.target_locales.length : 0;
      locStr =
        targetCnt > 0
          ? `${r.primary_locale} (${r.localized_locales.length}/${targetCnt} loc)`
          : `${r.primary_locale} (single)`;
    }
    const relatedParts = [
      ...r.related_db_courses.map((d) => `${d.slug} (${d.published} pub)`),
      ...r.related_local_courses.map((l) => `${l.slug} (${l.total} local)`),
    ];
    const relStr = relatedParts.length > 0 ? relatedParts.join(", ") : "—";

    const cells = [
      r.map_slug,
      r.kind ?? "—",
      mapSt,
      runStr,
      phaseStr,
      locStr,
      relStr,
      r.next_action,
    ].map(escapeCell);
    lines.push(`| ${cells.join(" | ")} |`);
  }

  if (state.warnings.length > 0) {
    lines.push("", "Cảnh báo:");
    for (const w of state.warnings) {
      lines.push(`- ${w}`);
    }
  }

  return lines.join("\n");
}
