import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  assertProviderSupportsStep,
  buildAgyArgs,
  buildClaudeArgs,
  classifyPermissionDenials,
  executeWithProfile,
  extractJson,
  formatTargetModel,
  getStepCapability,
  mergeJsonPatch,
  parseAgyStreamOutput,
  parseClaudeJsonOutput,
  resolveEffectiveAgyModel,
} from "./adapter.ts";
import {
  buildCourseStepBundle,
  buildPromptBundle,
  buildScopedPatchSection,
  computeJsonDiffPaths,
  extractChangedMarkdownSections,
} from "./context.ts";
import {
  detectCoordinatorException,
  runCourse,
  runCourseStep,
  runLesson,
  writeReviewWithHistory,
} from "./orchestrator.ts";
import {
  mergeCurriculumPhases,
  mergeResearchPhases,
  resolveCoursePhaseState,
} from "./phase.ts";
import {
  completeCoursePhase,
  extractQueueSlugs,
  initCourseRunFromBacklog,
  loadPlanReport,
} from "./planner.ts";
import {
  defaultAgentProfile,
  loadProfile,
  normalizeStepKey,
  parseAgentTarget,
  resolveStepTarget,
  saveProfile,
} from "./profile.ts";
import { inspectCourse } from "./state.ts";
import type { RunOptions } from "./types.ts";
import {
  classifyBatchTscOutput,
  classifyRustcOutput,
  classifyTscOutput,
  evaluateEditTests,
  findPendingTier2Steps,
  formatVerificationMarkdown,
  hasTier2Section,
  parseDiagramLintOutput,
  verifyLesson,
} from "./verify.ts";
import { OUTPUT_LANGUAGES } from "../../.claude/skills/course-author/scripts/code-blocks.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function setupCourseFixture(
  lessons: Array<{ id: string; type: string; data: Record<string, unknown> }>,
): { tmp: string; courseDir: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-t2-"));
  const courseDir = path.join(tmp, ".course-runs", "demo");
  fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
  fs.writeFileSync(
    path.join(courseDir, "curriculum.json"),
    JSON.stringify({
      modules: [
        {
          module_id: "M1",
          lessons: lessons.map((l) => ({ lesson_id: l.id, title: l.id, type: l.type })),
        },
      ],
    }),
    "utf8",
  );
  for (const l of lessons) {
    fs.writeFileSync(
      path.join(courseDir, "lessons", `${l.id}.json`),
      JSON.stringify(l.data),
      "utf8",
    );
  }
  return { tmp, courseDir };
}

test("profile: parses agent specs and normalizes step keys", () => {
  const parsed = parseAgentTarget("codex:gpt-6-luna:xhigh");
  assert.deepEqual(parsed, { provider: "codex", model: "gpt-6-luna", effort: "xhigh" });
  assert.equal(normalizeStepKey("4"), "curriculum-review");
  assert.equal(normalizeStepKey("write"), "lesson");
  assert.equal(normalizeStepKey("unknown"), null);
});

test("adapter: extracts JSON from fenced markdown and prose", () => {
  const fenced = "Here is output:\n```json\n{\"verdict\": \"pass\"}\n```\n";
  assert.deepEqual(extractJson(fenced), { verdict: "pass" });

  const prose = "Result follows: {\"a\": [1, 2], \"b\": \"ok\"} done.";
  assert.deepEqual(extractJson(prose), { a: [1, 2], b: "ok" });
});

test("adapter: merges RFC 7396 JSON patch preserving unchanged fields", () => {
  const doc = { title: "Keep", meta: { a: 1, b: 2 }, tags: ["x"] };
  const patch = { meta: { b: 9, c: null }, tags: ["y"] };
  assert.deepEqual(mergeJsonPatch(doc, patch), {
    title: "Keep",
    meta: { a: 1, b: 9 },
    tags: ["y"],
  });
  assert.deepEqual(mergeJsonPatch({ a: 1, b: 2 }, { b: null }), { a: 1 });
});

test("verify: checks edit tests schema", () => {
  // Valid edit tests: required=true fails starter & passes ref; required=false ignored
  const ok = evaluateEditTests({
    starter_source: "function add(a: number, b: number) { return 0; }\r\n",
    reference_solution: "function add(a: number, b: number) { return a + b; }\n",
    tests: [
      { id: "t1", kind: "contains", value: "return a + b;", required: true },
      { id: "t2", kind: "not_contains", value: "return 0;", required: true },
      {
        id: "t3",
        kind: "equals",
        value: "  function add(a: number, b: number) { return a + b; }\r\n",
        required: true,
      },
      { id: "t4", kind: "contains", value: "IGNORED_OPTIONAL", required: false },
    ],
  });
  assert.equal(ok?.status, "pass");

  // Negative: required test unexpectedly passes on starter_source -> fail
  const passStarter = evaluateEditTests({
    starter_source: "const alreadyDone = true;",
    reference_solution: "const alreadyDone = true;",
    tests: [{ id: "t1", kind: "contains", value: "alreadyDone", required: true }],
  });
  assert.equal(passStarter?.status, "fail");
  assert.match(passStarter?.detail ?? "", /starter_source/);

  // Negative: required test fails on reference_solution -> fail
  const failRef = evaluateEditTests({
    starter_source: "const todo = 0;",
    reference_solution: "const todo = 1;",
    tests: [{ id: "t1", kind: "contains", value: "return todo", required: true }],
  });
  assert.equal(failRef?.status, "fail");
  assert.match(failRef?.detail ?? "", /reference_solution/);
});

