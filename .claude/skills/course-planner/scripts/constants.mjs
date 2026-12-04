// .claude/skills/course-planner/scripts/constants.mjs
// Các hằng số dùng chung cho map, backlog và kiểm tra nguồn bằng chứng.

export const VALID_PROPOSAL_STATUSES = new Set(["open", "chosen", "rejected", "produced"]);

export const MAP_KINDS = new Set(["ecosystem", "role", "skill"]);

export const MAP_STATUSES = new Set(["draft", "approved"]);

export const MAP_TOPIC_MARKS = new Set(["essential", "optional"]);

// Nhãn trên ảnh bìa khóa (ví dụ "BACKEND ENGINEER"): một ảnh dùng chung mọi ngôn ngữ, nên chỉ chữ
// Latin in hoa; font ảnh bìa không có glyph ngoài Latin.
export const COVER_LABEL_MAX_LENGTH = 24;
const COVER_LABEL_REGEX = /^[A-Z0-9](?:[A-Z0-9.+#&/-]| (?! ))*$/;

/** Trả về mô tả lỗi của `cover_label`, hoặc null khi hợp lệ. */
export function validateCoverLabel(value) {
  if (typeof value !== "string" || !value.trim()) return "cover_label phải là chuỗi không rỗng";
  if (value !== value.trim()) return "cover_label không được có khoảng trắng ở đầu hoặc cuối";
  if (value.length > COVER_LABEL_MAX_LENGTH) {
    return `cover_label dài ${value.length} ký tự (tối đa ${COVER_LABEL_MAX_LENGTH})`;
  }
  if (!COVER_LABEL_REGEX.test(value)) {
    return `cover_label "${value}" chỉ được chứa chữ Latin in hoa, số, khoảng trắng đơn và . + # & / -`;
  }
  return null;
}

export const KNOWN_BAD_TOOLS = {
  "solana-cli": "solana",
  "anchor-cli": "anchor",
  "rust": "rustc",
};

export const TOOL_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export const DEFAULT_REQUEST_TIMEOUT_MS = 10000;

export const DEFAULT_FOCUS_PATHS = [
  { path: "ai-engineer", kind: "role", entry: "AI Engineer" },
  { path: "typescript", kind: "skill", entry: "TypeScript" },
  { path: "react", kind: "skill", entry: "React" },
  { path: "backend", kind: "role", entry: "Backend" },
  { path: "python", kind: "skill", entry: "Python" },
  { path: "frontend", kind: "role", entry: "Frontend" },
  { path: "rust", kind: "skill", entry: "Rust" },
  { path: "nextjs", kind: "skill", entry: "Next.js" },
  { path: "full-stack", kind: "role", entry: "Full Stack" },
  { path: "ai-agents", kind: "skill", entry: "AI Agents" },
  { path: "devops", kind: "role", entry: "DevOps" },
  { path: "nodejs", kind: "skill", entry: "Node.js" },
  { path: "sql", kind: "skill", entry: "SQL" },
  { path: "docker", kind: "skill", entry: "Docker" },
  { path: "system-design", kind: "skill", entry: "System Design" },
  { path: "data-engineer", kind: "role", entry: "Data Engineer" },
  { path: "cyber-security", kind: "role", entry: "Cyber Security" },
  { path: "web3-security", kind: "role", entry: "Web3 Security Auditor" },
  { path: "smart-contract-developer", kind: "role", entry: "Smart Contract Developer" },
  { path: "solana", kind: "ecosystem", entry: "Solana" },
  { path: "ethereum", kind: "ecosystem", entry: "Ethereum" },
  { path: "base", kind: "ecosystem", entry: "Base" },
];

export function findDefaultFocusEntry(slug) {
  if (typeof slug !== "string" || !slug.trim()) return null;
  const clean = slug.trim().toLowerCase();
  return DEFAULT_FOCUS_PATHS.find((item) => item.path === clean) ?? null;
}

export function getFocusEntries(focusObj) {
  if (!focusObj || typeof focusObj !== "object") return null;
  const rawList = Array.isArray(focusObj.paths)
    ? focusObj.paths
    : (typeof focusObj.path === "string" && focusObj.path.trim() ? [focusObj.path.trim()] : []);

  const entries = [];
  for (const item of rawList) {
    if (typeof item === "string" && item.trim()) {
      entries.push({ path: item.trim() });
    } else if (item && typeof item === "object" && typeof item.path === "string" && item.path.trim()) {
      entries.push({
        path: item.path.trim(),
        kind: typeof item.kind === "string" && item.kind.trim() ? item.kind.trim() : undefined,
        entry: typeof item.entry === "string" && item.entry.trim() ? item.entry.trim() : undefined,
      });
    }
  }
  return entries.length > 0 ? entries : null;
}

export function getFocusPaths(focusObj) {
  const entries = getFocusEntries(focusObj);
  if (!entries) return null;
  return entries.map((e) => e.path);
}

export function isLegacyProposal(prop) {
  return (
    !prop ||
    typeof prop !== "object" ||
    prop.path_nodes != null ||
    prop.path_node != null ||
    typeof prop.map !== "string" ||
    !prop.map.trim()
  );
}

export function isOccupyingMapProposal(prop, mapSlug = null) {
  if (isLegacyProposal(prop)) return false;
  if (prop.status === "rejected") return false;
  return mapSlug == null ? true : prop.map.trim() === mapSlug;
}

export const RELATED_DB_TOKEN_ALIASES = {
  ethereum: ["ethereum", "evm", "solidity"],
  nextjs: ["nextjs", "next"],
  nodejs: ["nodejs", "node"],
  postgresql: ["postgresql", "postgres"],
  kubernetes: ["kubernetes", "k8s"],
  "web3-security": ["web3-security", "security", "audit"],
  "full-stack": ["full-stack", "fullstack"],
};

function buildMapMatchTokens(mapSlug, entry = null) {
  const tokens = new Set(RELATED_DB_TOKEN_ALIASES[mapSlug] ?? [mapSlug]);
  if (typeof entry === "string" && entry.trim()) {
    const normEntry = entry
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (normEntry) tokens.add(normEntry);
  }
  return tokens;
}

function courseMatchesMapTokens(course, mapSlug, tokens) {
  const slug = typeof course?.slug === "string" ? course.slug : "";
  if (!slug) return false;
  const courseMap = typeof course?.map === "string" ? course.map : "";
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

export function matchRelatedCatalogCourses(
  catalogCourses,
  mapSlug,
  { entry = null, excludeSlug = null } = {},
) {
  if (!Array.isArray(catalogCourses) || !mapSlug) {
    return { db: [], local: [] };
  }
  const tokens = buildMapMatchTokens(mapSlug, entry);
  const db = [];
  const local = [];

  for (const c of catalogCourses) {
    const slug = typeof c?.slug === "string" ? c.slug : "";
    if (!slug || (excludeSlug && slug === excludeSlug)) continue;
    if (!courseMatchesMapTokens(c, mapSlug, tokens)) continue;

    const counts =
      c?.lesson_counts && typeof c.lesson_counts === "object" ? c.lesson_counts : null;
    const published =
      typeof counts?.published === "number"
        ? counts.published
        : typeof c?.lessons_published === "number"
          ? c.lessons_published
          : 0;
    const total =
      typeof counts?.total === "number"
        ? counts.total
        : typeof c?.lessons_total === "number"
          ? c.lessons_total
          : published;

    // Chỉ tính khóa in_catalog có bài publish thực sự; khóa rỗng 0 bài không che phủ map.
    if (c?.state === "in_catalog" && published > 0) {
      db.push({ slug, published, total });
    } else if (c?.state === "produced") {
      local.push({ slug, total });
    }
  }

  return { db, local };
}
