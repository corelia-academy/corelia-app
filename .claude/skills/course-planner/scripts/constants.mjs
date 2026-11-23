// .claude/skills/course-planner/scripts/constants.mjs
// Các hằng số dùng chung cho map, backlog và kiểm tra nguồn bằng chứng.

export const VALID_PROPOSAL_STATUSES = new Set(["open", "chosen", "rejected", "produced"]);

export const MAP_KINDS = new Set(["ecosystem", "role", "skill"]);

export const MAP_STATUSES = new Set(["draft", "approved"]);

export const MAP_TOPIC_MARKS = new Set(["essential", "optional"]);

export const KNOWN_BAD_TOOLS = {
  "solana-cli": "solana",
  "anchor-cli": "anchor",
  "rust": "rustc",
};

export const TOOL_NAME_REGEX = /^[a-z0-9][a-z0-9_-]*$/;

export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";

export const DEFAULT_REQUEST_TIMEOUT_MS = 10000;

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
