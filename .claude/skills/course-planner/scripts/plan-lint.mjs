// .claude/skills/course-planner/scripts/plan-lint.mjs
// Kiểm schema skill map (ecosystem/role/skill), phases/topics, sources, backlog proposals và evaluation.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  VALID_PROPOSAL_STATUSES,
  MAP_KINDS,
  MAP_STATUSES,
  MAP_TOPIC_MARKS,
  KNOWN_BAD_TOOLS,
  TOOL_NAME_REGEX,
  getFocusPaths,
  getFocusEntries,
  isLegacyProposal,
  isOccupyingMapProposal,
  validateCoverLabel,
} from "./constants.mjs";

export {
  VALID_PROPOSAL_STATUSES,
  MAP_KINDS,
  MAP_STATUSES,
  MAP_TOPIC_MARKS,
  KNOWN_BAD_TOOLS,
  TOOL_NAME_REGEX,
  getFocusPaths,
};

export function parseCommaSeparatedList(text) {
  if (!text || typeof text !== "string") return [];
  let cleaned = text.trim().replace(/\.+$/, "").trim();
  cleaned = cleaned.replace(/,\s*và\s+/gi, ", ").replace(/\s+và\s+/gi, ", ");
  return cleaned
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

export function extractProposalSections(docContent) {
  const sections = {
    role: "",
    skill: "",
    ecosystem: "",
  };

  if (typeof docContent !== "string") return sections;

  const roleMatch = docContent.match(/###\s*Role-based([\s\S]*?)(?=###\s*Skill-based|$)/i);
  if (roleMatch) sections.role = roleMatch[1];

  const skillMatch = docContent.match(/###\s*Skill-based([\s\S]*?)(?=###\s*Blockchain ecosystem-based|$)/i);
  if (skillMatch) sections.skill = skillMatch[1];

  const ecoMatch = docContent.match(/###\s*Blockchain ecosystem-based([\s\S]*?)(?=##\s*Premium|$)/i);
  if (ecoMatch) sections.ecosystem = ecoMatch[1];

  return sections;
}

export function extractProposalEntries(docContent) {
  const result = {
    role: new Set(),
    skill: new Set(),
    ecosystem: new Set(),
  };

  if (typeof docContent !== "string") return result;

  const sections = extractProposalSections(docContent);

  // 1. Role-based
  if (sections.role) {
    const lines = sections.role.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("- **")) continue;

      if (trimmed.includes("**Blockchain:**")) {
        result.role.add("Blockchain");
        const web3Match = trimmed.match(/bổ sung các role Web3:\s*([^.\n]+)/i);
        if (web3Match) {
          const web3Items = parseCommaSeparatedList(web3Match[1]);
          for (const item of web3Items) {
            result.role.add(item);
          }
        }
        continue;
      }

      const colonMatch = trimmed.match(/^-\s*\*\*[^*]+:\*\*\s*(.+)$/);
      if (colonMatch) {
        const items = parseCommaSeparatedList(colonMatch[1]);
        for (const item of items) {
          result.role.add(item);
        }
      }
    }
  }

  // 2. Skill-based
  if (sections.skill) {
    const lines = sections.skill.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("- **")) continue;
      const colonMatch = trimmed.match(/^-\s*\*\*[^*]+:\*\*\s*(.+)$/);
      if (colonMatch) {
        const items = parseCommaSeparatedList(colonMatch[1]);
        for (const item of items) {
          result.skill.add(item);
        }
      }
    }
  }

  // 3. Blockchain ecosystem-based
  if (sections.ecosystem) {
    const ecoMatch = sections.ecosystem.match(/đề xuất:\s*([^.\n]+)/i);
    if (ecoMatch) {
      const items = parseCommaSeparatedList(ecoMatch[1]);
      for (const item of items) {
        result.ecosystem.add(item);
      }
    }
  }

  return result;
}

