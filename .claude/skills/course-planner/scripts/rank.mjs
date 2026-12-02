// .claude/skills/course-planner/scripts/rank.mjs
// Xếp hạng đề xuất khóa học trong backlog theo map + phase và in bảng Markdown.
import fs from "node:fs";
import path from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  getFocusEntries,
  getFocusPaths,
  isLegacyProposal,
  isOccupyingMapProposal,
  matchRelatedCatalogCourses,
} from "./constants.mjs";
import { lintMapData } from "./plan-lint.mjs";

export function escapeTableCell(text) {
  if (text == null) return "";
  return String(text)
    .replace(/\|/g, "\\|")
    .replace(/\r?\n/g, "<br>")
    .trim();
}

const toolCheckCache = new Map();
export function defaultToolChecker(tool) {
  if (!tool || typeof tool !== "string") return false;
  const trimmed = tool.trim();
  if (!/^[a-zA-Z0-9_\-]+$/.test(trimmed)) return false;
  if (toolCheckCache.has(trimmed)) {
    return toolCheckCache.get(trimmed);
  }
  try {
    execSync(`${trimmed} --version`, { stdio: "ignore", timeout: 2000 });
    toolCheckCache.set(trimmed, true);
    return true;
  } catch {
    toolCheckCache.set(trimmed, false);
    return false;
  }
}

