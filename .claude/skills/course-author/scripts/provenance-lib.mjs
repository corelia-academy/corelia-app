// Nguồn gốc file output của khóa: cm ghi sha256 của từng file nó tạo vào `provenance.jsonl`;
// các gate so hash hiện tại với bản ghi gần nhất để chặn file do agent tự ghi ngoài cm.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const PROVENANCE_FILE = "provenance.jsonl";
export const PROVENANCE_SOURCES = ["cm", "manual"];

const GATED_TOP_LEVEL = ["research.json", "curriculum.json", "final_assignment.json", "frame.md"];
const GATED_DIRS = ["research", "curriculum", "lessons", "reviews"];
const REVIEW_ROUND_RE = /\.r\d+\.json$/;

function toRel(courseDir, file) {
  const abs = path.resolve(courseDir, file);
  const rel = path.relative(path.resolve(courseDir), abs);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`File nằm ngoài thư mục khóa: ${file}`);
  }
  return rel.split(path.sep).join("/");
}

/** File thuộc phạm vi kiểm nguồn gốc (đường dẫn tương đối, dấu `/`). */
export function isGatedArtifact(rel) {
  if (GATED_TOP_LEVEL.includes(rel)) return true;
  const parts = rel.split("/");
  if (parts.length !== 2 || !GATED_DIRS.includes(parts[0]) || !parts[1].endsWith(".json")) {
    return false;
  }
  return parts[0] !== "reviews" || !REVIEW_ROUND_RE.test(parts[1]);
}

export function sha256File(absPath) {
  return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
}