test("verify: reads lessonType from curriculum.json and throws if missing", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-curr-err-"));
  try {
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify({ lesson_id: "L1-1" }));

    assert.throws(() => verifyLesson(tmp, "demo", "L1-1", false), /curriculum\.json/);

    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({ modules: [{ lessons: [{ lesson_id: "L1-2", type: "article" }] }] }),
    );
    assert.throws(() => verifyLesson(tmp, "demo", "L1-1", false), /L1-1/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verify: fill code_exercise compiles reference and all combos using lesson.code", () => {
  const { tmp } = setupCourseFixture([
    {
      id: "L1-1",
      type: "code_exercise",
      data: {
        lesson_id: "L1-1",
        code: {
          mode: "fill",
          language: "typescript",
          starter_source: "export const v: {{blank:b1}} = {{blank:b2}};\r\n",
          reference_solution: "export const v: number = 1;\n",
          blanks: [
            { id: "b1", accepted_answers: ["number", "unknown"] },
            { id: "b2", accepted_answers: ["1", "2"] },
          ],
        },
      },
    },
    {
      id: "L1-2",
      type: "code_exercise",
      data: {
        lesson_id: "L1-2",
        code: {
          mode: "fill",
          language: "typescript",
          starter_source: "export const x = {{blank:b1}} + {{blank:extra}};",
          reference_solution: "export const x = 1;",
          blanks: [{ id: "b1", accepted_answers: ["1"] }],
        },
      },
    },
    {
      id: "L1-3",
      type: "code_exercise",
      data: {
        lesson_id: "L1-3",
        code: {
          mode: "fill",
          language: "typescript",
          starter_source: "export const x: number = {{blank:b1}};",
          reference_solution: "export const x: number = 1;",
          blanks: [{ id: "b1", accepted_answers: ["1", '"wrong"'] }],
        },
      },
    },
    {
      id: "L1-4",
      type: "code_exercise",
      data: {
        lesson_id: "L1-4",
        code: {
          mode: "fill",
          language: "typescript",
          starter_source: "export const x = {{blank:b1}};",
          reference_solution: "export const x = 99;",
          blanks: [{ id: "b1", accepted_answers: ["1"] }],
        },
      },
    },
  ]);

  try {
    // Use real repo's tsc via REPO_ROOT node_modules or PATH; copy nothing, just ensure tsc is discoverable
    // Note: findTscExecutable falls back to findExecutable(["tsc.cmd", "tsc"]). Passing tmp without node_modules tests PATH tsc,
    // or symlink node_modules for guaranteed repo-local tsc.
    const repoNm = path.join(REPO_ROOT, "node_modules");
    if (fs.existsSync(repoNm)) {
      fs.symlinkSync(repoNm, path.join(tmp, "node_modules"), "junction");
    }

    const rep1 = verifyLesson(tmp, "demo", "L1-1", false);
    assert.equal(rep1.lesson_type, "code_exercise");
    assert.equal(rep1.passed, true);
    assert.equal(rep1.not_run.length, 0);
    assert.equal(rep1.checks.find((c) => c.id === "tier1_reference_compile")?.status, "pass");
    assert.equal(rep1.checks.find((c) => c.id === "fill_marker_bijection")?.status, "pass");
    assert.equal(rep1.checks.find((c) => c.id === "fill_reference_match")?.status, "pass");
    assert.equal(rep1.checks.find((c) => c.id === "fill_combinations_compile")?.status, "pass");
    assert.match(rep1.checks.find((c) => c.id === "fill_combinations_compile")?.detail ?? "", /^4\/4/);

    const rep2 = verifyLesson(tmp, "demo", "L1-2", false);
    assert.equal(rep2.passed, false);
    assert.equal(rep2.checks.find((c) => c.id === "fill_marker_bijection")?.status, "fail");

    const rep3 = verifyLesson(tmp, "demo", "L1-3", false);
    assert.equal(rep3.passed, false);
    const combCheck = rep3.checks.find((c) => c.id === "fill_combinations_compile");
    assert.equal(combCheck?.status, "fail");
    assert.match(combCheck?.detail ?? "", /^1\/2/);

    const rep4 = verifyLesson(tmp, "demo", "L1-4", false);
    assert.equal(rep4.passed, false);
    assert.equal(rep4.checks.find((c) => c.id === "fill_reference_match")?.status, "fail");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verify: classifies TS2307-only as not_run and mixed TS2307+error as fail", () => {
  const only2307 = classifyTscOutput(
    "file.ts(1,2): error TS2307: Cannot find module 'ajv' or its corresponding type declarations.\n" +
      "file.ts(2,2): error TS2307: Cannot find module './schema' or its corresponding type declarations.",
  );
  assert.equal(only2307.kind, "not_run_ts2307");
  assert.deepEqual(only2307.modules, ["ajv", "./schema"]);

  const mixed = classifyTscOutput(
    "file.ts(1,2): error TS2307: Cannot find module 'ajv' or its corresponding type declarations.\n" +
      "file.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
  );
  assert.equal(mixed.kind, "fail");

  const { tmp } = setupCourseFixture([
    {
      id: "L2-1",
      type: "code_exercise",
      data: {
        lesson_id: "L2-1",
        code: {
          mode: "fill",
          language: "typescript",
          starter_source: "import Ajv from 'ajv';\nexport const x: {{blank:b1}} = 1;\nvoid Ajv;",
          reference_solution: "import Ajv from 'ajv';\nexport const x: number = 1;\nvoid Ajv;",
          blanks: [{ id: "b1", accepted_answers: ["number", "unknown"] }],
        },
      },
    },
    {
      id: "L2-2",
      type: "code_exercise",
      data: {
        lesson_id: "L2-2",
        code: {
          mode: "edit",
          language: "typescript",
          starter_source: "import Ajv from 'ajv';\nexport const bad: number = 'oops';\nvoid Ajv;",
          reference_solution: "import Ajv from 'ajv';\nexport const bad: number = 'still_oops';\nvoid Ajv;",
          tests: [{ id: "t1", kind: "contains", value: "still_oops", required: true }],
        },
      },
    },
  ]);

  try {
    const repoNm = path.join(REPO_ROOT, "node_modules");
    if (fs.existsSync(repoNm)) {
      fs.symlinkSync(repoNm, path.join(tmp, "node_modules"), "junction");
    }

    const r1 = verifyLesson(tmp, "demo", "L2-1", false);
    assert.equal(r1.passed, true);
    assert.equal(r1.checks.find((c) => c.id === "tier1_reference_compile")?.status, "not_run");
    assert.equal(r1.checks.find((c) => c.id === "fill_combinations_compile")?.status, "not_run");
    assert.equal(r1.not_run.length, 2);

    const r2 = verifyLesson(tmp, "demo", "L2-2", false);
    assert.equal(r2.passed, false);
    assert.equal(r2.checks.find((c) => c.id === "tier1_reference_compile")?.status, "fail");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verify: checks practice checklist_items snippets and uses not_run for unsupported langs", () => {
  const { tmp } = setupCourseFixture([
    {
      id: "L1-1",
      type: "practice",
      data: {
        lesson_id: "L1-1",
        practice: {
          mode: "checklist",
          instructions_markdown: "Test",
          checklist_items: [
            { id: "p1", title: "JS hop le", action: "Chay", expected: "OK", snippet: { language: "javascript", code: "const x = 1 + 2;" } },
            { id: "p2", title: "SQL not_run", action: "Chay", expected: "OK", snippet: { language: "sql", code: "SELECT 1;" } },
          ],
        },
      },
    },
    {
      id: "L1-2",
      type: "practice",
      data: {
        lesson_id: "L1-2",
        practice: {
          mode: "checklist",
          instructions_markdown: "Test",
          checklist_items: [
            { id: "p1", title: "JS loi cu phap", action: "Chay", expected: "OK", snippet: { language: "javascript", code: "const x = ;" } },
          ],
        },
      },
    },
  ]);

  try {
    const okRep = verifyLesson(tmp, "demo", "L1-1", false);
    assert.equal(okRep.lesson_type, "practice");
    assert.equal(okRep.passed, true);
    assert.equal(okRep.checks.find((c) => c.id === "practice_p1_snippet")?.status, "pass");
    assert.equal(okRep.checks.find((c) => c.id === "practice_p2_snippet")?.status, "not_run");
    assert.equal(okRep.not_run.length, 1);

    const badRep = verifyLesson(tmp, "demo", "L1-2", false);
    assert.equal(badRep.passed, false);
    assert.equal(badRep.checks.find((c) => c.id === "practice_p1_snippet")?.status, "fail");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("verify: formatVerificationMarkdown drops Tu review and satisfies review-lint hasValidNotRun", () => {
  const mdOk = formatVerificationMarkdown(
    "L1-1",
    "practice",
    [
      { id: "practice_p1_snippet", status: "pass", detail: "node --check: exit 0" },
      { id: "practice_p2_snippet", status: "not_run", detail: "Chưa hỗ trợ 'sql'." },
    ],
    [],
  );
  assert.ok(!mdOk.includes("## Tự review"));
  assert.match(mdOk, /status:\s*pass/);
  assert.match(mdOk, /not_run:\s*Chưa hỗ trợ/);

  const mdFail = formatVerificationMarkdown(
    "L1-1",
    "article",
    [{ id: "tier1_reference_compile", status: "fail", detail: "tsc lỗi" }],
    ["xưng-hô sai"],
  );
  assert.match(mdFail, /status:\s*fail/);

  // Integration check against real review-lint.mjs
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-revlint-"));
  const reviewLint = path.join(
    REPO_ROOT,
    ".claude",
    "skills",
    "course-author",
    "scripts",
    "review-lint.mjs",
  );
  try {
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });

    const passReview = {
      lesson_id: "L1-1",
      round: 1,
      verdict: "pass",
      checks: [
        { criterion: "factual_accuracy", result: "pass", basis: "src" },
        { criterion: "tool_versions", result: "pass", basis: "src" },
        { criterion: "outcome_and_level", result: "pass", basis: "src" },
        { criterion: "lesson_flow", result: "pass", basis: "src" },
        { criterion: "learnability", result: "pass", basis: "src" },
        { criterion: "verification", result: "unverified", basis: "verification/L1-1.md" },
        { criterion: "diagrams", result: "pass", basis: "none" },
        { criterion: "language", result: "pass", basis: "lint ok" },
        { criterion: "tone_and_flow", result: "pass", basis: "ok" },
      ],
      issues: [],
    };
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({ modules: [{ lessons: [{ lesson_id: "L1-1", type: "practice" }] }] }),
    );
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.json"), JSON.stringify(passReview));
    fs.writeFileSync(path.join(courseDir, "verification", "L1-1.md"), mdOk);

    const resPass = spawnSync("node", [reviewLint, courseDir], { encoding: "utf8" });
    assert.equal(resPass.status, 0, `Expected review-lint ok, got: ${resPass.stdout}\n${resPass.stderr}`);

    // Now write verification with status: fail while review says verdict pass -> review-lint should reject
    fs.writeFileSync(path.join(courseDir, "verification", "L1-1.md"), mdFail);
    const resFail = spawnSync("node", [reviewLint, courseDir], { encoding: "utf8" });
    assert.notEqual(resFail.status, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("state & orchestrator: counts blocking/minor from issues[], checks lj.code, detects exception from issues[].problem", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-state-"));
  try {
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });

    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            lessons: [
              { lesson_id: "L1-1", title: "Quiz", type: "quiz" },
              { lesson_id: "L1-2", title: "Code", type: "code_exercise" },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({ questions: [], verification_plan: [{ id: "v1" }] }),
    );
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-2.json"),
      JSON.stringify({ code: { mode: "fill", language: "typescript" } }),
    );
    fs.writeFileSync(
      path.join(courseDir, "reviews", "L1-1.json"),
      JSON.stringify({
        verdict: "needs_fix",
        issues: [{ severity: "blocking", problem: "Sai" }, { severity: "minor", problem: "Nhỏ" }],
      }),
    );
    fs.writeFileSync(
      path.join(courseDir, "run-log.jsonl"),
      [
        JSON.stringify({ step: 6, lesson_id: "L1-1", role: "lesson-review", action: "end", result: "needs_fix" }),
        JSON.stringify({ step: 6, lesson_id: "L1-1", role: "lesson-review", action: "end", result: "rerun" }),
      ].join("\n"),
    );

    const rep = inspectCourse(tmp, courseDir, false);
    const l1 = rep.lessons.find((l) => l.lesson_id === "L1-1");
    const l2 = rep.lessons.find((l) => l.lesson_id === "L1-2");
    assert.equal(l1?.cycles, 1);
    assert.equal(l1?.blocking_issues, 1);
    assert.equal(l1?.minor_issues, 1);
    assert.equal(l1?.status, "chờ_kiểm_chứng");
    assert.equal(l2?.status, "chờ_kiểm_chứng");

    assert.equal(
      detectCoordinatorException({
        verdict: "needs_fix",
        issues: [{ problem: "Lệch curriculum so với mục tiêu", severity: "blocking" }],
      }),
      null,
    );
    assert.match(
      detectCoordinatorException({
        verdict: "needs_fix",
        issues: [{ problem: "Lệch curriculum so với mục tiêu", upstream: "curriculum", severity: "blocking" }],
      }) ?? "",
      /Lệch curriculum so với mục tiêu/,
    );
    assert.equal(
      detectCoordinatorException({
        verdict: "needs_fix",
        issues: [{ problem: "Lỗi diễn đạt nhỏ", severity: "minor" }],
      }),
      null,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("context: injects writing.md in write and review bundles, not course steps", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-ctx-"));
  try {
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
    fs.mkdirSync(path.join(skillDir, "roles", "05-lesson"), { recursive: true });
    fs.mkdirSync(path.join(skillDir, "roles", "06-lesson-review"), { recursive: true });
    fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });

    fs.writeFileSync(path.join(skillDir, "references", "writing.md"), "SENTINEL_WRITING_MD_RULE");
    fs.writeFileSync(path.join(skillDir, "references", "principles.md"), "PRINCIPLES");
    fs.writeFileSync(path.join(skillDir, "references", "platform.md"), "PLATFORM");
    fs.writeFileSync(path.join(skillDir, "roles", "01-brief.md"), "BRIEF_ROLE");
    fs.writeFileSync(path.join(skillDir, "roles", "05-lesson", "common.md"), "COMMON_05");
    fs.writeFileSync(path.join(skillDir, "roles", "05-lesson", "article.md"), "ARTICLE_05");
    fs.writeFileSync(path.join(skillDir, "roles", "06-lesson-review", "common.md"), "COMMON_06");
    fs.writeFileSync(path.join(skillDir, "roles", "06-lesson-review", "article.md"), "ARTICLE_06");
    fs.writeFileSync(
      path.join(skillDir, "scripts", "lesson-context.mjs"),
      'console.log(JSON.stringify({ lesson: { lesson_id: "L1-1", type: "article" } }));',
    );
    fs.writeFileSync(path.join(courseDir, "handoff.json"), JSON.stringify({ slug: "demo" }));
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify({ lesson_id: "L1-1" }));

    const writeBundle = buildPromptBundle(tmp, "demo", "L1-1", "write");
    const reviewBundle = buildPromptBundle(tmp, "demo", "L1-1", "review");
    const briefBundle = buildCourseStepBundle(tmp, "demo", "brief");

    assert.ok(writeBundle.prompt.includes("SENTINEL_WRITING_MD_RULE"));
    assert.ok(reviewBundle.prompt.includes("SENTINEL_WRITING_MD_RULE"));
    assert.ok(!briefBundle.prompt.includes("SENTINEL_WRITING_MD_RULE"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("planner: T5b - initCourseRunFromBacklog đòi evaluation và map hợp lệ, dùng generateHandoff, và loadPlanReport đọc rank mới", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-planner-t5b-"));
  try {
    const planDir = path.join(tmp, ".course-plan");
    const pathsDir = path.join(planDir, "paths");
    const evalsDir = path.join(planDir, "evaluations");
    fs.mkdirSync(pathsDir, { recursive: true });
    fs.mkdirSync(evalsDir, { recursive: true });
    const realScriptsDir = path.join(REPO_ROOT, ".claude", "skills", "course-planner", "scripts");
    const tmpScriptsDir = path.join(tmp, ".claude", "skills", "course-planner", "scripts");
    fs.mkdirSync(tmpScriptsDir, { recursive: true });
    for (const f of ["constants.mjs", "lock.mjs", "plan-lint.mjs", "rank.mjs", "next.mjs"]) {
      fs.copyFileSync(path.join(realScriptsDir, f), path.join(tmpScriptsDir, f));
    }

    fs.writeFileSync(path.join(planDir, "catalog.json"), JSON.stringify({ courses: [] }));
    fs.writeFileSync(
      path.join(pathsDir, "devops.json"),
      JSON.stringify({
        slug: "devops",
        kind: "role",
        entry: "DevOps",
        title: "Lộ trình DevOps",
        goal: "Tự động hóa CI/CD và vận hành hệ thống tin cậy",
        status: "approved",
        sources: [{ url: "https://roadmap.sh/devops", quote: "Valid roadmap source quote", observed_on: "2026-11-23" }],
        phases: [
          {
            id: "ci-cd",
            title: "Pipeline CI/CD",
            goal: "Thiết kế được pipeline kiểm thử và đóng gói tự động",
            topics: [
              {
                id: "ci-basics",
                title: "CI Pipeline",
                mark: "essential",
                mental_model: "Mỗi commit chạy qua các cổng build và test tự động.",
                app_use: ["Chặn code hỏng trước khi merge"],
                pitfalls: ["Bỏ qua test chậm làm lọt lỗi"],
                sources: ["https://roadmap.sh/devops"],
              },
              {
                id: "k8s-extra",
                title: "Multi-cluster nâng cao",
                mark: "optional",
                mental_model: "Điều phối nhiều cụm phục vụ vùng địa lý.",
                app_use: ["HA đa vùng"],
                pitfalls: ["Chi phí điều phối cao"],
                sources: ["https://kubernetes.io/docs/"],
              },
            ],
          },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(planDir, "backlog.json"),
      JSON.stringify({
        focus: { paths: ["devops"] },
        proposals: [
          {
            slug: "devops-core",
            map: "devops",
            title: "DevOps Thực chiến",
            status: "chosen",
            added_on: "2026-11-23",
            decided_on: "2026-11-23",
            reject_reason: null,
            produced_phases: [],
          },
        ],
      }),
    );

    // 1. Thiếu evaluation -> lỗi rõ ràng, KHÔNG tạo handoff.json
    assert.throws(() => initCourseRunFromBacklog(tmp, "devops-core"), /Thiếu file evaluation/);
    assert.equal(fs.existsSync(path.join(tmp, ".course-runs", "devops-core", "handoff.json")), false);

    // 2. Có evaluation chuẩn -> sinh handoff.json từ generateHandoff
    fs.writeFileSync(
      path.join(evalsDir, "devops-core.json"),
      JSON.stringify({
        slug: "devops-core",
        catalog: { verdict: "new", basis: "Chưa có trong catalog", refs: [] },
        feasibility: { verdict: "feasible", basis: "Khả thi" },
        handoff: {
          title: "DevOps Thực chiến",
          audience: "Lập trình viên biết Git",
          level: "intermediate",
          promise: "Thiết kế và vận hành được pipeline CI/CD an toàn cho service container",
          final_product: "Repo GitHub có workflow CI/CD và tài liệu vận hành kèm notes",
          differentiation: "Gắn thực hành lỗi thực tế",
          corelia_hook: "Dự án tốt nghiệp DevOps",
          out_of_scope: [{ topic_id: "k8s-extra", reason: "Ngoài phạm vi khóa nền tảng" }],
        },
      }),
    );

    const handoffPath = initCourseRunFromBacklog(tmp, "devops-core");
    const handoff = JSON.parse(fs.readFileSync(handoffPath, "utf8")) as Record<string, unknown>;
    assert.equal(handoff.slug, "devops-core");
    assert.equal(handoff.map, "devops");
    assert.equal(handoff.map_kind, "role");
    assert.equal("path" in handoff, false);
    assert.equal("is_foundation" in handoff, false);
    assert.equal("scope_note" in handoff, false);
    assert.equal("prerequisite_courses" in handoff, false);
    assert.deepEqual(handoff.mental_models, ["Mỗi commit chạy qua các cổng build và test tự động."]);
    assert.deepEqual(handoff.reasoning_outcomes, ["Thiết kế được pipeline kiểm thử và đóng gói tự động"]);

    // 3. loadPlanReport đọc đúng map_slug và next_phase từ rank.mjs mới
    const report = loadPlanReport(tmp);
    assert.equal(report.total, 1);
    assert.equal(report.eligible_count, 1);
    assert.equal(report.rows[0]?.map_slug, "devops");
    assert.deepEqual(report.rows[0]?.next_phase, { id: "ci-cd", title: "Pipeline CI/CD" });
    assert.deepEqual(extractQueueSlugs({ queue: ["a", { slug: "b" }] }), ["a", "b"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function createMinimalSkillRepo(tmp: string): string {
  const skillDir = path.join(tmp, ".claude", "skills", "course-author");
  fs.mkdirSync(path.join(skillDir, "references"), { recursive: true });
  fs.mkdirSync(path.join(skillDir, "roles", "05-lesson"), { recursive: true });
  fs.mkdirSync(path.join(skillDir, "roles", "06-lesson-review"), { recursive: true });
  fs.mkdirSync(path.join(skillDir, "scripts"), { recursive: true });

  fs.writeFileSync(path.join(skillDir, "references", "principles.md"), "PRINCIPLES");
  fs.writeFileSync(path.join(skillDir, "references", "writing.md"), "WRITING_RULES");
  fs.writeFileSync(path.join(skillDir, "references", "platform.md"), "PLATFORM");
  fs.writeFileSync(path.join(skillDir, "roles", "01-brief.md"), "BRIEF_ROLE");
  fs.writeFileSync(path.join(skillDir, "roles", "04-curriculum-review.md"), "CURR_REV_ROLE");
  fs.writeFileSync(path.join(skillDir, "roles", "07-course-review.md"), "COURSE_REV_ROLE");
  for (const name of ["common.md", "article.md", "quiz.md", "practice.md", "code.md", "video.md"]) {
    fs.writeFileSync(path.join(skillDir, "roles", "05-lesson", name), `05_${name}`);
    fs.writeFileSync(path.join(skillDir, "roles", "06-lesson-review", name), `06_${name}`);
  }
  fs.writeFileSync(
    path.join(skillDir, "scripts", "lesson-context.mjs"),
    `import fs from "node:fs";
import path from "node:path";
const dir = path.resolve(process.argv[2]);
const id = process.argv[3];
const curr = JSON.parse(fs.readFileSync(path.join(dir, "curriculum.json"), "utf8"));
let found = null;
for (const m of curr.modules ?? []) {
  for (const l of m.lessons ?? []) {
    if ((l.lesson_id ?? l.id) === id) found = l;
  }
}
console.log(JSON.stringify({ lesson: found ?? { lesson_id: id, type: "article" } }));
`,
  );
  // Copy real review-lint.mjs & lesson-lint.mjs so integration checks match production behavior
  const realScripts = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts");
  for (const script of ["code-blocks.mjs", "review-lint.mjs", "lesson-lint.mjs", "cost-lib.mjs"]) {
    fs.copyFileSync(path.join(realScripts, script), path.join(skillDir, "scripts", script));
  }
  return skillDir;
}

function makePassReview(lessonType: string) {
  const criteriaByType: Record<string, string[]> = {
    article: [
      "factual_accuracy",
      "tool_versions",
      "outcome_and_level",
      "lesson_flow",
      "learnability",
      "verification",
      "diagrams",
      "language",
      "tone_and_flow",
    ],
    quiz: [
      "factual_accuracy",
      "tool_versions",
      "outcome_and_level",
      "lesson_flow",
      "answers",
      "verification",
      "language",
      "tone_and_flow",
    ],
  };
  const crits = criteriaByType[lessonType] ?? criteriaByType.article;
  return {
    verdict: "pass",
    checks: crits.map((criterion) => ({
      criterion,
      result: "ok",
      basis: "verified",
      refs: ["title"],
      verified_by: "tool",
    })),
    issues: [],
  };
}

test("T3-B: defaultAgentProfile matches SKILL.md and resolves lesson effort by type", () => {
  const profile = defaultAgentProfile();
  assert.deepEqual(profile.steps.brief, { provider: "claude", model: "haiku", effort: "low" });
  assert.deepEqual(profile.steps.research, { provider: "claude", model: "haiku", effort: "medium" });
  assert.deepEqual(profile.steps.curriculum, { provider: "claude", model: "sonnet", effort: "high" });
  assert.deepEqual(profile.steps["curriculum-review"], {
    provider: "claude",
    model: "sonnet",
    effort: "high",
  });
  assert.deepEqual(profile.steps["lesson-review"], {
    provider: "claude",
    model: "sonnet",
    effort: "medium",
  });
  assert.deepEqual(profile.steps["course-review"], {
    provider: "claude",
    model: "sonnet",
    effort: "medium",
  });

  assert.equal(normalizeStepKey("lesson:quiz"), "lesson:quiz");
  assert.equal(normalizeStepKey("write:practice"), "lesson:practice");
  assert.equal(normalizeStepKey("5:code"), "lesson:code_exercise");
  assert.equal(normalizeStepKey("lesson-review:quiz"), null);

  assert.equal(resolveStepTarget(profile, "lesson", "quiz").effort, "high");
  assert.equal(resolveStepTarget(profile, "lesson", "practice").effort, "high");
  assert.equal(resolveStepTarget(profile, "lesson", "article").effort, "xhigh");
  assert.equal(resolveStepTarget(profile, "lesson", "video").effort, "xhigh");
  assert.equal(resolveStepTarget(profile, "lesson", "code_exercise").effort, "xhigh");
  assert.equal(resolveStepTarget(profile, "lesson-review", "quiz").effort, "medium");

  // Default profile only sets effort override on quiz/practice; no lesson:article/video/code_exercise keys
  assert.deepEqual(profile.steps["lesson:quiz"], { effort: "high" });
  assert.deepEqual(profile.steps["lesson:practice"], { effort: "high" });
  assert.equal(profile.steps["lesson:article"], undefined);
  assert.equal(profile.steps["lesson:video"], undefined);
  assert.equal(profile.steps["lesson:code_exercise"], undefined);

  // V-01 Acceptance: profile file only setting steps.lesson = codex:gpt-6-luna:xhigh
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v01-profile-"));
  try {
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(courseDir, { recursive: true });
    // Case 1: no profile file -> matches defaultAgentProfile
    const noFile = loadProfile(tmp, "demo").profile;
    assert.deepEqual(resolveStepTarget(noFile, "lesson", "article"), {
      provider: "claude",
      model: "haiku",
      effort: "xhigh",
    });
    assert.deepEqual(resolveStepTarget(noFile, "lesson", "quiz"), {
      provider: "claude",
      model: "haiku",
      effort: "high",
    });

    // Case 2: file only sets steps.lesson -> applies to article/video/code_exercise, quiz/practice keep effort=high on new model
    fs.writeFileSync(
      path.join(courseDir, "agent-profile.json"),
      JSON.stringify({
        steps: { lesson: { provider: "codex", model: "gpt-6-luna", effort: "xhigh" } },
      }),
    );
    const loadedFromFile = loadProfile(tmp, "demo").profile;
    assert.deepEqual(resolveStepTarget(loadedFromFile, "lesson", "article"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "xhigh",
    });
    assert.deepEqual(resolveStepTarget(loadedFromFile, "lesson", "video"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "xhigh",
    });
    assert.deepEqual(resolveStepTarget(loadedFromFile, "lesson", "code_exercise"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "xhigh",
    });
    assert.deepEqual(resolveStepTarget(loadedFromFile, "lesson", "quiz"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "high",
    });
    assert.deepEqual(resolveStepTarget(loadedFromFile, "lesson", "practice"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "high",
    });

    // Case 3: cm profile set --step lesson=codex:gpt-6-luna:xhigh -> saved pruned & resolved identically
    fs.unlinkSync(path.join(courseDir, "agent-profile.json"));
    const cliRes = spawnSync(
      "node",
      [
        path.join(REPO_ROOT, "scripts", "course-manager", "cli.ts"),
        "--repo",
        tmp,
        "profile",
        "set",
        "demo",
        "--step",
        "lesson=codex:gpt-6-luna:xhigh",
      ],
      { encoding: "utf8" },
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const rawSaved = JSON.parse(fs.readFileSync(path.join(courseDir, "agent-profile.json"), "utf8"));
    assert.deepEqual(Object.keys(rawSaved.steps ?? {}), ["lesson"]);
    const afterCliLoad = loadProfile(tmp, "demo").profile;
    assert.deepEqual(resolveStepTarget(afterCliLoad, "lesson", "article"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "xhigh",
    });
    assert.deepEqual(resolveStepTarget(afterCliLoad, "lesson", "quiz"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "high",
    });

    // Case 4: full target override for lesson:quiz -> only quiz switches, others unchanged
    afterCliLoad.steps["lesson:quiz"] = parseAgentTarget("claude:sonnet:medium");
    saveProfile(tmp, "demo", afterCliLoad);
    const withFullQuiz = loadProfile(tmp, "demo").profile;
    assert.deepEqual(resolveStepTarget(withFullQuiz, "lesson", "quiz"), {
      provider: "claude",
      model: "sonnet",
      effort: "medium",
    });
    assert.deepEqual(resolveStepTarget(withFullQuiz, "lesson", "practice"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "high",
    });
    assert.deepEqual(resolveStepTarget(withFullQuiz, "lesson", "article"), {
      provider: "codex",
      model: "gpt-6-luna",
      effort: "xhigh",
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T3-C: round>=2 review bundle contains old issues, changed paths, changed ## section only, and handles edge cases", () => {
  const beforeArticle = {
    lesson_id: "L1-1",
    title: "Bài mẫu",
    summary: "Tóm tắt cũ",
    article: {
      description_markdown: [
        "Trước khi bắt đầu: giới thiệu mở bài.",
        "",
        "## Mục 1: Khái niệm A",
        `Nội dung mục 1 không đổi. ${"Giải thích chi tiết mục 1 không bị sửa. ".repeat(25)}`,
        "",
        "## Mục 2: Lỗi cần sửa",
        "Đoạn sai ở mục 2.",
        "",
        "## Mục 3: Kết luận",
        `Nội dung mục 3 giữ nguyên hoàn toàn. ${"Tóm lược chi tiết mục 3 giữ nguyên hoàn toàn. ".repeat(25)}`,
      ].join("\n"),
    },
    quiz: {
      questions: [
        { id: "q1", prompt: "Câu 1 không đổi", correct_index: 0 },
        { id: "q2", prompt: "Câu 2 cũ", correct_index: 1 },
      ],
    },
  };

  // 1) Patch modifying ## Mục 2 and quiz.questions[1].prompt, deleting summary
  const patch1 = {
    summary: null,
    article: {
      description_markdown: beforeArticle.article.description_markdown.replace(
        "Đoạn sai ở mục 2.",
        "Đoạn ĐÃ SỬA ở mục 2.",
      ),
    },
    quiz: {
      questions: [
        { id: "q1", prompt: "Câu 1 không đổi", correct_index: 0 },
        { id: "q2", prompt: "Câu 2 mới đã sửa", correct_index: 1 },
      ],
    },
  };
  const after1 = mergeJsonPatch(beforeArticle, patch1) as Record<string, unknown>;
  const diff1 = computeJsonDiffPaths(beforeArticle, after1);
  assert.deepEqual(
    diff1.map((d) => `${d.path}:${d.kind}`).sort(),
    [
      "article.description_markdown:modified",
      "quiz.questions[1].prompt:modified",
      "summary:removed",
    ],
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-t3-bundle-"));
  try {
    createMinimalSkillRepo(tmp);
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, ".cm-cache"), { recursive: true });

    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({ modules: [{ lessons: [{ lesson_id: "L1-1", type: "article" }] }] }),
    );
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify(after1, null, 2));
    fs.writeFileSync(path.join(courseDir, "verification", "L1-1.md"), "# Verification\n- `lint` — status: pass (ok)\n");
    fs.writeFileSync(
      path.join(courseDir, "reviews", "L1-1.json"),
      JSON.stringify({
        verdict: "needs_fix",
        checks: makePassReview("article").checks,
        issues: [{ location: "article.description_markdown", severity: "blocking", problem: "Mục 2 sai", fix: "Sửa", rule_ref: "writing.md" }],
      }),
    );
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.r1.json"), "{}");
    fs.writeFileSync(
      path.join(courseDir, ".cm-cache", "L1-1.patch.r2.json"),
      JSON.stringify({ round: 2, changed_fields: diff1, before_lesson: beforeArticle }),
    );

    const r2Bundle = buildPromptBundle(tmp, "demo", "L1-1", "review", [], { reviewRound: 2 });
    assert.ok(r2Bundle.prompt.includes("Mục 2 sai")); // old issue included
    assert.ok(r2Bundle.prompt.includes("article.description_markdown"));
    assert.ok(r2Bundle.prompt.includes("## Mục 2: Lỗi cần sửa"));
    assert.ok(r2Bundle.prompt.includes("Đoạn ĐÃ SỬA ở mục 2."));
    assert.ok(r2Bundle.prompt.includes("Câu 2 mới đã sửa"));
    assert.ok(r2Bundle.prompt.includes("`summary` (đã xóa)"));
    assert.ok(!r2Bundle.prompt.includes("## Mục 1: Khái niệm A"));
    assert.ok(!r2Bundle.prompt.includes("## Mục 3: Kết luận"));
    assert.ok(!r2Bundle.prompt.includes("Câu 1 không đổi"));

    // Missing patch file -> safe fallback to full review
    fs.unlinkSync(path.join(courseDir, ".cm-cache", "L1-1.patch.r2.json"));
    const fullFallback = buildPromptBundle(tmp, "demo", "L1-1", "review", [], { reviewRound: 2 });
    assert.ok(fullFallback.prompt.includes("## Mục 1: Khái niệm A"));
    assert.ok(fullFallback.prompt.includes("## Mục 3: Kết luận"));
    assert.ok(r2Bundle.chars < fullFallback.chars);

    // Edge case: patch modifying intro before first ## heading
    const afterIntro = beforeArticle.article.description_markdown.replace(
      "giới thiệu mở bài.",
      "giới thiệu mở bài ĐÃ CẬP NHẬT.",
    );
    const introSection = extractChangedMarkdownSections(
      beforeArticle.article.description_markdown,
      afterIntro,
    );
    assert.ok(introSection.includes("giới thiệu mở bài ĐÃ CẬP NHẬT."));
    assert.ok(!introSection.includes("## Mục 1"));
    assert.ok(!introSection.includes("## Mục 2"));

    // Edge case: empty patch {}
    const emptySection = buildScopedPatchSection(beforeArticle, beforeArticle, []);
    assert.match(emptySection, /patch rỗng/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T3-D: detectCoordinatorException uses blocking upstream only and review-lint validates upstream", () => {
  assert.equal(
    detectCoordinatorException({
      verdict: "needs_fix",
      issues: [{ severity: "blocking", problem: "Bài lệch frame.md ở dòng 2" }],
    }),
    null,
  );
  assert.equal(
    detectCoordinatorException({
      verdict: "needs_fix",
      issues: [{ severity: "minor", upstream: "curriculum", problem: "Nên chỉnh nhẹ" }],
    }),
    null,
  );
  assert.match(
    detectCoordinatorException({
      verdict: "needs_fix",
      issues: [{ severity: "blocking", upstream: "research", problem: "Thiếu nguồn cho khái niệm" }],
    }) ?? "",
    /upstream=research/,
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-t3-revlint-up-"));
  const reviewLint = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts", "review-lint.mjs");
  try {
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({ modules: [{ lessons: [{ lesson_id: "L1-1", type: "article" }] }] }),
    );
    const baseIssue = {
      location: "article.description_markdown",
      criterion: "factual_accuracy",
      problem: "Thiếu bằng chứng",
      fix: "Bổ sung nguồn",
      category: "wrong_source",
      severity: "blocking",
      rule_ref: "roles/06-lesson-review/common.md: đối chiếu nguồn",
      verified_by: "source",
    };

    // Valid upstream
    fs.writeFileSync(
      path.join(courseDir, "reviews", "L1-1.json"),
      JSON.stringify({
        verdict: "needs_fix",
        checks: makePassReview("article").checks,
        issues: [{ ...baseIssue, upstream: "research" }],
      }),
    );
    assert.equal(spawnSync("node", [reviewLint, courseDir], { encoding: "utf8" }).status, 0);

    // Invalid upstream
    fs.writeFileSync(
      path.join(courseDir, "reviews", "L1-1.json"),
      JSON.stringify({
        verdict: "needs_fix",
        checks: makePassReview("article").checks,
        issues: [{ ...baseIssue, upstream: "invalid_layer" }],
      }),
    );
    const bad = spawnSync("node", [reviewLint, courseDir], { encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout, /upstream/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T3-E: saves r<N> history for curriculum-review, course-review, and lesson-review", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-t3-hist-"));
  try {
    createMinimalSkillRepo(tmp);
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ title: "Demo" }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({ modules: [{ lessons: [{ lesson_id: "L1-1", title: "Bài 1", type: "article" }] }] }),
    );

    const makeExec = (payload: unknown): RunOptions["execute"] => async () => ({
      provider: "claude",
      model: "sonnet",
      raw_output: JSON.stringify(payload),
      parsed_json: payload,
      tokens: 100,
      duration_ms: 10,
    });

    await runCourseStep(tmp, "demo", "curriculum-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: makeExec({ verdict: "needs_fix", checks: [], issues: [] }),
    });
    await runCourseStep(tmp, "demo", "curriculum-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: makeExec({ verdict: "pass", checks: [], issues: [] }),
    });
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "curriculum.r1.json")));
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "curriculum.r2.json")));
    assert.equal(
      JSON.parse(fs.readFileSync(path.join(courseDir, "reviews", "curriculum.json"), "utf8")).verdict,
      "pass",
    );

    await runCourseStep(tmp, "demo", "course-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: makeExec({ verdict: "pass", checks: [], issues: [] }),
    });
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "course.r1.json")));

    const directHist = writeReviewWithHistory(courseDir, "L1-1", { verdict: "pass" });
    assert.equal(directHist.round, 1);
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "L1-1.r1.json")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T3-F: preserves ## Tầng 2 byte-for-byte, validates tier lint, stops run-lesson when missing, strips on plan change", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-t3-tier2-"));
  try {
    createMinimalSkillRepo(tmp);
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            lessons: [
              { lesson_id: "L1-1", title: "Bài A", type: "article" },
              { lesson_id: "L1-2", title: "Bài B", type: "article" },
              { lesson_id: "L1-3", title: "Bài C", type: "article" },
            ],
          },
        ],
      }),
    );

    const makeArticleBody = (id: string, title: string, plan?: unknown[]) => ({
      lesson_id: id,
      title,
      short_description: "Bạn học ngắn gọn.",
      summary: "Tóm tắt.",
      article: { description_markdown: "Bạn bắt đầu bài học với ví dụ cụ thể." },
      ...(plan ? { verification_plan: plan } : {}),
    });

    // L1-1: tier 2 without not_run_reason -> stops before review
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify(
        makeArticleBody("L1-1", "Bài A", [
          { id: "v1", kind: "shell", tier: 1, action: "lint", expected: "ok", not_run_reason: null },
          { id: "v2", kind: "gui", tier: 2, action: "mở UI", expected: "hiển thị", not_run_reason: null },
        ]),
      ),
    );
    // L1-2: tier 2 WITH not_run_reason != null -> proceeds directly, records not_run
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-2.json"),
      JSON.stringify(
        makeArticleBody("L1-2", "Bài B", [
          { id: "v2", kind: "shell", tier: 2, action: "call api", expected: "200", not_run_reason: "Không có API key" },
        ]),
      ),
    );
    // L1-3: old lesson missing tier -> treated as tier 2 -> stops before review
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-3.json"),
      JSON.stringify(
        makeArticleBody("L1-3", "Bài C", [
          { id: "v_old", kind: "shell", action: "psql", expected: "ok", not_run_reason: null },
        ]),
      ),
    );

    assert.deepEqual(
      findPendingTier2Steps(JSON.parse(fs.readFileSync(path.join(courseDir, "lessons", "L1-1.json"), "utf8"))),
      ["v2"],
    );
    assert.deepEqual(
      findPendingTier2Steps(JSON.parse(fs.readFileSync(path.join(courseDir, "lessons", "L1-3.json"), "utf8"))),
      ["v_old"],
    );

    let llmCalled = 0;
    const passExec: RunOptions["execute"] = async () => {
      llmCalled += 1;
      return {
        provider: "claude",
        model: "sonnet",
        raw_output: "{}",
        parsed_json: makePassReview("article"),
        tokens: 50,
        duration_ms: 5,
      };
    };

    const stop1 = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: passExec,
    });
    assert.equal(stop1.needs_coordinator, true);
    assert.match(stop1.coordinator_reason ?? "", /\bv2\b/);
    assert.equal(llmCalled, 0);

    // Add ## Tầng 2 with exact trailing spaces/CRLF bytes inside, run verify --write -> preserved byte-for-byte
    const tier2Exact = "## Tầng 2\r\n- `v2` — status: pass (UI rendered)\r\n  note: exact_bytes  ";
    fs.appendFileSync(path.join(courseDir, "verification", "L1-1.md"), `\n${tier2Exact}`, "utf8");
    const vKeep = verifyLesson(tmp, "demo", "L1-1", true);
    assert.ok(vKeep.verification_markdown.includes(tier2Exact));
    assert.equal(hasTier2Section(path.join(courseDir, "verification", "L1-1.md")), true);

    // Run L1-1 again -> proceeds past Tier-2 gate to review & passes
    const res1 = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: passExec,
    });
    assert.equal(res1.final_status, "đạt");
    assert.equal(res1.needs_coordinator, false);

    // L1-2 (not_run_reason != null) -> proceeds without stopping and writes not_run in verification
    const res2 = await runLesson(tmp, "demo", "L1-2", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: passExec,
    });
    assert.equal(res2.final_status, "đạt");
    const ver2Md = fs.readFileSync(path.join(courseDir, "verification", "L1-2.md"), "utf8");
    assert.match(ver2Md, /not_run: Không có API key/);

    // L1-3 (missing tier) -> stops before review
    const res3 = await runLesson(tmp, "demo", "L1-3", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: passExec,
    });
    assert.equal(res3.needs_coordinator, true);
    assert.match(res3.coordinator_reason ?? "", /v_old/);

    // Edge case: existing ## Tầng 2 stripped when patch updates verification_plan
    fs.writeFileSync(path.join(courseDir, "verification", "L1-3.md"), "# V\n\n## Tầng 2\n- `v_old` — status: pass\n");
    let stepCalls = 0;
    const patchPlanExec: RunOptions["execute"] = async (_p, stepKey) => {
      stepCalls += 1;
      if (stepKey === "lesson-review" && stepCalls === 1) {
        return {
          provider: "claude",
          model: "sonnet",
          raw_output: "{}",
          parsed_json: {
            verdict: "needs_fix",
            checks: makePassReview("article").checks,
            issues: [
              {
                location: "verification_plan",
                criterion: "verification",
                problem: "Cần thêm bước v_new",
                fix: "Cập nhật verification_plan",
                category: "verification_mismatch",
                severity: "blocking",
                rule_ref: "roles/06-lesson-review/common.md: verification",
                verified_by: "reasoning",
              },
            ],
          },
          tokens: 10,
          duration_ms: 5,
        };
      }
      return {
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: {
          verification_plan: [
            { id: "v_new", kind: "shell", tier: 2, action: "run new", expected: "ok", not_run_reason: null },
          ],
        },
        tokens: 10,
        duration_ms: 5,
      };
    };
    const resPatchPlan = await runLesson(tmp, "demo", "L1-3", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: patchPlanExec,
    });
    assert.equal(resPatchPlan.needs_coordinator, true);
    assert.match(resPatchPlan.coordinator_reason ?? "", /v_new/);
    assert.equal(hasTier2Section(path.join(courseDir, "verification", "L1-3.md")), false);

    // lesson-lint.mjs rejects non-(1|2) tier like string "2"
    const lessonLint = path.join(tmp, ".claude", "skills", "course-author", "scripts", "lesson-lint.mjs");
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify(
        makeArticleBody("L1-1", "Bài A", [
          { id: "v1", kind: "shell", tier: "2", action: "run", expected: "ok", not_run_reason: null },
        ]),
      ),
    );
    const badTierLint = spawnSync("node", [lessonLint, courseDir, "L1-1"], { encoding: "utf8" });
    assert.notEqual(badTierLint.status, 0);
    assert.match(badTierLint.stdout, /tier phải là 1 hoặc 2/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T3-G: classifyBatchTscOutput maps errors by combo filename and isolates global conflicts", () => {
  const fileErrOut = [
    "C:/tmp/cm-verify-batch-xyz/c1.ts(2,14): error TS2322: Type 'string' is not assignable to type 'number'.",
    "C:/tmp/cm-verify-batch-xyz/c3.ts(1,1): error TS2307: Cannot find module 'zod' or its corresponding type declarations.",
  ].join("\n");
  const parsed = classifyBatchTscOutput(fileErrOut, 4);
  assert.equal(parsed.needsIsolatedFallback, false);
  assert.equal(parsed.perFileErrors.get(0), undefined);
  assert.equal(parsed.perFileErrors.get(1)?.[0]?.code, "TS2322");
  assert.equal(parsed.perFileErrors.get(3)?.[0]?.code, "TS2307");
  assert.deepEqual(parsed.ts2307Modules, ["zod"]);

  const globalConflict = "c0.ts(1,7): error TS2451: Cannot redeclare block-scoped variable 'x'.";
  assert.equal(classifyBatchTscOutput(globalConflict, 2).needsIsolatedFallback, true);
});