const PHASE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const TOPIC_ID_RE = /^[^#\s]+$/;
const OVERLAP_REF_RE = /^([^#\s]+)#([^#\s]+)$/;

function collectMapTopicIds(mapObj) {
  const ids = new Set();
  if (!mapObj || typeof mapObj !== "object") return ids;
  if (Array.isArray(mapObj.phases)) {
    for (const p of mapObj.phases) {
      if (!Array.isArray(p?.topics)) continue;
      for (const t of p.topics) {
        if (typeof t?.id === "string" && t.id.trim()) ids.add(t.id.trim());
      }
    }
  } else if (Array.isArray(mapObj.nodes)) {
    for (const n of mapObj.nodes) {
      if (typeof n?.id === "string" && n.id.trim()) ids.add(n.id.trim());
    }
  }
  return ids;
}

function validateNonEmptyStringArray(value, label, minLen, add) {
  if (!Array.isArray(value) || value.length < minLen || !value.every((v) => typeof v === "string" && v.trim())) {
    add(
      label,
      minLen > 0
        ? `${label.split(":").pop()} phải là mảng ít nhất ${minLen} chuỗi không rỗng`
        : `${label.split(":").pop()} phải là mảng chuỗi không rỗng`
    );
  }
}

// T5a (+ P4 T5b): Lint skill map (schema phase/topic)
export function lintMapData(mapData, { proposalDocContent = null, pathsDir = null, allMaps = null } = {}) {
  const problems = [];
  const warnings = [];
  const add = (rule, detail) => problems.push(`${mapData?.slug || "map"}: ${rule}: ${detail}`);
  const addWarn = (rule, detail) => warnings.push(`${mapData?.slug || "map"}: ${rule}: ${detail}`);

  if (!mapData || typeof mapData !== "object") {
    problems.push("map: Dữ liệu map bị null hoặc không phải object");
    return { ok: false, problems, warnings };
  }

  // P4 T5a: map có cả nodes và phases -> lỗi rõ ràng
  if (Array.isArray(mapData.nodes) && Array.isArray(mapData.phases)) {
    add("schema", "map có cả nodes và phases");
    return { ok: false, problems, warnings };
  }

  // Map legacy (có nodes, không có phases): đúng một lỗi duy nhất, không chạy check khác
  if (Array.isArray(mapData.nodes) && mapData.phases == null) {
    add("legacy", "map legacy (nodes/layer), cần dựng lại bằng 01-path");
    return { ok: false, problems, warnings };
  }

  const { slug, kind, entry, title, goal, status, sources, phases } = mapData;

  if (!slug || typeof slug !== "string" || !slug.trim()) {
    add("slug", "thiếu slug hoặc slug rỗng");
  }

  if (!kind || !MAP_KINDS.has(kind)) {
    add("kind", `kind "${kind}" không hợp lệ (phải là ecosystem|role|skill)`);
  }

  if (!title || typeof title !== "string" || !title.trim()) {
    add("title", "thiếu title hoặc title rỗng");
  }

  if (typeof goal !== "string" || !goal.trim()) {
    add("goal", "goal phải là chuỗi không rỗng");
  }

  if (!status || !MAP_STATUSES.has(status)) {
    add("status", `status "${status}" không hợp lệ (phải là draft|approved)`);
  }

  // Kiểm tra entry so với learn-proposal.md
  if (proposalDocContent && typeof proposalDocContent === "string" && kind && MAP_KINDS.has(kind)) {
    const entriesByAxis = extractProposalEntries(proposalDocContent);
    const validEntries = entriesByAxis[kind];
    const cleanEntry = typeof entry === "string" ? entry.trim() : "";
    if (!cleanEntry || !validEntries || !validEntries.has(cleanEntry)) {
      add("entry", `entry "${entry}" không phải là mục hợp lệ trong learn-proposal.md (mục ${kind})`);
    }
  } else if (!entry || typeof entry !== "string" || !entry.trim()) {
    add("entry", "thiếu entry hoặc entry rỗng");
  }

  // cover_label: nhãn ảnh bìa của khóa sinh từ map; thiếu thì import lần đầu sẽ dừng
  if (mapData.cover_label === undefined) {
    addWarn("cover_label", "thiếu cover_label (ví dụ \"BACKEND ENGINEER\"); import khóa lần đầu cần nhãn này để sinh ảnh bìa");
  } else {
    const coverLabelError = validateCoverLabel(mapData.cover_label);
    if (coverLabelError) add("cover_label", coverLabelError);
  }

  // Kiểm tra sources cấp map: >= 1 { url, quote, observed_on }
  if (!Array.isArray(sources) || sources.length === 0) {
    add("sources", "sources phải là mảng không rỗng");
  } else {
    sources.forEach((src, sIdx) => {
      if (!src || typeof src !== "object") {
        add("sources", `sources[${sIdx}] không phải object`);
        return;
      }
      if (!src.url || typeof src.url !== "string" || !/^https?:\/\//i.test(src.url.trim())) {
        add("sources", `sources[${sIdx}].url không hợp lệ`);
      }
      if (!src.quote || typeof src.quote !== "string" || !src.quote.trim()) {
        add("sources", `sources[${sIdx}].quote không được để trống`);
      }
      if (!src.observed_on || typeof src.observed_on !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(src.observed_on)) {
        add("sources", `sources[${sIdx}].observed_on phải có định dạng YYYY-MM-DD`);
      }
    });
  }

  // Kiểm tra phases[] (>= 1)
  if (!Array.isArray(phases) || phases.length === 0) {
    add("phases", "phases phải là mảng không rỗng (ít nhất 1 phase)");
    return { ok: false, problems, warnings };
  }

  const phaseIds = new Set();
  const topicIds = new Set();
  const overlapsToCheck = [];

  for (let pIdx = 0; pIdx < phases.length; pIdx++) {
    const p = phases[pIdx];
    if (!p || typeof p !== "object") {
      add(`phase_${pIdx + 1}`, "phase phải là object");
      continue;
    }

    const rawPhaseId = typeof p.id === "string" ? p.id.trim() : "";
    const pLabel = rawPhaseId || `phase_${pIdx + 1}`;

    if (!rawPhaseId || !PHASE_SLUG_RE.test(rawPhaseId)) {
      add("phase-id", `phases[${pIdx}].id "${p.id}" không hợp lệ (phải là slug kebab-case không rỗng)`);
    } else if (phaseIds.has(rawPhaseId)) {
      add("phase-id", `phase id "${rawPhaseId}" bị trùng lặp trong map`);
    } else {
      phaseIds.add(rawPhaseId);
    }

    if (!p.title || typeof p.title !== "string" || !p.title.trim()) {
      add(`${pLabel}:title`, "thiếu title hoặc title rỗng");
    }

    if (!p.goal || typeof p.goal !== "string" || !p.goal.trim()) {
      add(`${pLabel}:goal`, "thiếu goal hoặc goal rỗng (một câu người học làm được sau phase)");
    }

    if (!Array.isArray(p.topics) || p.topics.length === 0) {
      add(`${pLabel}:topics`, "topics phải là mảng có ít nhất 1 topic");
      continue;
    }

    if (!p.topics.some((t) => t?.mark === "essential")) {
      add(`${pLabel}:topics`, 'phase phải có ít nhất 1 topic với mark: "essential"');
    }

    for (let tIdx = 0; tIdx < p.topics.length; tIdx++) {
      const t = p.topics[tIdx];
      if (!t || typeof t !== "object") {
        add(`${pLabel}:topics[${tIdx}]`, "topic phải là object");
        continue;
      }

      const rawTopicId = typeof t.id === "string" ? t.id.trim() : "";
      const tLabel = rawTopicId || `${pLabel}.topic_${tIdx + 1}`;

      if (!rawTopicId || !TOPIC_ID_RE.test(rawTopicId)) {
        add("topic-id", `topic tại "${pLabel}" thiếu id hợp lệ (không rỗng, không chứa '#' hoặc khoảng trắng)`);
      } else if (topicIds.has(rawTopicId)) {
        add("topic-id", `topic id "${rawTopicId}" bị trùng lặp trong map`);
      } else {
        topicIds.add(rawTopicId);
      }

      if (!t.title || typeof t.title !== "string" || !t.title.trim()) {
        add(`${tLabel}:title`, "thiếu title hoặc title rỗng");
      }

      if (!t.mark || !MAP_TOPIC_MARKS.has(t.mark)) {
        add(`${tLabel}:mark`, `mark "${t.mark}" không hợp lệ (phải là essential|optional)`);
      }

      if (!t.mental_model || typeof t.mental_model !== "string" || !t.mental_model.trim()) {
        add(`${tLabel}:mental_model`, "thiếu mental_model hoặc mental_model rỗng (bắt buộc một câu nêu cơ chế)");
      }

      validateNonEmptyStringArray(t.app_use, `${tLabel}:app_use`, 1, add);
      validateNonEmptyStringArray(t.pitfalls, `${tLabel}:pitfalls`, 1, add);

      if (
        !Array.isArray(t.sources) ||
        t.sources.length < 1 ||
        !t.sources.every((u) => typeof u === "string" && /^https?:\/\//i.test(u.trim()))
      ) {
        add(`${tLabel}:sources`, "sources phải là mảng ít nhất 1 URL http/https hợp lệ");
      }

      if (t.concepts != null) {
        validateNonEmptyStringArray(t.concepts, `${tLabel}:concepts`, 0, add);
      }

      if (t.required_tools != null) {
        if (!Array.isArray(t.required_tools)) {
          add(`${tLabel}:required_tools`, "required_tools phải là mảng chuỗi");
        } else {
          for (const tool of t.required_tools) {
            if (typeof tool !== "string" || !TOOL_NAME_REGEX.test(tool)) {
              add(`${tLabel}:required_tools`, `tên tool "${tool}" không hợp lệ (phải khớp ${TOOL_NAME_REGEX})`);
            } else if (KNOWN_BAD_TOOLS[tool]) {
              add(`${tLabel}:required_tools`, `tên tool "${tool}" là tên gói/alias, hãy đổi thành "${KNOWN_BAD_TOOLS[tool]}"`);
            }
          }
        }
      }

      if (t.overlaps != null) {
        if (!Array.isArray(t.overlaps)) {
          add(`${tLabel}:overlaps`, "overlaps phải là mảng chuỗi");
        } else {
          for (const ov of t.overlaps) {
            if (typeof ov !== "string") {
              add(`${tLabel}:overlaps`, 'overlaps phải chứa chuỗi định dạng "<map>#<topic>"');
              continue;
            }
            const m = ov.trim().match(OVERLAP_REF_RE);
            if (!m) {
              add(`${tLabel}:overlaps`, `overlaps "${ov}" sai định dạng (phải là "<map>#<topic>")`);
              continue;
            }
            overlapsToCheck.push({
              topicLabel: tLabel,
              targetMapSlug: m[1],
              targetTopicId: m[2],
            });
          }
        }
      }
    }
  }

  for (const { topicLabel, targetMapSlug, targetTopicId } of overlapsToCheck) {
    if (targetMapSlug === slug) {
      if (!topicIds.has(targetTopicId)) {
        addWarn(`${topicLabel}:overlaps`, `overlaps trỏ topic "${targetTopicId}" không tồn tại trong map "${targetMapSlug}"`);
      }
      continue;
    }

    if (!allMaps && !pathsDir) {
      addWarn(`${topicLabel}:overlaps`, `chưa đối chiếu được overlaps "${targetMapSlug}#${targetTopicId}" do thiếu pathsDir/allMaps`);
      continue;
    }

    let targetMap = allMaps?.get(targetMapSlug) ?? null;
    if (!targetMap && pathsDir) {
      const targetPath = path.join(pathsDir, `${targetMapSlug}.json`);
      if (fs.existsSync(targetPath)) {
        try {
          targetMap = JSON.parse(fs.readFileSync(targetPath, "utf8"));
        } catch {
          targetMap = null;
        }
      }
    }

    if (!targetMap) {
      addWarn(`${topicLabel}:overlaps`, `overlaps trỏ map "${targetMapSlug}" chưa tồn tại`);
    } else {
      const targetTopicIds = collectMapTopicIds(targetMap);
      if (!targetTopicIds.has(targetTopicId)) {
        addWarn(`${topicLabel}:overlaps`, `overlaps trỏ topic "${targetTopicId}" không tồn tại trong map "${targetMapSlug}"`);
      }
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
  };
}

export function lintBacklogData(backlogData, { catalogData = null, proposalDocContent = null, pathsDir = null, mapsBySlug = null } = {}) {
  const problems = [];
  const warnings = [];
  const add = (propId, rule, detail) => problems.push(`${propId}: ${rule}: ${detail}`);
  const addWarn = (propId, rule, detail) => warnings.push(`${propId}: ${rule}: ${detail}`);

  if (!backlogData || typeof backlogData !== "object") {
    problems.push("backlog: Dữ liệu backlog bị null hoặc không phải object");
    return { ok: false, problems, warnings };
  }

  const proposals = backlogData.proposals;
  if (!Array.isArray(proposals)) {
    problems.push("backlog: Thiếu trường proposals hoặc proposals không phải mảng");
    return { ok: false, problems, warnings };
  }

  const focusEntries = getFocusEntries(backlogData.focus);

  if (!proposalDocContent || typeof proposalDocContent !== "string") {
    problems.push("backlog: Thiếu nội dung tài liệu docs/learn/learn-proposal.md để kiểm tra focus.paths");
  }

  const entriesByAxis = proposalDocContent ? extractProposalEntries(proposalDocContent) : null;

  // V-13: Kiểm tra focus.paths nhận phần tử { path, kind, entry }
  if (focusEntries && focusEntries.length > 0) {
    for (const fItem of focusEntries) {
      if (fItem.kind != null || fItem.entry != null) {
        if (!fItem.kind || !MAP_KINDS.has(fItem.kind)) {
          problems.push(`backlog: focus path "${fItem.path}" có kind "${fItem.kind}" không hợp lệ (phải là ecosystem|role|skill)`);
        }
        if (!fItem.entry || typeof fItem.entry !== "string" || !fItem.entry.trim()) {
          problems.push(`backlog: focus path "${fItem.path}" thiếu entry hoặc entry rỗng`);
        } else if (entriesByAxis && fItem.kind && MAP_KINDS.has(fItem.kind)) {
          const axisEntries = entriesByAxis[fItem.kind];
          if (!axisEntries || !axisEntries.has(fItem.entry.trim())) {
            problems.push(
              `backlog: focus path "${fItem.path}" có entry "${fItem.entry}" không tồn tại trong mục "${fItem.kind}" của learn-proposal.md`
            );
          }
        }

        // Map đã dựng phải có kind/entry trùng phần tử focus
        let mapData = mapsBySlug?.get(fItem.path);
        if (!mapData && pathsDir) {
          const mPath = path.join(pathsDir, `${fItem.path}.json`);
          if (fs.existsSync(mPath)) {
            try {
              mapData = JSON.parse(fs.readFileSync(mPath, "utf8"));
            } catch {}
          }
        }
        if (mapData && fItem.kind && fItem.entry) {
          if (mapData.kind !== fItem.kind || mapData.entry !== fItem.entry) {
            problems.push(
              `backlog: map "${fItem.path}" đã dựng có kind "${mapData.kind}" / entry "${mapData.entry}" không khớp với focus ({ kind: "${fItem.kind}", entry: "${fItem.entry}" })`
            );
          }
        }
      }
    }
  }

  const catalogCourses = Array.isArray(catalogData)
    ? catalogData
    : (catalogData?.courses ?? []);
  const catalogBySlug = new Map(catalogCourses.map((c) => [c.slug, c]));

  const seenSlugs = new Set();
  const chosenSlugs = [];
  const nonRejectedByMap = new Map();

  for (let idx = 0; idx < proposals.length; idx++) {
    const prop = proposals[idx];
    const slug = prop?.slug || `proposal_${idx + 1}`;
    const status = prop?.status;
    const legacy = isLegacyProposal(prop);

    // Lịch sử proposal định dạng cũ: rejected/produced bỏ qua không lỗi
    if ((status === "rejected" || status === "produced") && legacy) {
      continue;
    }

    // Proposal cũ còn open/chosen -> lỗi yêu cầu loại hoặc tạo lại theo map
    if (legacy) {
      if (status === "chosen") chosenSlugs.push(slug);
      add(slug, "legacy-proposal", "đề xuất định dạng cũ, cần loại hoặc tạo lại theo map");
      continue;
    }

    if (!prop?.slug || typeof prop.slug !== "string" || !prop.slug.trim()) {
      add(slug, "slug", "thiếu slug hoặc slug không phải chuỗi");
    } else if (seenSlugs.has(prop.slug)) {
      add(slug, "slug", `slug "${prop.slug}" bị trùng lặp trong backlog`);
    } else {
      seenSlugs.add(prop.slug);
    }

    if (!prop?.title || typeof prop.title !== "string" || !prop.title.trim()) {
      add(slug, "title", "thiếu title hoặc title rỗng");
    }

    if (!VALID_PROPOSAL_STATUSES.has(status)) {
      add(slug, "status", `status "${status}" không hợp lệ (phải là open|chosen|rejected|produced)`);
    }

    if (prop?.priority != null && (typeof prop.priority !== "number" || !Number.isFinite(prop.priority))) {
      add(slug, "priority", "priority phải là số hữu hạn");
    }

    if (!prop?.added_on || typeof prop.added_on !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(prop.added_on)) {
      add(slug, "added_on", "thiếu added_on hoặc added_on không đúng định dạng YYYY-MM-DD");
    }

    if (status === "chosen") {
      chosenSlugs.push(slug);
      if (!prop?.decided_on || typeof prop.decided_on !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(prop.decided_on)) {
        add(slug, "decided_on", 'status là "chosen" bắt buộc có decided_on định dạng YYYY-MM-DD');
      }
    } else if (status === "rejected") {
      if (!prop?.decided_on || typeof prop.decided_on !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(prop.decided_on)) {
        add(slug, "decided_on", 'status là "rejected" bắt buộc có decided_on định dạng YYYY-MM-DD');
      }
      if (!prop?.reject_reason || typeof prop.reject_reason !== "string" || !prop.reject_reason.trim()) {
        add(slug, "reject_reason", 'status là "rejected" bắt buộc có reject_reason không rỗng');
      }
    } else if (status === "produced") {
      if (!prop?.decided_on || typeof prop.decided_on !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(prop.decided_on)) {
        add(slug, "decided_on", 'status là "produced" bắt buộc có decided_on định dạng YYYY-MM-DD');
      }
    } else if (status === "open") {
      if (prop?.decided_on != null) {
        add(slug, "decided_on", 'status là "open" thì decided_on phải là null');
      }
      if (prop?.reject_reason != null) {
        add(slug, "reject_reason", 'status là "open" thì reject_reason phải là null');
      }
    }

    const mapSlug = typeof prop?.map === "string" ? prop.map.trim() : "";
    let mapData = mapSlug ? mapsBySlug?.get(mapSlug) ?? null : null;
    if (!mapData && mapSlug && pathsDir) {
      const mapPath = path.join(pathsDir, `${mapSlug}.json`);
      if (fs.existsSync(mapPath)) {
        try {
          mapData = JSON.parse(fs.readFileSync(mapPath, "utf8"));
        } catch {}
      }
    }

    if (!mapSlug) {
      add(slug, "map", "thiếu trường map");
    } else if ((mapsBySlug || pathsDir) && !mapData) {
      add(slug, "map", `không tìm thấy file map "${mapSlug}" trong .course-plan/paths/`);
    }

    // Tối đa 1 proposal đang chiếm map (không-legacy, không-rejected) cho mỗi map
    if (isOccupyingMapProposal(prop)) {
      if (nonRejectedByMap.has(mapSlug)) {
        add(
          slug,
          "map-duplicate",
          `map "${mapSlug}" đã có đề xuất không-rejected khác ("${nonRejectedByMap.get(mapSlug)}")`
        );
      } else {
        nonRejectedByMap.set(mapSlug, slug);
      }
    }

    // Slug open trùng catalog -> error; slug chosen chỉ lỗi khi catalog là khóa đã hoàn tất / in_catalog
    const existingCat = prop?.slug ? catalogBySlug.get(prop.slug) : null;
    if (
      existingCat &&
      (status === "open" || (status === "chosen" && existingCat.state !== "in_production"))
    ) {
      add(slug, "slug-catalog", `slug "${prop.slug}" đã tồn tại trong catalog`);
    }

    // Kiểm tra produced_phases: string[] không trùng, đúng tiền tố thứ tự phase của map
    if (!Array.isArray(prop?.produced_phases)) {
      add(slug, "produced_phases", "produced_phases phải là mảng chuỗi id phase");
    } else {
      const seenPhases = new Set();
      let dupOrInvalid = false;
      for (const phId of prop.produced_phases) {
        if (typeof phId !== "string" || !phId.trim()) {
          add(slug, "produced_phases", "phần tử trong produced_phases phải là chuỗi id không rỗng");
          dupOrInvalid = true;
        } else if (seenPhases.has(phId)) {
          add(slug, "produced_phases", `phase "${phId}" bị lặp lại trong produced_phases`);
          dupOrInvalid = true;
        } else {
          seenPhases.add(phId);
        }
      }

      if (!dupOrInvalid && prop.produced_phases.length > 0 && mapData) {
        if (!Array.isArray(mapData.phases)) {
          add(slug, "produced_phases", `map "${mapSlug}" chưa có mảng phases để đối chiếu produced_phases`);
        } else {
          const mapPhaseIds = mapData.phases.map((p) => p?.id).filter(Boolean);
          const mapPhaseSet = new Set(mapPhaseIds);
          for (let i = 0; i < prop.produced_phases.length; i++) {
            const pId = prop.produced_phases[i];
            if (!mapPhaseSet.has(pId)) {
              add(slug, "produced_phases", `phase "${pId}" không tồn tại trong map "${mapSlug}"`);
              break;
            }
            if (mapPhaseIds[i] !== pId) {
              add(
                slug,
                "produced_phases",
                `produced_phases sai thứ tự phase của map "${mapSlug}" tại vị trí ${i} (kỳ vọng "${mapPhaseIds[i]}", nhận "${pId}")`
              );
              break;
            }
          }
        }
      }
    }
  }

  // Tối đa 1 đề xuất chosen cùng lúc trong backlog
  if (chosenSlugs.length > 1) {
    problems.push(`backlog: Có nhiều hơn 1 đề xuất đang ở status "chosen": ${chosenSlugs.join(", ")}`);
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
  };
}

// AC-02 & T5b: Lint file evaluation của ứng viên khóa học
export function lintEvaluationData(evData, { catalogData = null, mapData = null, pathsDir = null, backlogData = null } = {}) {
  const problems = [];
  const slug = evData?.slug || "evaluation";
  const add = (rule, detail) => problems.push(`${slug}: ${rule}: ${detail}`);

  if (!evData || typeof evData !== "object") {
    problems.push(`${slug}: Dữ liệu evaluation bị null hoặc không phải object`);
    return { ok: false, problems };
  }

  if (!evData.slug || typeof evData.slug !== "string" || !evData.slug.trim()) {
    add("slug", "thiếu slug hoặc slug không phải chuỗi");
  }

  // 1. Kiểm tra catalog
  const catalog = evData.catalog;
  if (!catalog || typeof catalog !== "object") {
    add("catalog", "thiếu catalog hoặc catalog không phải object");
  } else {
    const verdict = catalog.verdict;
    const validVerdicts = new Set(["new", "covered", "update_existing", "overlap_warning"]);
    if (!verdict || !validVerdicts.has(verdict)) {
      add("catalog-verdict", `verdict "${verdict}" không hợp lệ (phải là new|covered|update_existing|overlap_warning)`);
    } else if (verdict === "covered" || verdict === "update_existing" || verdict === "overlap_warning") {
      let publishedLessonTitles = [];
      if (catalogData && Array.isArray(catalogData.courses)) {
        for (const c of catalogData.courses) {
          if (Array.isArray(c.published_lessons)) {
            for (const pl of c.published_lessons) {
              if (pl?.title && typeof pl.title === "string") {
                publishedLessonTitles.push(pl.title.trim().toLowerCase());
              }
            }
          }
        }
      }

      const basis = (typeof catalog.basis === "string" ? catalog.basis : "").toLowerCase();
      const refs = Array.isArray(catalog.refs) ? catalog.refs : [];
      const refsText = refs.join(" ").toLowerCase();
      const combinedEvidence = `${basis} ${refsText}`;

      if (catalogData) {
        if (publishedLessonTitles.length === 0) {
          add(
            "catalog-verdict",
            `verdict "${verdict}" không hợp lệ vì catalog không có bài học published nào làm căn cứ trùng lặp`
          );
        } else {
          const hasMatch = publishedLessonTitles.some((t) => combinedEvidence.includes(t));
          if (!hasMatch) {
            add(
              "catalog-verdict",
              `verdict "${verdict}" bắt buộc nêu ít nhất một tên bài đã publish trong catalog làm căn cứ (trong refs hoặc basis)`
            );
          }
        }
      } else if (refs.length === 0 && !basis.trim()) {
        add(
          "catalog-verdict",
          `verdict "${verdict}" bắt buộc nêu ít nhất một tên bài đã publish làm căn cứ trong refs hoặc basis`
        );
      }
    }
  }

  // 2. Kiểm tra feasibility
  const feas = evData.feasibility;
  if (!feas || typeof feas !== "object") {
    add("feasibility", "thiếu feasibility");
  } else {
    const validFeas = new Set(["feasible", "feasible_with_limits", "not_feasible"]);
    if (!validFeas.has(feas.verdict)) {
      add("feasibility-verdict", `verdict "${feas.verdict}" không hợp lệ (phải là feasible|feasible_with_limits|not_feasible)`);
    }
  }

  // 3. Kiểm tra handoff (T5b: title, audience, level, promise, final_product, out_of_scope)
  const handoff = evData.handoff;
  if (!handoff || typeof handoff !== "object") {
    add("handoff", "thiếu handoff");
  } else {
    for (const reqField of ["title", "audience", "level", "promise", "final_product"]) {
      if (!handoff[reqField] || typeof handoff[reqField] !== "string" || !handoff[reqField].trim()) {
        add(`handoff-${reqField}`, `thiếu handoff.${reqField}`);
      }
    }
    if (handoff.differentiation != null && typeof handoff.differentiation !== "string") {
      add("handoff-differentiation", "handoff.differentiation phải là chuỗi");
    }
    if (handoff.corelia_hook != null && typeof handoff.corelia_hook !== "string") {
      add("handoff-corelia_hook", "handoff.corelia_hook phải là chuỗi");
    }
    const VALID_HANDOFF_LOCALES = new Set(["en", "vi", "ja", "ko", "zh-CN", "zh-TW", "es"]);
    if (handoff.language !== undefined && handoff.language !== null) {
      if (typeof handoff.language !== "string" || !VALID_HANDOFF_LOCALES.has(handoff.language.trim())) {
        add("handoff-language", `handoff.language "${handoff.language}" không hợp lệ (hỗ trợ: en, vi, ja, ko, zh-CN, zh-TW, es)`);
      }
    }
    if (handoff.target_locales !== undefined && handoff.target_locales !== null) {
      if (
        !Array.isArray(handoff.target_locales) ||
        !handoff.target_locales.every((l) => typeof l === "string" && VALID_HANDOFF_LOCALES.has(l.trim()))
      ) {
        add("handoff-target_locales", "handoff.target_locales phải là mảng mã ngôn ngữ hợp lệ (en, vi, ja, ko, zh-CN, zh-TW, es)");
      }
    }

    if (handoff.out_of_scope != null) {
      if (!Array.isArray(handoff.out_of_scope)) {
        add("handoff-out_of_scope", "handoff.out_of_scope phải là mảng [{ topic_id, reason }]");
      } else {
        let resolvedMap = mapData;
        if (!resolvedMap && pathsDir) {
          let mSlug = typeof evData.map === "string" && evData.map.trim() ? evData.map.trim() : null;
          if (!mSlug && backlogData?.proposals) {
            const matchedProp = backlogData.proposals.find((p) => p?.slug === evData.slug);
            mSlug = matchedProp?.map ?? null;
          }
          if (mSlug) {
            const mPath = path.join(pathsDir, `${mSlug}.json`);
            if (fs.existsSync(mPath)) {
              try {
                resolvedMap = JSON.parse(fs.readFileSync(mPath, "utf8"));
              } catch {}
            }
          }
        }

        const topicById = new Map();
        if (resolvedMap && Array.isArray(resolvedMap.phases)) {
          for (const ph of resolvedMap.phases) {
            for (const top of ph?.topics || []) {
              if (top?.id) topicById.set(top.id, top);
            }
          }
        }

        handoff.out_of_scope.forEach((item, oIdx) => {
          if (!item || typeof item !== "object") {
            add("handoff-out_of_scope", `out_of_scope[${oIdx}] phải là object { topic_id, reason }`);
            return;
          }
          if (!item.topic_id || typeof item.topic_id !== "string" || !item.topic_id.trim()) {
            add("handoff-out_of_scope", `out_of_scope[${oIdx}] thiếu topic_id`);
            return;
          }
          if (!item.reason || typeof item.reason !== "string" || !item.reason.trim()) {
            add("handoff-out_of_scope", `out_of_scope[${oIdx}] (${item.topic_id}) thiếu reason`);
          }
          if (topicById.size > 0) {
            const matchedTopic = topicById.get(item.topic_id.trim());
            if (!matchedTopic) {
              add("handoff-out_of_scope", `topic_id "${item.topic_id}" trong out_of_scope không tồn tại trong map`);
            } else if (matchedTopic.mark === "essential") {
              add("handoff-out_of_scope", `topic essential "${item.topic_id}" không được nằm trong out_of_scope`);
            }
          }
        });
      }
    }
  }

  // 4. AC-02: draft_lessons_ignored và compared_published_counts
  if (evData.draft_lessons_ignored != null) {
    if (typeof evData.draft_lessons_ignored !== "number" || evData.draft_lessons_ignored < 0) {
      add("draft_lessons_ignored", "draft_lessons_ignored phải là số không âm");
    }
  }

  if (evData.compared_published_counts != null) {
    if (typeof evData.compared_published_counts !== "object" || Array.isArray(evData.compared_published_counts)) {
      add("compared_published_counts", "compared_published_counts phải là object");
    } else {
      for (const [cSlug, count] of Object.entries(evData.compared_published_counts)) {
        if (typeof count !== "number" || count < 0) {
          add("compared_published_counts", `số lượng bài published của "${cSlug}" phải là số không âm`);
        }
      }
    }
  }

  return { ok: problems.length === 0, problems };
}

export function lintPlans(repoRoot = ".") {
  const root = path.resolve(repoRoot);
  const pathsDir = path.join(root, ".course-plan", "paths");
  const catalogFile = path.join(root, ".course-plan", "catalog.json");
  const backlogFile = path.join(root, ".course-plan", "backlog.json");

  const problems = [];
  const warnings = [];
  let pathsChecked = 0;
  let backlogChecked = 0;

  let proposalDocContent = null;
  let docPath = path.join(root, "docs", "learn", "learn-proposal.md");
  if (!fs.existsSync(docPath)) {
    const fallback = path.resolve("docs/learn/learn-proposal.md");
    if (fs.existsSync(fallback)) docPath = fallback;
  }
  if (fs.existsSync(docPath)) {
    try {
      proposalDocContent = fs.readFileSync(docPath, "utf8");
    } catch {}
  }

  let catalogData = null;
  if (fs.existsSync(catalogFile)) {
    try {
      catalogData = JSON.parse(fs.readFileSync(catalogFile, "utf8"));
    } catch {}
  }

  // 1. Quét toàn bộ map trong pathsDir
  const mapsBySlug = new Map();
  const parsedByFile = new Map();
  if (fs.existsSync(pathsDir)) {
    const files = fs.readdirSync(pathsDir).filter((f) => f.endsWith(".json")).sort();
    for (const f of files) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(pathsDir, f), "utf8"));
        parsedByFile.set(f, m);
        if (m && m.slug) mapsBySlug.set(m.slug, m);
      } catch (err) {
        problems.push(`${f}: Lỗi đọc JSON: ${err.message}`);
      }
    }

    for (const f of files) {
      const fileSlug = f.replace(/\.json$/, "");
      const map = parsedByFile.get(f);
      if (!map) continue;
      if (map.slug && map.slug !== fileSlug) {
        problems.push(`${f}: slug "${map.slug}" không khớp tên file "${fileSlug}"`);
      }
      const res = lintMapData(map, { proposalDocContent, pathsDir, allMaps: mapsBySlug });
      pathsChecked++;
      for (const p of res.problems) {
        problems.push(`${f}: ${p}`);
      }
      for (const w of res.warnings || []) {
        warnings.push(`${f}: ${w}`);
      }
    }
  }

  // 2. Kiểm tra backlog
  if (fs.existsSync(backlogFile)) {
    try {
      const blData = JSON.parse(fs.readFileSync(backlogFile, "utf8"));
      const blRes = lintBacklogData(blData, { catalogData, proposalDocContent, pathsDir, mapsBySlug });
      backlogChecked++;
      for (const p of blRes.problems) {
        problems.push(`backlog.json: ${p}`);
      }
    } catch (err) {
      problems.push(`backlog.json: Lỗi đọc JSON: ${err.message}`);
    }
  }

  return {
    ok: problems.length === 0,
    problems,
    warnings,
    cycleEdges: [],
    pathsChecked,
    backlogChecked,
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const target = process.argv[2] || ".";
  const resolved = path.resolve(target);

  // Nếu target là file json đơn lẻ
  if (fs.existsSync(resolved) && !fs.statSync(resolved).isDirectory() && resolved.endsWith(".json")) {
    const root = path.resolve(".");
    let proposalDocContent = null;
    const docPath = path.join(root, "docs", "learn", "learn-proposal.md");
    if (fs.existsSync(docPath)) {
      try {
        proposalDocContent = fs.readFileSync(docPath, "utf8");
      } catch {}
    }

    let catalogData = null;
    const catalogFile = path.join(root, ".course-plan", "catalog.json");
    if (fs.existsSync(catalogFile)) {
      try {
        catalogData = JSON.parse(fs.readFileSync(catalogFile, "utf8"));
      } catch {}
    }

    try {
      const data = JSON.parse(fs.readFileSync(resolved, "utf8"));
      const isBacklog = Array.isArray(data.proposals) || path.basename(resolved) === "backlog.json";
      const isMap = Array.isArray(data.nodes) || Array.isArray(data.phases) || data.kind != null;
      const isEvaluation = data.catalog != null && data.feasibility != null && data.handoff != null;
      let result;
      let label;
      if (isBacklog) {
        let pDir = null;
        const candidatePDir = path.join(path.dirname(resolved), "paths");
        if (fs.existsSync(candidatePDir)) {
          pDir = candidatePDir;
        }
        result = lintBacklogData(data, { catalogData, proposalDocContent, pathsDir: pDir });
        label = "backlog";
      } else if (isMap) {
        const defaultPathsDir = path.join(root, ".course-plan", "paths");
        const mapPathsDir =
          path.basename(resolved) === "map.json" && fs.existsSync(defaultPathsDir)
            ? defaultPathsDir
            : path.dirname(resolved);
        result = lintMapData(data, { proposalDocContent, pathsDir: mapPathsDir });
        label = "skill map";
      } else if (isEvaluation) {
        const planRootDir = path.basename(path.dirname(resolved)) === "evaluations"
          ? path.dirname(path.dirname(resolved))
          : path.dirname(resolved);
        const evalPathsDir = fs.existsSync(path.join(planRootDir, "paths"))
          ? path.join(planRootDir, "paths")
          : fs.existsSync(path.join(root, ".course-plan", "paths"))
            ? path.join(root, ".course-plan", "paths")
            : null;
        let localMapData = null;
        const siblingMapFile = path.join(path.dirname(resolved), "map.json");
        if (fs.existsSync(siblingMapFile)) {
          try {
            localMapData = JSON.parse(fs.readFileSync(siblingMapFile, "utf8"));
          } catch {}
        }
        let evalBacklogData = null;
        const evalBacklogFile = path.join(planRootDir, "backlog.json");
        if (fs.existsSync(evalBacklogFile)) {
          try {
            evalBacklogData = JSON.parse(fs.readFileSync(evalBacklogFile, "utf8"));
          } catch {}
        }
        result = lintEvaluationData(data, {
          catalogData,
          mapData: localMapData,
          pathsDir: evalPathsDir,
          backlogData: evalBacklogData,
        });
        label = "evaluation";
      } else {
        console.error(`[plan-lint] LỖI: không nhận dạng được loại file ${path.basename(resolved)} (backlog, map hoặc evaluation).`);
        process.exit(1);
      }

      if (result.warnings?.length) {
        for (const w of result.warnings) console.warn(`[plan-lint] Cảnh báo: ${w}`);
      }
      if (!result.ok) {
        console.error(`[plan-lint] LỖI ${label} (${path.basename(resolved)}): ${result.problems.length} vấn đề:`);
        for (const prob of result.problems) console.error(`  - ${prob}`);
        process.exit(1);
      } else {
        console.log(`[plan-lint] Đạt: ${label} (${path.basename(resolved)}) hợp lệ.`);
        process.exit(0);
      }
    } catch (err) {
      console.error(`[plan-lint] Lỗi đọc file ${resolved}: ${err.message}`);
      process.exit(1);
    }
  }

  const result = lintPlans(resolved);
  if (result.warnings?.length) {
    for (const w of result.warnings) console.warn(`[plan-lint] Cảnh báo: ${w}`);
  }
  if (!result.ok) {
    console.error(`[plan-lint] LỖI: Tìm thấy ${result.problems.length} vấn đề:`);
    for (const prob of result.problems) {
      console.error(`  - ${prob}`);
    }
    process.exit(1);
  } else {
    console.log(`[plan-lint] Đạt: ${result.pathsChecked} map, ${result.backlogChecked || 0} backlog kiểm tra thành công.`);
    process.exit(0);
  }
}
