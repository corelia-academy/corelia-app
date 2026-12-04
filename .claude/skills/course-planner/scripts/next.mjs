// .claude/skills/course-planner/scripts/next.mjs
// Tính toán khóa nên tạo tiếp theo (pick) và sinh handoff.json duy nhất theo schema map + phase.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { lintEvaluationData, lintMapData } from "./plan-lint.mjs";
import { lockDir, withLock, writeFileAtomic } from "./lock.mjs";

function readOptionalProposalDoc(repoRoot) {
  const p = path.join(path.resolve(repoRoot), "docs", "learn", "learn-proposal.md");
  if (!fs.existsSync(p)) return null;
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

export function decideNext({
  repoRoot = ".",
  onlySlug = null,
} = {}) {
  const root = path.resolve(repoRoot);
  const pathsDir = path.join(root, ".course-plan", "paths");
  const catalogFile = path.join(root, ".course-plan", "catalog.json");
  const evaluationsDir = path.join(root, ".course-plan", "evaluations");
  const backlogFile = path.join(root, ".course-plan", "backlog.json");
  const proposalDocContent = readOptionalProposalDoc(root);

  let rawCatalogData = null;
  const catalogMap = new Map();
  if (fs.existsSync(catalogFile)) {
    try {
      rawCatalogData = JSON.parse(fs.readFileSync(catalogFile, "utf8"));
      const list = Array.isArray(rawCatalogData) ? rawCatalogData : (rawCatalogData.courses ?? []);
      for (const c of list) {
        if (c && c.slug) catalogMap.set(c.slug, c);
      }
    } catch {}
  }

  const allMaps = new Map();
  if (fs.existsSync(pathsDir)) {
    for (const file of fs.readdirSync(pathsDir).filter((f) => f.endsWith(".json"))) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(pathsDir, file), "utf8"));
        if (m && m.slug) allMaps.set(m.slug, m);
      } catch {}
    }
  }

  let proposals = [];
  if (fs.existsSync(backlogFile)) {
    try {
      const blData = JSON.parse(fs.readFileSync(backlogFile, "utf8"));
      proposals = Array.isArray(blData.proposals) ? blData.proposals : [];
    } catch {}
  }

  const updates = [];
  const rejected = [];
  const needs_research = [];
  const readyCandidates = [];
  const allWarnings = [];

  let candidatesToEvaluate = [];
  if (onlySlug) {
    const matched = proposals.find((p) => p.slug === onlySlug);
    if (!matched) {
      needs_research.push({
        slug: onlySlug,
        title: onlySlug,
        map: null,
        reason: `Backlog không chứa đề xuất có slug "${onlySlug}"`,
      });
    } else {
      candidatesToEvaluate.push(matched);
    }
  } else {
    candidatesToEvaluate = proposals.filter((p) => p.status === "chosen");
  }

  for (const cand of candidatesToEvaluate) {
    const mapSlug = cand.map || cand.path_nodes?.path || cand.path_node?.path || null;

    // Gate 1: proposal có status "chosen" và đúng định dạng map mới
    if (cand.status !== "chosen") {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: mapSlug,
        reason: `Đề xuất trong backlog có status "${cand.status || "không xác định"}" (yêu cầu "chosen")`,
      });
      continue;
    }

    if (!cand.map || cand.path_nodes != null || cand.path_node != null) {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: mapSlug,
        reason: "Đề xuất định dạng cũ (thiếu trường map), cần tạo lại theo map",
      });
      continue;
    }

    // Gate 2: map tồn tại, approved, đạt lintMapData
    const map = allMaps.get(cand.map);
    if (!map) {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `Map "${cand.map}" không tồn tại`,
      });
      continue;
    }

    if (map.status !== "approved") {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `Map "${cand.map}" có status "${map.status}" (yêu cầu "approved")`,
      });
      continue;
    }

    const mapLint = lintMapData(map, { proposalDocContent, pathsDir, allMaps });
    if (!mapLint.ok) {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `Map "${cand.map}" không đạt plan-lint: ${mapLint.problems.join("; ")}`,
      });
      continue;
    }

    // Gate 3: còn phase chưa sản xuất
    const phases = Array.isArray(map.phases) ? map.phases : [];
    const donePhases = Array.isArray(cand.produced_phases) ? cand.produced_phases : [];
    const prefixValid = donePhases.every((id, idx) => phases[idx]?.id === id);
    if (!prefixValid) {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `produced_phases của "${cand.slug}" không khớp thứ tự phase của map "${cand.map}"`,
      });
      continue;
    }
    const nextPhase = phases[donePhases.length] ?? null;
    if (!nextPhase) {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `Đề xuất "${cand.slug}" đã hoàn thành mọi phase của map "${cand.map}"`,
      });
      continue;
    }

    // Gate 4: evaluation tồn tại, hợp lệ và catalog.verdict === "new"
    const evalFile = path.join(evaluationsDir, `${cand.slug}.json`);
    if (!fs.existsSync(evalFile)) {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: "Thiếu file evaluation",
      });
      continue;
    }

    let evData;
    try {
      evData = JSON.parse(fs.readFileSync(evalFile, "utf8"));
    } catch (err) {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `File evaluation hỏng: ${err.message}`,
      });
      continue;
    }

    const catVerdict = evData.catalog?.verdict;
    if (catVerdict === "update_existing") {
      updates.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: evData.catalog?.basis || "Cần cập nhật khóa có sẵn",
      });
      continue;
    } else if (catVerdict !== "new") {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `Catalog verdict không hợp lệ (${catVerdict})`,
      });
      continue;
    }

    const activeCatalogSlugs = Array.from(catalogMap.values())
      .filter((c) => c.state === "produced" || c.state === "in_catalog")
      .map((c) => c.slug);

    if (Array.isArray(evData.catalog_courses) || Array.isArray(evData.compared_catalog_slugs)) {
      const comparedSlugs = new Set(evData.catalog_courses || evData.compared_catalog_slugs);
      const missingFromEval = activeCatalogSlugs.filter((s) => s !== cand.slug && !comparedSlugs.has(s));
      if (missingFromEval.length > 0) {
        needs_research.push({
          slug: cand.slug,
          title: cand.title || cand.slug,
          map: cand.map,
          reason: `Catalog có khóa mới chưa đối chiếu trong evaluation: ${missingFromEval.join(", ")}`,
        });
        continue;
      }
    }

    if (evData.compared_published_counts && typeof evData.compared_published_counts === "object" && !Array.isArray(evData.compared_published_counts)) {
      const increasedCourses = [];
      for (const [cSlug, evaluatedCount] of Object.entries(evData.compared_published_counts)) {
        const catCourse = catalogMap.get(cSlug);
        if (catCourse) {
          const currentPublished = typeof catCourse.lesson_counts?.published === "number"
            ? catCourse.lesson_counts.published
            : (typeof catCourse.lessons_published === "number" ? catCourse.lessons_published : 0);
          if (currentPublished > evaluatedCount) {
            increasedCourses.push(`${cSlug} (${evaluatedCount} -> ${currentPublished})`);
          }
        }
      }
      if (increasedCourses.length > 0) {
        needs_research.push({
          slug: cand.slug,
          title: cand.title || cand.slug,
          map: cand.map,
          reason: `Khóa học trong catalog có thêm bài mới publish sau khi đánh giá: ${increasedCourses.join(", ")}`,
        });
        continue;
      }
    }

    // Gate 5: feasibility
    const feasVerdict = evData.feasibility?.verdict;
    if (feasVerdict === "not_feasible") {
      rejected.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `Không khả thi: ${evData.feasibility?.basis || ""}`,
      });
      continue;
    } else if (feasVerdict !== "feasible" && feasVerdict !== "feasible_with_limits") {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: `Feasibility verdict không hợp lệ (${feasVerdict})`,
      });
      continue;
    }

    // Gate 6: handoff đủ title, audience, level, promise, final_product + out_of_scope hợp lệ
    const evLint = lintEvaluationData(evData, {
      catalogData: rawCatalogData,
      mapData: map,
      pathsDir,
    });
    if (!evLint.ok) {
      needs_research.push({
        slug: cand.slug,
        title: cand.title || cand.slug,
        map: cand.map,
        reason: evLint.problems.join("; "),
      });
      continue;
    }

    readyCandidates.push({
      slug: cand.slug,
      title: cand.title || evData.handoff.title,
      map: cand.map,
      next_phase: {
        id: nextPhase.id,
        title: nextPhase.title,
      },
      level: evData.handoff.level,
      evaluation_ref: `.course-plan/evaluations/${cand.slug}.json`,
    });
  }

  readyCandidates.sort((a, b) => a.slug.localeCompare(b.slug));
  const pick = readyCandidates[0] ?? null;
  const queue = readyCandidates.slice(1);

  return {
    pick: pick
      ? {
          slug: pick.slug,
          map: pick.map,
          next_phase: pick.next_phase,
          title: pick.title,
          level: pick.level,
          evaluation_ref: pick.evaluation_ref,
        }
      : null,
    tie: null,
    queue: queue.map((q) => ({
      slug: q.slug,
      map: q.map,
      next_phase: q.next_phase,
      title: q.title,
      level: q.level,
    })),
    updates,
    needs_research,
    rejected,
    warnings: allWarnings,
    user_decision: null,
  };
}

