// Kiểm định verification có cấu trúc (.json + .md) và dấu vân tay (hash) đầu vào review dùng chung cho verify.ts, course-status-lib.mjs, review-lint.mjs và draft-quality.ts.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { computeLessonNeedsRun } from "./code-blocks.mjs";

export const VERIFICATION_SCHEMA_VERSION = 1;

export function sha256Text(text) {
  return crypto.createHash("sha256").update(String(text ?? ""), "utf8").digest("hex");
}

export function sha256File(absPath) {
  if (!absPath || !fs.existsSync(absPath)) return null;
  try {
    return crypto.createHash("sha256").update(fs.readFileSync(absPath)).digest("hex");
  } catch {
    return null;
  }
}

export function getExpectedTier2Steps(lesson) {
  if (!lesson || typeof lesson !== "object" || !Array.isArray(lesson.verification_plan)) {
    return [];
  }
  const steps = [];
  for (let i = 0; i < lesson.verification_plan.length; i++) {
    const raw = lesson.verification_plan[i];
    if (!raw || typeof raw !== "object") continue;
    const tier = raw.tier === 1 || raw.tier === 2 ? raw.tier : 2;
    if (tier !== 2) continue;
    const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : `v${i + 1}`;
    const reason =
      raw.not_run_reason !== null && raw.not_run_reason !== undefined && String(raw.not_run_reason).trim() !== ""
        ? String(raw.not_run_reason).trim()
        : null;
    steps.push({ id, not_run_reason: reason });
  }
  return steps;
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function extractNotRunReason(line) {
  const colonMatch = line.match(/\bnot_run\s*:\s*(.+)$/i);
  if (colonMatch && colonMatch[1].trim()) return colonMatch[1].trim();
  const parenMatch = line.match(/\bnot_run\s*\(([^)]+)\)/i);
  if (parenMatch && parenMatch[1].trim()) return parenMatch[1].trim();
  if (/\|/.test(line)) {
    const cells = line.split("|").map((c) => c.trim()).filter(Boolean);
    const notRunIdx = cells.findIndex((c) => /\bnot_run\b/i.test(c));
    if (notRunIdx !== -1) {
      const otherCells = cells.filter((_, i) => i !== notRunIdx);
      const desc = otherCells.find((c) => c.length > 3 && !/^(pass|fail|shell|gui|v\d+)$/i.test(c));
      if (desc) return desc;
    }
  }
  return null;
}

function parseStepLine(line) {
  const trimmed = line.trim();
  if (!trimmed || /^#/.test(trimmed)) return null;

  // Bullet dạng: - `v1` ... — status: pass|fail|not_run ... hoặc - `v1` ... — not_run: <lý do>
  const bulletMatch = trimmed.match(/^[-*]\s+`([^`]+)`(.*)$/);
  if (bulletMatch) {
    const rawId = bulletMatch[1].trim();
    const rest = bulletMatch[2] ?? "";
    const statusMatch =
      rest.match(/\bstatus\s*:\s*`?(pass|fail|not_run)`?/i) ||
      rest.match(/[—\-:]\s*`?(pass|fail|not_run)`?(?:\s|$|:|\(|—)/i);
    if (statusMatch) {
      const status = statusMatch[1].toLowerCase();
      const reason = status === "not_run" ? extractNotRunReason(line) : null;
      return { id: rawId, status, reason };
    }
  }

  // Table row dạng: | v1 | ... | pass/fail/not_run | ... |
  if (/^\|/.test(trimmed)) {
    const cells = trimmed.split("|").map((c) => c.trim()).filter(Boolean);
    if (cells.length >= 2 && !/^-+$/.test(cells[0])) {
      const rawId = cells[0].replace(/`/g, "").trim();
      const statusCell = cells.slice(1).find((c) => /^`?(pass|fail|not_run)`?$/i.test(c) || /\bstatus\s*:\s*`?(pass|fail|not_run)`?/i.test(c));
      if (rawId && statusCell) {
        const sm = statusCell.match(/\b(pass|fail|not_run)\b/i);
        if (sm) {
          const status = sm[1].toLowerCase();
          const reason = status === "not_run" ? extractNotRunReason(line) : null;
          return { id: rawId, status, reason };
        }
      }
    }
  }

  return null;
}