/** Liệt kê file thuộc phạm vi kiểm đang có trong thư mục khóa. */
export function listGatedArtifacts(courseDir) {
  const dir = path.resolve(courseDir);
  const out = [];
  for (const name of GATED_TOP_LEVEL) {
    if (fs.existsSync(path.join(dir, name))) out.push(name);
  }
  for (const sub of GATED_DIRS) {
    const subDir = path.join(dir, sub);
    if (!fs.existsSync(subDir)) continue;
    for (const ent of fs.readdirSync(subDir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      const rel = `${sub}/${ent.name}`;
      if (isGatedArtifact(rel)) out.push(rel);
    }
  }
  return out.sort();
}

/**
 * Đọc `provenance.jsonl`: trả về Map đường dẫn → bản ghi gần nhất, hoặc `null` khi chưa có file.
 * Dòng hỏng bị bỏ qua; file bị sửa tay vẫn lộ ra vì hash không khớp.
 */
export function readProvenance(courseDir) {
  const file = path.join(path.resolve(courseDir), PROVENANCE_FILE);
  if (!fs.existsSync(file)) return null;
  const latest = new Map();
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let rec;
    try {
      rec = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (rec && typeof rec.path === "string" && typeof rec.sha256 === "string") {
      latest.set(rec.path, rec);
    }
  }
  return latest;
}

/**
 * Ghi hash các file vừa ghi. File ngoài phạm vi kiểm được bỏ qua.
 * `meta.source` là `cm` hoặc `manual`; `manual` bắt buộc có `reason`.
 */
export function recordArtifacts(courseDir, files, meta) {
  const source = meta?.source;
  if (!PROVENANCE_SOURCES.includes(source)) {
    throw new Error(`source provenance phải thuộc [${PROVENANCE_SOURCES.join(", ")}] (nhận: ${String(source)})`);
  }
  const step = String(meta?.step ?? "").trim();
  if (!step) throw new Error("Thiếu step khi ghi provenance.");
  const reason = typeof meta?.reason === "string" ? meta.reason.trim() : "";
  if (source === "manual" && !reason) {
    throw new Error("Ghi provenance thủ công bắt buộc có lý do (--reason).");
  }
  const dir = path.resolve(courseDir);
  const timestamp = new Date().toISOString();
  const lines = [];
  const recorded = [];
  for (const file of files) {
    const rel = toRel(dir, file);
    if (!isGatedArtifact(rel)) continue;
    const abs = path.join(dir, rel);
    if (!fs.existsSync(abs)) throw new Error(`Không có file để ghi provenance: ${rel}`);
    const rec = { timestamp, path: rel, sha256: sha256File(abs), source, step };
    if (reason) rec.reason = reason;
    lines.push(JSON.stringify(rec));
    recorded.push(rel);
  }
  if (lines.length > 0) {
    fs.appendFileSync(path.join(dir, PROVENANCE_FILE), `${lines.join("\n")}\n`, "utf8");
  }
  return recorded;
}

/**
 * So hash hiện tại của mọi file trong phạm vi kiểm với bản ghi gần nhất.
 * Thiếu `provenance.jsonl` khi đã có file trong phạm vi kiểm thì không đạt (xóa ledger không vượt được gate).
 */
export function checkProvenance(courseDir) {
  const ledger = readProvenance(courseDir);
  const files = listGatedArtifacts(courseDir);
  const untracked = [];
  const modified = [];
  const manual = [];
  if (ledger !== null) {
    const dir = path.resolve(courseDir);
    for (const rel of files) {
      const rec = ledger.get(rel);
      if (!rec) {
        untracked.push(rel);
        continue;
      }
      if (rec.sha256 !== sha256File(path.join(dir, rel))) {
        modified.push(rel);
        continue;
      }
      if (rec.source === "manual") manual.push({ path: rel, reason: rec.reason ?? "" });
    }
  }
  return {
    // Chưa có file nào trong phạm vi kiểm thì không có gì để xác minh, kể cả khi thiếu ledger.
    ok: (ledger !== null || files.length === 0) && untracked.length === 0 && modified.length === 0,
    ledger_present: ledger !== null,
    checked: files.length,
    untracked,
    modified,
    manual,
  };
}

/** Diễn giải kết quả `checkProvenance` thành các dòng lỗi cho gate. */
export function formatProvenanceProblems(result, slug) {
  if (result.ok) return [];
  const fix = `chạy lại bước qua \`pnpm cm\`; nếu human đã duyệt bản sửa tay thì chạy \`pnpm cm accept-manual ${slug} <file...> --reason "..."\``;
  if (!result.ledger_present) {
    return [
      `thiếu ${PROVENANCE_FILE}: không xác định được file nào do cm ghi (khóa tạo trước khi có provenance thì human chạy \`pnpm cm accept-manual ${slug} --all --reason "..."\` sau khi kiểm tra nội dung)`,
    ];
  }
  const problems = [];
  if (result.untracked.length > 0) {
    problems.push(`${result.untracked.length} file không do cm ghi: ${result.untracked.join(", ")} (${fix})`);
  }
  if (result.modified.length > 0) {
    problems.push(`${result.modified.length} file bị sửa sau lần cm ghi gần nhất: ${result.modified.join(", ")} (${fix})`);
  }
  return problems;
}

/**
 * Ghi nhận bản sửa tay đã được human duyệt. `files === "all"` nhận mọi file trong phạm vi kiểm
 * đang chưa khớp (dùng để lập mốc cho khóa tạo trước khi có provenance).
 */
export function acceptManualArtifacts(courseDir, files, reason) {
  let targets;
  if (files === "all") {
    const res = checkProvenance(courseDir);
    targets = res.ledger_present ? [...res.untracked, ...res.modified] : listGatedArtifacts(courseDir);
  } else {
    targets = files.map((f) => toRel(courseDir, f));
    const outside = targets.filter((rel) => !isGatedArtifact(rel));
    if (outside.length > 0) {
      throw new Error(`File không thuộc phạm vi kiểm provenance: ${outside.join(", ")}`);
    }
  }
  return recordArtifacts(courseDir, targets, { source: "manual", step: "accept-manual", reason });
}
