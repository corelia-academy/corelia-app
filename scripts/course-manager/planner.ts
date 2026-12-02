import fs from "node:fs";
import path from "node:path";
import { takeCatalogSnapshot } from "../../.claude/skills/course-planner/scripts/catalog-snapshot.mjs";
import {
  getFocusEntries,
  isOccupyingMapProposal,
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
import { assertActivePhase, resolveCoursePhaseState } from "./phase.ts";
import { evaluatePhaseGates, inspectCourse } from "./state.ts";
import type {
  CourseQueueFile,
  CourseStepKind,
  PlannerMapStateRow,
  PlannerMapStatus,
  PlannerNextAction,
  PlannerRelatedDbCourse,
  PlannerRelatedLocalCourse,
  PlannerStateReport,
  PlanReport,
  QueueCourseResult,
  QueueRunSummary,
  RankedProposal,
  RunOptions,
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
        initCourseRunFromBacklog(repoRoot, slug);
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

  markPhaseDone(repoRoot, slug, currentPhase.id);
  const nextPhase = active.phases[active.current_phase_index + 1] ?? null;

  return {
    ok: true,
    slug,
    phase_id: currentPhase.id,
    missing_gates: [],
    next_phase: nextPhase ? { id: nextPhase.id, title: nextPhase.title } : null,
    all_done: nextPhase === null,
  };
}

const RELATED_DB_TOKEN_ALIASES: Readonly<Record<string, readonly string[]>> = {
  ethereum: ["ethereum", "evm", "solidity"],
  nextjs: ["nextjs", "next"],
  "web3-security": ["web3-security", "security", "audit"],
  "full-stack": ["full-stack", "fullstack"],
};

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

function courseMatchesMapTokens(
  course: Record<string, unknown>,
  mapSlug: string,
  tokens: ReadonlySet<string>,
): boolean {
  const slug = typeof course.slug === "string" ? course.slug : "";
  if (!slug) return false;
  const courseMap = typeof course.map === "string" ? course.map : "";
  const slugLower = slug.toLowerCase();
  if (courseMap === mapSlug || slugLower === mapSlug) return true;
  const parts = slugLower.split(/[^a-z0-9]+/).filter(Boolean);
  for (const tok of tokens) {
    if (!tok) continue;
    if (tok.includes("-")) {
      if (
        slugLower === tok ||
        slugLower.startsWith(`${tok}-`) ||
        slugLower.endsWith(`-${tok}`) ||
        slugLower.includes(`-${tok}-`)
      ) {
        return true;
      }
    } else if (parts.includes(tok)) {
      return true;
    }
  }
  return false;
}

function buildMapMatchTokens(mapSlug: string, entry: string | null): Set<string> {
  const tokens = new Set<string>(RELATED_DB_TOKEN_ALIASES[mapSlug] ?? [mapSlug]);
  if (entry) {
    const normEntry = entry.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
    if (normEntry) tokens.add(normEntry);
  }
  return tokens;
}

function matchRelatedCourses(
  mapSlug: string,
  entry: string | null,
  excludeSlug: string | null,
  catalogCourses: readonly Record<string, unknown>[],
): { db: PlannerRelatedDbCourse[]; local: PlannerRelatedLocalCourse[] } {
  const tokens = buildMapMatchTokens(mapSlug, entry);
  const db: PlannerRelatedDbCourse[] = [];
  const local: PlannerRelatedLocalCourse[] = [];

  for (const c of catalogCourses) {
    const slug = typeof c.slug === "string" ? c.slug : "";
    if (!slug || (excludeSlug && slug === excludeSlug)) continue;
    if (!courseMatchesMapTokens(c, mapSlug, tokens)) continue;

    const counts = (c.lesson_counts && typeof c.lesson_counts === "object"
      ? c.lesson_counts
      : null) as { published?: unknown; total?: unknown } | null;
    const published =
      typeof counts?.published === "number"
        ? counts.published
        : typeof c.lessons_published === "number"
          ? c.lessons_published
          : 0;
    const total =
      typeof counts?.total === "number"
        ? counts.total
        : typeof c.lessons_total === "number"
          ? c.lessons_total
          : published;

    if (c.state === "in_catalog" && published > 0) {
      db.push({ slug, published, total });
    } else if (c.state === "produced") {
      local.push({ slug, total });
    }
  }
  return { db, local };
}

export function buildPlannerState(
  repoRoot: string,
  options?: { refreshCatalog?: boolean },
): PlannerStateReport {
  const root = path.resolve(repoRoot);
  const planDir = path.join(root, ".course-plan");
  const backlogPath = path.join(planDir, "backlog.json");
  if (!fs.existsSync(backlogPath)) {
    throw new Error(`Không tìm thấy ${backlogPath} — repo chưa có backlog course-planner.`);
  }

  let catalogData: Record<string, unknown> | null = null;
  if (options?.refreshCatalog !== false) {
    catalogData = takeCatalogSnapshot(root) as unknown as Record<string, unknown>;
  } else {
    catalogData = readJsonOptionalLocal(path.join(planDir, "catalog.json"));
  }

  const backlog = readJsonOptionalLocal(backlogPath) ?? {};
  const focusEntries = getFocusEntries(backlog.focus) ?? [];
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

  const rows: PlannerMapStateRow[] = [];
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

  for (const focusItem of mapQueue) {
    const mapSlug = focusItem.path;
    const mapFile = path.join(pathsDir, `${mapSlug}.json`);
    const mapData = readJsonOptionalLocal(mapFile);
    let mapStatus: PlannerMapStatus = "missing";
    let mapProblems: string[] = [];
    let phases: Array<{ id?: string; title?: string }> = [];

    if (!fs.existsSync(mapFile)) {
      mapStatus = "missing";
    } else if (!mapData) {
      mapStatus = "invalid";
      mapProblems = [`File map "${mapSlug}.json" không đọc được JSON`];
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

    const kind =
      (typeof mapData?.kind === "string" && mapData.kind) || focusItem.kind || null;
    const entry =
      (typeof mapData?.entry === "string" && mapData.entry) || focusItem.entry || null;

    const occupyingProp = proposals.find((p) => isOccupyingMapProposal(p, mapSlug)) ?? null;
    const propSlug = typeof occupyingProp?.slug === "string" ? occupyingProp.slug : null;
    const propStatus = typeof occupyingProp?.status === "string" ? occupyingProp.status : null;
    const doneIds = Array.isArray(occupyingProp?.produced_phases)
      ? occupyingProp.produced_phases.filter((x): x is string => typeof x === "string")
      : [];
    const phasesTotal = phases.length;
    const phasesDone = doneIds.length;
    const nextPhaseObj =
      phasesTotal > 0 && phasesDone < phasesTotal ? phases[phasesDone] : null;
    const nextPhase =
      nextPhaseObj && typeof nextPhaseObj.id === "string"
        ? { id: nextPhaseObj.id, title: String(nextPhaseObj.title ?? nextPhaseObj.id) }
        : null;

    let primaryLocale: string | null = null;
    let targetLocales: string[] | null = null;
    let localizedLocales: string[] = [];
    let courseRunStatus: string | null = null;

    if (propSlug) {
      const courseDir = path.join(root, ".course-runs", propSlug);
      const brief = readJsonOptionalLocal(path.join(courseDir, "brief.json"));
      const handoff = readJsonOptionalLocal(path.join(courseDir, "handoff.json"));
      const rawLang =
        typeof brief?.language === "string" && brief.language.trim()
          ? brief.language.trim()
          : typeof handoff?.language === "string" && handoff.language.trim()
            ? handoff.language.trim()
            : brief
              ? "vi"
              : null;
      primaryLocale = rawLang;
      if (rawLang) {
        const cfgObj = brief ?? handoff ?? {};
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

    const { db: relatedDbCourses, local: relatedLocalCourses } = matchRelatedCourses(
      mapSlug,
      entry,
      propSlug,
      catalogCourses,
    );

    let nextAction: PlannerNextAction;
    if (mapStatus === "missing" || mapStatus === "legacy") {
      nextAction = "build_map";
    } else if (mapStatus === "draft" || mapStatus === "invalid") {
      nextAction = "fix_map";
    } else if (!occupyingProp) {
      nextAction = "propose";
    } else if (propStatus === "open") {
      nextAction = "choose";
    } else if (propStatus === "produced" || (phasesTotal > 0 && phasesDone >= phasesTotal)) {
      const missingTargets = (targetLocales ?? []).filter(
        (loc) => !localizedLocales.includes(loc),
      );
      nextAction = missingTargets.length > 0 ? "localize" : "done";
    } else if (propSlug) {
      const decision = decideNext({ repoRoot: root, onlySlug: propSlug });
      if (decision.pick?.slug === propSlug) {
        nextAction = "continue_phase";
      } else {
        nextAction = "evaluate";
        const blockEntry =
          decision.needs_research[0] ?? decision.updates[0] ?? decision.rejected[0];
        const blockReason =
          typeof blockEntry?.reason === "string" && blockEntry.reason.trim()
            ? blockEntry.reason.trim()
            : "cần đánh giá lại evaluation";
        warnings.push(`Khóa ${propSlug} bị chặn ở gate next.mjs: ${blockReason}`);
      }
    } else {
      nextAction = "evaluate";
    }

    if (nextAction === "continue_phase" && propSlug) {
      warnings.push(
        `Khóa đang chạy dở: ${propSlug} (phase ${phasesDone}/${phasesTotal}, tiếp theo: ${nextPhase?.id ?? "?"}).`,
      );
    }

    rows.push({
      map_slug: mapSlug,
      kind,
      entry,
      map_status: mapStatus,
      map_problems: mapProblems,
      phases_total: phasesTotal,
      proposal_slug: propSlug,
      proposal_status: propStatus,
      phases_done: phasesDone,
      next_phase: nextPhase,
      primary_locale: primaryLocale,
      target_locales: targetLocales,
      localized_locales: localizedLocales,
      course_run_status: courseRunStatus,
      related_db_courses: relatedDbCourses,
      related_local_courses: relatedLocalCourses,
      next_action: nextAction,
    });
  }

  return {
    focus_count: focusEntries.length,
    catalog_export_status: catalogExportStatus,
    catalog_exported_at: catalogExportedAt,
    rows,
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
    "Proposal",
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
    const propStr = r.proposal_slug
      ? `${r.proposal_slug} (${r.proposal_status ?? "?"})`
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
      propStr,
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
