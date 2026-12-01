// .claude/skills/course-author/scripts/import-plan-lib.mjs
// Logic thuần xác định phạm vi và kế hoạch import theo phase (không phụ thuộc DB, Deno hay Docker).
import fs from "node:fs";
import path from "node:path";
import { buildRelabeler, normalizeContentLocale, resolveCascadingStuckLessons } from "./labels-lib.mjs";

/**
 * Resolves candidate Supabase CLI executables from `<repoRoot>/node_modules/supabase/bin` before global PATH.
 */
export function resolveSupabaseCliCandidates(repoRoot, options = {}) {
  const platform = options.platform ?? (typeof process !== "undefined" ? process.platform : "linux");
  const existsSync = options.existsSync ?? fs.existsSync;
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const binName = platform === "win32" ? "supabase.exe" : "supabase";
  const localBin = pathImpl.join(repoRoot, "node_modules", "supabase", "bin", binName);
  return existsSync(localBin) ? [localBin, "supabase"] : ["supabase"];
}

/**
 * Resolves the local Supabase SERVICE_KEY via env or local/global Supabase CLI status without reading `.env`.
 */
export async function resolveLocalSupabaseServiceKey({
  repoRoot,
  envServiceKey,
  platform,
  existsSync,
  runCommand,
  targetDir,
}) {
  if (typeof envServiceKey === "string" && envServiceKey.length > 0) {
    return envServiceKey;
  }

  const candidates = resolveSupabaseCliCandidates(repoRoot, { platform, existsSync });
  for (const cli of candidates) {
    try {
      const jsonOut = await runCommand(cli, ["status", "-o", "json"]);
      if (jsonOut?.ok && jsonOut.stdout) {
        const parsed = JSON.parse(jsonOut.stdout);
        const key = parsed?.SERVICE_ROLE_KEY || parsed?.service_role_key || parsed?.service_key;
        if (typeof key === "string" && key.length > 0) {
          return key;
        }
      }
    } catch {}

    try {
      const textOut = await runCommand(cli, ["status"]);
      if (textOut?.ok && textOut.stdout) {
        const match = textOut.stdout.match(/service_role\s*key:\s*([^\s\r\n]+)/i);
        if (match?.[1]) {
          return match[1];
        }
      }
    } catch {}
  }

  throw new Error(
    `Không lấy được SERVICE_KEY từ local Supabase stack. Vui lòng đảm bảo stack đang chạy hoặc tự chạy lệnh: SERVICE_KEY=<key> deno run -A --no-config .claude/skills/course-author/scripts/import-local.ts "${targetDir}"`,
  );
}

export function filterCurriculumByProducedPhases({
  curriculum,
  handoffPhases,
  producedPhases,
  outcomesByPhase = {},
}) {
  const phases = Array.isArray(handoffPhases) ? handoffPhases : [];
  if (phases.length === 0) {
    throw new Error("handoff.phases không hợp lệ hoặc rỗng");
  }

  const producedList = Array.isArray(producedPhases)
    ? producedPhases.filter((p) => typeof p === "string" && p.trim().length > 0)
    : [];
  if (producedList.length === 0) {
    throw new Error("Khóa chưa có phase nào được chốt trong backlog (produced_phases rỗng)");
  }

  const handoffIds = phases.map((p) => p?.id).filter((id) => typeof id === "string" && id.trim().length > 0);
  const handoffIdSet = new Set(handoffIds);
  for (const pid of producedList) {
    if (!handoffIdSet.has(pid)) {
      throw new Error(`Phase "${pid}" trong produced_phases không thuộc handoff.phases`);
    }
  }

  const producedSet = new Set(producedList);
  const committedPhaseIds = handoffIds.filter((id) => producedSet.has(id));
  const isLastPhase = committedPhaseIds.length === handoffIds.length;

  const committedModules = [];
  for (const mod of curriculum?.modules ?? []) {
    if (!mod || typeof mod !== "object") continue;
    const pid = typeof mod.phase_id === "string" ? mod.phase_id.trim() : "";
    if (!pid) {
      throw new Error(`Module "${mod.module_id ?? "?"}" thiếu phase_id trong chế độ theo phase`);
    }
    if (!handoffIdSet.has(pid)) {
      throw new Error(`Module "${mod.module_id ?? "?"}" có phase_id="${pid}" không thuộc handoff.phases`);
    }
    if (producedSet.has(pid)) {
      committedModules.push(mod);
    }
  }

  const committedOutcomes = [];
  for (const pid of committedPhaseIds) {
    const phaseOuts =
      outcomesByPhase instanceof Map ? outcomesByPhase.get(pid) : outcomesByPhase?.[pid];
    if (!Array.isArray(phaseOuts)) {
      throw new Error(`Thiếu outcomes của phase đã chốt "${pid}" (cần đọc từ curriculum/${pid}.json)`);
    }
    for (const o of phaseOuts) {
      committedOutcomes.push(o);
    }
  }

  return {
    committedCurriculum: {
      ...curriculum,
      outcomes: committedOutcomes,
      modules: committedModules,
    },
    committedPhaseIds,
    isLastPhase,
  };
}

