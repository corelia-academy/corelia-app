// .claude/skills/course-planner/scripts/plan-update.mjs
// Cập nhật backlog.json trong khóa "plan", để nhiều app chạy song song không ghi đè thay đổi của nhau.
//
//   node plan-update.mjs propose <map> [--slug <s>] [--title <t>] [--date YYYY-MM-DD] [--root <repo>]
//   node plan-update.mjs status <slug> <open|chosen|produced|rejected> [--reason "<lý do>"] [--date YYYY-MM-DD] [--root <repo>]
//   node plan-update.mjs phase-done <slug> <phase_id> [--date YYYY-MM-DD] [--root <repo>]
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isOccupyingMapProposal } from "./constants.mjs";
import { lockDir, withLock, writeJsonAtomic } from "./lock.mjs";

const STATUSES = new Set(["open", "chosen", "produced", "rejected"]);
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const todayStr = () => new Date().toISOString().slice(0, 10);

export function proposeMap(repoRoot, mapSlug, { slug = null, title = null, date = null } = {}) {
  if (!mapSlug || typeof mapSlug !== "string" || !mapSlug.trim()) {
    throw new Error("Thiếu slug map");
  }
  const cleanMap = mapSlug.trim();
  const root = path.resolve(repoRoot);
  const mapFile = path.join(root, ".course-plan", "paths", `${cleanMap}.json`);
  if (!fs.existsSync(mapFile)) {
    throw new Error(`Không tìm thấy file map "${cleanMap}" tại ${mapFile}`);
  }
  const mapData = readJson(mapFile);
  if (Array.isArray(mapData.nodes) && mapData.phases == null) {
    throw new Error(`Map "${cleanMap}" đang ở định dạng legacy (nodes/layer), cần dựng lại bằng 01-path trước`);
  }

  const backlogFile = path.join(root, ".course-plan", "backlog.json");
  return withLock(lockDir(root, "plan"), () => {
    const data = fs.existsSync(backlogFile) ? readJson(backlogFile) : { focus: null, proposals: [] };
    if (!Array.isArray(data.proposals)) data.proposals = [];

    const activeForMap = data.proposals.find((p) => isOccupyingMapProposal(p, cleanMap));
    if (activeForMap) {
      throw new Error(
        `Map "${cleanMap}" đã có đề xuất ở trạng thái "${activeForMap.status}" (${activeForMap.slug})`,
      );
    }

    const existingSlugs = new Set(data.proposals.map((p) => p?.slug).filter(Boolean));
    let targetSlug;
    if (slug && typeof slug === "string" && slug.trim()) {
      targetSlug = slug.trim();
      if (existingSlugs.has(targetSlug)) {
        throw new Error(`Backlog đã tồn tại đề xuất slug "${targetSlug}"`);
      }
    } else {
      targetSlug = cleanMap;
      if (existingSlugs.has(targetSlug)) {
        let idx = 2;
        while (existingSlugs.has(`${cleanMap}-${idx}`)) idx += 1;
        targetSlug = `${cleanMap}-${idx}`;
      }
    }

    const targetTitle =
      typeof title === "string" && title.trim()
        ? title.trim()
        : (typeof mapData.title === "string" && mapData.title.trim() ? mapData.title.trim() : cleanMap);

    const proposal = {
      slug: targetSlug,
      map: cleanMap,
      title: targetTitle,
      status: "open",
      added_on: date ?? todayStr(),
      decided_on: null,
      reject_reason: null,
      produced_phases: [],
    };

    data.proposals.push(proposal);
    fs.mkdirSync(path.dirname(backlogFile), { recursive: true });
    writeJsonAtomic(backlogFile, data);
    return proposal;
  });
}

export function setProposalStatus(repoRoot, slug, status, { reason = null, date = null } = {}) {
  if (!STATUSES.has(status)) throw new Error(`status không hợp lệ: ${status}`);
  if (status === "rejected" && !reason) throw new Error("status rejected cần --reason");
  const root = path.resolve(repoRoot);
  const backlogFile = path.join(root, ".course-plan", "backlog.json");
  return withLock(lockDir(root, "plan"), () => {
    const data = readJson(backlogFile);
    const proposal = (data.proposals ?? []).find((p) => p.slug === slug);
    if (!proposal) throw new Error(`backlog không có đề xuất slug "${slug}"`);
    proposal.status = status;
    if (status === "open") {
      proposal.decided_on = null;
      proposal.reject_reason = null;
    } else {
      proposal.decided_on = date ?? todayStr();
      if (status === "rejected") proposal.reject_reason = reason;
      else proposal.reject_reason = null;
    }
    writeJsonAtomic(backlogFile, data);
    return proposal;
  });
}