export function generateHandoff({ proposal, map, evaluation } = {}) {
  const baseHandoff = evaluation?.handoff || {};
  const outOfScopeRaw = Array.isArray(baseHandoff.out_of_scope) ? baseHandoff.out_of_scope : [];
  const out_of_scope = outOfScopeRaw
    .filter((item) => item && typeof item.topic_id === "string")
    .map((item) => ({
      topic_id: item.topic_id,
      reason: typeof item.reason === "string" ? item.reason : "",
    }));

  const excludedTopicIds = new Set(out_of_scope.map((item) => item.topic_id));
  const rawPhases = Array.isArray(map?.phases) ? map.phases : [];

  const phases = rawPhases.map((phase) => {
    const filteredTopics = (Array.isArray(phase?.topics) ? phase.topics : [])
      .filter((t) => t && !excludedTopicIds.has(t.id))
      .map((t) => {
        const topicOut = {
          id: t.id,
          title: t.title,
          mark: t.mark,
          mental_model: t.mental_model,
          app_use: Array.isArray(t.app_use) ? [...t.app_use] : [],
          pitfalls: Array.isArray(t.pitfalls) ? [...t.pitfalls] : [],
          sources: Array.isArray(t.sources) ? [...t.sources] : [],
        };
        if (Array.isArray(t.concepts)) topicOut.concepts = [...t.concepts];
        if (Array.isArray(t.required_tools)) topicOut.required_tools = [...t.required_tools];
        if (Array.isArray(t.overlaps)) topicOut.overlaps = [...t.overlaps];
        return topicOut;
      });
    return {
      id: phase.id,
      title: phase.title,
      goal: phase.goal,
      topics: filteredTopics,
    };
  });

  const mental_models = phases
    .flatMap((p) => p.topics)
    .filter((t) => t.mark === "essential" && typeof t.mental_model === "string" && t.mental_model.trim())
    .map((t) => t.mental_model);

  const misconceptions = Array.from(
    new Set(
      phases
        .flatMap((p) => p.topics)
        .flatMap((t) => (Array.isArray(t.pitfalls) ? t.pitfalls : []))
        .filter((s) => typeof s === "string" && s.trim()),
    ),
  );

  const reasoning_outcomes = phases
    .map((p) => p.goal)
    .filter((g) => typeof g === "string" && g.trim());

  const handoffOut = {
    slug: String(proposal?.slug || evaluation?.slug || map?.slug || ""),
    title: String(baseHandoff.title || proposal?.title || map?.title || ""),
    map: String(map?.slug || proposal?.map || ""),
    map_kind: String(map?.kind || ""),
    audience: String(baseHandoff.audience || ""),
    level: String(baseHandoff.level || ""),
    promise: String(baseHandoff.promise || ""),
    final_product: String(baseHandoff.final_product || ""),
    differentiation: String(baseHandoff.differentiation || ""),
    corelia_hook: String(baseHandoff.corelia_hook || ""),
    phases,
    out_of_scope,
    mental_models,
    misconceptions,
    reasoning_outcomes,
  };
  if (typeof map?.cover_label === "string" && map.cover_label.trim()) {
    handoffOut.cover_label = map.cover_label;
  }
  if (typeof baseHandoff.language === "string" && baseHandoff.language.trim()) {
    handoffOut.language = baseHandoff.language.trim();
  }
  if (Array.isArray(baseHandoff.target_locales)) {
    handoffOut.target_locales = [...baseHandoff.target_locales];
  }
  return handoffOut;
}