/**
 * @param {object} params
 * @param {any} params.committedCurriculum
 * @param {string[]} params.committedPhaseIds
 * @param {boolean} params.isLastPhase
 * @param {any} params.brief
 * @param {string} params.courseId
 * @param {boolean} params.hasCourseIdFile
 * @param {any} params.dbState
 * @param {string[] | Set<string>} [params.fileStuckIds]
 * @param {Map<string, any>} [params.rawLessonsMap]
 * @param {boolean} [params.hasFinalAssignment]
 * @param {string} [params.locale]
 */
export function planPhasedImport({
  committedCurriculum,
  committedPhaseIds,
  isLastPhase,
  brief,
  courseId,
  hasCourseIdFile,
  dbState,
  fileStuckIds = [],
  rawLessonsMap,
  hasFinalAssignment = false,
  locale,
}) {
  const bySlug = dbState?.courseBySlug ?? null;
  const byId = dbState?.courseById ?? null;
  const dbSections = Array.isArray(dbState?.sections) ? dbState.sections : [];
  const dbLessons = Array.isArray(dbState?.lessons) ? dbState.lessons : [];

  const isFirstImport = !bySlug && !byId;
  if (isFirstImport) {
    if (dbSections.length > 0 || dbLessons.length > 0) {
      throw new Error(`DB không có record courses nhưng đã tồn tại section/lesson cho id=${courseId}`);
    }
  } else {
    if (!hasCourseIdFile) {
      throw new Error(
        `Khóa đã tồn tại trong DB (slug=${brief?.slug}) nhưng thiếu file course_id.txt; dừng để tránh lệch ID`,
      );
    }
    if (!bySlug) {
      throw new Error(
        `DB có course id=${courseId} với slug="${byId?.slug}" khác brief.slug="${brief?.slug}"`,
      );
    }
    if (!byId) {
      throw new Error(
        `DB đã có course slug="${brief?.slug}" với id=${bySlug.id} khác course_id.txt (${courseId})`,
      );
    }
    if (bySlug.id !== courseId || byId.slug !== brief?.slug) {
      throw new Error(
        `Course trong DB không khớp course_id.txt/brief.slug (db_id=${bySlug.id}, local_id=${courseId})`,
      );
    }
  }

  const expectedSections = [];
  const expectedLessons = [];
  const expectedSectionById = new Map();
  const expectedLessonById = new Map();
  let lessonOrder = 0;

  const modules = committedCurriculum?.modules ?? [];
  for (let secIdx = 0; secIdx < modules.length; secIdx++) {
    const mod = modules[secIdx];
    const secEntry = {
      module_id: mod.module_id,
      phase_id: mod.phase_id,
      sort_order: secIdx,
      module: mod,
    };
    expectedSections.push(secEntry);
    expectedSectionById.set(mod.module_id, secEntry);

    for (const cl of mod.lessons ?? []) {
      const lesEntry = {
        lesson_id: cl.lesson_id,
        section_id: mod.module_id,
        phase_id: mod.phase_id,
        sort_order: lessonOrder++,
        cl,
        module: mod,
      };
      expectedLessons.push(lesEntry);
      expectedLessonById.set(cl.lesson_id, lesEntry);
    }
  }

  const dbSectionById = new Map(dbSections.map((s) => [s.id, s]));
  const dbLessonById = new Map(dbLessons.map((l) => [l.id, l]));

  // Không cho phép DB chứa row ngoài curriculum đã chốt
  for (const s of dbSections) {
    if (!expectedSectionById.has(s.id)) {
      throw new Error(`DB có section "${s.id}" không thuộc curriculum đã chốt`);
    }
  }
  for (const l of dbLessons) {
    if (!expectedLessonById.has(l.id)) {
      throw new Error(`DB có lesson "${l.id}" không thuộc curriculum đã chốt`);
    }
  }

  // A.5: Kiểm tra section_id và sort_order của row đã có trong DB khớp tuyệt đối với curriculum đã chốt
  for (const s of dbSections) {
    const exp = expectedSectionById.get(s.id);
    if (s.sort_order !== exp.sort_order) {
      throw new Error(
        `Section "${s.id}" lệch sort_order (DB=${s.sort_order}, curriculum=${exp.sort_order}); không được sửa curriculum phase đã import`,
      );
    }
  }
  for (const l of dbLessons) {
    const exp = expectedLessonById.get(l.id);
    if (l.section_id !== exp.section_id) {
      throw new Error(
        `Lesson "${l.id}" lệch section_id (DB=${l.section_id}, curriculum=${exp.section_id}); không được sửa curriculum phase đã import`,
      );
    }
    if (l.sort_order !== exp.sort_order) {
      throw new Error(
        `Lesson "${l.id}" lệch sort_order (DB=${l.sort_order}, curriculum=${exp.sort_order}); không được sửa curriculum phase đã import`,
      );
    }
  }

  // A.2: Phân loại phase đã import và phát hiện phase bị import dở dang
  const importedPhaseIds = [];
  const pendingPhaseIds = [];
  for (const pid of committedPhaseIds) {
    const phaseLessons = expectedLessons.filter((l) => l.phase_id === pid);
    const phaseSections = expectedSections.filter((s) => s.phase_id === pid);
    const inDbLessons = phaseLessons.filter((l) => dbLessonById.has(l.lesson_id)).length;
    const inDbSections = phaseSections.filter((s) => dbSectionById.has(s.module_id)).length;

    if (phaseLessons.length > 0 && inDbLessons > 0 && inDbLessons < phaseLessons.length) {
      throw new Error(
        `Phase "${pid}" chỉ mới có ${inDbLessons}/${phaseLessons.length} lesson trong DB; dừng để tránh dữ liệu dở dang`,
      );
    }

    if (phaseLessons.length > 0 && inDbLessons === phaseLessons.length) {
      if (inDbSections !== phaseSections.length) {
        throw new Error(
          `Phase "${pid}" có đủ lesson trong DB nhưng thiếu section (${inDbSections}/${phaseSections.length})`,
        );
      }
      importedPhaseIds.push(pid);
    } else if (phaseLessons.length === 0 && phaseSections.length > 0 && inDbSections === phaseSections.length) {
      importedPhaseIds.push(pid);
    } else {
      if (inDbSections > 0) {
        throw new Error(
          `Phase "${pid}" đã có ${inDbSections} section trong DB nhưng chưa có lesson; dừng để tránh dữ liệu dở dang`,
        );
      }
      pendingPhaseIds.push(pid);
    }
  }

  if (isLastPhase && !hasFinalAssignment) {
    throw new Error("Đang import phase cuối nhưng thiếu file final_assignment.json");
  }

  // A.6: Hợp nhất tập kẹt (DB là chân lý cho bài cũ, file cho bài mới) & chặn lan truyền ngược về bài đã publish trong DB
  const fileStuckSet = new Set(
    (Array.isArray(fileStuckIds) ? fileStuckIds : Array.from(fileStuckIds ?? [])).filter((id) =>
      expectedLessonById.has(id),
    ),
  );
  const initialStuckSet = new Set();
  for (const exp of expectedLessons) {
    const dbLes = dbLessonById.get(exp.lesson_id);
    if (dbLes) {
      if (dbLes.published === false) {
        initialStuckSet.add(exp.lesson_id);
      }
    } else if (fileStuckSet.has(exp.lesson_id)) {
      initialStuckSet.add(exp.lesson_id);
    }
  }

  const courseLocale = normalizeContentLocale(locale ?? brief?.language, "vi");

  const { stuckSet: effectiveStuckSet } = resolveCascadingStuckLessons(
    committedCurriculum,
    initialStuckSet,
    rawLessonsMap ?? new Map(),
    { locale: courseLocale },
  );

  for (const id of effectiveStuckSet) {
    const dbLes = dbLessonById.get(id);
    if (dbLes && dbLes.published === true) {
      throw new Error(
        `Lan truyền bài kẹt ảnh hưởng tới lesson đã import với published=true ("${id}"); không thể đổi trạng thái row cũ`,
      );
    }
  }

  const relabelText = buildRelabeler(committedCurriculum, effectiveStuckSet, { locale: courseLocale });

  const unverifiedOutcomes = [];
  for (const outcome of committedCurriculum?.outcomes ?? []) {
    if (
      typeof outcome === "object" &&
      outcome !== null &&
      Array.isArray(outcome.check_lesson_ids) &&
      outcome.check_lesson_ids.length > 0
    ) {
      const allStuck = outcome.check_lesson_ids.every((id) => effectiveStuckSet.has(id));
      if (allStuck) {
        unverifiedOutcomes.push({
          outcome_id: outcome.outcome_id ?? "",
          text: outcome.text ?? "",
          check_lesson_ids: outcome.check_lesson_ids,
        });
      }
    }
  }

  const sectionsToInsert = expectedSections.filter((s) => !dbSectionById.has(s.module_id));
  const lessonsToInsert = expectedLessons.filter((l) => !dbLessonById.has(l.lesson_id));
  const isNoop =
    !isFirstImport &&
    pendingPhaseIds.length === 0 &&
    sectionsToInsert.length === 0 &&
    lessonsToInsert.length === 0;

  const totalCommittedLessons = expectedLessons.length;
  const stuckCount = expectedLessons.filter((l) => effectiveStuckSet.has(l.lesson_id)).length;
  const hasAnyStuck = stuckCount > 0;
  const isAllStuck = totalCommittedLessons > 0 && stuckCount === totalCommittedLessons;

  const coursePublished = isLastPhase ? !isAllStuck : false;
  const isUpdating = isLastPhase ? hasAnyStuck : true;
  const learningOutcomes = (committedCurriculum?.outcomes ?? []).map((o) =>
    typeof o === "string" ? o : o.text,
  );

  return {
    isFirstImport,
    isLastPhase,
    isNoop,
    importedPhaseIds,
    pendingPhaseIds,
    sectionsToInsert,
    lessonsToInsert,
    effectiveStuckSet,
    relabelText,
    unverifiedOutcomes,
    coursePublished,
    isUpdating,
    learningOutcomes,
    expectedSections,
    expectedLessons,
    totalCommittedLessons,
    stuckCount,
  };
}

