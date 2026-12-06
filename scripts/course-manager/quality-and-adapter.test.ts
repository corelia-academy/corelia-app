import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { getCourseStatus } from "../../.claude/skills/course-author/scripts/course-status-lib.mjs";
import {
  evaluateLessonVerification,
  recordReviewStamp,
} from "../../.claude/skills/course-author/scripts/verification-lib.mjs";
import {
  classifyPermissionDenials,
  executeWithProfile,
  parseAgyStreamOutput,
} from "./adapter.ts";
import { checkDraftQuality } from "./draft-quality.ts";
import { defaultAgentProfile } from "./profile.ts";
import { checkAgySkillsAvailable } from "./providers.ts";
import type { AgentProfile } from "./types.ts";
import { verifyLesson } from "./verify.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const REVIEW_LINT_SCRIPT = path.join(
  REPO_ROOT,
  ".claude",
  "skills",
  "course-author",
  "scripts",
  "review-lint.mjs",
);

function makePassLessonReview(lessonId: string, verificationResult: "pass" | "unverified" = "pass") {
  return {
    lesson_id: lessonId,
    round: 1,
    verdict: "pass",
    checks: [
      { criterion: "factual_accuracy", result: "pass", basis: "src" },
      { criterion: "tool_versions", result: "pass", basis: "src" },
      { criterion: "outcome_and_level", result: "pass", basis: "src" },
      { criterion: "lesson_flow", result: "pass", basis: "src" },
      { criterion: "learnability", result: "pass", basis: "src" },
      { criterion: "verification", result: verificationResult, basis: `verification/${lessonId}.md` },
      { criterion: "diagrams", result: "pass", basis: "none" },
      { criterion: "frame_consistency", result: "pass", basis: "frame.md" },
      { criterion: "language", result: "pass", basis: "ok" },
      { criterion: "tone_and_flow", result: "pass", basis: "ok" },
    ],
    issues: [],
  };
}

function makePassCourseReviewChecks() {
  return [
    "terminology_consistency",
    "cross_lesson_contradiction",
    "recall_validity",
    "no_duplicate_teaching",
    "concept_order",
    "outcome_coverage",
    "contradictions",
    "tone_and_level",
    "frame_consistency",
  ].map((criterion) => ({ criterion, result: "ok", basis: "ok", refs: ["M1"] }));
}

function makePassCurriculumReviewChecks() {
  return [
    "alignment",
    "outcome_coverage",
    "learning_flow",
    "practice_and_feedback",
    "review_and_application",
    "final_assignment",
    "sources_by_topic",
    "platform_formats",
  ].map((criterion) => ({ criterion, result: "ok", basis: "ok", refs: ["M1"] }));
}

const VALID_ARTICLE_MD = [
  "Before getting started, review the foundational mental model so every step stays concrete.",
  "After finishing this lesson, the learner understands deterministic request handling end to end.",
  "",
  "## Opening Scenario",
  "",
  "A real server request arrives with explicit headers, payload bytes, and an observable status code.",
  "What happens if an upstream timeout occurs before the final response chunk is written?",
  "",
  "## Core Principle",
  "",
  "Every stage validates inputs before writing canonical state so partial outputs never leak downstream.",
  "Each concept is introduced in plain language with concrete examples and verifiable evidence.",
  "Deterministic checks prevent silent regressions when revising an earlier phase of the course.",
  "Clear structure keeps each explanation concise while preserving technical accuracy throughout the guide.",
  "",
  "## Conclusion",
  "",
  "The opening scenario resolves cleanly once every stage validates its own preconditions first.",
].join("\n");