export function markPhaseDone(repoRoot, slug, phaseId, { date = null } = {}) {
  if (!slug || !phaseId) throw new Error("Cần chỉ định slug và phase_id");
  const root = path.resolve(repoRoot);
  const backlogFile = path.join(root, ".course-plan", "backlog.json");
  return withLock(lockDir(root, "plan"), () => {
    const data = readJson(backlogFile);
    const proposal = (data.proposals ?? []).find((p) => p.slug === slug);
    if (!proposal) throw new Error(`backlog không có đề xuất slug "${slug}"`);
    if (proposal.status !== "chosen") {
      throw new Error(
        `Chỉ cập nhật phase-done cho đề xuất ở trạng thái "chosen" (hiện tại: "${proposal.status}")`,
      );
    }
    if (!proposal.map) throw new Error(`đề xuất "${slug}" thiếu trường map (định dạng cũ)`);

    const mapFile = path.join(root, ".course-plan", "paths", `${proposal.map}.json`);
    if (!fs.existsSync(mapFile)) {
      throw new Error(`Không tìm thấy file map "${proposal.map}"`);
    }
    const mapData = readJson(mapFile);
    const phases = Array.isArray(mapData.phases) ? mapData.phases : [];
    if (phases.length === 0) {
      throw new Error(`Map "${proposal.map}" không có phases hợp lệ`);
    }

    const done = Array.isArray(proposal.produced_phases) ? [...proposal.produced_phases] : [];
    if (!phases.some((p) => p?.id === phaseId)) {
      throw new Error(`Phase "${phaseId}" không tồn tại trong map "${proposal.map}"`);
    }

    const nextExpected = phases[done.length];
    if (!nextExpected) {
      throw new Error(`Đề xuất "${slug}" đã hoàn thành mọi phase của map "${proposal.map}"`);
    }
    if (nextExpected.id !== phaseId) {
      throw new Error(
        `Phase kế tiếp chưa sản xuất của "${slug}" là "${nextExpected.id}", không thể đánh dấu "${phaseId}"`,
      );
    }

    done.push(phaseId);
    proposal.produced_phases = done;
    if (done.length === phases.length) {
      proposal.status = "produced";
      proposal.decided_on = date ?? todayStr();
      proposal.reject_reason = null;
    }

    writeJsonAtomic(backlogFile, data);
    return proposal;
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const opt = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : null;
  };
  const positional = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
  const [command, arg1, arg2] = positional;
  const root = opt("--root") ?? ".";
  try {
    if (command === "propose" && arg1) {
      const p = proposeMap(root, arg1, {
        slug: opt("--slug"),
        title: opt("--title"),
        date: opt("--date"),
      });
      console.log(`[plan-update] Đã tạo proposal "${p.slug}" cho map "${p.map}" (status=${p.status})`);
    } else if (command === "status" && arg1 && arg2) {
      const p = setProposalStatus(root, arg1, arg2, { reason: opt("--reason"), date: opt("--date") });
      console.log(`[plan-update] ${arg1}: status=${p.status} decided_on=${p.decided_on}`);
    } else if (command === "phase-done" && arg1 && arg2) {
      const p = markPhaseDone(root, arg1, arg2, { date: opt("--date") });
      console.log(
        `[plan-update] ${arg1}: phase-done=${arg2} (${p.produced_phases.length} phase xong, status=${p.status})`,
      );
    } else {
      console.error(
        "Dùng: plan-update.mjs propose <map> [--slug <s>] [--title <t>] | status <slug> <open|chosen|produced|rejected> [--reason ...] | phase-done <slug> <phase_id> [--root <repo>]",
      );
      process.exitCode = 2;
    }
  } catch (err) {
    console.error(`[plan-update] Lỗi: ${err.message}`);
    process.exitCode = 1;
  }
}