/**
 * @param {object} params
 * @param {Array<{ module_id: string, [key: string]: any }>} [params.committedSections]
 * @param {Array<{ lesson_id: string, [key: string]: any }>} [params.committedLessons]
 * @param {string[]} [params.discoveredTargetLocales]
 * @param {string[]} [params.dbCourseLocales]
 * @param {Array<{ locale: string, section_id: string }>} [params.dbSectionLocales]
 * @param {Array<{ locale: string, lesson_id: string }>} [params.dbLessonLocales]
 * @param {boolean} [params.isFirstImport]
 */
export function planLocaleBackfill({
  committedSections = [],
  committedLessons = [],
  discoveredTargetLocales = [],
  dbCourseLocales = [],
  dbSectionLocales = [],
  dbLessonLocales = [],
  isFirstImport = false,
}) {
  const dbCourseSet = new Set(dbCourseLocales);
  const dbSecSet = new Set(dbSectionLocales.map((r) => `${r.locale}::${r.section_id}`));
  const dbLesSet = new Set(dbLessonLocales.map((r) => `${r.locale}::${r.lesson_id}`));

  const localesToUpsert = [];
  const sectionsByLocale = new Map();
  const lessonsByLocale = new Map();

  for (const loc of discoveredTargetLocales) {
    const missingSections = committedSections.filter(
      (s) => isFirstImport || !dbSecSet.has(`${loc}::${s.module_id}`),
    );
    const missingLessons = committedLessons.filter(
      (l) => isFirstImport || !dbLesSet.has(`${loc}::${l.lesson_id}`),
    );
    const needsCourseRow =
      isFirstImport || !dbCourseSet.has(loc) || missingSections.length > 0 || missingLessons.length > 0;
    if (needsCourseRow) {
      localesToUpsert.push(loc);
      sectionsByLocale.set(loc, missingSections);
      lessonsByLocale.set(loc, missingLessons);
    }
  }

  return {
    hasPendingLocales: localesToUpsert.length > 0,
    localesToUpsert,
    sectionsByLocale,
    lessonsByLocale,
  };
}