test("T3-C & T3-H: retries machine patch max 2 times per cycle and matches run-log start/end on model fallback", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-t3-retry-log-"));
  try {
    createMinimalSkillRepo(tmp);
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({ modules: [{ lessons: [{ lesson_id: "L1-1", title: "Bài chuẩn", type: "article" }] }] }),
    );
    // Starts with xưng hô error ("tôi") so lesson-lint fails -> triggers machine patch retries
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Bài chuẩn",
        article: { description_markdown: "Hôm nay tôi hướng dẫn." },
      }),
    );

    let patchCalls = 0;
    const alwaysFailPatch: RunOptions["execute"] = async (
      _p,
      _s,
      _c,
      _pr,
      _t,
      hooks,
    ) => {
      patchCalls += 1;
      // Simulate primary failure followed by fallback model without tokens
      hooks?.onAttemptStart?.({ provider: "claude", model: "haiku" });
      hooks?.onAttemptError?.({ provider: "claude", model: "haiku" }, { message: "429 rate limit", is_rate_limit: true });
      const fb = { provider: "litellm", model: "claude-sonnet" };
      hooks?.onAttemptStart?.(fb);
      return {
        provider: fb.provider,
        model: fb.model,
        raw_output: "{}",
        parsed_json: { article: { description_markdown: `Vẫn sai tôi (${patchCalls})` } },
        tokens: null,
        duration_ms: 15,
      };
    };

    const failOut = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: alwaysFailPatch,
    });
    assert.equal(patchCalls, 2);
    assert.equal(failOut.cycles_used, 0);
    assert.equal(failOut.final_status, "cần_sửa");

    // Verify cost-lib.mjs pairs all start/end entries with 0 open calls & 0 measured calls (no token estimation)
    const { summarizeRunLog } = await import(
      `file:///${path.join(tmp, ".claude", "skills", "course-author", "scripts", "cost-lib.mjs").replace(/\\/g, "/")}`
    );
    const cost = summarizeRunLog(courseDir);
    assert.equal(cost.open_calls, 0);
    assert.equal(cost.totals.measured_calls, 0);
    assert.equal(cost.totals.tokens, 0);
    const statusRep = inspectCourse(tmp, courseDir, false);
    assert.equal(statusRep.open_calls.length, 0);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T4-A: verifyLesson compiles markdown blocks across visible fields, honors illustrative & meta, ignores output blocks, classifies rust deps", () => {
  assert.deepEqual(
    [...OUTPUT_LANGUAGES].sort(),
    ["", "console", "log", "output", "plaintext", "text"],
  );

  // Unit check for classifyRustcOutput (E0432/E0433/E0463/E0583 -> not_run; mixed -> fail)
  const rustExt = classifyRustcOutput(
    "error[E0432]: unresolved import `solana_sdk`\nerror[E0583]: file not found for module `helper`\nerror: aborting due to 2 previous errors",
  );
  assert.equal(rustExt.kind, "not_run_rust");
  if (rustExt.kind === "not_run_rust") {
    assert.deepEqual(rustExt.modules, ["solana_sdk", "helper"]);
  }
  const rustMixed = classifyRustcOutput(
    "error[E0432]: unresolved import `solana_sdk`\nerror[E0308]: mismatched types\nerror: aborting due to 2 previous errors",
  );
  assert.equal(rustMixed.kind, "fail");

  const { tmp, courseDir } = setupCourseFixture([
    {
      id: "L1-1",
      type: "article",
      data: {
        lesson_id: "L1-1",
        title: "L1-1",
        article: {
          description_markdown: [
            "Khối output text và rỗng:",
            "```text",
            "ERROR: line 1",
            "```",
            "",
            "```",
            "raw console",
            "```",
            "",
            "Khối ts hợp lệ kèm meta:",
            '```ts title="example.ts"',
            "export const ok: number = 123;",
            "```",
            "",
            "Khối sql chưa hỗ trợ:",
            "```sql",
            "SELECT 1;",
            "```",
            "",
            "Khối solidity chưa hỗ trợ:",
            "```solidity",
            "pragma solidity ^0.8.0;",
            "```",
            "",
            "Khối lỗi gắn illustrative:",
            "```ts illustrative",
            "const broken: number = unknownIdent;",
            "```",
          ].join("\n"),
        },
        verification_plan: [
          { id: "v3", kind: "shell", tier: 2, action: "call api", expected: "ok", not_run_reason: "Thiếu API key" },
        ],
      },
    },
    {
      id: "L1-2",
      type: "article",
      data: {
        lesson_id: "L1-2",
        title: "L1-2",
        article: {
          description_markdown: [
            "Khối ts lỗi KHÔNG gắn illustrative:",
            "```ts",
            "const bad: number = 'oops';",
            "```",
          ].join("\n"),
        },
      },
    },
    {
      id: "L1-3",
      type: "article",
      data: {
        lesson_id: "L1-3",
        title: "L1-3",
        article: {
          description_markdown: [
            "Khối rust thiếu crate:",
            "```rust",
            "use missing_crate_xyz::Thing;",
            "pub fn f() {}",
            "```",
          ].join("\n"),
        },
      },
    },
    {
      id: "L1-4",
      type: "article",
      data: {
        lesson_id: "L1-4",
        title: "L1-4",
        article: {
          description_markdown: [
            "Khối rust lỗi kiểu:",
            "```rust",
            'pub fn f() -> i32 { "not an int" }',
            "```",
          ].join("\n"),
        },
      },
    },
  ]);

  try {
    const repoNm = path.join(REPO_ROOT, "node_modules");
    if (fs.existsSync(repoNm)) {
      fs.symlinkSync(repoNm, path.join(tmp, "node_modules"), "junction");
    }

    const r1 = verifyLesson(tmp, "demo", "L1-1", false);
    assert.equal(r1.passed, true);
    assert.equal(r1.checks.some((c) => c.language === "text" || c.language === ""), false);
    assert.equal(r1.checks.find((c) => c.id === "md_article_1_ts")?.status, "pass");
    assert.match(r1.checks.find((c) => c.id === "md_article_1_ts")?.detail ?? "", /^Dòng 11:/);
    assert.equal(r1.checks.find((c) => c.id === "md_article_2_sql")?.status, "not_run");
    assert.equal(r1.checks.find((c) => c.id === "md_article_3_solidity")?.status, "not_run");
    const illCheck = r1.checks.find((c) => c.id === "md_article_4_ts");
    assert.equal(illCheck?.status, "not_run");
    assert.match(illCheck?.detail ?? "", /illustrative/);
    const planCheck = r1.checks.find((c) => c.id === "plan_v3");
    assert.equal(planCheck?.status, "not_run");
    assert.equal(planCheck?.kind, "tier2");
    assert.match(r1.verification_markdown, /- `md_article_2_sql` \[kiểm tĩnh: sql\] — not_run:/);
    assert.match(r1.verification_markdown, /- `plan_v3` \[Tầng 2\] — not_run: Thiếu API key/);

    const r2 = verifyLesson(tmp, "demo", "L1-2", false);
    assert.equal(r2.passed, false);
    assert.equal(r2.checks.find((c) => c.id === "md_article_1_ts")?.status, "fail");

    // Rust checks with real rustc (or not_run "thiếu rustc" if absent)
    const r3 = verifyLesson(tmp, "demo", "L1-3", false);
    const rs3 = r3.checks.find((c) => c.id === "md_article_1_rust");
    assert.equal(rs3?.status, "not_run");
    assert.equal(r3.passed, true);
    const r4 = verifyLesson(tmp, "demo", "L1-4", false);
    const rs4 = r4.checks.find((c) => c.id === "md_article_1_rust");
    if (rs3?.detail.includes("thiếu rustc")) {
      assert.equal(rs4?.status, "not_run");
    } else {
      assert.equal(rs4?.status, "fail");
      assert.equal(r4.passed, false);
      assert.match(rs3?.detail ?? "", /missing_crate_xyz/);
    }
    void courseDir;
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T4-D1: quiz with only text code block has needsRun=false across state.ts, course-status.mjs, and lesson-lint.mjs", () => {
  const { tmp, courseDir } = setupCourseFixture([
    {
      id: "L1-1",
      type: "quiz",
      data: {
        lesson_id: "L1-1",
        title: "L1-1",
        quiz: {
          questions: [
            {
              id: "q1",
              prompt: "Quan sát log:\n```text\n[INFO] ready\n```\nChọn câu đúng?",
              options: [
                { id: "a", text: "Đáp án đúng số 1" },
                { id: "b", text: "Đáp án sai số 2" },
              ],
              correct_index: 0,
              explanation: "Giải thích rõ ràng đủ bốn mươi ký tự để vượt qua lesson-lint dễ dàng.",
            },
          ],
        },
      },
    },
  ]);

  try {
    // 1. cm status (state.ts)
    const cmStatus = inspectCourse(tmp, courseDir, false);
    assert.equal(cmStatus.lessons[0]?.status, "chờ_review");

    // 2. course-status.mjs
    const statusScript = path.join(
      REPO_ROOT,
      ".claude",
      "skills",
      "course-author",
      "scripts",
      "course-status.mjs",
    );
    const csOut = spawnSync("node", [statusScript, courseDir, "--json"], { encoding: "utf8" });
    assert.equal(csOut.status, 0, csOut.stderr);
    const csJson = JSON.parse(csOut.stdout);
    assert.equal(csJson.lessons[0]?.status, "chờ_review");

    // 3. lesson-lint.mjs
    const lintScript = path.join(
      REPO_ROOT,
      ".claude",
      "skills",
      "course-author",
      "scripts",
      "lesson-lint.mjs",
    );
    const llOut = spawnSync("node", [lintScript, courseDir, "L1-1"], { encoding: "utf8" });
    assert.equal(llOut.status, 0, `${llOut.stdout}\n${llOut.stderr}`);
    assert.match(llOut.stdout, /ok: 1 lesson/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("V-01: classifyRustcOutput and verifyLesson classify Anchor/macro unresolved names as not_run and item-let/type/mixed errors as fail", () => {
  // Deterministic classifier checks
  const anchorOut = classifyRustcOutput(
    [
      "error: cannot find attribute `account` in this scope",
      "error: cannot find derive macro `InitSpace` in this scope",
      "error[E0425]: cannot find type `Pubkey` in this scope",
      "error: aborting due to 3 previous errors",
    ].join("\n"),
  );
  assert.equal(anchorOut.kind, "not_run_rust");
  if (anchorOut.kind === "not_run_rust") {
    assert.ok(anchorOut.modules.includes("account"));
    assert.ok(anchorOut.modules.includes("Pubkey"));
  }

  const macroOnlyOut = classifyRustcOutput(
    [
      "error: cannot find macro `msg` in this scope",
      "error: aborting due to 1 previous error",
    ].join("\n"),
  );
  assert.equal(macroOnlyOut.kind, "not_run_rust");
  if (macroOnlyOut.kind === "not_run_rust") {
    assert.deepEqual(macroOnlyOut.modules, ["msg"]);
  }

  const mixedOut = classifyRustcOutput(
    [
      "error[E0425]: cannot find type `Pubkey` in this scope",
      "error[E0308]: mismatched types",
      "error: aborting due to 2 previous errors",
    ].join("\n"),
  );
  assert.equal(mixedOut.kind, "fail");

  // End-to-end verifyLesson with real rustc (or explicit thiếu rustc fallback)
  const { tmp } = setupCourseFixture([
    {
      id: "L1-1",
      type: "article",
      data: {
        lesson_id: "L1-1",
        title: "L1-1",
        article: {
          description_markdown: [
            "Anchor struct:",
            "```rust",
            "#[account]",
            "pub struct Vault { pub authority: Pubkey }",
            "```",
          ].join("\n"),
        },
      },
    },
    {
      id: "L1-2",
      type: "article",
      data: {
        lesson_id: "L1-2",
        title: "L1-2",
        article: {
          description_markdown: ["Item let:", "```rust", "let x = 1;", "```"].join("\n"),
        },
      },
    },
    {
      id: "L1-3",
      type: "article",
      data: {
        lesson_id: "L1-3",
        title: "L1-3",
        article: {
          description_markdown: [
            "Std type error:",
            "```rust",
            'pub fn bad_std() { let _x: u8 = "a"; }',
            "```",
          ].join("\n"),
        },
      },
    },
    {
      id: "L1-4",
      type: "article",
      data: {
        lesson_id: "L1-4",
        title: "L1-4",
        article: {
          description_markdown: [
            "Mixed E0425 + E0308:",
            "```rust",
            'pub fn mixed(_k: Pubkey) -> u8 { "a" }',
            "```",
          ].join("\n"),
        },
      },
    },
  ]);

  try {
    const rAnchor = verifyLesson(tmp, "demo", "L1-1", false);
    const cAnchor = rAnchor.checks.find((c) => c.id === "md_article_1_rust");
    assert.equal(cAnchor?.status, "not_run");
    assert.equal(rAnchor.passed, true);

    const rItemLet = verifyLesson(tmp, "demo", "L1-2", false);
    const cItemLet = rItemLet.checks.find((c) => c.id === "md_article_1_rust");
    const rStdType = verifyLesson(tmp, "demo", "L1-3", false);
    const cStdType = rStdType.checks.find((c) => c.id === "md_article_1_rust");
    const rMixed = verifyLesson(tmp, "demo", "L1-4", false);
    const cMixed = rMixed.checks.find((c) => c.id === "md_article_1_rust");

    if (cAnchor?.detail.includes("thiếu rustc")) {
      assert.equal(cItemLet?.status, "not_run");
      assert.equal(cStdType?.status, "not_run");
      assert.equal(cMixed?.status, "not_run");
    } else {
      assert.match(cAnchor?.detail ?? "", /account/);
      assert.match(cAnchor?.detail ?? "", /Pubkey/);
      assert.equal(cItemLet?.status, "fail");
      assert.equal(rItemLet.passed, false);
      assert.equal(cStdType?.status, "fail");
      assert.equal(rStdType.passed, false);
      assert.equal(cMixed?.status, "fail");
      assert.equal(rMixed.passed, false);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("T6: sản xuất khóa theo phase — bundle, merge, trùng id, final_assignment, runCourse, phase-done & status", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-t6-phased-"));
  const slug = "demo-phased";
  const courseDir = path.join(tmp, ".course-runs", slug);

  try {
    createMinimalSkillRepo(tmp);
    const skillScripts = path.join(tmp, ".claude", "skills", "course-author", "scripts");
    const realScripts = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts");
    for (const s of ["curriculum-lint.mjs", "review-lint.mjs", "labels.mjs", "course-digest.mjs", "code-blocks.mjs"]) {
      const src = path.join(realScripts, s);
      if (fs.existsSync(src)) fs.copyFileSync(src, path.join(skillScripts, s));
    }
    fs.mkdirSync(path.join(tmp, "src", "locales", "vi"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "src", "locales", "vi", "courses.json"),
      JSON.stringify({ learning: { formats: { article: "Bài đọc", quiz: "Trắc nghiệm" } } }),
    );
    fs.mkdirSync(path.join(tmp, ".course-plan", "paths"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });

    const phases = [
      {
        id: "p1",
        title: "Phase Một",
        goal: "Làm chủ nền tảng",
        topics: [
          {
            id: "t1",
            title: "Chủ đề Phase Một Duy Nhất",
            mark: "essential",
            sources: ["https://example.com/t1"],
          },
        ],
      },
      {
        id: "p2",
        title: "Phase Hai",
        goal: "Hoàn thành sản phẩm cuối",
        topics: [
          {
            id: "t2",
            title: "Chủ đề Phase Hai Riêng Biệt",
            mark: "essential",
            sources: ["https://example.com/t2"],
          },
        ],
      },
    ];

    fs.writeFileSync(
      path.join(tmp, ".course-plan", "paths", `${slug}.json`),
      JSON.stringify({ slug, phases }),
    );

    fs.writeFileSync(
      path.join(courseDir, "handoff.json"),
      JSON.stringify({
        slug,
        title: "Khóa Phased",
        audience: "Dev",
        level: "beginner",
        mental_models: ["Mô hình một", "Mô hình hai"],
        phases,
      }),
    );

    const backlogFile = path.join(tmp, ".course-plan", "backlog.json");
    const saveBacklog = (status: string, produced: string[]) => {
      fs.writeFileSync(
        backlogFile,
        JSON.stringify({
          focus: { paths: [slug] },
          proposals: [
            {
              slug,
              map: slug,
              title: "Khóa Phased",
              status,
              added_on: "2026-11-23",
              decided_on: status === "open" ? null : "2026-11-23",
              produced_phases: produced,
            },
          ],
        }),
      );
    };

    // 1. Thiếu proposal trong backlog -> mọi bước theo phase báo lỗi, không gọi provider
    saveBacklog("chosen", []);
    fs.writeFileSync(backlogFile, JSON.stringify({ proposals: [] }));
    let executeCalled = 0;
    const baseOpts: RunOptions = {
      dry_run: true,
      max_cycles: 3,
      timeout_secs: 60,
      force: false,
      execute: async () => {
        executeCalled += 1;
        return { provider: "mock", model: "m", raw_output: "{}", parsed_json: {}, tokens: 10, duration_ms: 5 };
      },
    };
    await assert.rejects(
      () => runCourseStep(tmp, slug, "research", baseOpts),
      /Backlog không có đề xuất/,
    );
    assert.throws(() => completeCoursePhase(tmp, slug), /Backlog không có đề xuất/);
    assert.equal(executeCalled, 0);

    // 2. Có proposal ở phase 1 -> dry-run research bundle chỉ chứa topic của p1, không chứa p2
    saveBacklog("chosen", []);
    fs.writeFileSync(
      path.join(courseDir, "brief.json"),
      JSON.stringify({ status: "ready", code_language: null, mental_models: ["Mô hình một", "Mô hình hai"] }),
    );
    const resDry = await runCourseStep(tmp, slug, "research", baseOpts);
    assert.equal(resDry.dry_run, true);
    const resBundle = fs.readFileSync(resDry.written_files[0], "utf8");
    assert.ok(resBundle.includes("Chủ đề Phase Một Duy Nhất"));
    assert.ok(!resBundle.includes("Chủ đề Phase Hai Riêng Biệt"));

    // 3. Chạy research phase 1 thật (mock provider) -> ghi research/p1.json + gộp research.json có phase_id
    const resP1Out = await runCourseStep(tmp, slug, "research", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 100,
        duration_ms: 20,
        parsed_json: {
          status: "ready",
          sources: [{ source_id: "S01", url: "https://example.com/t1", title: "Src 1", type: "official", access: "read" }],
          topics: [{ topic_id: "T01", title: "Topic 1", key_points: [{ text: "Ý 1", source_ids: ["S01"] }] }],
          prerequisites: ["Kiến thức A"],
          misconceptions: [{ topic_id: "T01", wrong: "Sai", correct: "Đúng", source_ids: ["S01"] }],
          tool_versions: [],
          setup_steps: [],
          stack_choice: { tools: [{ tool_type: "cli", selected: "node" }] },
          videos: [],
          open_questions: [],
          missing: [],
        },
      }),
    });
    assert.equal(resP1Out.result, "ok");
    assert.ok(fs.existsSync(path.join(courseDir, "research", "p1.json")));
    const mergedRes1 = JSON.parse(fs.readFileSync(path.join(courseDir, "research.json"), "utf8"));
    assert.equal(mergedRes1.sources[0].phase_id, "p1");
    assert.equal(mergedRes1.topics[0].phase_id, "p1");
    assert.equal(mergedRes1.misconceptions[0].phase_id, "p1");

    // 4. Dry-run curriculum p1 -> chỉ chứa p1 + is_last_phase=false, không chứa p2
    const currDry = await runCourseStep(tmp, slug, "curriculum", baseOpts);
    const currBundle = fs.readFileSync(currDry.written_files[0], "utf8");
    assert.ok(currBundle.includes("Chủ đề Phase Một Duy Nhất"));
    assert.ok(!currBundle.includes("Chủ đề Phase Hai Riêng Biệt"));
    assert.ok(currBundle.includes("is_last_phase=false"));

    // 5. Phase không cuối trả final_assignment khác null -> cần_sửa
    const currP1BadFa = await runCourseStep(tmp, slug, "curriculum", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 100,
        duration_ms: 20,
        parsed_json: {
          curriculum: {
            outcomes: [{ outcome_id: "O1", text: "Kiểm tra ý 1", check_lesson_ids: ["L1-2"] }],
            modules: [
              {
                module_id: "M1",
                title: "Phân tích mô hình đầu tiên",
                model_ref: "Mô hình một",
                mental_model: "Mô hình con một",
                lessons: [
                  { lesson_id: "L1-1", title: "Quan sát hiện tượng đầu", type: "article" },
                  { lesson_id: "L1-2", title: "Kiểm tra kết quả đầu", type: "quiz" },
                ],
              },
            ],
            unused_primary_videos: [],
            no_video_reason: null,
            no_code_reason: null,
            missing: [],
          },
          final_assignment: { title: "Không được phép có ở p1" },
          frame_md: null,
        },
      }),
    });
    assert.equal(currP1BadFa.result, "cần_sửa");
    assert.ok(currP1BadFa.lint_problems.some((p) => p.includes("final_assignment")));
    assert.equal(fs.existsSync(path.join(courseDir, "final_assignment.json")), false);

    // 6. Chạy lại curriculum p1 với final_assignment: null -> gộp thành công, phase giữa pass lint
    const currP1Ok = await runCourseStep(tmp, slug, "curriculum", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 100,
        duration_ms: 20,
        parsed_json: {
          curriculum: {
            outcomes: [{ outcome_id: "O1", text: "Kiểm tra ý 1", check_lesson_ids: ["L1-2"] }],
            modules: [
              {
                module_id: "M1",
                title: "Phân tích mô hình đầu tiên",
                model_ref: "Mô hình một",
                mental_model: "Mô hình con một",
                lessons: [
                  { lesson_id: "L1-1", title: "Quan sát hiện tượng đầu", type: "article" },
                  { lesson_id: "L1-2", title: "Kiểm tra kết quả đầu", type: "quiz" },
                ],
              },
            ],
            unused_primary_videos: [],
            no_video_reason: null,
            no_code_reason: null,
            missing: [],
          },
          final_assignment: null,
          frame_md: null,
        },
      }),
    });
    assert.equal(currP1Ok.result, "ok");
    const mergedCurr1 = JSON.parse(fs.readFileSync(path.join(courseDir, "curriculum.json"), "utf8"));
    assert.equal(mergedCurr1.modules.length, 1);
    assert.equal(mergedCurr1.modules[0].phase_id, "p1");

    // 7. Gate kiểm chứng của phase-done + curriculum-review.p1 + course-review.p1
    // Thiếu tất cả 3 gate -> không ghi backlog
    let pdRes = completeCoursePhase(tmp, slug);
    assert.equal(pdRes.ok, false);
    assert.equal(pdRes.missing_gates.length, 3);
    assert.deepEqual(JSON.parse(fs.readFileSync(backlogFile, "utf8")).proposals[0].produced_phases, []);

    const currRevChecks = [
      "alignment",
      "outcome_coverage",
      "learning_flow",
      "practice_and_feedback",
      "review_and_application",
      "final_assignment",
      "sources_by_topic",
      "platform_formats",
    ].map((c) => ({ criterion: c, result: "ok", basis: "đạt trong phase", refs: ["M1"] }));
    const rev1Out = await runCourseStep(tmp, slug, "curriculum-review", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 50,
        duration_ms: 10,
        parsed_json: { verdict: "pass", checks: currRevChecks, issues: [], needs_research: [] },
      }),
    });
    assert.equal(rev1Out.result, "đạt");
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "curriculum.p1.json")));
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "curriculum.p1.r1.json")));

    // Còn thiếu Gate 2 (lessons) & Gate 3 (course-review) -> vẫn fail
    pdRes = completeCoursePhase(tmp, slug);
    assert.equal(pdRes.ok, false);
    assert.ok(pdRes.missing_gates.some((g) => g.includes("Gate 2")));
    assert.ok(pdRes.missing_gates.some((g) => g.includes("Gate 3")));

    // runCourse (dry-run) ở p1 chọn đủ L1-1, L1-2 trước khi viết bài
    const rcP1Dry = await runCourse(tmp, slug, undefined, baseOpts);
    assert.deepEqual(
      rcP1Dry.processed.map((p) => p.lesson_id),
      ["L1-1", "L1-2"],
    );

    // Viết đạt L1-1, L1-2 -> Gate 2 đạt
    for (const lid of ["L1-1", "L1-2"]) {
      const isQuiz = lid === "L1-2";
      fs.writeFileSync(
        path.join(courseDir, "lessons", `${lid}.json`),
        JSON.stringify(
          isQuiz
            ? {
                lesson_id: lid,
                title: "Kiểm tra kết quả đầu",
                quiz: { questions: [{ prompt: "Câu hỏi?", options: [{ text: "A" }, { text: "B" }], correct_index: 0 }] },
              }
            : {
                lesson_id: lid,
                title: "Quan sát hiện tượng đầu",
                article: { description_markdown: "## Khái niệm\nNội dung ngắn gọn" },
              },
        ),
      );
      fs.writeFileSync(
        path.join(courseDir, "reviews", `${lid}.json`),
        JSON.stringify(makePassReview(isQuiz ? "quiz" : "article")),
      );
    }

    // Thiếu Gate 3 -> status hiển thị đúng, phase-done vẫn fail Gate 3
    const statusBeforeGate3 = inspectCourse(tmp, courseDir, false);
    assert.equal(statusBeforeGate3.phase?.current_phase?.id, "p1");
    assert.equal(statusBeforeGate3.phase?.phases_done, 0);
    assert.equal(statusBeforeGate3.phase?.phases_total, 2);
    assert.equal(statusBeforeGate3.phase?.gates?.curriculum_review, "đạt");
    assert.equal(statusBeforeGate3.phase?.gates?.lessons, "đạt");
    assert.equal(statusBeforeGate3.phase?.gates?.course_review, "chưa_chạy");

    pdRes = completeCoursePhase(tmp, slug);
    assert.equal(pdRes.ok, false);
    assert.equal(pdRes.missing_gates.length, 1);
    assert.ok(pdRes.missing_gates[0].includes("Gate 3"));

    // Chạy course-review p1 -> đạt -> phase-done p1 thành công -> sang p2!
    const courseRevChecks = [
      "terminology_consistency",
      "cross_lesson_contradiction",
      "recall_validity",
      "no_duplicate_teaching",
      "concept_order",
    ].map((c) => ({ criterion: c, result: "ok", basis: "nhất quán", refs: ["L1-1"], verified_by: "reasoning" }));
    const crP1 = await runCourseStep(tmp, slug, "course-review", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 50,
        duration_ms: 10,
        parsed_json: { verdict: "pass", checks: courseRevChecks, issues: [] },
      }),
    });
    assert.equal(crP1.result, "đạt");
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "course.p1.json")));

    pdRes = completeCoursePhase(tmp, slug);
    assert.equal(pdRes.ok, true);
    assert.equal(pdRes.phase_id, "p1");
    assert.equal(pdRes.next_phase?.id, "p2");
    assert.equal(pdRes.all_done, false);
    assert.deepEqual(JSON.parse(fs.readFileSync(backlogFile, "utf8")).proposals[0].produced_phases, ["p1"]);

    // 8. Phase 2: dry-run research bundle phải có S01/T01 trong ID đã dùng & chỉ chứa topic của p2
    const resDryP2 = await runCourseStep(tmp, slug, "research", baseOpts);
    const resBundleP2 = fs.readFileSync(resDryP2.written_files[0], "utf8");
    assert.ok(resBundleP2.includes("Chủ đề Phase Hai Riêng Biệt"));
    assert.ok(!resBundleP2.includes("Chủ đề Phase Một Duy Nhất"));
    assert.ok(resBundleP2.includes('"S01"'));
    assert.ok(resBundleP2.includes('"T01"'));

    // Trùng ID khi gộp research p2 (cố tình trả S01 trùng với p1) -> cần_sửa và KHÔNG ghi đè research.json
    const beforeMergedRes = fs.readFileSync(path.join(courseDir, "research.json"), "utf8");
    const dupResP2 = await runCourseStep(tmp, slug, "research", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 50,
        duration_ms: 10,
        parsed_json: {
          status: "needs_research",
          sources: [{ source_id: "S01", url: "https://example.com/t2", title: "Dup", type: "official", access: "read" }],
          topics: [{ topic_id: "T02", title: "Topic 2", key_points: [{ text: "Ý 2", source_ids: ["S01"] }] }],
          prerequisites: ["Kiến thức A", "Kiến thức B"],
          misconceptions: [],
          tool_versions: [],
          setup_steps: [],
          stack_choice: { tools: [] },
          videos: [],
          open_questions: [],
          missing: ["Cần thêm nguồn"],
        },
      }),
    });
    assert.equal(dupResP2.result, "cần_sửa");
    assert.ok(dupResP2.lint_problems.some((p) => p.includes("source_id") && p.includes("S01")));
    assert.equal(fs.readFileSync(path.join(courseDir, "research.json"), "utf8"), beforeMergedRes);

    // Chạy lại research p2 với S02 hợp lệ -> p1 không đổi, gộp chuẩn, status="needs_research", prerequisites khử trùng
    const p1ResSnapshot = fs.readFileSync(path.join(courseDir, "research", "p1.json"), "utf8");
    const okResP2 = await runCourseStep(tmp, slug, "research", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 50,
        duration_ms: 10,
        parsed_json: {
          status: "needs_research",
          sources: [{ source_id: "S02", url: "https://example.com/t2", title: "Src 2", type: "official", access: "read" }],
          topics: [{ topic_id: "T02", title: "Topic 2", key_points: [{ text: "Ý 2", source_ids: ["S02"] }] }],
          prerequisites: ["Kiến thức A", "Kiến thức B"],
          misconceptions: [],
          tool_versions: [],
          setup_steps: [],
          stack_choice: { tools: [] },
          videos: [],
          open_questions: [],
          missing: ["Cần thêm nguồn"],
        },
      }),
    });
    assert.equal(okResP2.result, "ok");
    assert.equal(fs.readFileSync(path.join(courseDir, "research", "p1.json"), "utf8"), p1ResSnapshot);
    const mergedRes2 = JSON.parse(fs.readFileSync(path.join(courseDir, "research.json"), "utf8"));
    assert.equal(mergedRes2.status, "needs_research");
    assert.deepEqual(mergedRes2.prerequisites, ["Kiến thức A", "Kiến thức B"]);
    assert.deepEqual(mergedRes2.sources.map((s: { source_id: string; phase_id: string }) => `${s.source_id}:${s.phase_id}`), ["S01:p1", "S02:p2"]);

    // 9. Dry-run curriculum p2: chứa ID đã dùng M1/L1-1/O1, is_last_phase=true
    const currDryP2 = await runCourseStep(tmp, slug, "curriculum", baseOpts);
    const currBundleP2 = fs.readFileSync(currDryP2.written_files[0], "utf8");
    assert.ok(currBundleP2.includes("is_last_phase=true"));
    assert.ok(currBundleP2.includes('"M1"'));
    assert.ok(currBundleP2.includes('"L1-1"'));
    assert.ok(currBundleP2.includes('"O1"'));

    // Phase cuối thiếu final_assignment -> cần_sửa
    const missingFaP2 = await runCourseStep(tmp, slug, "curriculum", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 50,
        duration_ms: 10,
        parsed_json: {
          curriculum: {
            outcomes: [{ outcome_id: "O2", text: "Kiểm tra ý 2", check_lesson_ids: ["L2-1"] }],
            modules: [
              {
                module_id: "M2",
                title: "Ứng dụng mô hình thứ hai",
                model_ref: "Mô hình hai",
                mental_model: "Mô hình con hai",
                lessons: [{ lesson_id: "L2-1", title: "Bài kiểm cuối", type: "article" }],
              },
            ],
            unused_primary_videos: [],
            no_video_reason: "Không cần video cho phần tổng hợp",
            no_code_reason: null,
            missing: [],
          },
          final_assignment: null,
          frame_md: null,
        },
      }),
    });
    assert.equal(missingFaP2.result, "cần_sửa");
    assert.ok(missingFaP2.lint_problems.some((p) => p.includes("final_assignment")));

    // Phase cuối đầy đủ final_assignment -> gộp ok + ghi final_assignment.json + runCourse chỉ lấy bài của p2
    const okCurrP2 = await runCourseStep(tmp, slug, "curriculum", {
      ...baseOpts,
      dry_run: false,
      execute: async () => ({
        provider: "mock",
        model: "m",
        raw_output: "{}",
        tokens: 50,
        duration_ms: 10,
        parsed_json: {
          curriculum: {
            outcomes: [{ outcome_id: "O2", text: "Kiểm tra ý 2", check_lesson_ids: ["L2-1"] }],
            modules: [
              {
                module_id: "M2",
                title: "Ứng dụng mô hình thứ hai",
                model_ref: "Mô hình hai",
                mental_model: "Mô hình con hai",
                lessons: [{ lesson_id: "L2-1", title: "Bài kiểm cuối", type: "article" }],
              },
            ],
            unused_primary_videos: [],
            no_video_reason: "Không có video đạt tiêu chí primary",
            no_code_reason: null,
            missing: [],
          },
          final_assignment: { title: "Đồ án cuối khóa", criteria: ["Đủ tiêu chí"], fields: ["github_url", "notes"], outcome_ids: ["O2"] },
          frame_md: null,
        },
      }),
    });
    assert.equal(okCurrP2.result, "ok");
    assert.ok(fs.existsSync(path.join(courseDir, "final_assignment.json")));

    // runCourse (dry-run) ở p2 chỉ chọn L2-1 (bỏ qua L1-1, L1-2 dù force: true!)
    const rcP2 = await runCourse(tmp, slug, undefined, { ...baseOpts, force: true });
    assert.deepEqual(rcP2.processed.map((p) => p.lesson_id), ["L2-1"]);
    // Ghi L2-1 đạt + review p2 pass -> phase-done p2 -> proposal chuyển produced!
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L2-1.json"),
      JSON.stringify({ lesson_id: "L2-1", title: "Bài kiểm cuối", article: { description_markdown: "## Tổng hợp\nXong" } }),
    );
    fs.writeFileSync(path.join(courseDir, "reviews", "L2-1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(path.join(courseDir, "reviews", "curriculum.p2.json"), JSON.stringify({ verdict: "pass", checks: currRevChecks, issues: [] }));
    fs.writeFileSync(path.join(courseDir, "reviews", "course.p2.json"), JSON.stringify({ verdict: "pass", checks: courseRevChecks, issues: [] }));

    const pdFinal = completeCoursePhase(tmp, slug);
    assert.equal(pdFinal.ok, true);
    assert.equal(pdFinal.phase_id, "p2");
    assert.equal(pdFinal.all_done, true);
    assert.equal(pdFinal.next_phase, null);
    const finalProp = JSON.parse(fs.readFileSync(backlogFile, "utf8")).proposals[0];
    assert.deepEqual(finalProp.produced_phases, ["p1", "p2"]);
    assert.equal(finalProp.status, "produced");

    // 10. Đã xong mọi phase -> research/curriculum/phase-done đều báo lỗi không chạy child
    const doneState = resolveCoursePhaseState(tmp, slug);
    assert.equal(doneState.mode, "phased");
    if (doneState.mode === "phased") assert.equal(doneState.all_done, true);
    await assert.rejects(() => runCourseStep(tmp, slug, "research", baseOpts), /đã xong mọi phase/);
    assert.throws(() => completeCoursePhase(tmp, slug), /đã xong mọi phase/);
    assert.equal(executeCalled, 0);

    // Xác nhận helper mergeCurriculumPhases phát hiện trùng outcome_id/module_id/lesson_id
    fs.writeFileSync(
      path.join(courseDir, "curriculum", "p2.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Trùng" }],
        modules: [{ module_id: "M1", title: "Trùng", lessons: [{ lesson_id: "L1-1", title: "Trùng" }] }],
      }),
    );
    const dupMerge = mergeCurriculumPhases(courseDir, phases);
    assert.equal(dupMerge.ok, false);
    assert.ok(dupMerge.problems.some((p) => p.includes("outcome_id") && p.includes("O1")));
    assert.ok(dupMerge.problems.some((p) => p.includes("module_id") && p.includes("M1")));
    assert.ok(dupMerge.problems.some((p) => p.includes("lesson_id") && p.includes("L1-1")));
    assert.equal(mergeResearchPhases(courseDir, phases).ok, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

function readAllowedToolsFlag(args: readonly string[]): string[] {
  const idx = args.indexOf("--allowedTools");
  assert.ok(idx >= 0 && args[idx + 1], `Thiếu --allowedTools trong args: ${args.join(" ")}`);
  return args[idx + 1].split(",").map((s) => s.trim()).filter(Boolean);
}

test("T8a: buildClaudeArgs enforces per-step allowlist, keeps disallowedTools, and never passes bare Bash", () => {
  const researchArgs = buildClaudeArgs({ model: "haiku", effort: "medium" }, "research");
  assert.ok(researchArgs.includes("--permission-mode"));
  assert.equal(researchArgs[researchArgs.indexOf("--permission-mode") + 1], "dontAsk");
  assert.equal(
    researchArgs[researchArgs.indexOf("--disallowedTools") + 1],
    "Edit,Write,MultiEdit,NotebookEdit",
  );
  const researchTools = readAllowedToolsFlag(researchArgs);
  assert.deepEqual(researchTools, [
    "Read",
    "Glob",
    "Grep",
    "WebFetch",
    "WebSearch",
    "Bash(deno run -A --no-config scripts/studio/youtube-search.ts:*)",
    "Bash(deno run -A --no-config scripts/studio/youtube-captions.ts:*)",
  ]);
  assert.ok(!researchTools.includes("Bash"));

  const lessonArgs = buildClaudeArgs({ model: "haiku", effort: "xhigh" }, "lesson");
  const lessonTools = readAllowedToolsFlag(lessonArgs);
  assert.deepEqual(lessonTools, [
    "Read",
    "Glob",
    "Grep",
    "Bash(deno run -A --no-config scripts/studio/youtube-captions.ts:*)",
  ]);
  assert.deepEqual(
    readAllowedToolsFlag(buildClaudeArgs({ model: "haiku" }, "lesson:quiz")),
    lessonTools,
  );
  assert.ok(!lessonTools.includes("Bash"));

  for (const stepKey of ["lesson-review", "curriculum", "curriculum-review", "course-review"]) {
    const tools = readAllowedToolsFlag(buildClaudeArgs({ model: "sonnet" }, stepKey));
    assert.deepEqual(tools, ["Read", "Glob", "Grep"], `Sai tool ở bước ${stepKey}`);
  }

  const briefTools = readAllowedToolsFlag(buildClaudeArgs({ model: "haiku", effort: "low" }, "brief"));
  assert.deepEqual(briefTools, ["Read", "Glob", "Grep", "WebFetch", "WebSearch"]);
  assert.deepEqual(getStepCapability("brief", { hasHandoff: true }).required, []);
  assert.deepEqual(getStepCapability("brief", { hasHandoff: false }).required, ["WebFetch", "WebSearch"]);
});

test("T8a: parseClaudeJsonOutput and classifyPermissionDenials handle required, write-only, and missing cases", () => {
  // 1. Denied required tool (WebFetch & youtube-search Bash) on research -> blocking
  const deniedResearch = JSON.stringify({
    result: JSON.stringify({ status: "needs_research" }),
    usage: { input_tokens: 10, output_tokens: 20 },
    permission_denials: [
      { tool_name: "WebFetch", tool_input: { url: "https://example.com" } },
      {
        tool_name: "Bash",
        tool_input: { command: "deno run -A --no-config scripts/studio/youtube-search.ts --query test" },
      },
    ],
  });
  const parsedDenied = parseClaudeJsonOutput(deniedResearch, "research");
  assert.equal(parsedDenied.tokens, 30);
  assert.deepEqual(parsedDenied.permissionDenials.deniedTools, ["WebFetch", "Bash"]);
  assert.deepEqual(parsedDenied.permissionDenials.blockingDenied, ["WebFetch", "Bash"]);

  // 2. Denied write tool (Write / Edit) -> logged only, not blocking
  const deniedWrite = JSON.stringify({
    result: JSON.stringify({ ok: true }),
    permission_denials: [
      { tool_name: "Write", tool_input: { file_path: "foo.json" } },
      { tool_name: "Edit", tool_input: { file_path: "bar.json" } },
    ],
  });
  const parsedWrite = parseClaudeJsonOutput(deniedWrite, "lesson-review");
  assert.deepEqual(parsedWrite.permissionDenials.deniedTools, ["Write", "Edit"]);
  assert.deepEqual(parsedWrite.permissionDenials.blockingDenied, []);
  assert.deepEqual(parsedWrite.permissionDenials.infoDenied, ["Write", "Edit"]);

  // 3. Missing permission_denials field -> empty arrays, no crash
  const missingField = JSON.stringify({ result: '{"ok":true}' });
  const parsedMissing = parseClaudeJsonOutput(missingField, "curriculum");
  assert.deepEqual(parsedMissing.permissionDenials.deniedTools, []);
  assert.deepEqual(parsedMissing.permissionDenials.blockingDenied, []);
  assert.deepEqual(classifyPermissionDenials(undefined, "curriculum").deniedTools, []);
});

test("T8a: blocks litellm and codex before calling for research/brief-without-handoff, allows brief with handoff", async () => {
  let requests = 0;
  const server = http.createServer((_req, res) => {
    requests += 1;
    res.setHeader("Content-Type", "application/json");
    res.end(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify({ metadata: { risks: [] }, brief: { status: "ready" } }) } }],
        usage: { total_tokens: 42 },
      }),
    );
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const litellmUrl = `http://127.0.0.1:${addr.port}`;

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-cap-"));
  try {
    createMinimalSkillRepo(tmp);
    const slug = "cap-demo";
    const courseDir = path.join(tmp, ".course-runs", slug);
    fs.mkdirSync(courseDir, { recursive: true });
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ status: "ready" }));

    const profileLite = defaultAgentProfile();
    profileLite.litellm_url = litellmUrl;
    profileLite.steps.research = { provider: "litellm", model: "claude-sonnet" };
    profileLite.steps.brief = { provider: "litellm", model: "claude-sonnet" };

    // Research via litellm -> blocked before HTTP request
    await assert.rejects(
      () => executeWithProfile(profileLite, "research", tmp, "prompt", 5_000),
      (err: { message?: string }) =>
        /Provider 'litellm' không đáp ứng capability/.test(err.message ?? ""),
    );
    assert.equal(requests, 0);

    // Research via codex -> blocked before invoking CLI
    const profileCodex = defaultAgentProfile();
    profileCodex.steps.research = { provider: "codex", model: "gpt-6-luna" };
    await assert.rejects(
      () => executeWithProfile(profileCodex, "research", tmp, "prompt", 5_000),
      (err: { message?: string }) =>
        /Provider 'codex' không đáp ứng capability/.test(err.message ?? ""),
    );

    // Fallback litellm on research -> blocked too
    const profileFallback = defaultAgentProfile();
    profileFallback.litellm_url = litellmUrl;
    profileFallback.fallback = {
      enabled: true,
      provider: "litellm",
      model: "claude-sonnet",
      on_rate_limit: false,
    };
    profileFallback.steps.research = { provider: "codex", model: "gpt-6-luna" };
    await assert.rejects(
      () => executeWithProfile(profileFallback, "research", tmp, "prompt", 5_000),
      (err: { message?: string }) =>
        /Provider 'litellm' không đáp ứng capability/.test(err.message ?? ""),
    );
    assert.equal(requests, 0);

    // Brief WITHOUT handoff.json via litellm -> blocked before HTTP request
    saveProfile(tmp, slug, profileLite, { includeDefaults: true });
    await assert.rejects(
      () =>
        runCourseStep(tmp, slug, "brief", {
          dry_run: false,
          max_cycles: 3,
          timeout_secs: 10,
          force: false,
        }),
      /Provider 'litellm' không đáp ứng capability/,
    );
    assert.equal(requests, 0);
    assert.ok(!fs.existsSync(path.join(courseDir, "metadata.json")));

    // Brief WITH handoff.json via litellm -> allowed and reaches mock server
    fs.writeFileSync(path.join(courseDir, "handoff.json"), JSON.stringify({ slug }));
    const briefOk = await runCourseStep(tmp, slug, "brief", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
    });
    assert.equal(briefOk.result, "ok");
    assert.equal(requests, 1);
    assert.ok(fs.existsSync(path.join(courseDir, "metadata.json")));

    // Simulated permission_denials in orchestrator: logs permission_denials and refuses writing file on error
    const logTestSlug = "denial-log-demo";
    const logCourseDir = path.join(tmp, ".course-runs", logTestSlug);
    fs.mkdirSync(logCourseDir, { recursive: true });
    fs.writeFileSync(path.join(logCourseDir, "brief.json"), JSON.stringify({ status: "ready" }));

    await assert.rejects(() =>
      runCourseStep(tmp, logTestSlug, "research", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 10,
        force: false,
        execute: async (_p, _k, _c, _pr, _t, hooks) => {
          hooks?.onAttemptStart?.({ provider: "claude", model: "haiku" });
          const err = {
            message: "Tool được cấp/bắt buộc bị từ chối ở bước 'research': WebFetch.",
            is_rate_limit: false,
            permission_denials: ["WebFetch"],
          };
          hooks?.onAttemptError?.({ provider: "claude", model: "haiku" }, err);
          throw err;
        },
      }),
    );
    assert.ok(!fs.existsSync(path.join(logCourseDir, "research.json")));
    const logLines = fs
      .readFileSync(path.join(logCourseDir, "run-log.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event?: string; result?: string; permission_denials?: string[] });
    const errEnd = logLines.find((e) => e.event === "end" && e.result === "error");
    assert.deepEqual(errEnd?.permission_denials, ["WebFetch"]);

    // Non-blocking write denial -> recorded in outcome + run-log.jsonl and phase file written
    const okStep = await runCourseStep(tmp, logTestSlug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async () => ({
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: { status: "ready", sources: [], topics: [] },
        tokens: 15,
        duration_ms: 5,
        permission_denials: ["Write"],
      }),
    });
    assert.deepEqual(okStep.permission_denials, ["Write"]);
    const allLines = fs
      .readFileSync(path.join(logCourseDir, "run-log.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event?: string; result?: string; permission_denials?: string[] });
    const okEnd = allLines.find((e) => e.event === "end" && e.result === "ok");
    assert.deepEqual(okEnd?.permission_denials, ["Write"]);
  } finally {
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("T8a: cm verify runs diagram-lint, fails gate on blocking errors, and passes on layout hints only", () => {
  // Unit check of parseDiagramLintOutput without relying on exit code
  const parsedMixed = parseDiagramLintOutput(
    [
      "lessons/L1-1.json · d1: ",
      '  - nhãn "gửi" đè lên node n2; đổi route hoặc vị trí node',
      '  - node "B" đứng một mình ở hàng 1 chỉ vì rơi thẳng xuống từ "A"; đặt nó cùng hàng, ngay bên phải "A" (cột 1, hàng 0) để bỏ hẳn một hàng',
    ].join("\n"),
    "",
    false,
  );
  assert.deepEqual(parsedMixed.blocking, ['d1: nhãn "gửi" đè lên node n2; đổi route hoặc vị trí node']);
  assert.equal(parsedMixed.hints.length, 1);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-diagram-verify-"));
  try {
    createMinimalSkillRepo(tmp);
    // Link scripts/ and supabase/ so real deno diagram-lint.ts executes against temp lessons
    fs.symlinkSync(path.join(REPO_ROOT, "scripts"), path.join(tmp, "scripts"), "junction");
    fs.symlinkSync(path.join(REPO_ROOT, "supabase"), path.join(tmp, "supabase"), "junction");

    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            lessons: [
              { lesson_id: "L1-1", title: "Sơ đồ lỗi chặn", type: "article" },
              { lesson_id: "L1-2", title: "Sơ đồ gợi ý bố cục", type: "article" },
            ],
          },
        ],
      }),
    );

    // L1-1: blocking diagram error (two nodes in the same cell (0,0))
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Sơ đồ lỗi chặn",
        article: {
          description_markdown: "Xem ![sơ đồ](diagram:d_block).",
          diagrams: [
            {
              id: "d_block",
              alt: "Hai node trùng ô",
              nodes: [
                { id: "a", label: "Node A", col: 0, row: 0 },
                { id: "b", label: "Node B", col: 0, row: 0 },
              ],
              edges: [{ from: "a", to: "b", label: "gọi", route: "straight", style: "solid", crossed: false }],
            },
          ],
        },
      }),
    );

    // L1-2: valid drawability, triggers ONLY layoutIssues (exit 1 in diagram-lint.ts!)
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-2.json"),
      JSON.stringify({
        lesson_id: "L1-2",
        title: "Sơ đồ gợi ý bố cục",
        article: {
          description_markdown: "Xem ![sơ đồ](diagram:d_hint).",
          diagrams: [
            {
              id: "d_hint",
              alt: "Node lá rớt xuống hàng 1",
              nodes: [
                { id: "a", label: "Client", col: 0, row: 0 },
                { id: "b", label: "Server", col: 0, row: 1 },
              ],
              edges: [{ from: "a", to: "b", label: "gọi", route: "straight", style: "solid", crossed: false }],
            },
          ],
        },
      }),
    );

    const repBlock = verifyLesson(tmp, "demo", "L1-1", true);
    assert.equal(repBlock.passed, false);
    assert.ok(repBlock.diagram_problems.length > 0);
    assert.match(repBlock.diagram_problems[0], /hai node cùng ô/);
    assert.match(repBlock.verification_markdown, /## Diagram Lint/);
    assert.match(repBlock.verification_markdown, /status: fail — d_block: hai node cùng ô/);

    const repHint = verifyLesson(tmp, "demo", "L1-2", true);
    assert.equal(repHint.passed, true);
    assert.deepEqual(repHint.diagram_problems, []);
    assert.match(repHint.verification_markdown, /## Diagram Lint/);
    assert.match(repHint.verification_markdown, /gợi ý bố cục — d_hint:/);
    assert.doesNotMatch(repHint.verification_markdown, /## Diagram Lint[\s\S]*status:\s*fail/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("T8b: buildAgyArgs enforces step-scoped --settings, drops --dangerously-skip-permissions, and handles effort/model formatting", () => {
  const curriculumArgs = buildAgyArgs({ model: "gemini-4-hydrogen", effort: "high" }, "curriculum");
  assert.ok(!curriculumArgs.includes("--dangerously-skip-permissions"));
  assert.ok(!curriculumArgs.includes("-p"));
  assert.equal(curriculumArgs[curriculumArgs.indexOf("--model") + 1], "gemini-4-hydrogen");
  assert.equal(curriculumArgs[curriculumArgs.indexOf("--effort") + 1], "high");
  assert.equal(curriculumArgs[curriculumArgs.indexOf("--input-format") + 1], "stream-json");
  assert.equal(curriculumArgs[curriculumArgs.indexOf("--output-format") + 1], "stream-json");
  assert.match(curriculumArgs[curriculumArgs.indexOf("--settings") + 1], /agy-settings-readonly\.json$/);

  for (const roStep of ["curriculum-review", "lesson-review", "course-review"]) {
    const args = buildAgyArgs({ model: "gemini-4-hydrogen", effort: "medium" }, roStep);
    assert.match(args[args.indexOf("--settings") + 1], /agy-settings-readonly\.json$/);
  }
  const briefHandoffArgs = buildAgyArgs({ model: "gemini-4-hydrogen", effort: "medium" }, "brief", { hasHandoff: true });
  assert.match(briefHandoffArgs[briefHandoffArgs.indexOf("--settings") + 1], /agy-settings-readonly\.json$/);

  const lessonArgs = buildAgyArgs({ model: "gemini-4-hydrogen", effort: "high" }, "lesson:quiz");
  assert.match(lessonArgs[lessonArgs.indexOf("--settings") + 1], /agy-settings-lesson\.json$/);

  assert.equal(fs.existsSync(path.join(REPO_ROOT, "scripts/course-manager/agy-settings-research.json")), false);

  const suffixedArgs = buildAgyArgs({ model: "gemini-4-hydrogen-medium", effort: "medium" }, "curriculum");
  assert.ok(!suffixedArgs.includes("--effort"));

  assert.equal(resolveEffectiveAgyModel({ model: "gemini-4-hydrogen", effort: "high" }), "gemini-4-hydrogen-high");
  assert.equal(resolveEffectiveAgyModel({ model: "gemini-4-hydrogen-medium", effort: "medium" }), "gemini-4-hydrogen-medium");
  assert.equal(formatTargetModel({ provider: "agy", model: "gemini-4-hydrogen", effort: "medium" }), "gemini-4-hydrogen-medium");
  assert.equal(formatTargetModel({ provider: "claude", model: "sonnet", effort: "high" }), "sonnet");
});

test("V-03: agy-settings-lesson.json command(regex:...) allows valid youtube-captions flags and blocks shell injection chars", () => {
  const settingsPath = path.join(REPO_ROOT, "scripts/course-manager/agy-settings-lesson.json");
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as {
    permissions?: { allow?: string[] };
  };
  const cmdRule = (settings.permissions?.allow ?? []).find((r) => r.startsWith("command(regex:"));
  assert.ok(cmdRule, "Phải có rule command(regex:...) trong agy-settings-lesson.json");
  const pattern = cmdRule.slice("command(regex:".length, -1);
  const re = new RegExp(pattern);

  assert.equal(
    re.test('deno run -A --no-config scripts/studio/youtube-captions.ts --url "https://www.youtube.com/watch?v=Z8F6FvMrN4o" --outline'),
    true,
  );
  assert.equal(
    re.test('deno run -A --no-config scripts/studio/youtube-captions.ts --url "https://www.youtube.com/watch?v=Z8F6FvMrN4o" --range 120-480'),
    true,
  );

  for (const unsafe of [
    "deno run -A --no-config scripts/studio/youtube-captions.ts --url `node -e x`",
    "deno run -A --no-config scripts/studio/youtube-captions.ts --url $(whoami)",
    "deno run -A --no-config scripts/studio/youtube-captions.ts --url x; ls",
    "deno run -A --no-config scripts/studio/youtube-captions.ts --url x && ls",
    "deno run -A --no-config scripts/studio/youtube-captions.ts --url x | cat",
    "deno run -A --no-config scripts/studio/youtube-captions.ts --url x > out.txt",
    "deno run -A --no-config scripts/studio/youtube-captions.ts --url x\necho pwn",
  ]) {
    assert.equal(re.test(unsafe), false, `Regex không được phép khớp lệnh có metacharacter: ${unsafe}`);
  }
});

test("T8b (A.3): assertProviderSupportsStep blocks agy when WebFetch is required and allows non-WebFetch steps", async () => {
  assert.throws(
    () => assertProviderSupportsStep("agy", "research"),
    (err: unknown) => typeof err === "object" && err !== null && /WebFetch/.test(String((err as { message?: unknown }).message)),
  );
  assert.throws(
    () => assertProviderSupportsStep("agy", "brief", { hasHandoff: false }),
    (err: unknown) => typeof err === "object" && err !== null && /WebFetch/.test(String((err as { message?: unknown }).message)),
  );

  assert.doesNotThrow(() => assertProviderSupportsStep("agy", "brief", { hasHandoff: true }));
  for (const stepKey of ["curriculum", "curriculum-review", "lesson", "lesson:quiz", "lesson-review", "course-review"]) {
    assert.doesNotThrow(() => assertProviderSupportsStep("agy", stepKey));
  }

  const profile = defaultAgentProfile();
  profile.default_child = { provider: "agy", model: "gemini-4-hydrogen", effort: "medium" };
  profile.steps.research = { provider: "agy", model: "gemini-4-hydrogen", effort: "medium" };
  profile.steps.brief = { provider: "agy", model: "gemini-4-hydrogen", effort: "medium" };

  await assert.rejects(
    () => executeWithProfile(profile, "research", os.tmpdir(), "prompt", 1000, { hasHandoff: true }),
    (err: unknown) =>
      typeof err === "object" &&
      err !== null &&
      /Provider 'agy' không đáp ứng capability bắt buộc của bước 'research'/.test(String((err as { message?: unknown }).message)),
  );
  await assert.rejects(
    () => executeWithProfile(profile, "brief", os.tmpdir(), "prompt", 1000, { hasHandoff: false }),
    (err: unknown) =>
      typeof err === "object" &&
      err !== null &&
      /Provider 'agy' không đáp ứng capability bắt buộc của bước 'brief'/.test(String((err as { message?: unknown }).message)),
  );
});

test("T8b: parseAgyStreamOutput extracts stream-json response, usage tokens, and permission denials", () => {
  const okStream = [
    JSON.stringify({ event: "init", init: { model: "gemini-4-hydrogen" } }),
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "ERROR",
        step_type: "tool",
        tool_name: "edit_file",
        tool_info: { error: { message: 'permission check failed for write_file "foo.txt": Permission denied' } },
      },
    }),
    JSON.stringify({
      event: "result",
      result: {
        status: "SUCCESS",
        response: '{"verdict":"pass"}',
        usage: { input_tokens: 100, output_tokens: 25, total_tokens: 125 },
      },
    }),
  ].join("\n");

  const parsedOk = parseAgyStreamOutput(okStream, "", "lesson-review");
  assert.equal(parsedOk.rawText, '{"verdict":"pass"}');
  assert.equal(parsedOk.tokens, 125);
  assert.equal(parsedOk.resultError, null);
  assert.deepEqual(parsedOk.permissionDenials.infoDenied, ["edit_file"]);
  assert.deepEqual(parsedOk.permissionDenials.blockingDenied, []);

  const cmdDeniedStream = [
    JSON.stringify({
      event: "step_update",
      step_update: {
        step_index: 2,
        state: "ACTIVE",
        step_type: "tool",
        tool_name: "run_command",
        tool_info: { parameters: { CommandLine: "deno run -A --no-config scripts/studio/youtube-captions.ts --url https://youtu.be/abc --outline" } },
      },
    }),
    JSON.stringify({
      event: "step_update",
      step_update: { step_index: 2, state: "ERROR", step_type: "tool", tool_name: "run_command" },
    }),
    JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "" } }),
  ].join("\n");

  const parsedCmdDenied = parseAgyStreamOutput(
    cmdDeniedStream,
    'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
    "lesson",
  );
  assert.deepEqual(parsedCmdDenied.permissionDenials.blockingDenied, ["Bash"]);
});
