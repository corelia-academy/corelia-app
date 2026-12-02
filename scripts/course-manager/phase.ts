import fs from "node:fs";
import path from "node:path";

export interface HandoffPhase {
  id: string;
  title: string;
  goal?: string;
  topics?: Array<Record<string, unknown>>;
}

export type PhaseResolution =
  | { mode: "legacy" }
  | {
      mode: "phased";
      handoff: Record<string, unknown>;
      phases: HandoffPhase[];
      produced_phases: string[];
      current_phase: HandoffPhase | null;
      current_phase_index: number;
      is_last_phase: boolean;
      all_done: boolean;
      proposal_error: string | null;
    };

function readJsonOptional(filePath: string): Record<string, unknown> | null {
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export interface CoursePhaseStateFile {
  produced_phases: string[];
  updated_on?: string;
}

export function readCoursePhaseStateFile(courseDir: string): CoursePhaseStateFile | null {
  const statePath = path.join(courseDir, "phase-state.json");
  const raw = readJsonOptional(statePath);
  if (!raw || !Array.isArray(raw.produced_phases)) return null;
  const produced = raw.produced_phases.filter(
    (x): x is string => typeof x === "string" && x.trim().length > 0,
  );
  return {
    produced_phases: produced,
    ...(typeof raw.updated_on === "string" ? { updated_on: raw.updated_on } : {}),
  };
}

export function writeCoursePhaseStateFile(
  courseDir: string,
  producedPhases: readonly string[],
): string {
  fs.mkdirSync(courseDir, { recursive: true });
  const statePath = path.join(courseDir, "phase-state.json");
  const payload: CoursePhaseStateFile = {
    produced_phases: producedPhases.filter((x) => typeof x === "string" && x.trim().length > 0),
    updated_on: new Date().toISOString().slice(0, 10),
  };
  fs.writeFileSync(statePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  return statePath;
}

function readBacklogProgress(backlogPath: string, slug: string): string[] | null {
  const backlog = readJsonOptional(backlogPath);
  const proposals = Array.isArray(backlog?.proposals) ? backlog.proposals : [];
  const proposal = proposals.find((p) => p && p.slug === slug);
  if (!proposal) return null;
  return Array.isArray(proposal.produced_phases)
    ? proposal.produced_phases.filter(
        (id: unknown): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : [];
}

export function initializeCoursePhaseState(repoRoot: string, slug: string): string {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const statePath = path.join(courseDir, "phase-state.json");
  if (fs.existsSync(statePath)) return statePath;
  const progress = readBacklogProgress(path.join(repoRoot, ".course-plan", "backlog.json"), slug);
  return writeCoursePhaseStateFile(courseDir, progress ?? []);
}

export function resolveCoursePhaseState(repoRoot: string, slug: string): PhaseResolution {
  const courseDir = path.join(repoRoot, ".course-runs", slug);
  const handoff = readJsonOptional(path.join(courseDir, "handoff.json"));
  const rawPhases = handoff && Array.isArray(handoff.phases) ? handoff.phases : null;
  if (!handoff || !rawPhases || rawPhases.length === 0) {
    return { mode: "legacy" };
  }

  const phases: HandoffPhase[] = [];
  for (const item of rawPhases) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id.trim() : "";
    if (!id) continue;
    phases.push({
      id,
      title: typeof rec.title === "string" ? rec.title : id,
      ...(typeof rec.goal === "string" ? { goal: rec.goal } : {}),
      ...(Array.isArray(rec.topics) ? { topics: rec.topics as Array<Record<string, unknown>> } : {}),
    });
  }

  if (phases.length === 0) {
    return { mode: "legacy" };
  }

  let producedPhases: string[];
  const localPhaseState = readCoursePhaseStateFile(courseDir);
  if (localPhaseState !== null) {
    producedPhases = localPhaseState.produced_phases;
  } else {
    const backlogPath = path.join(repoRoot, ".course-plan", "backlog.json");
    if (fs.existsSync(backlogPath)) {
      const progress = readBacklogProgress(backlogPath, slug);
      if (progress === null) {
        return {
          mode: "phased",
          handoff,
          phases,
          produced_phases: [],
          current_phase: null,
          current_phase_index: -1,
          is_last_phase: false,
          all_done: false,
          proposal_error: `Backlog không có đề xuất slug "${slug}" tại ${backlogPath}`,
        };
      }

      producedPhases = progress;
    } else {
      producedPhases = [];
    }
  }
  const producedSet = new Set(producedPhases);
  const currentIdx = phases.findIndex((p) => !producedSet.has(p.id));

  if (currentIdx < 0) {
    return {
      mode: "phased",
      handoff,
      phases,
      produced_phases: producedPhases,
      current_phase: null,
      current_phase_index: phases.length,
      is_last_phase: false,
      all_done: true,
      proposal_error: null,
    };
  }

  return {
    mode: "phased",
    handoff,
    phases,
    produced_phases: producedPhases,
    current_phase: phases[currentIdx],
    current_phase_index: currentIdx,
    is_last_phase: currentIdx === phases.length - 1,
    all_done: false,
    proposal_error: null,
  };
}

export function assertActivePhase(state: PhaseResolution, slug: string): Extract<PhaseResolution, { mode: "phased" }> {
  if (state.mode !== "phased") {
    throw new Error(`Khóa "${slug}" không ở chế độ theo phase (handoff.json không có phases)`);
  }
  if (state.proposal_error) {
    throw new Error(state.proposal_error);
  }
  if (state.all_done || !state.current_phase) {
    throw new Error(`Khóa "${slug}" đã xong mọi phase (${state.produced_phases.length}/${state.phases.length})`);
  }
  return state;
}

function attachPhaseId(item: unknown, phaseId: string): Record<string, unknown> {
  if (!item || typeof item !== "object") return { phase_id: phaseId };
  return { ...(item as Record<string, unknown>), phase_id: phaseId };
}

function addIdOccurrence(
  seen: Map<string, string>,
  duplicates: Array<{ kind: string; id: string; phases: string[] }>,
  kind: string,
  id: unknown,
  phaseId: string,
): void {
  if (typeof id !== "string" || !id.trim()) return;
  const clean = id.trim();
  const prevPhase = seen.get(clean);
  if (prevPhase !== undefined) {
    const existingDup = duplicates.find((d) => d.kind === kind && d.id === clean);
    if (existingDup) {
      if (!existingDup.phases.includes(phaseId)) existingDup.phases.push(phaseId);
    } else {
      duplicates.push({ kind, id: clean, phases: [prevPhase, phaseId] });
    }
    return;
  }
  seen.set(clean, phaseId);
}

export interface MergeResult {
  ok: boolean;
  merged: Record<string, unknown> | null;
  problems: string[];
}

export function mergeResearchPhases(
  courseDir: string,
  phases: readonly HandoffPhase[],
  overrides?: ReadonlyMap<string, Record<string, unknown>>,
): MergeResult {
  const seenSources = new Map<string, string>();
  const seenTopics = new Map<string, string>();
  const seenPrimaryVideos = new Map<string, string>();
  const duplicates: Array<{ kind: string; id: string; phases: string[] }> = [];

  const sources: unknown[] = [];
  const topics: unknown[] = [];
  const misconceptions: unknown[] = [];
  const toolVersions: unknown[] = [];
  const setupSteps: unknown[] = [];
  const videos: unknown[] = [];
  const openQuestions: unknown[] = [];
  const missing: unknown[] = [];
  const stackTools: unknown[] = [];
  const prerequisitesSet = new Set<string>();
  let anyNeedsResearch = false;

  for (const ph of phases) {
    const phaseFile = path.join(courseDir, "research", `${ph.id}.json`);
    const data = overrides?.get(ph.id) ?? readJsonOptional(phaseFile);
    if (!data) continue;

    if (data.status === "needs_research") anyNeedsResearch = true;

    for (const src of Array.isArray(data.sources) ? data.sources : []) {
      const rec = src as { source_id?: unknown };
      addIdOccurrence(seenSources, duplicates, "source_id", rec?.source_id, ph.id);
      sources.push(attachPhaseId(src, ph.id));
    }

    for (const top of Array.isArray(data.topics) ? data.topics : []) {
      const rec = top as { topic_id?: unknown };
      addIdOccurrence(seenTopics, duplicates, "topic_id", rec?.topic_id, ph.id);
      topics.push(attachPhaseId(top, ph.id));
    }

    for (const m of Array.isArray(data.misconceptions) ? data.misconceptions : []) {
      const mRec = m as { topic_id?: unknown };
      misconceptions.push(
        typeof mRec?.topic_id === "string" && mRec.topic_id.trim() ? attachPhaseId(m, ph.id) : m,
      );
    }

    for (const tv of Array.isArray(data.tool_versions) ? data.tool_versions : []) {
      toolVersions.push(tv);
    }

    for (const ss of Array.isArray(data.setup_steps) ? data.setup_steps : []) {
      setupSteps.push(ss);
    }

    const sc = data.stack_choice as { tools?: unknown } | undefined;
    for (const st of Array.isArray(sc?.tools) ? sc.tools : []) {
      stackTools.push(st);
    }

    for (const v of Array.isArray(data.videos) ? data.videos : []) {
      const rec = v as { video_id?: unknown; fit?: unknown };
      if (rec?.fit === "primary") {
        addIdOccurrence(seenPrimaryVideos, duplicates, "video_id", rec?.video_id, ph.id);
      }
      videos.push(attachPhaseId(v, ph.id));
    }

    for (const oq of Array.isArray(data.open_questions) ? data.open_questions : []) {
      openQuestions.push(oq);
    }

    for (const ms of Array.isArray(data.missing) ? data.missing : []) {
      missing.push(ms);
    }

    for (const pre of Array.isArray(data.prerequisites) ? data.prerequisites : []) {
      if (typeof pre === "string" && pre.trim()) {
        prerequisitesSet.add(pre.trim());
      }
    }
  }

  if (duplicates.length > 0) {
    return {
      ok: false,
      merged: null,
      problems: duplicates.map(
        (d) => `trùng-id-phase: ${d.kind} "${d.id}" bị trùng (${d.phases.join(", ")})`,
      ),
    };
  }

  return {
    ok: true,
    merged: {
      status: anyNeedsResearch ? "needs_research" : "ready",
      sources,
      topics,
      prerequisites: Array.from(prerequisitesSet),
      misconceptions,
      tool_versions: toolVersions,
      setup_steps: setupSteps,
      stack_choice: { tools: stackTools },
      videos,
      open_questions: openQuestions,
      missing,
    },
    problems: [],
  };
}

export function mergeCurriculumPhases(
  courseDir: string,
  phases: readonly HandoffPhase[],
  overrides?: ReadonlyMap<string, Record<string, unknown>>,
): MergeResult {
  const seenOutcomes = new Map<string, string>();
  const seenModules = new Map<string, string>();
  const seenLessons = new Map<string, string>();
  const duplicates: Array<{ kind: string; id: string; phases: string[] }> = [];

  const outcomes: unknown[] = [];
  const modules: unknown[] = [];
  const unusedPrimaryVideos: unknown[] = [];
  const missing: unknown[] = [];
  let noVideoReason: unknown = null;
  let noCodeReason: unknown = null;
  let anyNeedsResearch = false;

  for (const ph of phases) {
    const phaseFile = path.join(courseDir, "curriculum", `${ph.id}.json`);
    const data = overrides?.get(ph.id) ?? readJsonOptional(phaseFile);
    if (!data) continue;

    if (data.status === "needs_research") anyNeedsResearch = true;

    for (const out of Array.isArray(data.outcomes) ? data.outcomes : []) {
      const rec = out as { outcome_id?: unknown };
      addIdOccurrence(seenOutcomes, duplicates, "outcome_id", rec?.outcome_id, ph.id);
      outcomes.push(out);
    }

    for (const mod of Array.isArray(data.modules) ? data.modules : []) {
      const rec = mod as { module_id?: unknown; lessons?: unknown };
      addIdOccurrence(seenModules, duplicates, "module_id", rec?.module_id, ph.id);
      for (const l of Array.isArray(rec?.lessons) ? rec.lessons : []) {
        const lRec = l as { lesson_id?: unknown };
        addIdOccurrence(seenLessons, duplicates, "lesson_id", lRec?.lesson_id, ph.id);
      }
      modules.push(attachPhaseId(mod, ph.id));
    }

    for (const uv of Array.isArray(data.unused_primary_videos) ? data.unused_primary_videos : []) {
      unusedPrimaryVideos.push(uv);
    }

    for (const ms of Array.isArray(data.missing) ? data.missing : []) {
      missing.push(ms);
    }

    if ("no_video_reason" in data) {
      noVideoReason = data.no_video_reason ?? null;
    }
    if ("no_code_reason" in data) {
      noCodeReason = data.no_code_reason ?? null;
    }
  }

  if (duplicates.length > 0) {
    return {
      ok: false,
      merged: null,
      problems: duplicates.map(
        (d) => `trùng-id-phase: ${d.kind} "${d.id}" bị trùng (${d.phases.join(", ")})`,
      ),
    };
  }

  return {
    ok: true,
    merged: {
      status: anyNeedsResearch ? "needs_research" : "draft",
      outcomes,
      no_video_reason: noVideoReason,
      no_code_reason: noCodeReason,
      unused_primary_videos: unusedPrimaryVideos,
      modules,
      missing,
    },
    problems: [],
  };
}

export function collectUsedResearchIds(
  courseDir: string,
  previousPhases: readonly HandoffPhase[],
): { source_ids: string[]; topic_ids: string[]; video_ids: string[] } {
  const sourceIds: string[] = [];
  const topicIds: string[] = [];
  const videoIds: string[] = [];

  for (const ph of previousPhases) {
    const data = readJsonOptional(path.join(courseDir, "research", `${ph.id}.json`));
    if (!data) continue;
    for (const s of Array.isArray(data.sources) ? data.sources : []) {
      const id = (s as { source_id?: unknown })?.source_id;
      if (typeof id === "string" && id.trim()) sourceIds.push(id.trim());
    }
    for (const t of Array.isArray(data.topics) ? data.topics : []) {
      const id = (t as { topic_id?: unknown })?.topic_id;
      if (typeof id === "string" && id.trim()) topicIds.push(id.trim());
    }
    for (const v of Array.isArray(data.videos) ? data.videos : []) {
      const id = (v as { video_id?: unknown })?.video_id;
      if (typeof id === "string" && id.trim()) videoIds.push(id.trim());
    }
  }

  return { source_ids: sourceIds, topic_ids: topicIds, video_ids: videoIds };
}

export function collectUsedCurriculumIds(
  courseDir: string,
  previousPhases: readonly HandoffPhase[],
): { module_ids: string[]; lesson_ids: string[]; outcome_ids: string[] } {
  const moduleIds: string[] = [];
  const lessonIds: string[] = [];
  const outcomeIds: string[] = [];

  for (const ph of previousPhases) {
    const data = readJsonOptional(path.join(courseDir, "curriculum", `${ph.id}.json`));
    if (!data) continue;
    for (const o of Array.isArray(data.outcomes) ? data.outcomes : []) {
      const id = (o as { outcome_id?: unknown })?.outcome_id;
      if (typeof id === "string" && id.trim()) outcomeIds.push(id.trim());
    }
    for (const m of Array.isArray(data.modules) ? data.modules : []) {
      const mRec = m as { module_id?: unknown; lessons?: unknown };
      if (typeof mRec?.module_id === "string" && mRec.module_id.trim()) {
        moduleIds.push(mRec.module_id.trim());
      }
      for (const l of Array.isArray(mRec?.lessons) ? mRec.lessons : []) {
        const lid = (l as { lesson_id?: unknown })?.lesson_id;
        if (typeof lid === "string" && lid.trim()) lessonIds.push(lid.trim());
      }
    }
  }

  return { module_ids: moduleIds, lesson_ids: lessonIds, outcome_ids: outcomeIds };
}

export function getPhaseLessonIds(courseDir: string, phaseId: string): Set<string> {
  const ids = new Set<string>();
  const phaseFile = readJsonOptional(path.join(courseDir, "curriculum", `${phaseId}.json`));
  const sourceModules = Array.isArray(phaseFile?.modules)
    ? phaseFile.modules
    : (() => {
        const merged = readJsonOptional(path.join(courseDir, "curriculum.json"));
        const mods = Array.isArray(merged?.modules) ? merged.modules : [];
        return mods.filter((m) => (m as { phase_id?: unknown })?.phase_id === phaseId);
      })();

  for (const m of sourceModules) {
    const lessons = (m as { lessons?: unknown })?.lessons;
    if (!Array.isArray(lessons)) continue;
    for (const l of lessons) {
      const lid = (l as { lesson_id?: unknown })?.lesson_id;
      if (typeof lid === "string" && lid.trim()) {
        ids.add(lid.trim());
      }
    }
  }
  return ids;
}