export function parseVerificationMarkdown(content) {
  const text = typeof content === "string" ? content : "";
  const lines = text.split(/\r?\n/);
  let passedFlag = null;
  let hasFail = false;
  const failLines = [];
  const stepResults = new Map();
  const substantiveNotRun = [];
  let hasInvalidNotRun = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^-\s*Passed:\s*`false`/i.test(trimmed)) {
      passedFlag = false;
    } else if (/^-\s*Passed:\s*`true`/i.test(trimmed) && passedFlag === null) {
      passedFlag = true;
    }

    if (
      /(?:status\s*:\s*`?fail`?|\|\s*`?fail`?\s*\|)/i.test(line) ||
      /^-\s*status:\s*fail\b/i.test(trimmed) ||
      /^[-*]\s+`[^`]+`[^.\n]*\s[—\-]\s*fail\b/i.test(trimmed)
    ) {
      hasFail = true;
      failLines.push(trimmed);
    }

    const parsedStep = parseStepLine(line);
    if (parsedStep) {
      const normalizedId = parsedStep.id.replace(/^plan_/, "");
      const entry = { status: parsedStep.status, reason: parsedStep.reason, line: trimmed };
      stepResults.set(parsedStep.id, entry);
      if (normalizedId !== parsedStep.id && !stepResults.has(normalizedId)) {
        stepResults.set(normalizedId, entry);
      }
    }

    if (/\bnot_run\b/i.test(line)) {
      if (/không có bước not_run/i.test(line) || /^#/.test(trimmed)) continue;
      const reason = extractNotRunReason(line);
      if (!reason) {
        hasInvalidNotRun = true;
        continue;
      }
      if (/minh họa\s*\(illustrative\)/i.test(line)) {
        continue;
      }
      substantiveNotRun.push(trimmed);
    }
  }

  return {
    passed_flag: passedFlag,
    has_fail: hasFail || passedFlag === false,
    fail_lines: failLines,
    step_results: stepResults,
    substantive_not_run: substantiveNotRun,
    has_invalid_not_run: hasInvalidNotRun,
  };
}

export function verificationJsonPath(courseDir, lessonId) {
  return path.join(courseDir, "verification", `${lessonId}.json`);
}

export function verificationMdPath(courseDir, lessonId) {
  return path.join(courseDir, "verification", `${lessonId}.md`);
}

export function readVerificationJson(courseDir, lessonId) {
  const file = verificationJsonPath(courseDir, lessonId);
  if (!fs.existsSync(file)) return null;
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch {
    return null;
  }
}

export function writeVerificationJson(courseDir, lessonId, record) {
  const verDir = path.join(courseDir, "verification");
  fs.mkdirSync(verDir, { recursive: true });
  const file = verificationJsonPath(courseDir, lessonId);
  fs.writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return file;
}

export function evaluateLessonVerification(courseDir, lessonId, lessonObj, options = {}) {
  const checkLegacyMtime = Boolean(options?.checkLegacyMtime);
  const lessonPath = path.join(courseDir, "lessons", `${lessonId}.json`);
  let lesson = lessonObj ?? null;
  if (!lesson && fs.existsSync(lessonPath)) {
    try {
      lesson = JSON.parse(fs.readFileSync(lessonPath, "utf8"));
    } catch {
      lesson = null;
    }
  }

  const needsRun = lesson ? computeLessonNeedsRun(lesson) : false;
  const expectedTier2 = getExpectedTier2Steps(lesson);
  const jsonFile = verificationJsonPath(courseDir, lessonId);
  const mdFile = verificationMdPath(courseDir, lessonId);
  const hasJson = fs.existsSync(jsonFile);
  const hasMd = fs.existsSync(mdFile);
  const lessonSha = sha256File(lessonPath);

  if (!hasJson && !hasMd) {
    if (!needsRun && expectedTier2.length === 0) {
      return {
        ok: true,
        status: "not_required",
        problems: [],
        unverified: [],
        has_substantive_not_run: false,
      };
    }
    return {
      ok: false,
      status: "missing",
      problems: [`${lessonId}: thiếu file verification.`],
      unverified: [],
      has_substantive_not_run: false,
    };
  }

  const problems = [];
  const unverified = [];
  const parsedMd = hasMd ? parseVerificationMarkdown(fs.readFileSync(mdFile, "utf8")) : null;
  const jsonRec = hasJson ? readVerificationJson(courseDir, lessonId) : null;
  let hasFail = false;
  let hasStale = false;
  let hasSubstantiveNotRun = false;

  if (hasJson && !jsonRec) {
    hasFail = true;
    problems.push(`${lessonId}: file verification/${lessonId}.json bị hỏng.`);
  }

  if (jsonRec) {
    if (needsRun && jsonRec.lesson_sha256 && lessonSha && jsonRec.lesson_sha256 !== lessonSha) {
      hasStale = true;
      problems.push(`${lessonId}: chạy lại verification sau khi sửa bài.`);
    }
    const checks = Array.isArray(jsonRec.checks) ? jsonRec.checks : [];
    const failedChecks = checks.filter((c) => c && c.status === "fail");
    if (failedChecks.length > 0) {
      hasFail = true;
      for (const c of failedChecks) {
        problems.push(`${lessonId}: verification thất bại ở '${c.id}' (${c.detail ?? "fail"}).`);
      }
    }
    if (jsonRec.lint_error) {
      hasFail = true;
      problems.push(`${lessonId}: lint verification lỗi: ${jsonRec.lint_error}`);
    }
    if (Array.isArray(jsonRec.lint_problems) && jsonRec.lint_problems.length > 0) {
      hasFail = true;
      problems.push(`${lessonId}: lesson-lint trong verification thất bại (${jsonRec.lint_problems.join("; ")}).`);
    }
    if (Array.isArray(jsonRec.diagram_problems) && jsonRec.diagram_problems.length > 0) {
      hasFail = true;
      problems.push(`${lessonId}: diagram-lint trong verification thất bại (${jsonRec.diagram_problems.join("; ")}).`);
    }
    if (jsonRec.tier1_passed === false && failedChecks.length === 0 && !jsonRec.lint_error &&
        !(jsonRec.lint_problems?.length) && !(jsonRec.diagram_problems?.length)) {
      hasFail = true;
      problems.push(`${lessonId}: verification Tầng 1 chưa đạt.`);
    }
    for (const c of checks) {
      if (c && c.status === "not_run" && c.kind !== "tier2") {
        hasSubstantiveNotRun = true;
        unverified.push({
          lesson_id: lessonId,
          evidence: `${c.id} — not_run: ${c.detail || "chưa rõ lý do"}`,
        });
      }
    }
  }

  if (parsedMd) {
    if (!jsonRec && needsRun && checkLegacyMtime) {
      const mdMtime = fs.statSync(mdFile, { throwIfNoEntry: false })?.mtimeMs;
      const lessonMtime = fs.statSync(lessonPath, { throwIfNoEntry: false })?.mtimeMs;
      if (mdMtime !== undefined && lessonMtime !== undefined && mdMtime < lessonMtime) {
        hasStale = true;
        problems.push(`${lessonId}: chạy lại verification sau khi sửa bài.`);
      }
    }
    if (parsedMd.has_fail && !hasFail) {
      hasFail = true;
      const firstFail = parsedMd.fail_lines[0] ?? "verification.md ghi nhận fail";
      problems.push(`${lessonId}: verification thất bại (${firstFail}).`);
    }
    if (!jsonRec) {
      for (const evidence of parsedMd.substantive_not_run) {
        hasSubstantiveNotRun = true;
        unverified.push({ lesson_id: lessonId, evidence });
      }
    } else if (parsedMd.substantive_not_run.length > 0) {
      hasSubstantiveNotRun = true;
    }
  }

  // Đối chiếu từng bước Tầng 2 khai báo trong verification_plan
  const jsonTier2 = new Map();
  if (jsonRec && Array.isArray(jsonRec.tier2_results)) {
    for (const item of jsonRec.tier2_results) {
      if (!item || typeof item !== "object" || typeof item.id !== "string") continue;
      jsonTier2.set(item.id.trim(), item);
    }
  }

  for (const step of expectedTier2) {
    if (step.not_run_reason) {
      hasSubstantiveNotRun = true;
      if (!unverified.some((u) => u.evidence.includes(step.id))) {
        unverified.push({
          lesson_id: lessonId,
          evidence: `plan_${step.id} — not_run: ${step.not_run_reason}`,
        });
      }
      continue;
    }

    const jsonEntry = jsonTier2.get(step.id);
    const mdEntry = parsedMd?.step_results.get(step.id) ?? parsedMd?.step_results.get(`plan_${step.id}`);

    let entry = null;
    if (jsonEntry) {
      if (jsonEntry.lesson_sha256 && lessonSha && jsonEntry.lesson_sha256 !== lessonSha) {
        hasStale = true;
        problems.push(`${lessonId}: bước Tầng 2 '${step.id}' đã cũ sau khi sửa bài.`);
        continue;
      }
      entry = {
        status: typeof jsonEntry.status === "string" ? jsonEntry.status.toLowerCase() : "",
        reason: typeof jsonEntry.reason === "string" ? jsonEntry.reason.trim() : null,
      };
    } else if (mdEntry) {
      entry = mdEntry;
    } else if (parsedMd) {
      // Fallback tìm dòng nhắc tới step.id trong verification.md nếu viết tự do
      const stepRe = new RegExp(`(?:^|\\b)${escapeRegExp(step.id)}(?:\\b|$)`);
      const contentLines = fs.readFileSync(mdFile, "utf8").split(/\r?\n/);
      const matched = contentLines.find((l) => stepRe.test(l) && /\b(pass|fail|not_run)\b/i.test(l));
      if (matched) {
        const sm = matched.match(/\b(pass|fail|not_run)\b/i);
        const st = sm ? sm[1].toLowerCase() : "";
        entry = { status: st, reason: st === "not_run" ? extractNotRunReason(matched) : null };
      }
    }

    if (!entry || !entry.status) {
      problems.push(`${lessonId}: thiếu kết quả bước Tầng 2 '${step.id}' trong verification.`);
      continue;
    }
    if (entry.status === "fail") {
      hasFail = true;
      problems.push(`${lessonId}: bước Tầng 2 '${step.id}' thất bại trong verification.`);
    } else if (entry.status === "not_run") {
      if (!entry.reason) {
        problems.push(`${lessonId}: bước Tầng 2 '${step.id}' ghi not_run nhưng thiếu lý do.`);
      } else {
        hasSubstantiveNotRun = true;
        if (!unverified.some((u) => u.evidence.includes(step.id))) {
          unverified.push({
            lesson_id: lessonId,
            evidence: `${step.id} — not_run: ${entry.reason}`,
          });
        }
      }
    }
  }

  const ok = problems.length === 0;
  const status = ok ? "pass" : hasFail ? "fail" : hasStale ? "stale" : "incomplete";
  return {
    ok,
    status,
    problems,
    unverified,
    has_substantive_not_run: hasSubstantiveNotRun && !parsedMd?.has_invalid_not_run,
  };
}

function reviewStampsPath(courseDir) {
  return path.join(courseDir, ".cm-cache", "review-stamps.json");
}

function readReviewStamps(courseDir) {
  const file = reviewStampsPath(courseDir);
  if (!fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function recordReviewStamp(courseDir, reviewKey, inputRelPaths) {
  const stamps = readReviewStamps(courseDir);
  const inputs = {};
  for (const rel of inputRelPaths) {
    const sha = sha256File(path.join(courseDir, rel));
    if (sha) inputs[rel] = sha;
  }
  stamps[reviewKey] = {
    reviewed_at: new Date().toISOString(),
    inputs,
  };
  const out = reviewStampsPath(courseDir);
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, `${JSON.stringify(stamps, null, 2)}\n`, "utf8");
}

export function checkReviewFreshness(courseDir, reviewKey, reviewAbsPath, inputRelPaths) {
  const stamps = readReviewStamps(courseDir);
  const stamp = stamps[reviewKey];
  const staleInputs = [];

  if (stamp && typeof stamp === "object" && stamp.inputs && typeof stamp.inputs === "object") {
    for (const rel of inputRelPaths) {
      const currentSha = sha256File(path.join(courseDir, rel));
      const stampedSha = stamp.inputs[rel] ?? null;
      if (currentSha !== stampedSha) {
        staleInputs.push(rel);
      }
    }
    return staleInputs;
  }

  const reviewTime = fs.statSync(reviewAbsPath, { throwIfNoEntry: false })?.mtimeMs;
  if (reviewTime === undefined) return staleInputs;
  for (const rel of inputRelPaths) {
    const changedAt = fs.statSync(path.join(courseDir, rel), { throwIfNoEntry: false })?.mtimeMs;
    if (changedAt !== undefined && changedAt > reviewTime) {
      staleInputs.push(rel);
    }
  }
  return staleInputs;
}