function readOptionalProposalDoc(repoRoot) {
  const p = path.join(path.resolve(repoRoot), "docs", "learn", "learn-proposal.md");
  if (!fs.existsSync(p)) return null;
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function loadAndLintMap(mapSlug, pDir, proposalDocContent) {
  const mapFile = path.join(pDir, `${mapSlug}.json`);
  if (!fs.existsSync(mapFile)) {
    return {
      missing: true,
      slug: mapSlug,
      mapData: null,
      lintOk: false,
      lintProblems: [`Chưa có skill map "${mapSlug}"`],
    };
  }
  try {
    const mapData = JSON.parse(fs.readFileSync(mapFile, "utf8"));
    const lintRes = lintMapData(mapData, { proposalDocContent, pathsDir: pDir });
    return {
      missing: false,
      slug: mapSlug,
      mapData,
      lintOk: lintRes.ok,
      lintProblems: lintRes.problems,
    };
  } catch (err) {
    return {
      missing: false,
      error: err.message,
      slug: mapSlug,
      mapData: null,
      lintOk: false,
      lintProblems: [`File map "${mapSlug}" bị lỗi JSON: ${err.message}`],
    };
  }
}

export function rankShortlist(
  backlogData,
  catalogData = null,
  { toolChecker = defaultToolChecker, repoRoot = ".", pathsDir = null } = {},
) {
  const allProposals = Array.isArray(backlogData?.proposals)
    ? backlogData.proposals
    : (Array.isArray(backlogData?.shortlist) ? backlogData.shortlist : []);

  const envWarnings = [];
  const focusEntries = getFocusEntries(backlogData?.focus) ?? [];
  const focusPaths = getFocusPaths(backlogData?.focus) ?? [];
  const focusEntryByPath = new Map(focusEntries.map((item) => [item.path, item.entry ?? null]));
  const catalogCourses = Array.isArray(catalogData?.courses) ? catalogData.courses : [];
  const pDir = pathsDir || path.join(path.resolve(repoRoot), ".course-plan", "paths");
  const proposalDocContent = readOptionalProposalDoc(repoRoot);

  const loadedMaps = new Map();
  const ensureMapEntry = (mapSlug) => {
    if (!mapSlug) return null;
    if (!loadedMaps.has(mapSlug)) {
      loadedMaps.set(mapSlug, loadAndLintMap(mapSlug, pDir, proposalDocContent));
    }
    return loadedMaps.get(mapSlug);
  };

  for (const fMapSlug of focusPaths) {
    ensureMapEntry(fMapSlug);
  }

  // Hàng = proposal open hoặc chosen có map thuộc focus.paths (hoặc mọi open/chosen nếu không có focus)
  const targetProposals = allProposals.filter((prop) => {
    if (prop?.status !== "open" && prop?.status !== "chosen") {
      return false;
    }
    const propMap = prop?.map || prop?.path_nodes?.path || prop?.path_node?.path;
    if (focusPaths.length > 0) {
      return Boolean(propMap && focusPaths.includes(propMap));
    }
    return true;
  });

  const processed = targetProposals.map((prop) => {
    const isLegacyProp = isLegacyProposal(prop);
    const mapSlug = prop?.map || prop?.path_nodes?.path || prop?.path_node?.path || null;
    const mapEntry = mapSlug ? ensureMapEntry(mapSlug) : null;
    const mapData = mapEntry?.mapData ?? null;
    const kind = mapData?.kind || null;
    const phases = Array.isArray(mapData?.phases) ? mapData.phases : [];
    const donePhases = Array.isArray(prop?.produced_phases) ? prop.produced_phases : [];

    const ineligibleReasons = [];
    const warnings = [];

    if (isLegacyProp) {
      ineligibleReasons.push("Đề xuất định dạng cũ (thiếu map), cần loại hoặc tạo lại theo map");
    }
    if (!mapEntry || mapEntry.missing) {
      ineligibleReasons.push(`Chưa có file map "${mapSlug || "?"}"`);
    } else {
      if (!mapEntry.lintOk) {
        ineligibleReasons.push(...mapEntry.lintProblems);
      }
      if (mapData?.status && mapData.status !== "approved") {
        ineligibleReasons.push(`Map "${mapSlug}" đang ở trạng thái "${mapData.status}" (yêu cầu approved)`);
      }
    }

    let nextPhase = null;
    if (phases.length > 0) {
      const prefixValid = donePhases.every((id, idx) => phases[idx]?.id === id);
      if (!prefixValid) {
        ineligibleReasons.push("produced_phases không khớp thứ tự phase của map");
      } else if (donePhases.length >= phases.length) {
        ineligibleReasons.push("Đã hoàn thành mọi phase của map");
      } else {
        nextPhase = phases[donePhases.length];
      }
    }

    const missingTools = [];
    if (nextPhase && Array.isArray(nextPhase.topics)) {
      const reqTools = new Set();
      for (const topic of nextPhase.topics) {
        if (Array.isArray(topic?.required_tools)) {
          for (const t of topic.required_tools) {
            if (typeof t === "string" && t.trim()) reqTools.add(t.trim());
          }
        }
      }
      if (typeof toolChecker === "function") {
        for (const t of reqTools) {
          if (!toolChecker(t)) {
            missingTools.push(t);
          }
        }
      }
    }

    if (missingTools.length > 0) {
      warnings.push(`Thiếu công cụ cho phase kế tiếp: ${missingTools.join(", ")}`);
    }

    const matchedRelated = mapSlug
      ? matchRelatedCatalogCourses(catalogCourses, mapSlug, {
          entry: mapData?.entry ?? focusEntryByPath.get(mapSlug) ?? null,
          excludeSlug: prop?.slug || null,
        })
      : { db: [], local: [] };
    const hasRelatedPublished = matchedRelated.db.length > 0;
    if (hasRelatedPublished) {
      warnings.push(
        `Catalog đã có khóa liên quan: ${matchedRelated.db.map((d) => `${d.slug} (${d.published} pub)`).join(", ")}`,
      );
    }

    const eligible = ineligibleReasons.length === 0;
    const focusIndex = mapSlug && focusPaths.length > 0 ? focusPaths.indexOf(mapSlug) : -1;

    return {
      slug: prop.slug || "",
      title: prop.title || mapData?.title || prop.slug || "",
      map: mapSlug,
      kind,
      status: prop.status,
      phases_done: donePhases.length,
      phases_total: phases.length,
      next_phase: nextPhase ? { id: nextPhase.id, title: nextPhase.title } : null,
      priority: typeof prop.priority === "number" && Number.isFinite(prop.priority) ? prop.priority : null,
      missing_tools: missingTools,
      related_db_courses: matchedRelated.db,
      has_related_published: hasRelatedPublished,
      warnings,
      ineligible_reasons: ineligibleReasons,
      eligible,
      focus_index: focusIndex >= 0 ? focusIndex : Infinity,
    };
  });

  // Sắp xếp: eligible trước -> priority tăng dần -> map trống khóa Prod trước -> thứ tự focus.paths -> slug
  processed.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    const aPrio = a.priority ?? Infinity;
    const bPrio = b.priority ?? Infinity;
    if (aPrio !== bPrio) return aPrio - bPrio;
    if (a.has_related_published !== b.has_related_published) {
      return a.has_related_published ? 1 : -1;
    }
    if (a.focus_index !== b.focus_index) return a.focus_index - b.focus_index;
    return a.slug.localeCompare(b.slug);
  });

  let nextRank = 1;
  const rows = processed.map((item) => ({
    rank: item.eligible ? nextRank++ : null,
    ...item,
  }));

  // Map focus chưa có proposal đang chiếm map (không-legacy và không-rejected)
  const missingProposalSuggestions = [];
  for (const fMapSlug of focusPaths) {
    const hasOccupyingProposal = allProposals.some((p) => isOccupyingMapProposal(p, fMapSlug));
    if (!hasOccupyingProposal) {
      const mapEntry = ensureMapEntry(fMapSlug);
      if (!mapEntry || mapEntry.missing) {
        missingProposalSuggestions.push(
          `Chưa có skill map "${fMapSlug}": dựng map bằng role 01-path (không dùng propose trước khi có map approved)`,
        );
      } else if (mapEntry.lintProblems.some((p) => p.includes("legacy"))) {
        missingProposalSuggestions.push(
          `Map "${fMapSlug}" đang ở định dạng legacy (nodes/layer): dựng lại bằng role 01-path`,
        );
      } else if (!mapEntry.lintOk || mapEntry.mapData?.status !== "approved") {
        missingProposalSuggestions.push(
          `Map "${fMapSlug}" chưa đạt approved (${mapEntry.mapData?.status || "invalid"}): hoàn thiện map trước khi propose`,
        );
      } else {
        missingProposalSuggestions.push(
          `Gợi ý tạo proposal cho "${fMapSlug}": node .claude/skills/course-planner/scripts/plan-update.mjs propose ${fMapSlug}`,
        );
      }
    }
  }

  // Kiểm tra công cụ nền một lần
  if (typeof toolChecker === "function") {
    if (!toolChecker("yt-dlp")) {
      envWarnings.push("Thiếu công cụ nền yt-dlp: khóa sẽ không có bài video.");
    }
    const missingBase = [];
    if (!toolChecker("deno")) missingBase.push("deno");
    if (!toolChecker("docker")) missingBase.push("docker");
    if (missingBase.length > 0) {
      envWarnings.push(`Thiếu công cụ nền ${missingBase.join(", ")}: luồng sẽ dừng trước bước nhập.`);
    }
  }

  if (catalogData?.export_metadata?.export_status === "stale") {
    envWarnings.push(`catalog lấy từ export cũ (thời điểm ${catalogData.export_metadata.exported_at || "không rõ"})`);
  } else if (catalogData?.export_metadata?.export_status === "missing") {
    envWarnings.push("chưa có export catalog từ DB local, catalog chỉ gồm các khóa trong .course-runs/");
  }

  return {
    date: backlogData?.date || null,
    total: rows.length,
    eligible_count: rows.filter((r) => r.eligible).length,
    focus_maps: focusPaths,
    envWarnings,
    missingProposalSuggestions,
    rows,
  };
}