function setupQualityFixture() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-quality-"));
  const courseDir = path.join(tmp, ".course-runs", "demo");
  const skillScriptsDir = path.join(tmp, ".claude", "skills", "course-author", "scripts");
  fs.mkdirSync(skillScriptsDir, { recursive: true });
  for (const script of [
    "lesson-lint.mjs",
    "review-lint.mjs",
    "code-blocks.mjs",
    "verification-lib.mjs",
    "labels-lib.mjs",
    "localize-lint.mjs",
  ]) {
    fs.copyFileSync(
      path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts", script),
      path.join(skillScriptsDir, script),
    );
  }
  fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
  fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });
  fs.mkdirSync(path.join(courseDir, "curriculum"), { recursive: true });

  fs.writeFileSync(
    path.join(courseDir, "handoff.json"),
    JSON.stringify({
      slug: "demo",
      phases: [
        { id: "p1", title: "Phase 1" },
        { id: "p2", title: "Phase 2" },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(courseDir, "brief.json"),
    JSON.stringify({ language: "en", target_audience: "Beginner devs", target_locales: ["vi"] }),
  );
  fs.writeFileSync(path.join(courseDir, "metadata.json"), JSON.stringify({ title: "Demo" }));
  fs.writeFileSync(path.join(courseDir, "frame.md"), "# Frame\n");
  fs.writeFileSync(path.join(courseDir, "final_assignment.json"), JSON.stringify({ title: "Capstone" }));
  fs.writeFileSync(path.join(courseDir, "curriculum", "p1.json"), JSON.stringify({ modules: [{ module_id: "M1" }] }));
  fs.writeFileSync(path.join(courseDir, "curriculum", "p2.json"), JSON.stringify({ modules: [{ module_id: "M2" }] }));
  fs.writeFileSync(
    path.join(courseDir, "curriculum.json"),
    JSON.stringify({
      outcomes: [{ outcome_id: "O1", text: "Learn", check_lesson_ids: ["L1-1", "L2-1"] }],
      modules: [
        { module_id: "M1", phase_id: "p1", title: "Module 1", lessons: [{ lesson_id: "L1-1", title: "Core Concept A", type: "article" }] },
        { module_id: "M2", phase_id: "p2", title: "Module 2", lessons: [{ lesson_id: "L2-1", title: "Core Concept B", type: "article" }] },
      ],
    }),
  );

  const l1 = {
    lesson_id: "L1-1",
    title: "Core Concept A",
    short_description: "Short description for the first concept",
    summary: "Summary for the first concept",
    source_ids: ["S1"],
    type: "article",
    article: { description_markdown: VALID_ARTICLE_MD },
    verification_plan: [{ id: "v1", kind: "shell", tier: 2, action: "echo ok", expected: "ok", not_run_reason: null }],
  };
  const l2 = {
    lesson_id: "L2-1",
    title: "Core Concept B",
    short_description: "Short description for the second concept",
    summary: "Summary for the second concept",
    source_ids: ["S1"],
    type: "article",
    article: { description_markdown: VALID_ARTICLE_MD },
  };
  fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify(l1));
  fs.writeFileSync(path.join(courseDir, "lessons", "L2-1.json"), JSON.stringify(l2));

  fs.writeFileSync(
    path.join(courseDir, "reviews", "curriculum.p1.json"),
    JSON.stringify({ verdict: "pass", checks: makePassCurriculumReviewChecks(), issues: [], needs_research: [] }),
  );
  fs.writeFileSync(
    path.join(courseDir, "reviews", "curriculum.p2.json"),
    JSON.stringify({ verdict: "pass", checks: makePassCurriculumReviewChecks(), issues: [], needs_research: [] }),
  );
  fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.json"), JSON.stringify(makePassLessonReview("L1-1")));
  fs.writeFileSync(path.join(courseDir, "reviews", "L2-1.json"), JSON.stringify(makePassLessonReview("L2-1")));
  fs.writeFileSync(
    path.join(courseDir, "reviews", "course.p1.json"),
    JSON.stringify({ verdict: "pass", checks: makePassCourseReviewChecks(), issues: [] }),
  );
  fs.writeFileSync(
    path.join(courseDir, "reviews", "course.p2.json"),
    JSON.stringify({ verdict: "pass", checks: makePassCourseReviewChecks(), issues: [] }),
  );

  return { tmp, courseDir, l1 };
}

test("quality gate & status/review-lint block Tier-2 fail, missing Tier-2 result, and allow Tier-2 not_run with reason", () => {
  const { tmp, courseDir, l1 } = setupQualityFixture();
  try {
    const scope = {
      phases: [
        { id: "p1", lessons: [{ id: "L1-1", published: true }] },
        { id: "p2", lessons: [{ id: "L2-1", published: true }] },
      ],
      course_locales: [],
    };

    // 1. Missing Tier-2 step result (only Tier-1 pass) -> blocked across status, review-lint, and checkDraftQuality
    fs.writeFileSync(
      path.join(courseDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n- Type: `article`\n- Passed: `true`\n\n## Tier-1 Checks\n- Không có check.\n",
    );
    const missingEval = evaluateLessonVerification(courseDir, "L1-1", l1);
    assert.equal(missingEval.ok, false);
    assert.ok(missingEval.problems.some((p) => p.includes("thiếu kết quả bước Tầng 2 'v1'")));
    const stMissing = getCourseStatus(courseDir, { repoRoot: tmp, runLint: false });
    assert.notEqual(stMissing.lessons.find((l) => l.lesson_id === "L1-1")?.status, "đạt");
    const rlMissing = spawnSync("node", [REVIEW_LINT_SCRIPT, courseDir, "L1-1"], { encoding: "utf8" });
    assert.notEqual(rlMissing.status, 0);
    assert.equal(checkDraftQuality(tmp, courseDir, scope).state, "quality_blocked");

    // 2. Tier-2 recorded as fail -> blocked everywhere
    fs.writeFileSync(
      path.join(courseDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n- Passed: `true`\n\n## Tầng 2\n- `v1` — status: fail (timeout)\n",
    );
    const failEval = evaluateLessonVerification(courseDir, "L1-1", l1);
    assert.equal(failEval.ok, false);
    assert.equal(
      getCourseStatus(courseDir, { repoRoot: tmp, runLint: false }).lessons.find((l) => l.lesson_id === "L1-1")?.status,
      "cần_sửa",
    );
    assert.notEqual(spawnSync("node", [REVIEW_LINT_SCRIPT, courseDir, "L1-1"], { encoding: "utf8" }).status, 0);
    assert.equal(checkDraftQuality(tmp, courseDir, scope).state, "quality_blocked");

    // 3. Tier-2 pass + verifyLesson --write generates structured verification JSON and preserves Tier-2 hash freshness
    fs.writeFileSync(
      path.join(courseDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n- Passed: `true`\n\n## Tầng 2\n- `v1` — status: pass (verified ok)\n",
    );
    verifyLesson(tmp, "demo", "L1-1", true);
    assert.equal(fs.existsSync(path.join(courseDir, "verification", "L1-1.json")), true);
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(courseDir, "reviews", "L1-1.json"), future, future);
    const okRes = checkDraftQuality(tmp, courseDir, scope);
    assert.equal(okRes.state, "quality_checked", okRes.problems.join(" | "));

    // Editing L1-1 afterwards without re-verifying invalidates Tier-2 & lesson verification by SHA-256 even within same tick
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({ ...l1, title: "Lesson 1 edited" }),
    );
    const staleEval = evaluateLessonVerification(courseDir, "L1-1");
    assert.equal(staleEval.ok, false);
    assert.ok(staleEval.problems.some((p) => p.includes("v1") && p.includes("đã cũ")));

    // 4. Tier-2 with not_run_reason in plan -> allowed and surfaced in unverified
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({
        ...l1,
        verification_plan: [{ id: "v1", kind: "shell", tier: 2, action: "run", expected: "ok", not_run_reason: "Cần API key thật" }],
      }),
    );
    fs.unlinkSync(path.join(courseDir, "verification", "L1-1.md"));
    fs.unlinkSync(path.join(courseDir, "verification", "L1-1.json"));
    verifyLesson(tmp, "demo", "L1-1", true);
    const now = new Date(Date.now() + 5000);
    fs.utimesSync(path.join(courseDir, "reviews", "L1-1.json"), now, now);
    fs.utimesSync(path.join(courseDir, "reviews", "course.p1.json"), now, now);
    fs.utimesSync(path.join(courseDir, "reviews", "course.p2.json"), now, now);
    const okUnverified = checkDraftQuality(tmp, courseDir, scope);
    assert.equal(okUnverified.state, "quality_checked", okUnverified.problems.join(" | "));
    assert.ok(okUnverified.unverified.some((u) => u.lesson_id === "L1-1" && u.evidence.includes("Cần API key thật")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("quality gate catches stale brief.json, cross-phase lesson edits, and stale localized course.json", () => {
  const { tmp, courseDir, l1 } = setupQualityFixture();
  try {
    fs.writeFileSync(
      path.join(courseDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n## Tầng 2\n- `v1` — status: pass (ok)\n",
    );
    verifyLesson(tmp, "demo", "L1-1", true);

    const localeDir = path.join(courseDir, "locales", "vi");
    fs.mkdirSync(path.join(localeDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(localeDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(localeDir, "glossary.json"), JSON.stringify({ locale: "vi", terms: [] }));
    fs.writeFileSync(
      path.join(localeDir, "course.json"),
      JSON.stringify({
        locale: "vi",
        course: {
          title: "Khóa Demo",
          description: "Mô tả đầy đủ cho khóa học mẫu.",
          short_description: "Mô tả ngắn khóa mẫu",
          learning_outcomes: ["Hiểu rõ luồng kiểm chứng"],
          final_assignment_title: "Bài cuối khóa",
          final_assignment_description: "Mô tả bài cuối khóa",
          final_assignment_instructions: "Hướng dẫn nộp bài cuối khóa",
        },
        sections: [
          { module_id: "M1", title: "Phần 1", description: "Giới thiệu phần 1" },
          { module_id: "M2", title: "Phần 2", description: "Giới thiệu phần 2" },
        ],
      }),
    );
    const viArticleMd = [
      "## Mở bài",
      "",
      "Một tình huống cụ thể giúp bạn quan sát trực tiếp cách hệ thống kiểm tra dữ liệu đầu vào.",
      "",
      "## Nguyên lý",
      "",
      "Mỗi bước đều kiểm định dữ liệu trước khi ghi để tránh lỗi lan sang phần tiếp theo.",
      "",
      "## Kết luận",
      "",
      "Tình huống mở bài khép lại rõ ràng và mạch lạc.",
    ].join("\n");
    fs.writeFileSync(
      path.join(localeDir, "lessons", "L1-1.json"),
      JSON.stringify({
        locale: "vi",
        lesson_id: "L1-1",
        title: "Khái niệm cốt lõi A",
        short_description: "Mô tả ngắn khái niệm đầu tiên",
        summary: "Tóm tắt khái niệm đầu tiên",
        article: { description_markdown: viArticleMd },
      }),
    );
    fs.writeFileSync(
      path.join(localeDir, "lessons", "L2-1.json"),
      JSON.stringify({
        locale: "vi",
        lesson_id: "L2-1",
        title: "Khái niệm cốt lõi B",
        short_description: "Mô tả ngắn khái niệm thứ hai",
        summary: "Tóm tắt khái niệm thứ hai",
        article: { description_markdown: viArticleMd },
      }),
    );
    fs.writeFileSync(path.join(localeDir, "reviews", "M1.json"), JSON.stringify({ locale: "vi", module_id: "M1", verdict: "pass", checks: [], issues: [] }));
    fs.writeFileSync(path.join(localeDir, "reviews", "M2.json"), JSON.stringify({ locale: "vi", module_id: "M2", verdict: "pass", checks: [], issues: [] }));

    // Stamp all reviews cleanly
    recordReviewStamp(courseDir, "curriculum.p1", ["brief.json", "metadata.json", "frame.md", "curriculum/p1.json"]);
    recordReviewStamp(courseDir, "curriculum.p2", ["brief.json", "metadata.json", "frame.md", "curriculum/p1.json", "curriculum/p2.json", "final_assignment.json"]);
    recordReviewStamp(courseDir, "L1-1", ["brief.json", "lessons/L1-1.json", "verification/L1-1.md", "verification/L1-1.json"]);
    recordReviewStamp(courseDir, "L2-1", ["brief.json", "lessons/L2-1.json", "verification/L2-1.md", "verification/L2-1.json"]);
    recordReviewStamp(courseDir, "course.p1", ["brief.json", "metadata.json", "frame.md", "curriculum.json", "curriculum/p1.json", "lessons/L1-1.json"]);
    recordReviewStamp(courseDir, "course.p2", ["brief.json", "metadata.json", "frame.md", "curriculum.json", "curriculum/p1.json", "curriculum/p2.json", "lessons/L1-1.json", "lessons/L2-1.json", "final_assignment.json"]);
    recordReviewStamp(courseDir, "locale:vi:M1", [
      "locales/vi/lessons/L1-1.json", "lessons/L1-1.json", "locales/vi/glossary.json", "locales/vi/course.json", "metadata.json", "curriculum.json", "final_assignment.json",
    ]);
    recordReviewStamp(courseDir, "locale:vi:M2", [
      "locales/vi/lessons/L2-1.json", "lessons/L2-1.json", "locales/vi/glossary.json", "locales/vi/course.json", "metadata.json", "curriculum.json", "final_assignment.json",
    ]);

    const scope = {
      phases: [
        { id: "p1", lessons: [{ id: "L1-1", published: true }] },
        { id: "p2", lessons: [{ id: "L2-1", published: true }] },
      ],
      course_locales: [{ locale: "vi" }],
    };
    assert.deepEqual(checkDraftQuality(tmp, courseDir, scope).problems, []);

    // A. Edit brief.json -> flags stale reviews
    fs.writeFileSync(
      path.join(courseDir, "brief.json"),
      JSON.stringify({ language: "en", target_audience: "Senior Rust engineers", target_locales: ["vi"] }),
    );
    const staleBrief = checkDraftQuality(tmp, courseDir, scope);
    assert.equal(staleBrief.state, "quality_blocked");
    assert.ok(staleBrief.problems.some((p) => p.includes("brief.json")));

    // Restore brief.json
    fs.writeFileSync(
      path.join(courseDir, "brief.json"),
      JSON.stringify({ language: "en", target_audience: "Beginner devs", target_locales: ["vi"] }),
    );
    assert.deepEqual(checkDraftQuality(tmp, courseDir, scope).problems, []);

    // B. Edit Phase 1 lesson L1-1 body & re-verify + re-review L1-1 + course.p1, leaving course.p2 untouched -> course.p2 blocked!
    const updatedL1 = {
      ...l1,
      article: { description_markdown: `${VALID_ARTICLE_MD}\n\nAdditional verified paragraph for revision.\n` },
    };
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify(updatedL1));
    fs.writeFileSync(
      path.join(courseDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n## Tầng 2\n- `v1` — status: pass (re-verified ok)\n",
    );
    verifyLesson(tmp, "demo", "L1-1", true);
    recordReviewStamp(courseDir, "L1-1", ["brief.json", "lessons/L1-1.json", "verification/L1-1.md", "verification/L1-1.json"]);
    recordReviewStamp(courseDir, "course.p1", ["brief.json", "metadata.json", "frame.md", "curriculum.json", "curriculum/p1.json", "lessons/L1-1.json"]);
    const crossPhase = checkDraftQuality(tmp, courseDir, scope);
    assert.equal(crossPhase.state, "quality_blocked");
    assert.ok(crossPhase.problems.some((p) => p.includes("course.p2: review lại sau khi sửa L1-1")));

    // Re-stamp course.p2 + M1 -> clear again, then edit localized course.json -> blocked!
    recordReviewStamp(courseDir, "course.p2", ["brief.json", "metadata.json", "frame.md", "curriculum.json", "curriculum/p1.json", "curriculum/p2.json", "lessons/L1-1.json", "lessons/L2-1.json", "final_assignment.json"]);
    recordReviewStamp(courseDir, "locale:vi:M1", [
      "locales/vi/lessons/L1-1.json", "lessons/L1-1.json", "locales/vi/glossary.json", "locales/vi/course.json", "metadata.json", "curriculum.json", "final_assignment.json",
    ]);
    assert.deepEqual(checkDraftQuality(tmp, courseDir, scope).problems, []);

    fs.writeFileSync(
      path.join(localeDir, "course.json"),
      JSON.stringify({
        locale: "vi",
        course: {
          title: "Khóa Demo đã sửa",
          description: "Mô tả đầy đủ cho khóa học mẫu.",
          short_description: "Mô tả ngắn khóa mẫu",
          learning_outcomes: ["Hiểu rõ luồng kiểm chứng"],
          final_assignment_title: "Bài cuối khóa",
          final_assignment_description: "Mô tả bài cuối khóa",
          final_assignment_instructions: "Hướng dẫn nộp bài cuối khóa",
        },
        sections: [
          { module_id: "M1", title: "Phần 1", description: "Giới thiệu phần 1" },
          { module_id: "M2", title: "Phần 2", description: "Giới thiệu phần 2" },
        ],
      }),
    );
    const staleLocaleMeta = checkDraftQuality(tmp, courseDir, scope);
    assert.equal(staleLocaleMeta.state, "quality_blocked");
    assert.ok(staleLocaleMeta.problems.some((p) => p.includes("locales/vi/course.json")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("agent guardrails: agy truncated stream, claude optional denial, codex/agy combined capability error, and .agents skills check", async () => {
  // 1. agy stream with only progress events and no final result event
  const truncatedStream = [
    JSON.stringify({ event: "init", init: { model: "gemini-4-hydrogen" } }),
    JSON.stringify({
      event: "step_update",
      step_update: { step_index: 1, state: "DONE", step_type: "tool", tool_name: "read_file" },
    }),
  ].join("\n");
  const parsedTruncated = parseAgyStreamOutput(truncatedStream, "", "lesson-review");
  assert.equal(parsedTruncated.sawResult, false);
  assert.equal(parsedTruncated.rawText, "");
  assert.match(parsedTruncated.resultError ?? "", /thiếu sự kiện result/);

  // 2. Claude brief with hasHandoff=true: WebFetch denial is optional, not blocking
  const claudeOptional = classifyPermissionDenials(
    [{ tool_name: "WebFetch", tool_input: { url: "https://example.com" } }],
    "brief",
    { hasHandoff: true },
  );
  assert.deepEqual(claudeOptional.blockingDenied, []);
  assert.deepEqual(claudeOptional.optionalDenied, ["WebFetch"]);

  // 3. executeWithProfile with primary=agy and fallback=codex (on_rate_limit: false) on research reports BOTH reasons
  const baseProfile = defaultAgentProfile();
  const profile: AgentProfile = {
    ...baseProfile,
    steps: { ...baseProfile.steps, research: { provider: "agy", model: "gemini-4-hydrogen" } },
    fallback: { enabled: true, provider: "codex", model: "gpt-5", on_rate_limit: false },
  };
  const attempts: string[] = [];
  await assert.rejects(
    executeWithProfile(profile, "research", REPO_ROOT, "test", 1000, {
      onAttemptError: (target) => attempts.push(target.provider),
    }),
    (err: { message?: string }) => {
      assert.match(err.message ?? "", /\[primary agy\]/);
      assert.match(err.message ?? "", /\[fallback codex\]/);
      assert.match(err.message ?? "", /WebFetch/);
      assert.match(err.message ?? "", /read-only/);
      return true;
    },
  );
  assert.deepEqual(attempts, ["agy", "codex"]);

  // 4. checkAgySkillsAvailable reports missing vs present .agents/skills/*
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), "cm-skills-"));
  try {
    assert.equal(checkAgySkillsAvailable(tmpRepo).ok, false);
    assert.equal(checkAgySkillsAvailable(tmpRepo).missing.length, 2);
    for (const skill of ["course-author", "course-planner"]) {
      const p = path.join(tmpRepo, ".agents", "skills", skill);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, "SKILL.md"), "# Skill\n");
    }
    assert.equal(checkAgySkillsAvailable(tmpRepo).ok, true);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