export function saveDecision(decision, repoRoot = ".", customDate = null) {
  const root = path.resolve(repoRoot);
  const decisionsDir = path.join(root, ".course-plan", "decisions");
  if (!fs.existsSync(decisionsDir)) {
    fs.mkdirSync(decisionsDir, { recursive: true });
  }

  const d = customDate ? new Date(customDate) : new Date();
  const dateStr = d.toISOString().slice(0, 10);

  return withLock(lockDir(root, "plan"), () => {
    const existingFiles = fs.readdirSync(decisionsDir);
    const regex = new RegExp(`^${dateStr}-(\\d+)\\.json$`);
    let maxN = 0;
    for (const f of existingFiles) {
      const m = f.match(regex);
      if (m) {
        const n = parseInt(m[1], 10);
        if (n > maxN) maxN = n;
      }
    }

    const nextN = maxN + 1;
    const fileName = `${dateStr}-${nextN}.json`;
    const filePath = path.join(decisionsDir, fileName);

    writeFileAtomic(filePath, JSON.stringify(decision, null, 2) + "\n");
    return { fileName, filePath };
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  let shouldWrite = false;
  let root = ".";
  let onlySlug = null;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--write") {
      shouldWrite = true;
    } else if (arg === "--only" && args[i + 1]) {
      onlySlug = args[++i];
    } else if (arg.startsWith("--only=")) {
      onlySlug = arg.slice("--only=".length);
    } else if (!arg.startsWith("--")) {
      root = arg;
    }
  }

  const decision = decideNext({ repoRoot: root, onlySlug });

  if (shouldWrite) {
    const { fileName } = saveDecision(decision, root);
    console.log(`[next] Đã ghi quyết định vào ${fileName}`);
  }

  console.log(JSON.stringify(decision, null, 2));
}