export function formatShortlistTable(rankedResult) {
  const sections = [];
  const rows = rankedResult?.rows || [];
  const eligibleCount = rankedResult?.eligible_count ?? rows.filter((r) => r.eligible).length;

  const headers = [
    "Rank",
    "Slug",
    "Map",
    "Kind",
    "Phase",
    "Phase kế tiếp",
    "Priority",
    "Tool thiếu",
    "Cảnh báo",
  ];
  const headerLine = `| ${headers.join(" | ")} |`;
  const sepLine = `| ${headers.map(() => "---").join(" | ")} |`;

  const rowLines = rows.map((r) => {
    const rankStr = r.rank != null ? String(r.rank) : "—";
    const slugStr = r.status === "chosen" ? `${r.slug} (chosen)` : r.slug;
    const mapStr = r.map || "—";
    const kindStr = r.kind || "—";
    const phaseStr = r.phases_total > 0 ? `${r.phases_done}/${r.phases_total}` : "—";
    const nextPhaseStr = r.next_phase ? `${r.next_phase.id} — ${r.next_phase.title}` : "—";
    const prioStr = r.priority != null ? String(r.priority) : "—";
    const toolStr = r.missing_tools?.length > 0 ? r.missing_tools.join(", ") : "—";

    const noteParts = [];
    if (!r.eligible && Array.isArray(r.ineligible_reasons) && r.ineligible_reasons.length > 0) {
      noteParts.push(`Không đủ điều kiện: ${r.ineligible_reasons.join("; ")}`);
    }
    for (const w of r.warnings || []) {
      noteParts.push(w);
    }
    const warnStr = noteParts.length > 0 ? noteParts.join("; ") : "—";

    return `| ${[rankStr, slugStr, mapStr, kindStr, phaseStr, nextPhaseStr, prioStr, toolStr, warnStr].map(escapeTableCell).join(" | ")} |`;
  });

  const tableLines = ["### Bảng xếp hạng đề xuất", ""];
  if (rowLines.length > 0) {
    tableLines.push(headerLine, sepLine, ...rowLines);
    if (eligibleCount === 0) {
      tableLines.push("", "Không có hàng eligible để bắt đầu khóa mới (xem cột Cảnh báo để biết lý do từng đề xuất).");
    }
  } else {
    tableLines.push("*(Không có hàng eligible — chưa có đề xuất open/chosen thuộc focus.paths)*");
  }
  sections.push(tableLines.join("\n"));

  if (Array.isArray(rankedResult?.missingProposalSuggestions) && rankedResult.missingProposalSuggestions.length > 0) {
    sections.push(rankedResult.missingProposalSuggestions.join("\n"));
  }

  if (Array.isArray(rankedResult?.envWarnings) && rankedResult.envWarnings.length > 0) {
    sections.push(rankedResult.envWarnings.map((w) => `⚠️ Cảnh báo: ${w}`).join("\n"));
  }

  return sections.join("\n\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  let backlogPath = null;
  let catalogPath = null;
  let isTable = false;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--table") {
      isTable = true;
    } else if (args[i] === "--catalog" && args[i + 1]) {
      catalogPath = args[++i];
    } else if (!args[i].startsWith("--") && !backlogPath) {
      backlogPath = args[i];
    }
  }

  if (!backlogPath) {
    console.error("Cách dùng: node rank.mjs <backlog.json> [--catalog <catalog.json>] [--table]");
    process.exit(1);
  }

  const bPath = path.resolve(backlogPath);
  if (!fs.existsSync(bPath)) {
    console.error(`Không tìm thấy file: ${bPath}`);
    process.exit(1);
  }

  const cPath = catalogPath ? path.resolve(catalogPath) : path.resolve(".course-plan/catalog.json");
  const backlogData = JSON.parse(fs.readFileSync(bPath, "utf8"));
  let catalogData = null;
  if (fs.existsSync(cPath)) {
    catalogData = JSON.parse(fs.readFileSync(cPath, "utf8"));
  }

  const ranked = rankShortlist(backlogData, catalogData);
  if (isTable) {
    console.log(formatShortlistTable(ranked));
  } else {
    console.log(JSON.stringify(ranked, null, 2));
  }
}
