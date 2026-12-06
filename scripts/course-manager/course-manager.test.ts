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
  buildCliFailureError,
  classifyCapacityError,
  classifyPermissionDenials,
  errorKindOf,
  applyJsonPatch,
  executeWithProfile,
  extractJson,
  formatTargetModel,
  getStepCapability,
  isRateLimitError,
  isTransientStartupError,
  parseAgyStreamOutput,
  parseClaudeJsonOutput,
  resolveAgyJsonResult,
  resolveEffectiveAgyModel,
  selectAgySchemaFile,
} from "./adapter.ts";
import {
  buildCourseStepBundle,
  buildPromptBundle,
  buildScopedPatchSection,
  computeJsonDiffPaths,
  extractChangedMarkdownSections,
  filterPlatformForStep,
  resolveCourseLocale,
  resolveCurriculumFixContext,
  resolveResearchSupplementContext,
} from "./context.ts";
import {
  buildLocalizeGlossaryBundle,
  buildLocalizeLessonBundle,
  buildLocalizeModuleReviewBundle,
  resolveCourseTargetLocales,
  resolveTargetLocales,
  runLocalizeCourse,
  updateCourseLanguages,
  validateLocalizeReviewOutput,
} from "./localize.ts";
import {
  detectCoordinatorException,
  recordExternalReview,
  runCourse,
  runCourseStep,
  runLesson,
  validatePatchedLessonStructure,
  writeReviewWithHistory,
} from "./orchestrator.ts";
import {
  mergeCurriculumPhases,
  mergeResearchPhases,
  readCoursePhaseStateFile,
  resolveCoursePhaseState,
} from "./phase.ts";
import {
  buildHandoffFromRun,
  buildPlannerState,
  completeCoursePhase,
  extractQueueSlugs,
  formatPlannerStateTable,
  initCourseRunFromBacklog,
  loadPlanReport,
  startCourseRun,
} from "./planner.ts";
import {
  defaultAgentProfile,
  loadProfile,
  normalizeStepKey,
  parseAgentTarget,
  resolveStepTarget,
  saveProfile,
} from "./profile.ts";
import { evaluatePhaseGates, inspectCourse } from "./state.ts";
import { runCmd } from "./exec.ts";
import { getLessonSchemaPath, validateLessonSchema, validateStepSchema } from "./schema-validator.ts";
import {
  getCourseStatus,
  reviewHistoryWarning,
} from "../../.claude/skills/course-author/scripts/course-status-lib.mjs";
import { summarizeRunLog } from "../../.claude/skills/course-author/scripts/cost-lib.mjs";
import {
  RUN_LOG_RESULTS,
  appendRunLogEntry,
} from "../../.claude/skills/course-author/scripts/run-log-lib.mjs";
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
import {
  acceptManualArtifacts,
  checkProvenance,
  formatProvenanceProblems,
  isGatedArtifact,
  listGatedArtifacts,
  recordArtifacts,
} from "../../.claude/skills/course-author/scripts/provenance-lib.mjs";
import { checkResearchVideoEvidence } from "../../.claude/skills/course-author/scripts/research-video-gate.mjs";

/**
 * Xóa thư mục tạm mà process con vừa chạy với cwd bên trong. Trên Windows thư mục gốc có thể bị giữ
 * (EBUSY/EPERM) thêm vài trăm ms sau khi process thoát; `maxRetries` của `fs.rmSync` (Node 24) không
 * thử lại trường hợp này, nên thử lại tối đa 10 giây rồi ném lỗi thật.
 */
function removeTempDirWithRetry(dir: string): void {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if ((code !== "EBUSY" && code !== "EPERM") || Date.now() > deadline) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
    }
  }
}

// Ứng viên video tối thiểu qua gate research-video (đã có caption_evidence từ youtube-captions.ts).
const CAPTIONED_RESEARCH_VIDEOS = [
  {
    url: "https://www.youtube.com/watch?v=fixture",
    fit: "reject",
    fit_reason: "fixture",
    caption_evidence: { cue_text_sha256: "0".repeat(64) },
  },
];

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function setupCourseFixture(
  lessons: Array<{ id: string; type: string; data: Record<string, unknown> }>,
): { tmp: string; courseDir: string } {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-t2-"));
  const courseDir = path.join(tmp, ".course-runs", "demo");
  fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
  fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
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
  const skillScripts = path.join(tmp, ".claude", "skills", "course-author", "scripts");
  fs.mkdirSync(skillScripts, { recursive: true });
  fs.writeFileSync(path.join(skillScripts, "lesson-lint.mjs"), "process.exit(0);\n", "utf8");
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

test("adapter: applies RFC 6902 JSON patch atomically preserving unchanged fields", () => {
  const doc = { title: "Keep", meta: { a: 1, b: 2 }, tags: ["x"] };
  const patch = [
    { op: "replace", path: "/meta/b", value: 9 },
    { op: "add", path: "/tags/-", value: "y" },
  ];
  const res = applyJsonPatch(doc, patch);
  assert.equal(res.ok, true);
  if (res.ok) {
    assert.deepEqual(res.value, {
      title: "Keep",
      meta: { a: 1, b: 9 },
      tags: ["x", "y"],
    });
  }
  const rmRes = applyJsonPatch({ a: 1, b: 2 }, [{ op: "remove", path: "/b" }]);
  assert.equal(rmRes.ok, true);
  if (rmRes.ok) {
    assert.deepEqual(rmRes.value, { a: 1 });
  }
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

test("[compiler] verify: fill code_exercise compiles reference and all combos using lesson.code", () => {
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

test("[compiler] verify: classifies TS2307-only as not_run and mixed TS2307+error as fail", () => {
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

    const offlineInstaller = () => ({ ok: false, error: "network disabled in unit test" });
    const r1 = verifyLesson(tmp, "demo", "L2-1", false, { installNpmDeps: offlineInstaller });
    assert.equal(r1.passed, true);
    assert.equal(r1.checks.find((c) => c.id === "tier1_reference_compile")?.status, "not_run");
    assert.equal(r1.checks.find((c) => c.id === "fill_combinations_compile")?.status, "not_run");
    assert.equal(r1.not_run.length, 2);

    const r2 = verifyLesson(tmp, "demo", "L2-2", false, { installNpmDeps: offlineInstaller });
    assert.equal(r2.passed, false);
    assert.equal(r2.checks.find((c) => c.id === "tier1_reference_compile")?.status, "fail");
  } finally {
    try {
      fs.unlinkSync(path.join(tmp, "node_modules"));
    } catch {
      // ignore if absent
    }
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
            { id: "p1", title: "JS hop le", action: "Chay", expected: "OK", common_errors: ["Loi khac: dan vao AI Summary."], snippet: { language: "javascript", code: "const x = 1 + 2;" } },
            { id: "p2", title: "SQL not_run", action: "Chay", expected: "OK", common_errors: ["Loi khac: dan vao AI Summary."], snippet: { language: "sql", code: "SELECT 1;" } },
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
            { id: "p1", title: "JS loi cu phap", action: "Chay", expected: "OK", common_errors: ["Loi khac: dan vao AI Summary."], snippet: { language: "javascript", code: "const x = ;" } },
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
    const revPayload = JSON.stringify({
      verdict: "needs_fix",
      issues: [{ severity: "blocking", problem: "Sai" }, { severity: "minor", problem: "Nhỏ" }],
    });
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.json"), revPayload);
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.r1.json"), revPayload);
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
    // rank.mjs chạy với cwd = tmp; Windows có thể giữ thư mục gốc (EBUSY/EPERM) thêm một lúc sau khi process con thoát.
    removeTempDirWithRetry(tmp);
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
  for (const script of ["code-blocks.mjs", "verification-lib.mjs", "labels-lib.mjs", "review-lint.mjs", "lesson-lint.mjs", "cost-lib.mjs", "run-log-lib.mjs"]) {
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
  const patch1 = [
    { op: "remove", path: "/summary" },
    {
      op: "replace",
      path: "/article/description_markdown",
      value: beforeArticle.article.description_markdown.replace(
        "Đoạn sai ở mục 2.",
        "Đoạn ĐÃ SỬA ở mục 2.",
      ),
    },
    { op: "replace", path: "/quiz/questions/1/prompt", value: "Câu 2 mới đã sửa" },
  ];
  const after1Res = applyJsonPatch(beforeArticle, patch1);
  assert.equal(after1Res.ok, true);
  const after1 = (after1Res.ok ? after1Res.value : {}) as Record<string, unknown>;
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
      duration_seconds: 120,
      source_ids: ["S01"],
      resources: [],
      suggested_videos: [],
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
          patch: [
            {
              op: "replace",
              path: "/verification_plan",
              value: [
                { id: "v_new", kind: "shell", tier: 2, action: "run new", expected: "ok", not_run_reason: null },
              ],
            },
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
        parsed_json: {
          patch: [
            {
              op: "replace",
              path: "/article/description_markdown",
              value: `Vẫn sai tôi (${patchCalls})`,
            },
          ],
        },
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

test("[compiler] T4-A: verifyLesson compiles markdown blocks across visible fields, honors illustrative & meta, ignores output blocks, classifies rust deps", () => {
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

test("[compiler] V-01: classifyRustcOutput and verifyLesson classify Anchor/macro unresolved names as not_run and item-let/type/mixed errors as fail", () => {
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
    for (const s of ["curriculum-lint.mjs", "review-lint.mjs", "labels.mjs", "labels-lib.mjs", "course-digest.mjs", "code-blocks.mjs", "verification-lib.mjs"]) {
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
          videos: CAPTIONED_RESEARCH_VIDEOS,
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
                quiz: {
                  questions: [
                    {
                      prompt: "Câu hỏi?",
                      options: [{ text: "A" }, { text: "B" }],
                      correct_index: 0,
                      explanation: "Giải thích rõ ràng đủ bốn mươi ký tự để vượt qua kiểm tra lesson-lint.",
                    },
                  ],
                },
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

    // Fixture ghi tay thay cho output của cm: ghi provenance như cm để Gate 4 đạt.
    recordArtifacts(courseDir, listGatedArtifacts(courseDir), { source: "cm", step: "fixture" });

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
          videos: CAPTIONED_RESEARCH_VIDEOS,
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

    // Fixture ghi tay chưa qua cm -> Gate 4 chặn; ghi provenance như cm thì đạt
    const pdUnproven = completeCoursePhase(tmp, slug);
    assert.equal(pdUnproven.ok, false);
    assert.ok(pdUnproven.missing_gates.some((m) => m.startsWith("Gate 4 (provenance)") && m.includes("lessons/L2-1.json")));
    recordArtifacts(courseDir, listGatedArtifacts(courseDir), { source: "cm", step: "fixture" });

    const pdFinal = completeCoursePhase(tmp, slug);
    assert.equal(pdFinal.ok, true, pdFinal.missing_gates.join("; "));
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
    readAllowedToolsFlag(buildClaudeArgs({ model: "haiku" }, "lesson:video")),
    lessonTools,
  );
  assert.deepEqual(
    readAllowedToolsFlag(buildClaudeArgs({ model: "haiku" }, "lesson:quiz")),
    ["Read", "Glob", "Grep"],
  );
  assert.deepEqual(
    readAllowedToolsFlag(buildClaudeArgs({ model: "haiku" }, "lesson", { lessonType: "article" })),
    ["Read", "Glob", "Grep"],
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

    // Research có ứng viên video nhưng chưa chạy kiểm caption -> cần_sửa, không ghi research.json
    const noCaptionStep = await runCourseStep(tmp, logTestSlug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async () => ({
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: {
          status: "ready",
          sources: [],
          topics: [],
          videos: [{ url: "https://www.youtube.com/watch?v=x", fit: "reject", fit_reason: "chưa mở được" }],
        },
        tokens: 15,
        duration_ms: 5,
      }),
    });
    assert.equal(noCaptionStep.result, "cần_sửa");
    assert.ok(noCaptionStep.lint_problems.some((p) => p.startsWith("research-video:")));
    assert.ok(!fs.existsSync(path.join(logCourseDir, "research.json")));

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
        parsed_json: { status: "ready", sources: [], topics: [], videos: CAPTIONED_RESEARCH_VIDEOS },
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
    // research.json do cm ghi -> có trong provenance.jsonl
    const prov = checkProvenance(logCourseDir);
    assert.equal(prov.ok, true, JSON.stringify(prov));
    assert.ok(prov.checked >= 1);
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

  const videoLessonArgs = buildAgyArgs({ model: "gemini-4-hydrogen", effort: "high" }, "lesson:video");
  assert.match(videoLessonArgs[videoLessonArgs.indexOf("--settings") + 1], /agy-settings-lesson\.json$/);
  const quizLessonArgs = buildAgyArgs({ model: "gemini-4-hydrogen", effort: "high" }, "lesson:quiz");
  assert.match(quizLessonArgs[quizLessonArgs.indexOf("--settings") + 1], /agy-settings-readonly\.json$/);
  const articleLessonArgs = buildAgyArgs(
    { model: "gemini-4-hydrogen", effort: "high" },
    "lesson",
    { lessonType: "article" },
  );
  assert.match(articleLessonArgs[articleLessonArgs.indexOf("--settings") + 1], /agy-settings-readonly\.json$/);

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
  assert.deepEqual(parsedCmdDenied.permissionDenials.optionalDenied, ["Bash"]);
  assert.deepEqual(parsedCmdDenied.permissionDenials.blockingDenied, []);

  const parsedRequiredCmdDenied = parseAgyStreamOutput(
    cmdDeniedStream,
    'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
    "research",
  );
  assert.deepEqual(parsedRequiredCmdDenied.permissionDenials.blockingDenied, ["Bash"]);
});

test("V-05: curriculum fix mode injects current curriculum + needs_fix review (phased & legacy), skips pass/stale reviews, and preserves IDs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v05-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "roles", "02-research.md"), "RESEARCH_ROLE");
    fs.writeFileSync(path.join(skillDir, "roles", "03-curriculum.md"), "CURRICULUM_ROLE");
    const realLabels = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts", "labels.mjs");
    fs.copyFileSync(realLabels, path.join(skillDir, "scripts", "labels.mjs"));
    const realLabelsLib = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts", "labels-lib.mjs");
    fs.copyFileSync(realLabelsLib, path.join(skillDir, "scripts", "labels-lib.mjs"));
    fs.writeFileSync(path.join(skillDir, "scripts", "curriculum-lint.mjs"), "process.exit(0);\n", "utf8");

    // Setup phased repo with p1 done, p2 active, p3 remaining (so p2 is middle phase)
    fs.mkdirSync(path.join(tmp, ".course-plan", "paths"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "paths", "demo-map.json"),
      JSON.stringify({
        map: "demo-map",
        phases: [
          { id: "p1", title: "Phase 1" },
          { id: "p2", title: "Phase 2" },
          { id: "p3", title: "Phase 3" },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "backlog.json"),
      JSON.stringify({
        proposals: [
          {
            slug: "demo",
            map: "demo-map",
            status: "chosen",
            produced_phases: ["p1"],
          },
        ],
      }),
    );

    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "research"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "curriculum"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });

    fs.writeFileSync(
      path.join(courseDir, "handoff.json"),
      JSON.stringify({
        slug: "demo",
        map: "demo-map",
        phases: [
          { id: "p1", title: "Phase 1", topics: [] },
          { id: "p2", title: "Phase 2", topics: [] },
          { id: "p3", title: "Phase 3", topics: [] },
        ],
      }),
    );
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(path.join(courseDir, "research", "p2.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));

    const p1Curr = {
      outcomes: [{ outcome_id: "O1", text: "Outcome p1", check_lesson_ids: ["L1-1"] }],
      modules: [{ module_id: "M1", title: "Module 1", description: "D1", lessons: [{ lesson_id: "L1-1", title: "Bai 1", type: "article" }] }],
    };
    const p2Curr = {
      outcomes: [{ outcome_id: "O2", text: "Outcome p2", check_lesson_ids: ["L2-1"] }],
      modules: [
        {
          module_id: "M2",
          title: "Module 2",
          description: "D2",
          lessons: [
            { lesson_id: "L2-1", title: "Bai 2-1 giu nguyen", type: "article" },
            { lesson_id: "L2-2", title: "Bai 2-2 bi neu issue", type: "quiz" },
          ],
        },
      ],
    };
    fs.writeFileSync(path.join(courseDir, "curriculum", "p1.json"), JSON.stringify(p1Curr, null, 2));
    const p2CurrPath = path.join(courseDir, "curriculum", "p2.json");
    fs.writeFileSync(p2CurrPath, JSON.stringify(p2Curr, null, 2));

    // 1. No review yet -> normal write mode
    const noRevBundle = buildCourseStepBundle(tmp, "demo", "curriculum");
    assert.doesNotMatch(noRevBundle.prompt, /CHẾ ĐỘ SỬA CURRICULUM THEO REVIEW/);

    // 2. Review needs_fix (newer than curriculum) -> fix mode with current p2 + blocking & minor issues
    const p2RevPath = path.join(courseDir, "reviews", "curriculum.p2.json");
    const reviewPayload = {
      verdict: "needs_fix",
      checks: [{ criterion: "learning_flow", result: "issue", basis: "Thieu luyen tap", refs: ["L2-2"] }],
      issues: [
        { location: "L2-2", criterion: "learning_flow", problem: "BLOCKING_FIX_HERE", fix: "Them bai", category: "flow_violation", severity: "blocking", rule_ref: "principles.md" },
        { location: "M2", criterion: "naming", problem: "MINOR_SUGGESTION_HERE", fix: "Doi ten", category: "style_or_wording", severity: "minor" },
      ],
    };
    fs.writeFileSync(p2RevPath, JSON.stringify(reviewPayload, null, 2));
    const tOld = new Date("2026-01-01T00:00:00Z");
    const tNew = new Date("2026-01-01T00:01:00Z");
    fs.utimesSync(p2CurrPath, tOld, tOld);
    fs.utimesSync(p2RevPath, tNew, tNew);

    const fixBundle = buildCourseStepBundle(tmp, "demo", "curriculum");
    assert.match(fixBundle.prompt, /CHẾ ĐỘ SỬA CURRICULUM THEO REVIEW/);
    assert.match(fixBundle.prompt, /Bai 2-1 giu nguyen/);
    assert.match(fixBundle.prompt, /BLOCKING_FIX_HERE/);
    assert.match(fixBundle.prompt, /MINOR_SUGGESTION_HERE/);

    // 3. Stale review (curriculum modified AFTER review) -> ignored!
    const tEvenNewer = new Date("2026-01-01T00:02:00Z");
    fs.utimesSync(p2CurrPath, tEvenNewer, tEvenNewer);
    assert.equal(resolveCurriculumFixContext(courseDir, "p2"), null);
    assert.doesNotMatch(buildCourseStepBundle(tmp, "demo", "curriculum").prompt, /CHẾ ĐỘ SỬA CURRICULUM THEO REVIEW/);

    // Restore review newer, run curriculum fix via runCourseStep -> p1 untouched, L2-1 preserved, r2 review saved later, immediate 2nd curriculum call ignores ack'd review
    fs.utimesSync(p2CurrPath, tOld, tOld);
    fs.utimesSync(p2RevPath, tNew, tNew);
    const updatedP2 = {
      outcomes: [{ outcome_id: "O2", text: "Outcome p2", check_lesson_ids: ["L2-3"] }],
      modules: [
        {
          module_id: "M2",
          title: "Module 2",
          description: "D2",
          lessons: [
            { lesson_id: "L2-1", title: "Bai 2-1 giu nguyen", type: "article" },
            { lesson_id: "L2-2", title: "Bai 2-2 da sua", type: "practice" },
            { lesson_id: "L2-3", title: "Bai 2-3 quiz moi", type: "quiz" },
          ],
        },
      ],
    };
    const stepRes = await runCourseStep(tmp, "demo", "curriculum", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async () => ({
        provider: "agy",
        model: "gemini-4-hydrogen-high",
        raw_output: "{}",
        parsed_json: { curriculum: updatedP2, final_assignment: null, frame_md: null },
        tokens: 10,
        duration_ms: 5,
      }),
    });
    assert.equal(stepRes.result, "ok");
    // p1 untouched
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(courseDir, "curriculum", "p1.json"), "utf8")), p1Curr);
    // merged curriculum preserves L1-1 and L2-1 IDs
    const mergedCurr = JSON.parse(fs.readFileSync(path.join(courseDir, "curriculum.json"), "utf8")) as {
      modules: Array<{ lessons: Array<{ lesson_id: string }> }>;
    };
    assert.equal(mergedCurr.modules[0].lessons[0].lesson_id, "L1-1");
    assert.equal(mergedCurr.modules[1].lessons[0].lesson_id, "L2-1");
    assert.ok(fs.existsSync(path.join(courseDir, "labels.json")));

    // Ack prevents immediate 2nd curriculum run from reusing superseded review even within same ms
    assert.equal(resolveCurriculumFixContext(courseDir, "p2"), null);

    // Next curriculum-review clears ack and saves r2
    await runCourseStep(tmp, "demo", "curriculum-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async () => ({
        provider: "agy",
        model: "gemini-4-hydrogen-high",
        raw_output: "{}",
        parsed_json: { verdict: "pass", checks: [], issues: [] },
        tokens: 8,
        duration_ms: 4,
      }),
    });
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "curriculum.p2.r1.json")));
    // Review pass -> NOT in fix mode
    assert.equal(resolveCurriculumFixContext(courseDir, "p2"), null);

    // 4. Legacy mode with reviews/curriculum.json needs_fix vs pass
    const legDir = path.join(tmp, ".course-runs", "legacy-demo");
    fs.mkdirSync(path.join(legDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(legDir, "brief.json"), JSON.stringify({ slug: "legacy-demo" }));
    fs.writeFileSync(path.join(legDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    const legCurrPath = path.join(legDir, "curriculum.json");
    const legRevPath = path.join(legDir, "reviews", "curriculum.json");
    fs.writeFileSync(legCurrPath, JSON.stringify({ outcomes: [], modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1" }] }] }));
    fs.writeFileSync(legRevPath, JSON.stringify({ verdict: "needs_fix", issues: [{ severity: "blocking", problem: "LEGACY_ERR" }] }));
    fs.utimesSync(legCurrPath, tOld, tOld);
    fs.utimesSync(legRevPath, tNew, tNew);
    const legBundle = buildCourseStepBundle(tmp, "legacy-demo", "curriculum");
    assert.match(legBundle.prompt, /CHẾ ĐỘ SỬA CURRICULUM THEO REVIEW/);
    assert.match(legBundle.prompt, /LEGACY_ERR/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-06: course-review blocking patches only pointed lessons + re-reviews them, emits needs_coordinator for upstream/non-lesson", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v06-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "scripts", "course-digest.mjs"), 'console.log("DIGEST");');

    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });

    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            lessons: [
              { lesson_id: "L1-1", title: "Bài 1", type: "article" },
              { lesson_id: "L1-2", title: "Bài 2 giữ nguyên", type: "article" },
            ],
          },
        ],
      }),
    );
    const l1Initial = {
      lesson_id: "L1-1",
      title: "Bài 1",
      short_description: "D1",
      summary: "T1",
      duration_seconds: 120,
      source_ids: ["S01"],
      resources: [],
      suggested_videos: [],
      article: { description_markdown: "Nội dung cũ" },
    };
    const l2Initial = {
      lesson_id: "L1-2",
      title: "Bài 2",
      short_description: "D2",
      summary: "T2",
      duration_seconds: 120,
      source_ids: ["S01"],
      resources: [],
      suggested_videos: [],
      article: { description_markdown: "Không được sửa bài này" },
    };
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify(l1Initial, null, 2));
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-2.json"), JSON.stringify(l2Initial, null, 2));
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.r1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-2.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-2.r1.json"), JSON.stringify(makePassReview("article")));

    const calls: string[] = [];
    const stepOutcome = await runCourseStep(tmp, "demo", "course-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async (_profile, stepKey, _cwd, prompt) => {
        calls.push(stepKey);
        if (stepKey === "course-review") {
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: {
              verdict: "needs_fix",
              checks: [
                { criterion: "cross_lesson_contradiction", result: "issue", basis: "Mau thuan", refs: ["L1-1"], verified_by: "reasoning" },
              ],
              issues: [
                {
                  location: ["L1-1"],
                  criterion: "cross_lesson_contradiction",
                  problem: "CONTRADICTION_L1_1",
                  fix: "Sửa câu 1",
                  category: "factual_inaccuracy",
                  severity: "blocking",
                  rule_ref: "roles/07-course-review.md: cross_lesson_contradiction",
                },
                {
                  location: ["L1-2"],
                  criterion: "concept_order",
                  problem: "UPSTREAM_CURRICULUM_ORDER",
                  fix: "Đổi thứ tự",
                  category: "flow_violation",
                  severity: "blocking",
                  upstream: "curriculum",
                  rule_ref: "roles/07-course-review.md: concept_order",
                },
              ],
            },
            tokens: 50,
            duration_ms: 10,
          };
        }
        if (stepKey === "lesson-patch") {
          assert.match(prompt, /CONTRADICTION_L1_1/);
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: {
              patch: [
                { op: "replace", path: "/article/description_markdown", value: "Nội dung đã patch theo course-review" },
              ],
            },
            tokens: 20,
            duration_ms: 5,
          };
        }
        if (stepKey === "lesson-review") {
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: makePassReview("article"),
            tokens: 15,
            duration_ms: 5,
          };
        }
        throw new Error(`Unexpected stepKey: ${stepKey}`);
      },
    });

    assert.deepEqual(calls, ["course-review", "lesson-patch", "lesson-review"]);
    assert.deepEqual(stepOutcome.patched_lessons, ["L1-1"]);
    assert.match(stepOutcome.next_action ?? "", /course-review/);
    assert.equal(stepOutcome.needs_coordinator, true);
    assert.match(stepOutcome.coordinator_reason ?? "", /upstream=curriculum/);
    assert.match(stepOutcome.coordinator_reason ?? "", /UPSTREAM_CURRICULUM_ORDER/);

    // L1-1 patched + r2 review saved
    const l1After = JSON.parse(fs.readFileSync(path.join(courseDir, "lessons", "L1-1.json"), "utf8")) as {
      article: { description_markdown: string };
    };
    assert.equal(l1After.article.description_markdown, "Nội dung đã patch theo course-review");
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "L1-1.r2.json")));

    // L1-2 untouched!
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(courseDir, "lessons", "L1-2.json"), "utf8")), l2Initial);
    assert.equal(fs.existsSync(path.join(courseDir, "reviews", "L1-2.r2.json")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-07: bundle omits shell commands for read-only/curriculum steps while preserving allowed YouTube commands", () => {
  const realPlatform = fs.readFileSync(
    path.join(REPO_ROOT, ".claude", "skills", "course-author", "references", "platform.md"),
    "utf8",
  );
  // 1. Direct unit check on filterPlatformForStep
  for (const stepKey of ["curriculum", "curriculum-review", "lesson-review", "course-review", "brief"]) {
    const filtered = filterPlatformForStep(realPlatform, stepKey, { hasHandoff: true });
    assert.doesNotMatch(filtered, /deno run/);
    assert.doesNotMatch(filtered, /node \.claude/);
    assert.doesNotMatch(filtered, /## Công cụ cục bộ[\s\S]*youtube-search\.ts/);
    assert.doesNotMatch(filtered, /## Công cụ cục bộ[\s\S]*youtube-captions\.ts/);
    assert.doesNotMatch(filtered, /diagram-lint\.ts/);
    assert.doesNotMatch(filtered, /curriculum-lint\.mjs/);
    assert.match(filtered, /cm` tự chạy|cm tự chạy/);
  }
  const researchPlatform = filterPlatformForStep(realPlatform, "research");
  assert.match(researchPlatform, /youtube-search\.ts/);
  assert.match(researchPlatform, /youtube-captions\.ts/);
  assert.doesNotMatch(researchPlatform, /diagram-lint\.ts/);
  assert.doesNotMatch(researchPlatform, /curriculum-lint\.mjs/);

  const lessonPlatform = filterPlatformForStep(realPlatform, "lesson");
  assert.match(lessonPlatform, /youtube-captions\.ts/);
  assert.doesNotMatch(lessonPlatform, /youtube-search\.ts/);
  assert.doesNotMatch(lessonPlatform, /diagram-lint\.ts/);

  // 2. End-to-end bundle verification on real platform.md copy
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v07-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "references", "platform.md"), realPlatform);
    fs.writeFileSync(path.join(skillDir, "roles", "02-research.md"), "RESEARCH_ROLE");
    fs.writeFileSync(path.join(skillDir, "roles", "03-curriculum.md"), "CURRICULUM_ROLE");
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ slug: "demo" }));
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({ modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1-1", type: "article" }] }] }),
    );
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify({ lesson_id: "L1-1" }));

    for (const stepKey of ["curriculum", "curriculum-review", "course-review"] as const) {
      const bundle = buildCourseStepBundle(tmp, "demo", stepKey);
      assert.doesNotMatch(bundle.prompt, /deno run -A/);
      assert.doesNotMatch(bundle.prompt, /node \.claude\/skills\/course-author\/scripts\/curriculum-lint\.mjs/);
    }
    const lessonRevBundle = buildPromptBundle(tmp, "demo", "L1-1", "review");
    assert.doesNotMatch(lessonRevBundle.prompt, /deno run -A/);
    assert.doesNotMatch(lessonRevBundle.prompt, /## Công cụ cục bộ[\s\S]*youtube-captions\.ts/);

    const researchBundle = buildCourseStepBundle(tmp, "demo", "research");
    assert.match(researchBundle.prompt, /youtube-search\.ts/);
    assert.match(researchBundle.prompt, /youtube-captions\.ts/);

    const lessonWriteBundle = buildPromptBundle(tmp, "demo", "L1-1", "write");
    assert.match(lessonWriteBundle.prompt, /youtube-captions\.ts/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-08 & V-09: transient startup retry uses adapter flag + empty/unstarted stdout only, excludes model output ECONNRESET and 4 non-retry branches", async () => {
  // 1. Adapter builds is_transient_startup strictly when stdout has no model output and stderr matches startup error
  const emptyStdoutStartupErr = buildCliFailureError(
    "agy",
    1,
    "",
    "error: failed to start conversation: backend returned an empty conversation id",
    true,
  );
  assert.equal(emptyStdoutStartupErr.is_transient_startup, true);
  assert.equal(isTransientStartupError(emptyStdoutStartupErr), true);

  const zeroTurnErrorStream = JSON.stringify({
    event: "result",
    result: { conversation_id: "", status: "ERROR", response: "", num_turns: 0, error: "failed to start conversation" },
  });
  const zeroTurnStartupErr = buildCliFailureError(
    "agy",
    1,
    zeroTurnErrorStream,
    "error: failed to start conversation: backend returned an empty conversation id",
    true,
  );
  assert.equal(zeroTurnStartupErr.is_transient_startup, true);

  // V-09 AC1: exit != 0 with stdout containing ECONNRESET alongside model output -> MUST NOT mark transient or retry
  const stdoutModelWithEconnreset = buildCliFailureError(
    "claude",
    1,
    "Here is the lesson explanation about handling ECONNRESET and connection reset in Node.js",
    "ECONNRESET",
    false,
  );
  assert.equal(stdoutModelWithEconnreset.is_transient_startup, false);
  assert.equal(isTransientStartupError(stdoutModelWithEconnreset), false);

  const streamWithModelEvents = [
    JSON.stringify({ event: "init", init: { model: "gemini-4-hydrogen" } }),
    JSON.stringify({ event: "text_delta", text: "ECONNRESET" }),
  ].join("\n");
  const streamModelEconnreset = buildCliFailureError("agy", 1, streamWithModelEvents, "ECONNRESET", true);
  assert.equal(streamModelEconnreset.is_transient_startup, false);

  // Regex without stderr match (even if stdout mentions ECONNRESET alone) -> false
  const stdoutOnlyKeyword = buildCliFailureError("agy", 1, "ECONNRESET", "process exited", true);
  assert.equal(stdoutOnlyKeyword.is_transient_startup, false);

  // 4 non-retry branches
  assert.equal(isTransientStartupError({ message: "`agy` vượt quá timeout.", is_rate_limit: false }), false);
  assert.equal(
    isTransientStartupError({
      message: "Tool bị từ chối ở bước 'curriculum-review': Bash.",
      is_rate_limit: false,
      permission_denials: ["Bash"],
      is_transient_startup: true,
    }),
    false,
  );
  assert.equal(
    isTransientStartupError({ message: "Không trích xuất được JSON hợp lệ từ output của model.", is_rate_limit: false }),
    false,
  );
  assert.equal(
    isTransientStartupError({
      message: "rate limit 429 failed to start conversation",
      is_rate_limit: true,
      is_transient_startup: true,
    }),
    false,
  );

  // 2. Integration via runCourseStep: retry once on transient startup -> succeeds & logs both attempts
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v08-v09-"));
  try {
    createMinimalSkillRepo(tmp);
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(courseDir, { recursive: true });
    fs.writeFileSync(path.join(courseDir, "handoff.json"), JSON.stringify({ slug: "demo", title: "Demo" }));

    let calls = 0;
    const okRes = await runCourseStep(tmp, "demo", "brief", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async () => {
        calls += 1;
        if (calls === 1) {
          throw buildCliFailureError(
            "agy",
            1,
            "",
            "error: failed to start conversation: backend returned an empty conversation id",
            true,
          );
        }
        return {
          provider: "agy",
          model: "gemini-4-hydrogen-medium",
          raw_output: "{}",
          parsed_json: { metadata: { risks: [] }, brief: { slug: "demo", status: "ready" } },
          tokens: 33,
          duration_ms: 5,
        };
      },
    });
    assert.equal(calls, 2);
    assert.equal(okRes.result, "ok");

    const logLines = fs
      .readFileSync(path.join(courseDir, "run-log.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { event: string; result?: string });
    assert.equal(logLines.filter((e) => e.event === "start").length, 2);
    assert.equal(logLines.filter((e) => e.event === "end" && e.result === "error").length, 1);
    assert.equal(logLines.filter((e) => e.event === "end" && e.result === "ok").length, 1);

    // 3. Persistent transient failure on attempt 2 -> stops after 2 calls (no infinite loop)
    let failCalls = 0;
    await assert.rejects(
      () =>
        runCourseStep(tmp, "demo", "brief", {
          dry_run: false,
          max_cycles: 3,
          timeout_secs: 10,
          force: false,
          execute: async () => {
            failCalls += 1;
            throw buildCliFailureError(
              "agy",
              1,
              "",
              "error: failed to start conversation: backend returned an empty conversation id",
              true,
            );
          },
        }),
      /backend returned an empty conversation id/,
    );
    assert.equal(failCalls, 2);

    // 4. Model output ECONNRESET + 4 non-retry branches MUST execute exactly 1 call
    for (const nonRetryErr of [
      stdoutModelWithEconnreset,
      { message: "`agy` vượt quá timeout.", is_rate_limit: false },
      { message: "Tool bị từ chối ở bước 'brief': Bash.", is_rate_limit: false, permission_denials: ["Bash"] },
      { message: "Không trích xuất được JSON hợp lệ từ output của model.", is_rate_limit: false },
      { message: "429 rate limit exceeded", is_rate_limit: true },
    ]) {
      let nCalls = 0;
      await assert.rejects(
        () =>
          runCourseStep(tmp, "demo", "brief", {
            dry_run: false,
            max_cycles: 3,
            timeout_secs: 10,
            force: false,
            execute: async () => {
              nCalls += 1;
              throw nonRetryErr;
            },
          }),
      );
      assert.equal(nCalls, 1, `Không được retry lỗi: ${nonRetryErr.message}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-10: phased course-review never patches committed phase lessons, handles mixed locations, and returns rerun course-review notice", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v10-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "scripts", "course-digest.mjs"), 'console.log("DIGEST");');

    fs.mkdirSync(path.join(tmp, ".course-plan", "paths"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "paths", "demo-map.json"),
      JSON.stringify({
        map: "demo-map",
        phases: [
          { id: "p1", title: "Phase 1" },
          { id: "p2", title: "Phase 2" },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "backlog.json"),
      JSON.stringify({
        proposals: [{ slug: "demo", map: "demo-map", status: "chosen", produced_phases: ["p1"] }],
      }),
    );

    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "curriculum"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });

    fs.writeFileSync(
      path.join(courseDir, "handoff.json"),
      JSON.stringify({
        slug: "demo",
        map: "demo-map",
        phases: [
          { id: "p1", title: "Phase 1", topics: [] },
          { id: "p2", title: "Phase 2", topics: [] },
        ],
      }),
    );
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ slug: "demo", title: "Demo" }));

    const p1Curr = {
      outcomes: [{ outcome_id: "O1", text: "O1", check_lesson_ids: ["L1-1"] }],
      modules: [{ module_id: "M1", title: "M1", description: "D1", lessons: [{ lesson_id: "L1-1", title: "Bai p1", type: "article" }] }],
    };
    const p2Curr = {
      outcomes: [{ outcome_id: "O2", text: "O2", check_lesson_ids: ["L2-1"] }],
      modules: [{ module_id: "M2", title: "M2", description: "D2", lessons: [{ lesson_id: "L2-1", title: "Bai p2", type: "article" }] }],
    };
    fs.writeFileSync(path.join(courseDir, "curriculum", "p1.json"), JSON.stringify(p1Curr));
    fs.writeFileSync(path.join(courseDir, "curriculum", "p2.json"), JSON.stringify(p2Curr));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [...p1Curr.outcomes, ...p2Curr.outcomes],
        modules: [
          { ...p1Curr.modules[0], phase_id: "p1" },
          { ...p2Curr.modules[0], phase_id: "p2" },
        ],
      }),
    );

    const l1Initial = {
      lesson_id: "L1-1",
      title: "Bai p1",
      short_description: "D1",
      summary: "T1",
      duration_seconds: 120,
      source_ids: ["S01"],
      resources: [],
      suggested_videos: [],
      article: { description_markdown: "Da chot o p1" },
    };
    const l2Initial = {
      lesson_id: "L2-1",
      title: "Bai p2",
      short_description: "D2",
      summary: "T2",
      duration_seconds: 120,
      source_ids: ["S01"],
      resources: [],
      suggested_videos: [],
      article: { description_markdown: "Bai p2 cu" },
    };
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify(l1Initial, null, 2));
    fs.writeFileSync(path.join(courseDir, "lessons", "L2-1.json"), JSON.stringify(l2Initial, null, 2));
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.r1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(path.join(courseDir, "reviews", "L2-1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(path.join(courseDir, "reviews", "L2-1.r1.json"), JSON.stringify(makePassReview("article")));

    // Case 1: blocking points ONLY to committed phase lesson L1-1 -> NO patch, needs_coordinator=true
    const prevOnlyCalls: string[] = [];
    const resPrevOnly = await runCourseStep(tmp, "demo", "course-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async (_profile, stepKey) => {
        prevOnlyCalls.push(stepKey);
        return {
          provider: "agy",
          model: "gemini-4-hydrogen-high",
          raw_output: "{}",
          parsed_json: {
            verdict: "needs_fix",
            checks: [
              { criterion: "cross_lesson_contradiction", result: "issue", basis: "L1-1 lech", refs: ["L1-1"], verified_by: "reasoning" },
            ],
            issues: [
              {
                location: ["L1-1"],
                criterion: "cross_lesson_contradiction",
                problem: "PREV_PHASE_ONLY",
                fix: "Sua p1",
                category: "factual_inaccuracy",
                severity: "blocking",
                rule_ref: "roles/07-course-review.md: cross_lesson_contradiction",
              },
            ],
          },
          tokens: 10,
          duration_ms: 5,
        };
      },
    });
    assert.deepEqual(prevOnlyCalls, ["course-review"]);
    assert.equal(resPrevOnly.patched_lessons, undefined);
    assert.equal(resPrevOnly.needs_coordinator, true);
    assert.match(resPrevOnly.coordinator_reason ?? "", /L1-1.*thuộc phase đã chốt/);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(courseDir, "lessons", "L1-1.json"), "utf8")), l1Initial);

    // Case 2: mixed location ["L2-1", "L1-1", "M99"] -> patches L2-1 ONLY, reports L1-1 & M99 in coordinator_reason, emits next_action rerun notice
    const mixedCalls: string[] = [];
    const resMixed = await runCourseStep(tmp, "demo", "course-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async (_profile, stepKey, _cwd, prompt) => {
        mixedCalls.push(stepKey);
        if (stepKey === "course-review") {
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: {
              verdict: "needs_fix",
              checks: [
                { criterion: "cross_lesson_contradiction", result: "issue", basis: "Mau thuan", refs: ["L2-1", "L1-1"], verified_by: "reasoning" },
              ],
              issues: [
                {
                  location: ["L2-1", "L1-1", "M99"],
                  criterion: "cross_lesson_contradiction",
                  problem: "MIXED_CROSS_PHASE",
                  fix: "Dong bo L2-1",
                  category: "factual_inaccuracy",
                  severity: "blocking",
                  rule_ref: "roles/07-course-review.md: cross_lesson_contradiction",
                },
              ],
            },
            tokens: 12,
            duration_ms: 5,
          };
        }
        if (stepKey === "lesson-patch") {
          assert.match(prompt, /MIXED_CROSS_PHASE/);
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: {
              patch: [
                { op: "replace", path: "/article/description_markdown", value: "Bai p2 da dong bo" },
              ],
            },
            tokens: 10,
            duration_ms: 5,
          };
        }
        if (stepKey === "lesson-review") {
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: makePassReview("article"),
            tokens: 10,
            duration_ms: 5,
          };
        }
        throw new Error(`Unexpected stepKey: ${stepKey}`);
      },
    });
    assert.deepEqual(mixedCalls, ["course-review", "lesson-patch", "lesson-review"]);
    assert.deepEqual(resMixed.patched_lessons, ["L2-1"]);
    assert.equal(resMixed.needs_coordinator, true);
    assert.match(resMixed.coordinator_reason ?? "", /L1-1.*thuộc phase đã chốt/);
    assert.match(resMixed.coordinator_reason ?? "", /M99/);
    assert.match(resMixed.next_action ?? "", /pnpm cm run-step demo course-review/);
    // L1-1 still untouched, L2-1 patched
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(courseDir, "lessons", "L1-1.json"), "utf8")), l1Initial);
    const l2After = JSON.parse(fs.readFileSync(path.join(courseDir, "lessons", "L2-1.json"), "utf8")) as {
      article: { description_markdown: string };
    };
    assert.equal(l2After.article.description_markdown, "Bai p2 da dong bo");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-11: extractJson rejects non-objects, handles nested fences inside strings, and skips broken outer objects", () => {
  // Acceptance 1: ```json fence wrapping object containing ```ts ... ``` inside string -> returns outer object
  const nestedFence = [
    "Output:",
    "```json",
    JSON.stringify({
      lesson_id: "L1-1",
      title: "Nested Fence",
      article: {
        description_markdown: "Vi du:\n```ts\nconst x = 1;\n```\nKet thuc.",
      },
    }),
    "```",
  ].join("\n");
  assert.deepEqual(extractJson(nestedFence), {
    lesson_id: "L1-1",
    title: "Nested Fence",
    article: {
      description_markdown: "Vi du:\n```ts\nconst x = 1;\n```\nKet thuc.",
    },
  });

  // Acceptance 2: prose + syntax-error object containing "source_ids": ["S01", "S02"] and nested valid object -> throws
  const brokenWithSourceIds =
    'Day la ket qua:\n{"lesson_id": "L1-1", "broken": oops, "nested": {"ok": true}, "source_ids": ["S01", "S02"]}';
  assert.throws(() => extractJson(brokenWithSourceIds), /JSON object/);

  // Truncated outer object containing closed inner object -> must not return inner object
  const truncatedOuter = '{"lesson_id": "L1-1", "nested": {"ok": true}, "source_ids": ["S01"';
  assert.throws(() => extractJson(truncatedOuter), /JSON object/);

  // Acceptance 3: raw array or primitive -> throws
  assert.throws(() => extractJson('["S01"]'), /JSON object/);
  assert.throws(() => extractJson('"text"'), /JSON object/);
  assert.throws(() => extractJson("42"), /JSON object/);
  assert.throws(() => extractJson('```json\n["S01"]\n```'), /JSON object/);

  // Acceptance 4: valid object after prose containing [S01] -> returns object
  const proseWithBracket = 'Dựa trên [S01] và [S02], đây là JSON: {"a": 1, "source_ids": ["S01"]}';
  assert.deepEqual(extractJson(proseWithBracket), { a: 1, source_ids: ["S01"] });

  // Prose containing non-JSON fence and {tag} before valid fenced JSON -> still extracts valid object
  const proseFenceThenJson = "```bash\nls\n```\nNote {placeholder}\n```json\n{\"ok\": true}\n```";
  assert.deepEqual(extractJson(proseFenceThenJson), { ok: true });
});

test("V-12 & V-13: runLesson write/patch guards reject invalid shapes without modifying disk and persist raw output", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v11-13-"));
  try {
    createMinimalSkillRepo(tmp);
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(courseDir, { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            lessons: [
              { lesson_id: "L1-1", title: "Bai A", type: "article" },
              { lesson_id: "L1-2", title: "Bai B", type: "article" },
            ],
          },
        ],
      }),
    );

    const l1Path = path.join(courseDir, "lessons", "L1-1.json");
    const l1RawPath = path.join(courseDir, ".cm-cache", "L1-1.lesson.raw.txt");

    // Acceptance 5a: write stub returns array -> no lesson file created, .raw.txt created, no transient retry
    let calls = 0;
    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 10,
        force: false,
        execute: async () => {
          calls += 1;
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: '["S01","S02"]',
            parsed_json: ["S01", "S02"],
            tokens: 10,
            duration_ms: 5,
          };
        },
      }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /L1-1\.lesson\.raw\.txt/);
        return true;
      },
    );
    assert.equal(calls, 1);
    assert.equal(fs.existsSync(l1Path), false);
    assert.equal(fs.readFileSync(l1RawPath, "utf8"), '["S01","S02"]');

    // Acceptance 5b: write stub returns object with wrong lesson_id -> throws & overwrites .raw.txt
    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 10,
        force: false,
        execute: async () => ({
          provider: "agy",
          model: "gemini-4-hydrogen-high",
          raw_output: '{"lesson_id":"L1-2","title":"Wrong ID"}',
          parsed_json: { lesson_id: "L1-2", title: "Wrong ID" },
          tokens: 10,
          duration_ms: 5,
        }),
      }),
      /L1-1\.lesson\.raw\.txt/,
    );
    assert.equal(fs.existsSync(l1Path), false);
    assert.equal(fs.readFileSync(l1RawPath, "utf8"), '{"lesson_id":"L1-2","title":"Wrong ID"}');

    // Acceptance 5c: adapter extractJson ExecutionError with raw_output -> saved, not transient-retried
    let parseErrCalls = 0;
    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 10,
        force: false,
        execute: async () => {
          parseErrCalls += 1;
          throw {
            message: "Không trích xuất được JSON object hợp lệ từ output của model.",
            is_rate_limit: false,
            raw_output: "UNPARSEABLE_RAW_TEXT",
          };
        },
      }),
      /L1-1\.lesson\.raw\.txt/,
    );
    assert.equal(parseErrCalls, 1);
    assert.equal(fs.readFileSync(l1RawPath, "utf8"), "UNPARSEABLE_RAW_TEXT");

    // Success path on L1-2 does NOT create .cm-cache/L1-2.lesson.raw.txt
    const l2Outcome = await runLesson(tmp, "demo", "L1-2", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async (_profile, stepKey) => {
        if (stepKey === "lesson") {
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: {
              lesson_id: "L1-2",
              title: "Bai B",
              short_description: "Tom tat",
              summary: "Ket luan",
              duration_seconds: 120,
              source_ids: ["S01"],
              resources: [],
              suggested_videos: [],
              article: { description_markdown: "Ban bat dau bai B." },
            },
            tokens: 10,
            duration_ms: 5,
          };
        }
        return {
          provider: "agy",
          model: "gemini-4-hydrogen-high",
          raw_output: "{}",
          parsed_json: makePassReview("article"),
          tokens: 10,
          duration_ms: 5,
        };
      },
    });
    assert.equal(l2Outcome.final_status, "đạt");
    assert.equal(fs.existsSync(path.join(courseDir, ".cm-cache", "L1-2.lesson.raw.txt")), false);

    // Acceptance 6: patch stub returns array -> existing L1-1.json untouched byte-for-byte, patch raw saved
    fs.mkdirSync(path.dirname(l1Path), { recursive: true });
    const existingRaw = JSON.stringify(
      {
        lesson_id: "L1-1",
        title: "Bai A",
        short_description: "Tom tat",
        summary: "Ket luan",
        article: {
          description_markdown: "Code loi cu phap:\n```javascript\nconst broken = ;\n```",
        },
      },
      null,
      2,
    );
    fs.writeFileSync(l1Path, existingRaw, "utf8");
    const beforeBytes = fs.readFileSync(l1Path);

    let patchCalls = 0;
    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 10,
        force: false,
        execute: async (_profile, stepKey) => {
          patchCalls += 1;
          assert.equal(stepKey, "lesson-patch");
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: '["patch"]',
            parsed_json: ["patch"],
            tokens: 10,
            duration_ms: 5,
          };
        },
      }),
      /L1-1\.lesson-patch\.raw\.txt/,
    );
    assert.equal(patchCalls, 1);
    assert.deepEqual(fs.readFileSync(l1Path), beforeBytes);
    assert.equal(
      fs.readFileSync(path.join(courseDir, ".cm-cache", "L1-1.lesson-patch.raw.txt"), "utf8"),
      '["patch"]',
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-17b & V-22: lesson-patch schema uses RFC 6902 array wrapper, orchestrator applies ops/removes extra_field, and rejects empty or malformed wrappers", async () => {
  const schemaPath = path.join(REPO_ROOT, "scripts/course-manager/schemas/lesson-patch.json");
  const schema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as {
    type?: string;
    required?: string[];
    additionalProperties?: boolean;
    properties?: {
      patch?: {
        type?: string;
        minItems?: number;
        items?: {
          type?: string;
          required?: string[];
          additionalProperties?: boolean;
          properties?: {
            op?: { enum?: string[] };
            path?: { type?: string };
            value?: Record<string, unknown>;
          };
        };
      };
    };
  };
  assert.equal(schema.type, "object");
  assert.deepEqual(schema.required, ["patch"]);
  assert.equal(schema.additionalProperties, false);
  assert.equal(schema.properties?.patch?.type, "array");
  assert.equal(schema.properties?.patch?.minItems, 1);
  assert.equal(schema.properties?.patch?.items?.type, "object");
  assert.deepEqual(schema.properties?.patch?.items?.required, ["op", "path"]);
  assert.equal(schema.properties?.patch?.items?.additionalProperties, false);
  assert.deepEqual(schema.properties?.patch?.items?.properties?.op?.enum, ["add", "remove", "replace"]);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v17b-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "roles", "05-lesson.md"), "LESSON_ROLE");
    fs.writeFileSync(path.join(skillDir, "roles", "06-lesson-review.md"), "REVIEW_ROLE");
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "metadata.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ audience: "devs" }));
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", title: "M1", lessons: [{ lesson_id: "L1-1", title: "X", type: "article" }] }],
      }),
    );

    const lessonPath = path.join(courseDir, "lessons", "L1-1.json");
    const patchRawPath = path.join(courseDir, ".cm-cache", "L1-1.lesson-patch.raw.txt");
    const baseLesson = {
      lesson_id: "L1-1",
      title: "X",
      short_description: "Tom tat",
      summary: "Ket luan",
      duration_seconds: 120,
      source_ids: ["S01"],
      resources: [],
      suggested_videos: [],
      extra_field: "to-be-deleted",
      article: { description_markdown: "Noi dung ban dau." },
    };

    const runLogPath = path.join(courseDir, "run-log.jsonl");
    const invalidPayloads: unknown[] = [{}, { patch: [] }, { patch: {} }, { result: '{"title":"X"}' }, { patch: "not-an-array" }];
    for (const badPayload of invalidPayloads) {
      fs.rmSync(path.join(courseDir, "reviews"), { recursive: true, force: true });
      fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
      if (fs.existsSync(runLogPath)) fs.unlinkSync(runLogPath);
      fs.writeFileSync(lessonPath, JSON.stringify(baseLesson, null, 2), "utf8");
      const beforeBytes = fs.readFileSync(lessonPath);
      if (fs.existsSync(patchRawPath)) fs.unlinkSync(patchRawPath);

      let callNum = 0;
      await assert.rejects(
        runLesson(tmp, "demo", "L1-1", {
          dry_run: false,
          max_cycles: 3,
          timeout_secs: 10,
          force: false,
          execute: async (_p, stepKey, _cwd, prompt) => {
            callNum += 1;
            if (stepKey === "lesson-review") {
              return {
                provider: "agy",
                model: "gemini-4-hydrogen-high",
                raw_output: "{}",
                parsed_json: {
                  verdict: "needs_fix",
                  checks: makePassReview("article").checks,
                  issues: [
                    {
                      location: "title",
                      criterion: "clarity",
                      problem: "Fix title",
                      fix: "Set title to X",
                      category: "clarity",
                      severity: "blocking",
                      rule_ref: "roles/06-lesson-review.md: clarity",
                    },
                  ],
                },
                tokens: 10,
                duration_ms: 5,
              };
            }
            assert.match(prompt, /"patch"/);
            return {
              provider: "agy",
              model: "gemini-4-hydrogen-high",
              raw_output: JSON.stringify(badPayload),
              parsed_json: badPayload,
              tokens: 10,
              duration_ms: 5,
            };
          },
        }),
        /L1-1\.lesson-patch\.raw\.txt/,
      );
      assert.equal(callNum, 2);
      assert.deepEqual(fs.readFileSync(lessonPath), beforeBytes);
      assert.equal(fs.readFileSync(patchRawPath, "utf8"), JSON.stringify(badPayload));
    }

    // Valid RFC 6902 JSON Patch replaces title and removes extra_field
    fs.rmSync(path.join(courseDir, "reviews"), { recursive: true, force: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    if (fs.existsSync(runLogPath)) fs.unlinkSync(runLogPath);
    fs.writeFileSync(
      lessonPath,
      JSON.stringify({ ...baseLesson, title: "Old Title" }, null, 2),
      "utf8",
    );

    const okOps = [
      { op: "replace", path: "/title", value: "X" },
      { op: "remove", path: "/extra_field" },
    ];
    let reviewCalls = 0;
    let okPatchCalls = 0;
    const okRes = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 10,
      force: false,
      execute: async (_p, stepKey) => {
        if (stepKey === "lesson-review") {
          reviewCalls += 1;
          if (reviewCalls === 1) {
            return {
              provider: "agy",
              model: "gemini-4-hydrogen-high",
              raw_output: "{}",
              parsed_json: {
                verdict: "needs_fix",
                checks: makePassReview("article").checks,
                issues: [
                  {
                    location: "title",
                    criterion: "clarity",
                    problem: "Fix title",
                    fix: "Update title and drop extra_field",
                    category: "clarity",
                    severity: "blocking",
                    rule_ref: "roles/06-lesson-review.md: clarity",
                  },
                ],
              },
              tokens: 10,
              duration_ms: 5,
            };
          }
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: makePassReview("article"),
            tokens: 10,
            duration_ms: 5,
          };
        }
        okPatchCalls += 1;
        const stepOps =
          okPatchCalls === 1
            ? okOps
            : [{ op: "replace", path: "/article/description_markdown", value: "Noi dung da cap nhat." }];
        return {
          provider: "agy",
          model: "gemini-4-hydrogen-high",
          raw_output: JSON.stringify({ patch: stepOps }),
          parsed_json: { patch: stepOps },
          tokens: 10,
          duration_ms: 5,
        };
      },
    });
    assert.equal(okRes.final_status, "đạt");
    const mergedLesson = JSON.parse(fs.readFileSync(lessonPath, "utf8")) as Record<string, unknown>;
    assert.equal(mergedLesson.title, "X");
    assert.equal("extra_field" in mergedLesson, false);
    assert.equal("patch" in mergedLesson, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("[compiler] V-14 & V-15: verifyLesson resolves npm packages into pinned verify-deps cache, rejects unsafe names, handles install errors, and isolates fill batches", () => {
  const { tmp, courseDir } = setupCourseFixture([
    {
      id: "L1-1",
      type: "article",
      data: {
        lesson_id: "L1-1",
        title: "OpenAI SDK",
        article: {
          description_markdown: [
            "```ts",
            'import OpenAI from "openai";',
            "const client = new OpenAI();",
            'client.responses.create({ model: "gpt-4o", input: "hi" });',
            "```",
            "",
            "```text output",
            "ok",
            "```",
          ].join("\n"),
        },
        verification_plan: [
          { id: "v1", kind: "shell", tier: 2, action: "node run", expected: "ok", not_run_reason: null },
        ],
      },
    },
    {
      id: "L1-2",
      type: "article",
      data: {
        lesson_id: "L1-2",
        title: "Bad OpenAI method",
        article: {
          description_markdown: [
            "```ts",
            'import OpenAI from "openai";',
            "const client = new OpenAI();",
            "client.nonExistentMethod();",
            "```",
          ].join("\n"),
        },
      },
    },
    {
      id: "L1-3",
      type: "code_exercise",
      data: {
        lesson_id: "L1-3",
        title: "Fill with SDK",
        code: {
          mode: "fill",
          language: "typescript",
          starter_source: [
            'import OpenAI from "openai";',
            "const client = new OpenAI();",
            "{{blank:b1}}",
          ].join("\n"),
          reference_solution: [
            'import OpenAI from "openai";',
            "const client = new OpenAI();",
            'client.responses.create({ model: "gpt-4o", input: "hi" });',
          ].join("\n"),
          blanks: [
            {
              id: "b1",
              accepted_answers: [
                'client.responses.create({ model: "gpt-4o", input: "hi" });',
                "client.responses.create({ model: 'gpt-4o-mini', input: 'yo' });",
              ],
            },
          ],
        },
      },
    },
    {
      id: "L1-4",
      type: "article",
      data: {
        lesson_id: "L1-4",
        title: "Invalid package specifiers",
        article: {
          description_markdown: [
            "```ts",
            'import bad1 from "pkg&whoami";',
            "```",
            "```ts",
            'import bad2 from "pkg|ls";',
            "```",
            "```ts",
            'import bad3 from "UpperPkg";',
            "```",
            "```ts",
            'import bad4 from "bad name";',
            "```",
            "```ts",
            'import bad5 from "bad\\"quote";',
            "```",
          ].join("\n"),
        },
      },
    },
    {
      id: "L1-5",
      type: "article",
      data: {
        lesson_id: "L1-5",
        title: "Failed installer",
        article: {
          description_markdown: '```ts\nimport missing from "missing-offline-pkg";\nconsole.log(missing);\n```',
        },
      },
    },
  ]);

  try {
    const repoNm = path.join(REPO_ROOT, "node_modules");
    if (fs.existsSync(repoNm)) {
      fs.symlinkSync(repoNm, path.join(tmp, "node_modules"), "junction");
    }

    // Acceptance 1: findPendingTier2Steps returns v1 for L1-1
    const l1 = JSON.parse(fs.readFileSync(path.join(courseDir, "lessons", "L1-1.json"), "utf8")) as Record<
      string,
      unknown
    >;
    assert.deepEqual(findPendingTier2Steps(l1), ["v1"]);

    const installedLog: string[][] = [];
    const fakeInstaller = (verifyDepsDir: string, packages: readonly { name: string; spec: string }[]) => {
      installedLog.push(packages.map((p) => p.spec));
      const versions: Record<string, string> = {};
      for (const pkg of packages) {
        if (pkg.name === "openai") {
          const pkgDir = path.join(verifyDepsDir, "node_modules", "openai");
          fs.mkdirSync(pkgDir, { recursive: true });
          fs.writeFileSync(
            path.join(pkgDir, "package.json"),
            JSON.stringify({ name: "openai", version: "4.99.0", types: "./index.d.ts" }),
          );
          fs.writeFileSync(
            path.join(pkgDir, "index.d.ts"),
            "export default class OpenAI { responses: { create(opts: { model: string; input: string }): Promise<unknown> }; }\n",
          );
          versions.openai = "4.99.0";
        } else {
          return { ok: false, error: `404 Not Found: ${pkg.name}` };
        }
      }
      return { ok: true, installed: versions };
    };

    // Acceptance 3a: valid OpenAI usage -> pass with openai@4.99.0 in detail; installs once
    const repOk = verifyLesson(tmp, "demo", "L1-1", true, { installNpmDeps: fakeInstaller });
    assert.equal(repOk.passed, true);
    const mdCheckOk = repOk.checks.find((c) => c.id === "md_article_1_ts");
    assert.equal(mdCheckOk?.status, "pass");
    assert.match(mdCheckOk?.detail ?? "", /openai@4\.99\.0/);
    assert.equal(installedLog.length, 1);

    // Acceptance 5b: second run uses pinned cache, 0 installer calls, detail still records openai@4.99.0
    const repCached = verifyLesson(tmp, "demo", "L1-1", false, { installNpmDeps: fakeInstaller });
    assert.equal(repCached.passed, true);
    assert.equal(installedLog.length, 1);
    assert.match(repCached.checks.find((c) => c.id === "md_article_1_ts")?.detail ?? "", /openai@4\.99\.0/);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(courseDir, ".cm-cache", "verify-deps", "package.json"), "utf8"),
    ) as { dependencies: Record<string, string> };
    assert.equal(manifest.dependencies.openai, "4.99.0");

    // Acceptance 3b: wrong OpenAI method -> fail (not not_run!)
    const repBad = verifyLesson(tmp, "demo", "L1-2", false, { installNpmDeps: fakeInstaller });
    assert.equal(repBad.passed, false);
    assert.equal(repBad.checks.find((c) => c.id === "md_article_1_ts")?.status, "fail");
    assert.match(repBad.checks.find((c) => c.id === "md_article_1_ts")?.detail ?? "", /TS2339/);
    assert.equal(installedLog.length, 1);

    // Fill batch uses shared cache (0 new install calls) and passes all combos
    const repFill = verifyLesson(tmp, "demo", "L1-3", false, { installNpmDeps: fakeInstaller });
    assert.equal(repFill.passed, true);
    assert.equal(repFill.checks.find((c) => c.id === "fill_combinations_compile")?.status, "pass");
    assert.match(repFill.checks.find((c) => c.id === "fill_combinations_compile")?.detail ?? "", /openai@4\.99\.0/);
    assert.equal(installedLog.length, 1);

    // Acceptance 4: invalid / metachar / uppercase package names -> not_run, installer never called
    let rejectedInstallerCalls = 0;
    const repUnsafe = verifyLesson(tmp, "demo", "L1-4", false, {
      installNpmDeps: () => {
        rejectedInstallerCalls += 1;
        return { ok: false, error: "should not be called" };
      },
    });
    assert.equal(rejectedInstallerCalls, 0);
    assert.equal(repUnsafe.checks.length, 5);
    for (const chk of repUnsafe.checks) {
      assert.equal(chk.status, "not_run");
      assert.match(chk.detail, /không hợp lệ/i);
    }

    // Acceptance 5a: installer failure -> not_run with reason, not fail
    const repInstallErr = verifyLesson(tmp, "demo", "L1-5", false, { installNpmDeps: fakeInstaller });
    assert.equal(repInstallErr.passed, true);
    const errChk = repInstallErr.checks.find((c) => c.id === "md_article_1_ts");
    assert.equal(errChk?.status, "not_run");
    assert.match(errChk?.detail ?? "", /missing-offline-pkg.*404 Not Found/);
  } finally {
    try {
      fs.unlinkSync(path.join(tmp, "node_modules"));
    } catch {
      // ignore
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("[compiler] V-16: compileSource installs npm deps when TS2307 appears alongside TS7006/errors and maps TS7016 to not_run", () => {
  const { tmp, courseDir } = setupCourseFixture([
    {
      id: "L1-1",
      type: "article",
      data: {
        lesson_id: "L1-1",
        title: "TS2307 + TS7006 callback",
        article: {
          description_markdown: [
            "```ts",
            'import OpenAI from "openai";',
            "const client = new OpenAI();",
            'client.responses.stream({ model: "gpt-4o", input: "hi" }).on("event", (ev) => console.log(ev));',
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
        title: "TS2307 + real type error",
        article: {
          description_markdown: [
            "```ts",
            'import OpenAI from "openai";',
            "const client = new OpenAI();",
            'const n: number = "x";',
            "void client;",
            "void n;",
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
        title: "Untyped package TS7016",
        article: {
          description_markdown: [
            "```ts",
            'import untyped from "untyped-js-lib";',
            "console.log(untyped);",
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

    // Acceptance 2: TS2307 + TS7006 when installer fails -> not_run with install reason, not fail
    let failCalls = 0;
    const repFailInst = verifyLesson(tmp, "demo", "L1-1", false, {
      installNpmDeps: () => {
        failCalls += 1;
        return { ok: false, error: "offline" };
      },
    });
    assert.equal(failCalls, 1);
    assert.equal(repFailInst.passed, true);
    const chkFailInst = repFailInst.checks.find((c) => c.id === "md_article_1_ts");
    assert.equal(chkFailInst?.status, "not_run");
    assert.match(chkFailInst?.detail ?? "", /openai.*offline/);

    // Acceptance 1: TS2307 + TS7006 -> installer called once, tsc retries and passes
    let okCalls = 0;
    const stubInstaller = (verifyDepsDir: string, packages: readonly { name: string; spec: string }[]) => {
      okCalls += 1;
      const installed: Record<string, string> = {};
      for (const p of packages) {
        if (p.name === "openai") {
          const pkgDir = path.join(verifyDepsDir, "node_modules", "openai");
          fs.mkdirSync(pkgDir, { recursive: true });
          fs.writeFileSync(
            path.join(pkgDir, "package.json"),
            JSON.stringify({ name: "openai", version: "4.99.0", types: "./index.d.ts" }),
          );
          fs.writeFileSync(
            path.join(pkgDir, "index.d.ts"),
            'export default class OpenAI { responses: { stream(opts: { model: string; input: string }): { on(evName: "event", cb: (ev: { type: string }) => void): void } }; }\n',
          );
          installed.openai = "4.99.0";
        } else if (p.name === "untyped-js-lib") {
          const pkgDir = path.join(verifyDepsDir, "node_modules", "untyped-js-lib");
          fs.mkdirSync(pkgDir, { recursive: true });
          fs.writeFileSync(
            path.join(pkgDir, "package.json"),
            JSON.stringify({ name: "untyped-js-lib", version: "1.2.3", main: "./index.js" }),
          );
          fs.writeFileSync(path.join(pkgDir, "index.js"), "module.exports = {};\n");
          installed["untyped-js-lib"] = "1.2.3";
        }
      }
      return { ok: true, installed };
    };

    const repPass = verifyLesson(tmp, "demo", "L1-1", false, { installNpmDeps: stubInstaller });
    assert.equal(okCalls, 1);
    assert.equal(repPass.passed, true);
    const chkPass = repPass.checks.find((c) => c.id === "md_article_1_ts");
    assert.equal(chkPass?.status, "pass");
    assert.match(chkPass?.detail ?? "", /openai@4\.99\.0/);

    // Acceptance 3: TS2307 + real type error remaining after install -> fail
    const repRealErr = verifyLesson(tmp, "demo", "L1-2", false, { installNpmDeps: stubInstaller });
    assert.equal(repRealErr.passed, false);
    const chkRealErr = repRealErr.checks.find((c) => c.id === "md_article_1_ts");
    assert.equal(chkRealErr?.status, "fail");
    assert.match(chkRealErr?.detail ?? "", /TS2322/);

    // Acceptance 4: installed package without types -> TS7016 mapped to not_run mentioning package name
    const repUntyped = verifyLesson(tmp, "demo", "L1-3", false, { installNpmDeps: stubInstaller });
    assert.equal(repUntyped.passed, true);
    const chkUntyped = repUntyped.checks.find((c) => c.id === "md_article_1_ts");
    assert.equal(chkUntyped?.status, "not_run");
    assert.match(chkUntyped?.detail ?? "", /untyped-js-lib/);
    assert.ok(fs.existsSync(path.join(courseDir, ".cm-cache", "verify-deps", "node_modules", "untyped-js-lib")));
  } finally {
    try {
      fs.unlinkSync(path.join(tmp, "node_modules"));
    } catch {
      // ignore
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test(
  "[compiler] V-15 (online integration): installs real npm openai into verify-deps and catches bad SDK method",
  { skip: process.env.CM_RUN_ONLINE_TESTS !== "1" },
  () => {
    const { tmp, courseDir } = setupCourseFixture([
      {
        id: "L1-1",
        type: "article",
        data: {
          lesson_id: "L1-1",
          title: "Real OpenAI SDK",
          article: {
            description_markdown: [
              "```ts",
              'import OpenAI from "openai";',
              "const client = new OpenAI({ apiKey: 'sk-test' });",
              "void client.responses.create;",
              "```",
              "```ts",
              'import OpenAI from "openai";',
              "const client = new OpenAI({ apiKey: 'sk-test' });",
              "client.nonExistentMethod();",
              "```",
              "```ts",
              'import OpenAI from "openai";',
              "const client = new OpenAI({ apiKey: 'sk-test' });",
              'client.responses.stream({ model: "gpt-4o", input: "hi" }).on("event", (ev) => console.log(ev));',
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
      const rep = verifyLesson(tmp, "demo", "L1-1", false);
      const okCheck = rep.checks.find((c) => c.id === "md_article_1_ts");
      const badCheck = rep.checks.find((c) => c.id === "md_article_2_ts");
      const callbackCheck = rep.checks.find((c) => c.id === "md_article_3_ts");
      assert.equal(okCheck?.status, "pass");
      assert.match(okCheck?.detail ?? "", /openai@\d+\.\d+\.\d+/);
      assert.equal(badCheck?.status, "fail");
      assert.match(badCheck?.detail ?? "", /TS2339/);
      assert.equal(callbackCheck?.status, "pass");
      assert.match(callbackCheck?.detail ?? "", /openai@\d+\.\d+\.\d+/);
      assert.ok(fs.existsSync(path.join(courseDir, ".cm-cache", "verify-deps", "package-lock.json")));
    } finally {
      try {
        fs.unlinkSync(path.join(tmp, "node_modules"));
      } catch {
        // ignore
      }
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
    }
  },
);

test("V-17: buildAgyArgs passes --json-schema file path for JSON steps/patch and omits it when no schema applies", () => {
  const stepCases: Array<{ stepKey: string; schemaKey?: string; expectedFile: string }> = [
    { stepKey: "brief", expectedFile: "brief.json" },
    { stepKey: "research", expectedFile: "research.json" },
    { stepKey: "curriculum", expectedFile: "curriculum.json" },
    { stepKey: "curriculum-review", expectedFile: "curriculum-review.json" },
    { stepKey: "lesson", expectedFile: "lesson.json" },
    { stepKey: "lesson:quiz", expectedFile: "lesson-quiz.json" },
    { stepKey: "lesson", schemaKey: "lesson-patch", expectedFile: "lesson-patch.json" },
    { stepKey: "lesson-review", expectedFile: "lesson-review.json" },
    { stepKey: "course-review", expectedFile: "course-review.json" },
  ];

  for (const tc of stepCases) {
    const args = buildAgyArgs(
      { model: "gemini-4-hydrogen", effort: "medium" },
      tc.stepKey,
      tc.schemaKey ? { schemaKey: tc.schemaKey } : undefined,
    );
    const flagIdx = args.indexOf("--json-schema");
    assert.ok(flagIdx >= 0, `expected --json-schema for ${tc.stepKey}/${tc.schemaKey ?? ""}`);
    const schemaPath = args[flagIdx + 1];
    assert.ok(schemaPath && !schemaPath.trim().startsWith("{"), "must pass schema path, not inline JSON");
    assert.ok(schemaPath.endsWith(path.join("schemas", tc.expectedFile)));
    assert.equal(fs.existsSync(schemaPath), true, `missing schema file: ${schemaPath}`);
    const parsedSchema = JSON.parse(fs.readFileSync(schemaPath, "utf8")) as { type?: string };
    assert.equal(parsedSchema.type, "object");
  }

  for (const noSchemaKey of ["", "non-json-step"]) {
    const omittedArgs = buildAgyArgs(
      { model: "gemini-4-hydrogen", effort: "medium" },
      "lesson",
      { schemaKey: noSchemaKey },
    );
    assert.equal(omittedArgs.includes("--json-schema"), false);
    assert.equal(selectAgySchemaFile(noSchemaKey), null);
  }
});

test("V-17: parseAgyStreamOutput and resolveAgyJsonResult read structured_output directly and fall back to extractJson when absent", () => {
  const richStructured = {
    lesson_id: "L1-1",
    title: 'HTTP Server với "Kestrel"',
    article: {
      description_markdown:
        'Bài viết nhắc `"Kestrel"` và `Kestrel` trong code:\n```ts\nconst name = "Kestrel";\nconsole.log(name);\n```',
    },
  };
  const brokenTextWithValidStructured = JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      // Deliberately broken quotes in text response so extractJson would fail if called
      response: '{"lesson_id":"L1-1","broken":""Kestrel""}',
      structured_output: richStructured,
      usage: { total_tokens: 321 },
    },
  });

  const parsedWithStructured = parseAgyStreamOutput(brokenTextWithValidStructured, "", "lesson");
  assert.deepEqual(parsedWithStructured.structuredOutput, richStructured);
  const resolvedDirect = resolveAgyJsonResult(parsedWithStructured);
  assert.deepEqual(resolvedDirect.parsed_json, richStructured);
  assert.equal((resolvedDirect.parsed_json as typeof richStructured).article.description_markdown.includes('"Kestrel"'), true);
  assert.equal(resolvedDirect.raw_output.includes("Kestrel"), true);

  const withoutStructured = JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      response: 'Here is JSON:\n```json\n{"verdict":"pass","checks":[]}\n```',
      usage: { total_tokens: 55 },
    },
  });
  const parsedFallback = parseAgyStreamOutput(withoutStructured, "", "lesson-review");
  assert.equal(parsedFallback.structuredOutput, null);
  const resolvedFallback = resolveAgyJsonResult(parsedFallback);
  assert.deepEqual(resolvedFallback.parsed_json, { verdict: "pass", checks: [] });
});

test("V-17: non-object structured_output (array or primitive) is ignored/rejected cleanly and saves raw diagnostics", async () => {
  const arrayStructuredStream = JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      response: "",
      structured_output: ["S01", "S02"],
    },
  });
  const parsedArray = parseAgyStreamOutput(arrayStructuredStream, "", "lesson");
  assert.equal(parsedArray.structuredOutput, null);
  assert.equal(parsedArray.rawStructuredOutput, '["S01","S02"]');
  assert.throws(
    () => resolveAgyJsonResult(parsedArray),
    (err: unknown) =>
      typeof err === "object" &&
      err !== null &&
      "raw_output" in err &&
      (err as { raw_output: string }).raw_output === '["S01","S02"]',
  );

  const primitiveStructuredStream = JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      response: "",
      structured_output: "just a primitive string",
    },
  });
  const parsedPrimitive = parseAgyStreamOutput(primitiveStructuredStream, "", "lesson");
  assert.equal(parsedPrimitive.structuredOutput, null);
  assert.equal(parsedPrimitive.rawStructuredOutput, "just a primitive string");
  assert.throws(
    () => resolveAgyJsonResult(parsedPrimitive),
    (err: unknown) =>
      typeof err === "object" &&
      err !== null &&
      "raw_output" in err &&
      (err as { raw_output: string }).raw_output === "just a primitive string",
  );

  // When non-object structured_output has valid JSON object in text response, fallback succeeds
  const arrayStructuredWithValidText = JSON.stringify({
    event: "result",
    result: {
      status: "SUCCESS",
      response: '{"lesson_id":"L1-1","title":"Fallback OK"}',
      structured_output: ["S01", "S02"],
    },
  });
  const parsedArrayFallback = parseAgyStreamOutput(arrayStructuredWithValidText, "", "lesson");
  assert.equal(parsedArrayFallback.structuredOutput, null);
  assert.deepEqual(resolveAgyJsonResult(parsedArrayFallback).parsed_json, {
    lesson_id: "L1-1",
    title: "Fallback OK",
  });

  // Verify orchestrator rejects non-object resolved output and preserves raw in .cm-cache/
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v17-raw-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "roles", "05-lesson.md"), "LESSON_ROLE");
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "metadata.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ audience: "devs" }));
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", title: "M1", lessons: [{ lesson_id: "L1-1", title: "Intro", type: "article" }] }],
      }),
    );

    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 1,
        timeout_secs: 60,
        force: false,
        execute: async () => {
          const parsed = parseAgyStreamOutput(arrayStructuredStream, "", "lesson");
          const resolved = resolveAgyJsonResult(parsed);
          return {
            provider: "agy",
            model: "gemini-4-hydrogen",
            raw_output: resolved.raw_output,
            parsed_json: resolved.parsed_json,
            tokens: 10,
            duration_ms: 5,
          };
        },
      }),
      /L1-1\.lesson\.raw\.txt/,
    );
    assert.equal(fs.existsSync(path.join(courseDir, "lessons", "L1-1.json")), false);
    const savedRaw = path.join(courseDir, ".cm-cache", "L1-1.lesson.raw.txt");
    assert.equal(fs.existsSync(savedRaw), true);
    assert.equal(fs.readFileSync(savedRaw, "utf8"), '["S01","S02"]');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-18: readonly settings deny command(*), lesson-patch uses readonly/BASE_TOOLS across agy and claude, and lesson write keeps captions", () => {
  const readonlySettings = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "scripts/course-manager/agy-settings-readonly.json"), "utf8"),
  ) as { permissions?: { deny?: string[] } };
  const lessonSettings = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "scripts/course-manager/agy-settings-lesson.json"), "utf8"),
  ) as { permissions?: { deny?: string[] } };

  assert.equal((readonlySettings.permissions?.deny ?? []).includes("command(*)"), true);
  assert.equal((lessonSettings.permissions?.deny ?? []).includes("command(*)"), false);

  const patchArgs = buildAgyArgs(
    { model: "gemini-4-hydrogen", effort: "high" },
    "lesson",
    { schemaKey: "lesson-patch" },
  );
  assert.match(patchArgs[patchArgs.indexOf("--settings") + 1], /agy-settings-readonly\.json$/);
  assert.match(patchArgs[patchArgs.indexOf("--json-schema") + 1], /schemas[\\/]lesson-patch\.json$/);

  const writeArgs = buildAgyArgs({ model: "gemini-4-hydrogen", effort: "high" }, "lesson");
  assert.match(writeArgs[writeArgs.indexOf("--settings") + 1], /agy-settings-lesson\.json$/);
  assert.match(writeArgs[writeArgs.indexOf("--json-schema") + 1], /schemas[\\/]lesson\.json$/);

  const patchCap = getStepCapability("lesson", { schemaKey: "lesson-patch" });
  assert.deepEqual(patchCap.allowed, ["Read", "Glob", "Grep"]);
  assert.deepEqual(patchCap.required, []);

  const claudePatchArgs = buildClaudeArgs(
    { model: "sonnet", effort: "high" },
    "lesson",
    { schemaKey: "lesson-patch" },
  );
  const allowedToolsVal = claudePatchArgs[claudePatchArgs.indexOf("--allowedTools") + 1] ?? "";
  assert.equal(allowedToolsVal, "Read,Glob,Grep");
  assert.equal(allowedToolsVal.includes("youtube-captions"), false);
  assert.equal(allowedToolsVal.includes("Bash"), false);

  const denied = classifyPermissionDenials(["Bash"], "lesson", { schemaKey: "lesson-patch" });
  assert.deepEqual(denied.blockingDenied, []);
  assert.deepEqual(denied.infoDenied, ["Bash"]);
});

test("V-20: patch bundle includes write rules and array semantics; structural guard blocks array corruption, preserves null deletes, saves raw patch, and records retry num_turns", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v20-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "roles", "05-lesson", "common.md"), "COMMON_05_MARKER");
    fs.writeFileSync(path.join(skillDir, "roles", "05-lesson", "practice.md"), "PRACTICE_05_MARKER");
    fs.writeFileSync(path.join(skillDir, "references", "principles.md"), "PRINCIPLES_MARKER");
    fs.writeFileSync(path.join(skillDir, "references", "writing.md"), "WRITING_MARKER");
    fs.writeFileSync(path.join(skillDir, "references", "platform.md"), "PLATFORM_MARKER\n## Công cụ cục bộ\n- youtube-captions.ts\n");

    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "metadata.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ audience: "devs" }));
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", title: "M1", lessons: [{ lesson_id: "L1-4", title: "Thuc hanh", type: "practice" }] }],
      }),
    );

    const basePracticeLesson: Record<string, unknown> = {
      lesson_id: "L1-4",
      title: "Thuc hanh",
      short_description: "Tom tat",
      summary: "Ket luan",
      duration_seconds: 120,
      source_ids: ["S01"],
      resources: [],
      suggested_videos: [],
      extra_field: "delete-me",
      practice: {
        mode: "checklist",
        instructions_markdown: "Muc tieu thuc hanh.",
        checklist_items: [
          {
            id: "step-1",
            title: "Cai Node",
            action: "Tai Node 22.6+",
            expected: "Node da cai",
            record: "",
            common_errors: ["Loi khac: dan vao AI Summary."],
          },
          {
            id: "step-2",
            title: "Cai SDK",
            action: "Chay npm install openai",
            expected: "Goi openai duoc tai",
            record: "",
            common_errors: ["Loi khac: dan vao AI Summary."],
          },
        ],
      },
    };
    const lessonPath = path.join(courseDir, "lessons", "L1-4.json");
    fs.writeFileSync(lessonPath, `${JSON.stringify(basePracticeLesson, null, 2)}\n`, "utf8");

    // 1. Patch bundle contains 05-lesson/common.md + practice.md + platform + JSON Patch rules (and drops youtube-captions)
    const patchBundle = buildPromptBundle(tmp, "demo", "L1-4", "patch", []);
    assert.ok(patchBundle.prompt.includes("COMMON_05_MARKER"));
    assert.ok(patchBundle.prompt.includes("PRACTICE_05_MARKER"));
    assert.ok(patchBundle.prompt.includes("PRINCIPLES_MARKER"));
    assert.ok(patchBundle.prompt.includes("WRITING_MARKER"));
    assert.ok(patchBundle.prompt.includes("PLATFORM_MARKER"));
    assert.equal(patchBundle.prompt.includes("youtube-captions.ts"), false);
    assert.match(patchBundle.prompt, /RFC 6902/i);
    assert.match(patchBundle.prompt, /JSON Pointer/i);
    assert.equal(/Merge Patch/i.test(patchBundle.prompt), false);

    // 2. Unit structural guard checks directly:
    // 2a. [0, 1, 2] array replacement rejected
    const badIdxRes = applyJsonPatch(basePracticeLesson, [
      { op: "replace", path: "/practice/checklist_items", value: [0, 1, 2] },
    ]);
    assert.equal(badIdxRes.ok, true);
    const idxErrs = validatePatchedLessonStructure(
      basePracticeLesson,
      (badIdxRes.ok ? badIdxRes.value : {}) as Record<string, unknown>,
    );
    assert.ok(idxErrs.some((e) => e.includes("practice.checklist_items[0]") && e.includes("JSON object")));

    // 2b. Partial item missing `action` rejected
    const partialItemRes = applyJsonPatch(basePracticeLesson, [
      {
        op: "replace",
        path: "/practice/checklist_items",
        value: [
          { id: "step-1", title: "Cai Node", expected: "OK", record: "", common_errors: ["Loi khac: AI Summary."] },
        ],
      },
    ]);
    assert.equal(partialItemRes.ok, true);
    const partialErrs = validatePatchedLessonStructure(
      basePracticeLesson,
      (partialItemRes.ok ? partialItemRes.value : {}) as Record<string, unknown>,
    );
    assert.ok(partialErrs.some((e) => e.includes("practice.checklist_items[0]") && e.includes("'action'")));

    // 2c. Protected fields cannot be removed or set to null, while extra_field can be removed
    const rmTitleRes = applyJsonPatch(basePracticeLesson, [{ op: "remove", path: "/title" }]);
    assert.equal(rmTitleRes.ok, true);
    assert.ok(
      validatePatchedLessonStructure(
        basePracticeLesson,
        (rmTitleRes.ok ? rmTitleRes.value : {}) as Record<string, unknown>,
      ).some((e) => e.includes("title")),
    );
    const nullTitleRes = applyJsonPatch(basePracticeLesson, [{ op: "replace", path: "/title", value: null }]);
    assert.equal(nullTitleRes.ok, true);
    assert.ok(
      validatePatchedLessonStructure(
        basePracticeLesson,
        (nullTitleRes.ok ? nullTitleRes.value : {}) as Record<string, unknown>,
      ).some((e) => e.includes("title") && e.includes("null")),
    );
    const rmExtraRes = applyJsonPatch(basePracticeLesson, [
      { op: "remove", path: "/extra_field" },
      { op: "replace", path: "/title", value: "Thuc hanh" },
    ]);
    assert.equal(rmExtraRes.ok, true);
    const okNullMerged = (rmExtraRes.ok ? rmExtraRes.value : {}) as Record<string, unknown>;
    assert.equal("extra_field" in okNullMerged, false);
    assert.deepEqual(validatePatchedLessonStructure(basePracticeLesson, okNullMerged), []);

    // 3. Orchestrator flow on review patch: first patch returns [0, 1, 2] -> NOT written, raw saved,
    // feedback injected into next patch attempt, second patch targets leaf & removes extra_field -> written + saved in patch.r2.json
    const beforeBytes = fs.readFileSync(lessonPath);
    let revRound = 0;
    let patchCalls = 0;
    let sawFeedbackInPrompt = false;
    const validPatchOps = [
      { op: "replace", path: "/practice/checklist_items/0/expected", value: "Node LTS da cai" },
      { op: "replace", path: "/practice/checklist_items/1/common_errors/0", value: "Loi khac: sao chep loi, bam AI Summary." },
      { op: "remove", path: "/extra_field" },
    ];
    const outcome = await runLesson(tmp, "demo", "L1-4", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async (_p, stepKey, _cwd, prompt) => {
        if (stepKey === "lesson-review") {
          revRound += 1;
          if (revRound === 1) {
            return {
              provider: "agy",
              model: "gemini-4-hydrogen-high",
              raw_output: "{}",
              parsed_json: {
                verdict: "needs_fix",
                checks: makePassReview("practice").checks,
                issues: [
                  {
                    location: "practice.checklist_items[0].expected",
                    criterion: "outcome_and_level",
                    problem: "Can ghi ro hon",
                    fix: "Sua expected cua step-1",
                    category: "insufficient_description",
                    severity: "blocking",
                    rule_ref: "platform.md: Practice",
                  },
                ],
              },
              tokens: 20,
              duration_ms: 5,
              num_turns: 2,
            };
          }
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: makePassReview("practice"),
            tokens: 15,
            duration_ms: 5,
            num_turns: 1,
          };
        }
        patchCalls += 1;
        if (patchCalls === 1) {
          // Verify disk lesson has NOT been overwritten before valid patch arrives
          assert.deepEqual(fs.readFileSync(lessonPath), beforeBytes);
          const badOps = [{ op: "replace", path: "/practice/checklist_items", value: [0, 1, 2] }];
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: JSON.stringify({ patch: badOps }),
            parsed_json: { patch: badOps },
            tokens: 12,
            duration_ms: 5,
            num_turns: 1,
          };
        }
        // Retry must receive structural guard violation inside "# Lỗi máy móc cần sửa ngay"
        assert.deepEqual(fs.readFileSync(lessonPath), beforeBytes);
        assert.match(prompt, /# Lỗi máy móc cần sửa ngay[\s\S]*practice\.checklist_items\[0\]/);
        sawFeedbackInPrompt = true;
        return {
          provider: "agy",
          model: "gemini-4-hydrogen-high",
          raw_output: JSON.stringify({ patch: validPatchOps }),
          parsed_json: { patch: validPatchOps },
          tokens: 18,
          duration_ms: 6,
          num_turns: 1,
        };
      },
    });
    assert.equal(outcome.final_status, "đạt");
    assert.equal(patchCalls, 2);
    assert.equal(sawFeedbackInPrompt, true);
    const updatedLesson = JSON.parse(fs.readFileSync(lessonPath, "utf8")) as {
      extra_field?: unknown;
      practice: { checklist_items: Array<{ id: string; expected: string }> };
    };
    assert.equal("extra_field" in updatedLesson, false);
    assert.equal(updatedLesson.practice.checklist_items.length, 2);
    assert.equal(updatedLesson.practice.checklist_items[0].expected, "Node LTS da cai");

    // Verify raw patch turn artifacts saved for both rejected and applied turns, plus patch field on patch.r2.json
    const turn1 = JSON.parse(fs.readFileSync(path.join(courseDir, ".cm-cache", "L1-4.patch.turn-1.json"), "utf8")) as {
      applied: boolean;
      guard_errors: string[];
      patch: unknown;
    };
    assert.equal(turn1.applied, false);
    assert.ok(turn1.guard_errors.length > 0);
    assert.deepEqual(turn1.patch, [{ op: "replace", path: "/practice/checklist_items", value: [0, 1, 2] }]);

    const r2Rec = JSON.parse(fs.readFileSync(path.join(courseDir, ".cm-cache", "L1-4.patch.r2.json"), "utf8")) as {
      patch?: unknown;
    };
    assert.deepEqual(r2Rec.patch, validPatchOps);

    // 4. Exhausting patch_lint_retry guard retries returns cần_sửa cleanly without throwing/HALTing, and records num_turns in trace
    const runLogPath = path.join(courseDir, "run-log.jsonl");
    if (fs.existsSync(runLogPath)) fs.unlinkSync(runLogPath);
    fs.rmSync(path.join(courseDir, "reviews"), { recursive: true, force: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      lessonPath,
      `${JSON.stringify({ ...basePracticeLesson, short_description: "S01 lint fail", extra_field: "keep" }, null, 2)}\n`,
      "utf8",
    );
    const beforeLintBytes = fs.readFileSync(lessonPath);
    const badLintPatch = [{ op: "replace", path: "/practice/checklist_items", value: [0, 1] }];
    const lintGuardFailOutcome = await runLesson(tmp, "demo", "L1-4", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "agy",
        model: "gemini-4-hydrogen-high",
        raw_output: JSON.stringify({ patch: badLintPatch }),
        parsed_json: { patch: badLintPatch },
        tokens: 10,
        duration_ms: 4,
        num_turns: 3,
      }),
    });
    assert.equal(lintGuardFailOutcome.final_status, "cần_sửa");
    assert.deepEqual(fs.readFileSync(lessonPath), beforeLintBytes);
    const retryTrace = lintGuardFailOutcome.traces.find((t) => t.phase === "patch_lint_retry_1");
    assert.ok(retryTrace);
    assert.match(retryTrace.detail, /num_turns=3/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-21: cycles đếm duy nhất từ reviews/<id>.r<N>.json, bỏ qua run-log và không tăng khi lượt review lỗi", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v21-cycles-"));
  try {
    createMinimalSkillRepo(tmp);
    const repoCourseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(repoCourseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(repoCourseDir, "reviews"), { recursive: true });

    fs.writeFileSync(path.join(repoCourseDir, "metadata.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(
      path.join(repoCourseDir, "brief.json"),
      JSON.stringify({ target_language: "vi", target_level: "beginner" }),
    );
    fs.writeFileSync(path.join(repoCourseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(repoCourseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            title: "Module 1",
            lessons: [
              { lesson_id: "L1-1", title: "Tiêu đề L1-1", type: "article" },
              { lesson_id: "L1-2", title: "Tiêu đề L1-2", type: "article" },
              { lesson_id: "L1-3", title: "Tiêu đề L1-3", type: "article" },
              { lesson_id: "L1-4", title: "Tiêu đề L1-4", type: "article" },
            ],
          },
        ],
      }),
    );

    const makeArticle = (id: string) => ({
      lesson_id: id,
      title: `Tiêu đề ${id}`,
      short_description: "Mô tả ngắn",
      summary: "Tóm tắt",
      article: { description_markdown: "Bạn hãy học nội dung bài học chuẩn tiếng Việt." },
    });
    for (const id of ["L1-1", "L1-2", "L1-3", "L1-4"]) {
      fs.writeFileSync(path.join(repoCourseDir, "lessons", `${id}.json`), JSON.stringify(makeArticle(id)));
    }

    const needsFix = JSON.stringify({
      verdict: "needs_fix",
      checks: makePassReview("article").checks,
      issues: [
        {
          location: "article.description_markdown",
          criterion: "factual_accuracy",
          problem: "Cần sửa",
          fix: "Sửa lại",
          category: "factual_accuracy",
          severity: "blocking",
          rule_ref: "roles/05-lesson/common.md: đối chiếu nguồn",
        },
      ],
    });
    const passRev = JSON.stringify(makePassReview("article"));

    // L1-1: 2 file r1, r2 + 5 dòng step 6 trong run-log -> cycles=2, cần_sửa
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-1.json"), needsFix);
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-1.r1.json"), needsFix);
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-1.r2.json"), needsFix);

    // L1-2: không có file r* (kể cả có reviews/L1-2.json) + 4 dòng step 6 -> cycles=0, cần_sửa
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-2.json"), needsFix);

    // L1-3: 3 file r1..r3 chưa pass -> cycles=3, quá_trần
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-3.json"), needsFix);
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-3.r1.json"), needsFix);
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-3.r2.json"), needsFix);
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-3.r3.json"), needsFix);

    // L1-4: 3 file r1..r3 nhưng đạt -> cycles=3, đạt (không quá_trần)
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-4.json"), passRev);
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-4.r1.json"), needsFix);
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-4.r2.json"), needsFix);
    fs.writeFileSync(path.join(repoCourseDir, "reviews", "L1-4.r3.json"), passRev);

    fs.writeFileSync(
      path.join(repoCourseDir, "run-log.jsonl"),
      [
        JSON.stringify({ step: 6, lesson_id: "L1-1", role: "lesson-review", action: "end", result: "needs_fix" }),
        JSON.stringify({ step: 6, lesson_id: "L1-1", role: "lesson-review", action: "end", result: "error" }),
        JSON.stringify({ step: 6, lesson_id: "L1-1", role: "lesson-review", action: "end", result: "needs_fix" }),
        JSON.stringify({ step: 6, lesson_id: "L1-1", role: "lesson-review", action: "end", result: "rerun" }),
        JSON.stringify({ step: 6, lesson_id: "L1-1", role: "lesson-review", action: "end", result: "error" }),
        JSON.stringify({ step: 6, lesson_id: "L1-2", role: "lesson-review", action: "end", result: "needs_fix" }),
        JSON.stringify({ step: 6, lesson_id: "L1-2", role: "lesson-review", action: "end", result: "needs_fix" }),
        JSON.stringify({ step: 6, lesson_id: "L1-2", role: "lesson-review", action: "end", result: "needs_fix" }),
        JSON.stringify({ step: 6, lesson_id: "L1-2", role: "lesson-review", action: "end", result: "error" }),
      ].join("\n"),
    );

    const rep = inspectCourse(tmp, repoCourseDir, false);
    const byId = new Map(rep.lessons.map((l) => [l.lesson_id, l]));
    assert.equal(byId.get("L1-1")?.cycles, 2);
    assert.equal(byId.get("L1-1")?.status, "cần_sửa");
    assert.equal(byId.get("L1-1")?.capped, false);

    assert.equal(byId.get("L1-2")?.cycles, 0);
    assert.equal(byId.get("L1-2")?.status, "cần_sửa");
    assert.equal(byId.get("L1-2")?.capped, false);

    assert.equal(byId.get("L1-3")?.cycles, 3);
    assert.equal(byId.get("L1-3")?.status, "quá_trần");
    assert.equal(byId.get("L1-3")?.capped, true);

    assert.equal(byId.get("L1-4")?.cycles, 3);
    assert.equal(byId.get("L1-4")?.status, "đạt");
    assert.equal(byId.get("L1-4")?.capped, false);

    // Lượt review lỗi không ghi file review thì cycles vẫn giữ nguyên là 2
    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        execute: async (_p, stepKey) => {
          if (stepKey !== "lesson-review") {
            const p = { patch: [{ op: "replace", path: "/short_description", value: "Đã sửa" }] };
            return { provider: "agy", model: "gemini-4-hydrogen-high", raw_output: JSON.stringify(p), parsed_json: p, tokens: 5, duration_ms: 2 };
          }
          throw new Error("Simulated review failure");
        },
      }),
      /Simulated review failure/,
    );
    const repAfterErr = inspectCourse(tmp, repoCourseDir, false);
    assert.equal(repAfterErr.lessons.find((l) => l.lesson_id === "L1-1")?.cycles, 2);

    // Lượt chạy tiếp dùng cycles=2 < max_cycles(3), hoàn thành r3 -> đạt với cycles_used=3
    const okOutcome = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => {
        const rev = makePassReview("article");
        return { provider: "agy", model: "gemini-4-hydrogen-high", raw_output: JSON.stringify(rev), parsed_json: rev, tokens: 5, duration_ms: 2 };
      },
    });
    assert.equal(okOutcome.final_status, "đạt");
    assert.equal(okOutcome.cycles_used, 3);
    assert.equal(inspectCourse(tmp, repoCourseDir, false).lessons.find((l) => l.lesson_id === "L1-1")?.cycles, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-22: RFC 6902 JSON Patch ops, atomic rejection, ~1/~0 escapes, and protected field removal guard", async () => {
  // 1. replace /quiz/questions/1/explanation chỉ sửa field đó, giữ nguyên phần tử khác
  const quizDoc = {
    lesson_id: "L1-5",
    title: "Quiz",
    short_description: "Tom tat",
    summary: "Tong ket",
    source_ids: ["S01"],
    quiz: {
      questions: [
        {
          id: "q1",
          prompt: "Cau 1?",
          options: [{ text: "A" }, { text: "B" }],
          correct_index: 0,
          explanation: "Giai thich q1 du do dai quy dinh de giu nguyen hoan toan.",
        },
        {
          id: "q2",
          prompt: "Cau 2?",
          options: [{ text: "C" }, { text: "D" }],
          correct_index: 1,
          explanation: "Giai thich cu can sua.",
        },
      ],
    },
  };
  const qPatch = [{ op: "replace", path: "/quiz/questions/1/explanation", value: "Giai thich moi chinh xac cho q2." }];
  const qRes = applyJsonPatch(quizDoc, qPatch);
  assert.equal(qRes.ok, true);
  if (qRes.ok) {
    const out = qRes.value as typeof quizDoc;
    assert.deepEqual(out.quiz.questions[0], quizDoc.quiz.questions[0]);
    assert.equal(out.quiz.questions[1].explanation, "Giai thich moi chinh xac cho q2.");
    assert.deepEqual(validatePatchedLessonStructure(quizDoc, out as Record<string, unknown>), []);
  }

  // 2. add /practice/checklist_items/- thêm phần tử đủ field
  const pracDoc = {
    lesson_id: "L1-4",
    title: "Practice",
    short_description: "Tom tat",
    summary: "Tong ket",
    practice: {
      mode: "checklist",
      instructions_markdown: "Muc tieu.",
      checklist_items: [
        {
          id: "step-1",
          title: "Buoc 1",
          action: "Chay lenh node -v",
          expected: "In phien ban Node",
          record: "",
          common_errors: ["Loi khac: AI Summary."],
        },
      ],
    },
  };
  const newItem = {
    id: "step-2",
    title: "Buoc 2",
    action: "Chay npm install openai",
    expected: "Cai goi thanh cong",
    record: "",
    common_errors: ["Loi khac: AI Summary."],
  };
  const addRes = applyJsonPatch(pracDoc, [{ op: "add", path: "/practice/checklist_items/-", value: newItem }]);
  assert.equal(addRes.ok, true);
  if (addRes.ok) {
    const out = addRes.value as typeof pracDoc;
    assert.equal(out.practice.checklist_items.length, 2);
    assert.deepEqual(out.practice.checklist_items[1], newItem);
    assert.deepEqual(validatePatchedLessonStructure(pracDoc, out as Record<string, unknown>), []);
  }

  // 3. replace path không tồn tại -> atomic reject (op hợp lệ trước đó cũng không áp)
  const missingRes = applyJsonPatch(quizDoc, [
    { op: "replace", path: "/title", value: "Tieu de tam" },
    { op: "replace", path: "/quiz/questions/5/explanation", value: "Out of bounds" },
  ]);
  assert.equal(missingRes.ok, false);
  assert.equal(quizDoc.title, "Quiz");

  // 4. op move bị từ chối
  const moveRes = applyJsonPatch(quizDoc, [{ op: "move", from: "/title", path: "/summary" }]);
  assert.equal(moveRes.ok, false);

  // 5. Path có ~1 và ~0 -> áp đúng RFC 6901
  const escapeDoc = { meta: { "a/b": "old", "c~d": "keep", "m~1n": "raw" } };
  const escapeRes = applyJsonPatch(escapeDoc, [
    { op: "replace", path: "/meta/a~1b", value: "new-slash" },
    { op: "replace", path: "/meta/c~0d", value: "new-tilde" },
    { op: "replace", path: "/meta/m~01n", value: "still-tilde1" },
  ]);
  assert.equal(escapeRes.ok, true);
  if (escapeRes.ok) {
    assert.deepEqual(escapeRes.value, {
      meta: { "a/b": "new-slash", "c~d": "new-tilde", "m~1n": "still-tilde1" },
    });
  }

  // 6. Qua runLesson thật với code_exercise:
  //    - lượt 1: remove /code/instructions -> guard chặn, lưu turn-1.json, không ghi file
  //    - lượt 2: replace path không tồn tại + op move -> guard chặn không áp một phần, lưu turn-2.json
  //    - lượt kế (vòng retry từ review): sửa đúng /code/blanks/0/feedback -> ghi file & đạt
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v22-e2e-"));
  try {
    createMinimalSkillRepo(tmp);
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "metadata.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ audience: "devs" }));
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", title: "M1", lessons: [{ lesson_id: "L2-3", title: "Code Fill", type: "code_exercise" }] }],
      }),
    );

    const codeLesson = {
      lesson_id: "L2-3",
      title: "Code Fill",
      short_description: "Tom tat",
      summary: "Tong ket",
      duration_seconds: 120,
      source_ids: ["S01"],
      resources: [],
      suggested_videos: [],
      code: {
        mode: "fill",
        language: "typescript",
        file_path: "prompt.ts",
        instructions: "Dien vai tro vao cho trong.",
        starter_source: "export const role = {{blank:b1}};\n",
        reference_solution: "export const role = \"developer\";\n",
        blanks: [
          { id: "b1", accepted_answers: ["\"developer\"", "'developer'"], feedback: "Part B, Bai 1 va Part B, Bai 2" },
        ],
        hints: ["Dung chuoi developer."],
        tests: [],
      },
    };
    const lessonPath = path.join(courseDir, "lessons", "L2-3.json");
    fs.writeFileSync(lessonPath, `${JSON.stringify(codeLesson, null, 2)}\n`, "utf8");
    const beforeBytes = fs.readFileSync(lessonPath);

    const makeCodeReviewPass = () => ({
      verdict: "pass",
      checks: [
        "factual_accuracy",
        "tool_versions",
        "outcome_and_level",
        "frame_consistency",
        "verification",
        "language",
        "tone_and_flow",
        "lesson_flow",
        "answers",
      ].map((criterion) => ({ criterion, result: "ok", basis: "verified", refs: ["code"], verified_by: "tool" })),
      issues: [],
    });

    let revCount = 0;
    let patchCount = 0;
    const guardFailOutcome = await runLesson(tmp, "demo", "L2-3", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async (_p, stepKey) => {
        if (stepKey === "lesson-review") {
          revCount += 1;
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: {
              verdict: "needs_fix",
              checks: makeCodeReviewPass().checks,
              issues: [
                {
                  location: "code.blanks[0].feedback",
                  criterion: "language",
                  problem: "Gop nhan Part B",
                  fix: "Sua thanh Part B (Bai 1, Bai 2)",
                  category: "style_or_wording",
                  severity: "blocking",
                  rule_ref: "writing.md",
                },
              ],
            },
            tokens: 10,
            duration_ms: 4,
          };
        }
        patchCount += 1;
        if (patchCount === 1) {
          const ops = [{ op: "remove", path: "/code/instructions" }];
          return { provider: "agy", model: "gemini-4-hydrogen-high", raw_output: JSON.stringify({ patch: ops }), parsed_json: { patch: ops }, tokens: 10, duration_ms: 4 };
        }
        const badOps = [
          { op: "replace", path: "/title", value: "Should Not Apply" },
          { op: "move", from: "/title", path: "/summary" },
        ];
        return { provider: "agy", model: "gemini-4-hydrogen-high", raw_output: JSON.stringify({ patch: badOps }), parsed_json: { patch: badOps }, tokens: 10, duration_ms: 4 };
      },
    });
    assert.equal(revCount, 1);
    assert.equal(patchCount, 2);
    assert.equal(guardFailOutcome.final_status, "cần_sửa");
    assert.deepEqual(fs.readFileSync(lessonPath), beforeBytes);
    const t1 = JSON.parse(fs.readFileSync(path.join(courseDir, ".cm-cache", "L2-3.patch.turn-1.json"), "utf8")) as { applied: boolean; guard_errors: string[] };
    assert.equal(t1.applied, false);
    assert.ok(t1.guard_errors.some((e) => e.includes("code.instructions")));
    const t2 = JSON.parse(fs.readFileSync(path.join(courseDir, ".cm-cache", "L2-3.patch.turn-2.json"), "utf8")) as { applied: boolean; guard_errors: string[] };
    assert.equal(t2.applied, false);
    assert.ok(t2.guard_errors.some((e) => e.includes("move")));

    // Vòng chạy tiếp theo sửa đúng feedback và đạt
    let rev2 = 0;
    const passOutcome = await runLesson(tmp, "demo", "L2-3", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async (_p, stepKey) => {
        if (stepKey === "lesson-review") {
          rev2 += 1;
          if (rev2 === 1) {
            return {
              provider: "agy",
              model: "gemini-4-hydrogen-high",
              raw_output: "{}",
              parsed_json: {
                verdict: "needs_fix",
                checks: makeCodeReviewPass().checks,
                issues: [
                  {
                    location: "code.blanks[0].feedback",
                    criterion: "language",
                    problem: "Gop nhan",
                    fix: "Sua feedback",
                    category: "style_or_wording",
                    severity: "blocking",
                    rule_ref: "writing.md",
                  },
                ],
              },
              tokens: 10,
              duration_ms: 4,
            };
          }
          return { provider: "agy", model: "gemini-4-hydrogen-high", raw_output: "{}", parsed_json: makeCodeReviewPass(), tokens: 10, duration_ms: 4 };
        }
        const okOps = [{ op: "replace", path: "/code/blanks/0/feedback", value: "Part B (Bai 1, Bai 2)" }];
        return { provider: "agy", model: "gemini-4-hydrogen-high", raw_output: JSON.stringify({ patch: okOps }), parsed_json: { patch: okOps }, tokens: 10, duration_ms: 4 };
      },
    });
    assert.equal(passOutcome.final_status, "đạt");
    const saved = JSON.parse(fs.readFileSync(lessonPath, "utf8")) as typeof codeLesson;
    assert.equal(saved.code.blanks[0].feedback, "Part B (Bai 1, Bai 2)");
    assert.equal(saved.code.instructions, "Dien vai tro vao cho trong.");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("S1: fail-closed lint runner stops on lesson-lint crash (title=5), throws in runLesson/runCourse & inspectCourse(true), and enforces Gate 2 in completeCoursePhase", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-s1-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    const realScripts = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts");
    for (const s of ["curriculum-lint.mjs", "labels.mjs", "labels-lib.mjs", "lint-runner.mjs"]) {
      fs.copyFileSync(path.join(realScripts, s), path.join(skillDir, "scripts", s));
    }

    // 1. Setup phased course with L1-1 having title = 5 (causes real lesson-lint crash)
    fs.mkdirSync(path.join(tmp, ".course-plan", "paths"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "paths", "demo-map.json"),
      JSON.stringify({ map: "demo-map", phases: [{ id: "p1", title: "Phase 1" }] }),
    );
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "backlog.json"),
      JSON.stringify({ proposals: [{ slug: "demo", map: "demo-map", status: "chosen", produced_phases: [] }] }),
    );

    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "handoff.json"),
      JSON.stringify({ slug: "demo", title: "Demo", map: "demo-map", phases: [{ id: "p1", title: "Phase 1" }] }),
    );
    fs.writeFileSync(path.join(courseDir, "metadata.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ audience: "devs" }));
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", phase_id: "p1", title: "M1", lessons: [{ lesson_id: "L1-1", title: "Bài 1", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: 5,
        article: { description_markdown: "Bạn hãy học bài này." },
      }),
    );

    // 1a. verifyLesson fails closed with lint_error != null when lesson-lint crashes on title = 5
    const vRep = verifyLesson(tmp, "demo", "L1-1", true);
    assert.equal(vRep.passed, false);
    assert.ok(vRep.lint_error !== null);
    assert.match(vRep.lint_error ?? "", /lesson-lint\.mjs/);
    assert.match(vRep.verification_markdown, /lint không chạy được/);

    // 1b. runLesson throws with lessonId + runner error and calls execute 0 times (no patch)
    let executeCalls = 0;
    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        execute: async () => {
          executeCalls += 1;
          return { provider: "agy", model: "gemini-4-hydrogen-high", raw_output: "{}", parsed_json: {}, tokens: 1, duration_ms: 1 };
        },
      }),
      /L1-1.*lesson-lint\.mjs/,
    );
    assert.equal(executeCalls, 0);

    // 1c. runCourse records halted_reason instead of passing silently
    const rcOut = await runCourse(tmp, "demo", undefined, {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => {
        executeCalls += 1;
        return { provider: "agy", model: "gemini-4-hydrogen-high", raw_output: "{}", parsed_json: {}, tokens: 1, duration_ms: 1 };
      },
    });
    assert.equal(executeCalls, 0);
    assert.match(rcOut.halted_reason ?? "", /L1-1/);

    // 1d. inspectCourse(..., true) throws on lint crash; inspectCourse(..., false) still works
    assert.doesNotThrow(() => inspectCourse(tmp, courseDir, false));
    assert.throws(() => inspectCourse(tmp, courseDir, true), /lesson-lint\.mjs/);

    // 2. Gate 2 of completeCoursePhase (phase-done): lesson with review verdict pass + a lesson-lint error fails Gate 2
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Tiêu đề lệch curriculum",
        article: { description_markdown: "Bạn hãy học bài này." },
      }),
    );
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.json"), JSON.stringify(makePassReview("article")));
    const currRevChecks = [
      "alignment",
      "outcome_coverage",
      "learning_flow",
      "practice_and_feedback",
      "review_and_application",
      "final_assignment",
      "sources_by_topic",
      "platform_formats",
    ].map((c) => ({ criterion: c, result: "ok", basis: "ok", refs: ["M1"] }));
    const courseRevChecks = [
      "terminology_consistency",
      "cross_lesson_contradiction",
      "recall_validity",
      "no_duplicate_teaching",
      "concept_order",
    ].map((c) => ({ criterion: c, result: "ok", basis: "ok", refs: ["L1-1"] }));
    fs.writeFileSync(path.join(courseDir, "reviews", "curriculum.p1.json"), JSON.stringify({ verdict: "pass", checks: currRevChecks, issues: [] }));
    fs.writeFileSync(path.join(courseDir, "reviews", "course.p1.json"), JSON.stringify({ verdict: "pass", checks: courseRevChecks, issues: [] }));

    const phaseDoneRes = completeCoursePhase(tmp, "demo");
    assert.equal(phaseDoneRes.ok, false);
    assert.ok(phaseDoneRes.missing_gates.some((g) => g.includes("Gate 2") && g.includes("L1-1")));

    // 3. runScript/labels.mjs fail và review-lint crash đều làm runCourseStep throw
    fs.writeFileSync(path.join(skillDir, "roles", "03-curriculum.md"), "CURRICULUM_ROLE");
    fs.mkdirSync(path.join(courseDir, "research"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "research", "p1.json"),
      JSON.stringify({ status: "ready", sources: [], topics: [{ id: "t1", title: "T1", mark: "essential" }] }),
    );
    fs.writeFileSync(path.join(skillDir, "scripts", "labels.mjs"), 'console.error("labels broken"); process.exit(1);\n');
    await assert.rejects(
      runCourseStep(tmp, "demo", "curriculum", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        execute: async () => ({
          provider: "mock",
          model: "m",
          raw_output: "{}",
          tokens: 1,
          duration_ms: 1,
          parsed_json: {
            curriculum: {
              outcomes: [{ outcome_id: "O1", text: "O1", check_lesson_ids: ["L1-1"] }],
              modules: [{ module_id: "M1", title: "Module 1", lessons: [{ lesson_id: "L1-1", title: "Bài 1", type: "article" }] }],
              no_video_reason: "Không có video",
              no_code_reason: "Không có code",
              unused_primary_videos: [],
              missing: [],
            },
            final_assignment: null,
            frame_md: null,
          },
        }),
      }),
      /labels\.mjs/,
    );
    assert.equal(fs.existsSync(path.join(courseDir, "curriculum", "p1.json")), false);

    fs.mkdirSync(path.join(courseDir, "curriculum"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "curriculum", "p1.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "O1", check_lesson_ids: ["L1-1"] }],
        modules: [{ module_id: "M1", title: "Module 1", lessons: [{ lesson_id: "L1-1", title: "Bài 1", type: "article" }] }],
      }),
    );
    fs.writeFileSync(path.join(skillDir, "scripts", "review-lint.mjs"), 'throw new Error("review-lint crash");\n');
    await assert.rejects(
      runCourseStep(tmp, "demo", "curriculum-review", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        execute: async () => ({
          provider: "mock",
          model: "m",
          raw_output: "{}",
          tokens: 1,
          duration_ms: 1,
          parsed_json: { verdict: "pass", checks: currRevChecks, issues: [], needs_research: [] },
        }),
      }),
      /review-lint\.mjs/,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-23: inspectCourse(..., true) skips lesson-lint without lessons/*.json and skips review-lint without reviews/, while staying fail-closed on non-curriculum IDs when lessons/ exists", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v23-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    const realScripts = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts");
    for (const s of ["lesson-lint.mjs", "review-lint.mjs", "code-blocks.mjs", "verification-lib.mjs", "labels-lib.mjs", "lint-runner.mjs"]) {
      fs.copyFileSync(path.join(realScripts, s), path.join(skillDir, "scripts", s));
    }

    const courseDir = path.join(tmp, ".course-runs", "v23-demo");
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "research.json"),
      JSON.stringify({ status: "ready", sources: [], topics: [] }),
    );
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            title: "Module 1",
            lessons: [
              { lesson_id: "L1-1", title: "Bài 1", type: "article" },
              { lesson_id: "L1-2", title: "Bài 2", type: "article" },
            ],
          },
        ],
      }),
    );
    const currRevChecks = [
      "alignment",
      "outcome_coverage",
      "learning_flow",
      "practice_and_feedback",
      "review_and_application",
      "final_assignment",
      "sources_by_topic",
      "platform_formats",
    ].map((c) => ({ criterion: c, result: "ok", basis: "ok", refs: ["M1"] }));
    fs.writeFileSync(
      path.join(courseDir, "reviews", "curriculum.p1.json"),
      JSON.stringify({ verdict: "pass", checks: currRevChecks, issues: [] }),
    );

    // 1. Có curriculum + research + reviews/curriculum.p1.json, không có lessons/ -> không throw, toàn bộ chưa_viết
    const rNoLessons = inspectCourse(tmp, courseDir, true);
    assert.equal(rNoLessons.summary.total, 2);
    assert.equal(rNoLessons.summary.chưa_viết, 2);

    // 2. Có lessons/ nhưng 0 file .json -> không throw
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    const rEmptyLessons = inspectCourse(tmp, courseDir, true);
    assert.equal(rEmptyLessons.summary.chưa_viết, 2);

    // 3. Có lessons/*.json nhưng không có reviews/ -> không throw, phân loại theo lesson-lint
    fs.rmSync(path.join(courseDir, "reviews"), { recursive: true, force: true });
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({ lesson_id: "L1-1", title: "Bài 1", article: { description_markdown: "Bạn hãy học bài này." } }),
    );
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-2.json"),
      JSON.stringify({ lesson_id: "L1-2", title: "Tiêu đề lệch", article: { description_markdown: "Bạn hãy học." } }),
    );
    const rNoReviews = inspectCourse(tmp, courseDir, true);
    assert.equal(rNoReviews.summary.total, 2);
    assert.equal(rNoReviews.lessons.find((l) => l.lesson_id === "L1-1")?.status, "chờ_review");
    const l2 = rNoReviews.lessons.find((l) => l.lesson_id === "L1-2");
    assert.equal(l2?.status, "cần_sửa");
    assert.ok((l2?.lint_problems.length ?? 0) > 0);

    // 4. Khi lessons/ có file .json báo id ngoài curriculum -> vẫn throw fail-closed
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L9-9.json"),
      JSON.stringify({ lesson_id: "L9-9", title: "Lạc", article: { description_markdown: "Xem M1 nhé." } }),
    );
    assert.throws(() => inspectCourse(tmp, courseDir, true), /\(L9-9\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("V-24: runLesson --notes patches a đạt lesson (including finished phase), strips Tier 2 on verification_plan change, retries guard once, and validates errors/cap/dry-run", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v24-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "scripts", "lesson-lint.mjs"), "process.exit(0);\n", "utf8");
    fs.writeFileSync(path.join(skillDir, "scripts", "review-lint.mjs"), "process.exit(0);\n", "utf8");

    // Setup phased course where p1 is already in produced_phases (finished phase)
    fs.mkdirSync(path.join(tmp, ".course-plan", "paths"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "paths", "demo-map.json"),
      JSON.stringify({
        map: "demo-map",
        phases: [
          { id: "p1", title: "Phase 1" },
          { id: "p2", title: "Phase 2" },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "backlog.json"),
      JSON.stringify({
        proposals: [{ slug: "demo", map: "demo-map", status: "chosen", produced_phases: ["p1"] }],
      }),
    );

    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "verification"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "handoff.json"),
      JSON.stringify({ slug: "demo", map: "demo-map", phases: [{ id: "p1", title: "Phase 1" }, { id: "p2", title: "Phase 2" }] }),
    );
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            phase_id: "p1",
            lessons: [
              { lesson_id: "L1-1", title: "Bài 1", type: "article" },
              { lesson_id: "L1-2", title: "Bài chưa viết", type: "article" },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Bài 1",
        short_description: "D1",
        summary: "Tóm tắt bài 1.",
        duration_seconds: 120,
        source_ids: ["S01"],
        resources: [],
        suggested_videos: [],
        article: { description_markdown: "Lời cũ chưa chính xác." },
        verification_plan: [{ id: "v2", kind: "shell", tier: 2, action: "Chạy", expected: "OK", not_run_reason: null }],
      }),
    );
    fs.writeFileSync(
      path.join(courseDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n## Tier-1 Checks\n\n## Tầng 2\n\n- `v2` — status: pass (cũ)\n",
    );
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.r1.json"), JSON.stringify(makePassReview("article")));

    // 1. Missing / empty notes file -> throw
    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        notes_file: path.join(tmp, "missing-notes.txt"),
      }),
      /Không tìm thấy file --notes/,
    );
    const emptyNotes = path.join(tmp, "empty-notes.txt");
    fs.writeFileSync(emptyNotes, "\n   \n");
    await assert.rejects(
      runLesson(tmp, "demo", "L1-1", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        notes_file: emptyNotes,
      }),
      /File --notes rỗng/,
    );

    const notesFile = path.join(tmp, "human-notes.txt");
    fs.writeFileSync(notesFile, "Note dòng 1\n\nNote dòng 2\n");

    // 2. Lesson file missing -> throw
    await assert.rejects(
      runLesson(tmp, "demo", "L1-2", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        notes_file: notesFile,
      }),
      /chưa có file.*L1-2\.json/,
    );

    // 3. Dry-run with --notes -> returns planned patch & review with 0 provider calls
    let calls = 0;
    const dryRes = await runLesson(tmp, "demo", "L1-1", {
      dry_run: true,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      notes_file: notesFile,
      execute: async () => {
        calls += 1;
        throw new Error("should not call provider on dry-run");
      },
    });
    assert.equal(calls, 0);
    assert.ok(dryRes.traces.some((t) => t.phase === "dry_run_patch"));
    assert.ok(dryRes.traces.some((t) => t.phase === "dry_run_review"));
    const dryBundle = fs.readFileSync(path.join(courseDir, ".cm-cache", "L1-1.patch.md"), "utf8");
    assert.match(dryBundle, /\[human-review\] Note dòng 1/);
    assert.match(dryBundle, /\[human-review\] Note dòng 2/);

    // 4. Cap reached -> stops without calling provider
    const capRes = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 1,
      timeout_secs: 30,
      force: false,
      notes_file: notesFile,
      execute: async () => {
        calls += 1;
        throw new Error("should not call provider when cap reached");
      },
    });
    assert.equal(calls, 0);
    assert.equal(capRes.needs_coordinator, true);
    assert.match(capRes.coordinator_reason ?? "", /chạm trần 1 vòng/);

    // 5. Real run on đạt lesson (in finished phase p1): guard rejection retries once with guard errors,
    // second attempt patches article + verification_plan -> strips ## Tầng 2 -> stops at tier2_gate
    let patchCalls = 0;
    const runRes = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      notes_file: notesFile,
      execute: async (_profile, stepKey, _cwd, prompt) => {
        if (stepKey === "lesson-patch") {
          patchCalls += 1;
          assert.match(prompt, /\[human-review\] Note dòng 1/);
          assert.match(prompt, /\[human-review\] Note dòng 2/);
          if (patchCalls === 1) {
            return {
              provider: "agy",
              model: "gemini-4-hydrogen-high",
              raw_output: "{}",
              parsed_json: {
                patch: [{ op: "remove", path: "/article" }],
              },
              tokens: 10,
              duration_ms: 5,
            };
          }
          assert.match(prompt, /article/);
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: {
              patch: [
                { op: "replace", path: "/article/description_markdown", value: "Lời đã sửa chuẩn." },
                { op: "replace", path: "/verification_plan/0/expected", value: "OK mới" },
              ],
            },
            tokens: 20,
            duration_ms: 5,
          };
        }
        throw new Error(`Unexpected stepKey: ${stepKey}`);
      },
    });
    assert.equal(patchCalls, 2);
    assert.equal(runRes.final_status, "chờ_kiểm_chứng");
    assert.equal(runRes.needs_coordinator, true);
    assert.match(runRes.coordinator_reason ?? "", /Tầng 2/);
    assert.equal(
      fs.readFileSync(path.join(courseDir, "verification", "L1-1.md"), "utf8").includes("## Tầng 2"),
      false,
    );
    assert.ok(fs.existsSync(path.join(courseDir, ".cm-cache", "L1-1.patch.r2.json")));

    // 6. After recording ## Tầng 2, rerunning without --notes finishes lesson-review -> đạt (r2)
    fs.appendFileSync(
      path.join(courseDir, "verification", "L1-1.md"),
      "\n## Tầng 2\n\n- `v2` — status: pass (mới)\n",
    );
    const finishRes = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async (_profile, stepKey) => {
        if (stepKey === "lesson-review") {
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: makePassReview("article"),
            tokens: 15,
            duration_ms: 5,
          };
        }
        throw new Error(`Unexpected stepKey on resume: ${stepKey}`);
      },
    });
    assert.equal(finishRes.final_status, "đạt");
    assert.equal(finishRes.cycles_used, 2);
    assert.ok(fs.existsSync(path.join(courseDir, "reviews", "L1-1.r2.json")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("S2: parity between course-status.mjs and inspectCourse on incomplete/capped courses, phased course-review, and unified maxCycles", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-s2-"));
  try {
    createMinimalSkillRepo(tmp);
    const realScripts = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts");
    const skillScripts = path.join(tmp, ".claude", "skills", "course-author", "scripts");
    for (const s of [
      "lesson-lint.mjs",
      "review-lint.mjs",
      "code-blocks.mjs",
      "verification-lib.mjs",
      "labels-lib.mjs",
      "lint-runner.mjs",
      "course-status-lib.mjs",
      "course-status.mjs",
    ]) {
      fs.copyFileSync(path.join(realScripts, s), path.join(skillScripts, s));
    }
    const statusCli = path.join(skillScripts, "course-status.mjs");
    const runStatusCli = (courseDir: string, extraArgs: string[] = []) => {
      const out = spawnSync("node", [statusCli, courseDir, "--json", ...extraArgs], {
        encoding: "utf8",
      });
      assert.equal(out.status, 0, `${out.stdout}\n${out.stderr}`);
      return JSON.parse(out.stdout) as {
        status: string;
        max_cycles: number;
        curriculum_review: string;
        course_review: string;
        summary: Record<string, unknown>;
        lessons: Array<{
          lesson_id: string;
          status: string;
          cycles: number;
          capped: boolean;
        }>;
      };
    };

    const currRevChecks = [
      "alignment",
      "outcome_coverage",
      "learning_flow",
      "practice_and_feedback",
      "review_and_application",
      "final_assignment",
      "sources_by_topic",
      "platform_formats",
    ].map((c) => ({ criterion: c, result: "ok", basis: "ok", refs: ["M1"] }));
    const courseRevChecks = [
      "terminology_consistency",
      "cross_lesson_contradiction",
      "recall_validity",
      "no_duplicate_teaching",
      "concept_order",
    ].map((c) => ({ criterion: c, result: "ok", basis: "ok", refs: ["L1-1"] }));

    // 1. Parity on incomplete legacy course (chưa_viết, chờ_review, cần_sửa from lint without review, đạt)
    const parityDir = path.join(tmp, ".course-runs", "s2-parity");
    fs.mkdirSync(path.join(parityDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(parityDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(parityDir, "brief.json"), JSON.stringify({ audience: "devs" }));
    fs.writeFileSync(path.join(parityDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(parityDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            title: "Module 1",
            lessons: [
              { lesson_id: "L1-1", title: "Bài chưa viết", type: "article" },
              { lesson_id: "L1-2", title: "Bài chờ review", type: "article" },
              { lesson_id: "L1-3", title: "Bài lỗi lint", type: "article" },
              { lesson_id: "L1-4", title: "Bài đạt", type: "article" },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(parityDir, "lessons", "L1-2.json"),
      JSON.stringify({ lesson_id: "L1-2", title: "Bài chờ review", article: { description_markdown: "Bạn hãy học." } }),
    );
    fs.writeFileSync(
      path.join(parityDir, "lessons", "L1-3.json"),
      JSON.stringify({ lesson_id: "L1-3", title: "Tiêu đề lệch", article: { description_markdown: "Bạn hãy học." } }),
    );
    fs.writeFileSync(
      path.join(parityDir, "lessons", "L1-4.json"),
      JSON.stringify({ lesson_id: "L1-4", title: "Bài đạt", article: { description_markdown: "Bạn hãy học." } }),
    );
    fs.writeFileSync(path.join(parityDir, "reviews", "L1-4.json"), JSON.stringify(makePassReview("article")));

    const cliParity1 = runStatusCli(parityDir);
    const cmParity1 = inspectCourse(tmp, parityDir, true);
    assert.equal(cliParity1.status, "cần_sửa");
    assert.equal(cmParity1.overall_status, cliParity1.status);
    assert.deepEqual(
      cliParity1.lessons.map((l) => ({ id: l.lesson_id, status: l.status, cycles: l.cycles, capped: l.capped })),
      cmParity1.lessons.map((l) => ({ id: l.lesson_id, status: l.status, cycles: l.cycles, capped: l.capped })),
    );

    // Removing L1-3 file leaves chưa_viết + chờ_review + đạt -> both must say đang_chạy, NEVER đạt!
    fs.rmSync(path.join(parityDir, "lessons", "L1-3.json"));
    const cliParity2 = runStatusCli(parityDir);
    const cmParity2 = inspectCourse(tmp, parityDir, true);
    assert.equal(cliParity2.status, "đang_chạy");
    assert.equal(cmParity2.overall_status, "đang_chạy");
    assert.equal(cmParity2.summary.đạt, cliParity2.summary.đạt);
    assert.equal(cmParity2.summary.chưa_viết, cliParity2.summary.chưa_viết);
    assert.equal(cmParity2.summary.chờ_review, cliParity2.summary.chờ_review);

    // 2. Phased course-review across active phase, intermediate phase, and all_done
    fs.mkdirSync(path.join(tmp, ".course-plan", "paths"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "paths", "s2-map.json"),
      JSON.stringify({
        map: "s2-map",
        phases: [
          { id: "p1", title: "Phase 1" },
          { id: "p2", title: "Phase 2" },
        ],
      }),
    );
    const writeBacklog = (producedPhases: string[]) => {
      fs.writeFileSync(
        path.join(tmp, ".course-plan", "backlog.json"),
        JSON.stringify({
          proposals: [{ slug: "s2-phased", map: "s2-map", status: "chosen", produced_phases: producedPhases }],
        }),
      );
    };
    writeBacklog([]);

    const phasedDir = path.join(tmp, ".course-runs", "s2-phased");
    fs.mkdirSync(path.join(phasedDir, "curriculum"), { recursive: true });
    fs.mkdirSync(path.join(phasedDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(phasedDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      path.join(phasedDir, "handoff.json"),
      JSON.stringify({
        slug: "s2-phased",
        title: "S2 Phased",
        map: "s2-map",
        phases: [
          { id: "p1", title: "Phase 1" },
          { id: "p2", title: "Phase 2" },
        ],
      }),
    );
    fs.writeFileSync(path.join(phasedDir, "brief.json"), JSON.stringify({ audience: "devs" }));
    fs.writeFileSync(path.join(phasedDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(phasedDir, "curriculum", "p1.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", phase_id: "p1", title: "M1", lessons: [{ lesson_id: "L1-1", title: "Bài P1", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(phasedDir, "curriculum.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", phase_id: "p1", title: "M1", lessons: [{ lesson_id: "L1-1", title: "Bài P1", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(phasedDir, "lessons", "L1-1.json"),
      JSON.stringify({ lesson_id: "L1-1", title: "Bài P1", article: { description_markdown: "Bạn hãy học." } }),
    );
    fs.writeFileSync(path.join(phasedDir, "reviews", "L1-1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(
      path.join(phasedDir, "reviews", "curriculum.p1.json"),
      JSON.stringify({ verdict: "pass", checks: currRevChecks, issues: [] }),
    );
    fs.writeFileSync(
      path.join(phasedDir, "reviews", "course.p1.json"),
      JSON.stringify({ verdict: "pass", checks: courseRevChecks, issues: [] }),
    );

    // 2a. p1 active with course.p1.json pass -> course_review = đạt, overall_status = đang_chạy (p2 remains)
    const cliPhased1 = runStatusCli(phasedDir);
    const cmPhased1 = inspectCourse(tmp, phasedDir, true);
    assert.equal(cliPhased1.course_review, "đạt");
    assert.equal(cmPhased1.gates.course_review, "đạt");
    assert.equal(cliPhased1.status, "đang_chạy");
    assert.equal(cmPhased1.overall_status, "đang_chạy");

    // 2b. p1 done, p2 active with 0 lessons -> course_review = chưa_chạy, overall_status = đang_chạy
    writeBacklog(["p1"]);
    const cliPhased2 = runStatusCli(phasedDir);
    const cmPhased2 = inspectCourse(tmp, phasedDir, true);
    assert.equal(cliPhased2.course_review, "chưa_chạy");
    assert.equal(cmPhased2.gates.course_review, "chưa_chạy");
    assert.equal(cliPhased2.status, "đang_chạy");
    assert.equal(cmPhased2.overall_status, "đang_chạy");

    // 2c. p1 & p2 done (all_done = true), all lessons & reviews pass -> both report đạt
    fs.writeFileSync(
      path.join(phasedDir, "curriculum", "p2.json"),
      JSON.stringify({
        modules: [{ module_id: "M2", phase_id: "p2", title: "M2", lessons: [{ lesson_id: "L2-1", title: "Bài P2", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(phasedDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          { module_id: "M1", phase_id: "p1", title: "M1", lessons: [{ lesson_id: "L1-1", title: "Bài P1", type: "article" }] },
          { module_id: "M2", phase_id: "p2", title: "M2", lessons: [{ lesson_id: "L2-1", title: "Bài P2", type: "article" }] },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(phasedDir, "lessons", "L2-1.json"),
      JSON.stringify({ lesson_id: "L2-1", title: "Bài P2", article: { description_markdown: "Bạn hãy học tiếp." } }),
    );
    fs.writeFileSync(path.join(phasedDir, "reviews", "L2-1.json"), JSON.stringify(makePassReview("article")));
    fs.writeFileSync(
      path.join(phasedDir, "reviews", "curriculum.p2.json"),
      JSON.stringify({ verdict: "pass", checks: currRevChecks, issues: [] }),
    );
    fs.writeFileSync(
      path.join(phasedDir, "reviews", "course.p2.json"),
      JSON.stringify({ verdict: "pass", checks: courseRevChecks, issues: [] }),
    );
    writeBacklog(["p1", "p2"]);
    const cliPhased3 = runStatusCli(phasedDir);
    const cmPhased3 = inspectCourse(tmp, phasedDir, true);
    assert.equal(cliPhased3.course_review, "đạt");
    assert.equal(cmPhased3.gates.course_review, "đạt");
    assert.equal(cliPhased3.status, "đạt");
    assert.equal(cmPhased3.overall_status, "đạt");

    // 3. Unified maxCycles across getCourseStatus, course-status.mjs, inspectCourse, and runLesson
    const capDir = path.join(tmp, ".course-runs", "s2-cap");
    fs.mkdirSync(path.join(capDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(capDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(capDir, "brief.json"), JSON.stringify({ audience: "devs" }));
    fs.writeFileSync(path.join(capDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(capDir, "curriculum.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", title: "M1", lessons: [{ lesson_id: "L1-1", title: "Bài thử trần", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(capDir, "lessons", "L1-1.json"),
      JSON.stringify({ lesson_id: "L1-1", title: "Bài thử trần", article: { description_markdown: "Bạn hãy học." } }),
    );
    const needsFix = JSON.stringify({
      verdict: "needs_fix",
      checks: [{ criterion: "language", result: "needs_fix", basis: "thiếu ví dụ", refs: [] }],
      issues: [
        {
          category: "language",
          severity: "blocking",
          rule_ref: "roles/05-lesson/common.md: ví dụ",
          problem: "Cần bổ sung ví dụ",
          fix: "Thêm một câu ví dụ",
        },
      ],
    });
    fs.writeFileSync(path.join(capDir, "reviews", "L1-1.json"), needsFix);
    fs.writeFileSync(path.join(capDir, "reviews", "L1-1.r1.json"), needsFix);
    fs.writeFileSync(path.join(capDir, "reviews", "L1-1.r2.json"), needsFix);
    fs.writeFileSync(path.join(capDir, "reviews", "L1-1.r3.json"), needsFix);

    // 3a. Default maxCycles=3 -> quá_trần everywhere
    const libDefault = getCourseStatus(capDir, { scriptsDir: skillScripts, repoRoot: tmp });
    const cliDefault = runStatusCli(capDir);
    const cmDefault = inspectCourse(tmp, capDir, true);
    assert.equal(libDefault.lessons[0]?.status, "quá_trần");
    assert.equal(libDefault.lessons[0]?.capped, true);
    assert.equal(cliDefault.lessons[0]?.status, "quá_trần");
    assert.equal(cliDefault.lessons[0]?.capped, true);
    assert.equal(cmDefault.lessons[0]?.status, "quá_trần");
    assert.equal(cmDefault.lessons[0]?.capped, true);

    // 3b. maxCycles=5 -> cần_sửa & capped=false everywhere
    const lib5 = getCourseStatus(capDir, { scriptsDir: skillScripts, repoRoot: tmp, maxCycles: 5 });
    const cli5 = runStatusCli(capDir, ["--max-cycles", "5"]);
    const cm5 = inspectCourse(tmp, capDir, true, { maxCycles: 5 });
    assert.equal(lib5.lessons[0]?.status, "cần_sửa");
    assert.equal(lib5.lessons[0]?.capped, false);
    assert.equal(cli5.lessons[0]?.status, "cần_sửa");
    assert.equal(cli5.lessons[0]?.capped, false);
    assert.equal(cm5.lessons[0]?.status, "cần_sửa");
    assert.equal(cm5.lessons[0]?.capped, false);

    // 3c. runLesson with max_cycles=5 does not skip as quá_trần and reaches đạt on r4
    const runRes = await runLesson(tmp, "s2-cap", "L1-1", {
      dry_run: false,
      max_cycles: 5,
      timeout_secs: 30,
      force: false,
      execute: async (_profile, stepKey) => {
        if (stepKey === "lesson") {
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: {
              patch: [{ op: "replace", path: "/article/description_markdown", value: "Bạn hãy học với ví dụ cụ thể." }],
            },
            tokens: 10,
            duration_ms: 5,
          };
        }
        if (stepKey === "lesson-review") {
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: makePassReview("article"),
            tokens: 12,
            duration_ms: 5,
          };
        }
        throw new Error(`Unexpected stepKey: ${stepKey}`);
      },
    });
    assert.equal(runRes.final_status, "đạt");
    assert.equal(runRes.cycles_used, 4);
    assert.ok(fs.existsSync(path.join(capDir, "reviews", "L1-1.r4.json")));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("S3: per-type lesson schemas (ajv), selectAgySchemaFile, and validate-before-write on write & patch", async () => {
  // 1. selectAgySchemaFile per-type resolution + fallback
  assert.match(selectAgySchemaFile("lesson", { lessonType: "code_exercise" }) ?? "", /lesson-code_exercise\.json$/);
  assert.match(selectAgySchemaFile("lesson:practice") ?? "", /lesson-practice\.json$/);
  assert.match(selectAgySchemaFile("lesson") ?? "", /schemas[\\/]lesson\.json$/);
  assert.ok(getLessonSchemaPath("article")?.endsWith("lesson-article.json"));

  const baseCommon = {
    lesson_id: "L1-1",
    title: "Tieu de hop le",
    short_description: "Mo ta ngan",
    summary: "Tom tat",
    duration_seconds: 180,
    source_ids: ["S01"],
    resources: [{ title: "Docs", url: "https://example.com" }],
    suggested_videos: [],
  };

  // 2. Valid payloads across all 5 lesson types (including video fallback + practice snippet/empty record)
  const validArticle = {
    ...baseCommon,
    article: { description_markdown: "Ban hay xem vi du." },
    video: null,
    quiz: null,
    code: null,
    practice: null,
  };
  assert.deepEqual(validateLessonSchema("article", validArticle, { lessonId: "L1-1" }), { ok: true, errors: [] });

  const validVideo = {
    ...baseCommon,
    video: {
      youtube_url: "https://youtu.be/dQw4w9WgXcQ",
      video_id: "dQw4w9WgXcQ",
      start_seconds: 10,
      end_seconds: 90,
      caption_evidence: {
        start_seconds: 10,
        end_seconds: 90,
        cue_count: 3,
        cue_text_sha256: "abc123",
        excerpt: "Hello world",
      },
      description_markdown: "## Muc tieu\nNoi dung tom luoc.",
    },
    article: null,
    quiz: null,
    code: null,
    practice: null,
  };
  assert.deepEqual(validateLessonSchema("video", validVideo, { lessonId: "L1-1" }), { ok: true, errors: [] });

  const validVideoFallback = {
    ...baseCommon,
    video: null,
    article: { description_markdown: "Bai article thay the khi video khong nhung duoc." },
    quiz: null,
    code: null,
    practice: null,
  };
  assert.deepEqual(validateLessonSchema("video", validVideoFallback, { lessonId: "L1-1" }), { ok: true, errors: [] });

  const validQuiz = {
    ...baseCommon,
    quiz: {
      questions: [
        {
          id: "q1",
          prompt: "Ket qua la gi?",
          options: [
            { id: "a", text: "1" },
            { id: "b", text: "2" },
          ],
          correct_index: 0,
          explanation: "Giai thich chi tiet vi sao dap an a dung.",
        },
      ],
    },
    article: null,
    video: null,
    code: null,
    practice: null,
  };
  assert.deepEqual(validateLessonSchema("quiz", validQuiz, { lessonId: "L1-1" }), { ok: true, errors: [] });

  const validCodeFill = {
    ...baseCommon,
    code: {
      mode: "fill",
      language: "typescript",
      instructions: "Dien gia tri dung.",
      file_path: "sum.ts",
      starter_source: "export const n = {{blank:b1}};\n",
      reference_solution: "export const n = 1;\n",
      hints: ["Nho kieu so."],
      blanks: [{ id: "b1", accepted_answers: ["1"], feedback: "Gia tri la 1." }],
      tests: [],
    },
    article: null,
    video: null,
    quiz: null,
    practice: null,
  };
  assert.deepEqual(
    validateLessonSchema("code_exercise", validCodeFill, { lessonId: "L1-1", expectedCodeMode: "fill" }),
    { ok: true, errors: [] },
  );

  const validCodeEdit = {
    ...baseCommon,
    code: {
      mode: "edit",
      language: "typescript",
      instructions: "Sua ham tra ve a + b.",
      file_path: "sum.ts",
      starter_source: "export function add(a: number, b: number) { return 0; }\n",
      reference_solution: "export function add(a: number, b: number) { return a + b; }\n",
      hints: ["Dung toan tu +."],
      blanks: [],
      tests: [
        {
          id: "t1",
          kind: "contains",
          value: "a + b",
          required: true,
          description: "Cong hai so",
          failure_message: "Chua cong a + b",
          hint: "Tra ve a + b",
        },
      ],
    },
    article: null,
    video: null,
    quiz: null,
    practice: null,
  };
  assert.deepEqual(
    validateLessonSchema("code_exercise", validCodeEdit, { lessonId: "L1-1", expectedCodeMode: "edit" }),
    { ok: true, errors: [] },
  );

  const validPractice = {
    ...baseCommon,
    practice: {
      mode: "checklist",
      instructions_markdown: "Lam theo tung buoc.",
      checklist_items: [
        {
          id: "p1",
          title: "Kiem tra Node",
          action: "Chay node -v",
          expected: "Hien v22+",
          record: "",
          common_errors: ["Loi khac: dan vao AI Summary."],
          snippet: { language: "bash", code: "node -v" },
        },
      ],
    },
    article: null,
    video: null,
    quiz: null,
    code: null,
  };
  assert.deepEqual(validateLessonSchema("practice", validPractice, { lessonId: "L1-1" }), { ok: true, errors: [] });

  // 3. Invalid cases rejected with clear field paths
  assert.equal(
    validateLessonSchema("code_exercise", { ...validCodeFill, code: { ...validCodeFill.code, instructions: 0 } }).ok,
    false,
  );
  assert.equal(validateLessonSchema("article", { ...validArticle, title: "" }).ok, false);
  assert.equal(validateLessonSchema("article", { ...validArticle, title: "   " }).ok, false);
  assert.equal(validateLessonSchema("article", { ...validArticle, title: 5 }).ok, false);
  assert.equal(
    validateLessonSchema("code_exercise", {
      ...validCodeFill,
      code: { ...validCodeFill.code, tests: validCodeEdit.code.tests },
    }).ok,
    false,
  );
  assert.equal(
    validateLessonSchema("code_exercise", { ...validCodeFill, code: { ...validCodeFill.code, blanks: [] } }).ok,
    false,
  );
  assert.equal(
    validateLessonSchema("code_exercise", {
      ...validCodeEdit,
      code: { ...validCodeEdit.code, blanks: validCodeFill.code.blanks },
    }).ok,
    false,
  );
  assert.equal(
    validateLessonSchema("code_exercise", { ...validCodeEdit, code: { ...validCodeEdit.code, tests: [] } }).ok,
    false,
  );
  assert.equal(
    validateLessonSchema("code_exercise", validCodeFill, { expectedCodeMode: "edit" }).ok,
    false,
  );
  assert.equal(
    validateLessonSchema("quiz", {
      ...validQuiz,
      quiz: { questions: [{ ...validQuiz.quiz.questions[0], correct_index: 2 }] },
    }).ok,
    false,
  );
  assert.equal(
    validateLessonSchema("practice", {
      ...validPractice,
      practice: {
        ...validPractice.practice,
        checklist_items: [{ ...validPractice.practice.checklist_items[0], common_errors: [] }],
      },
    }).ok,
    false,
  );
  assert.equal(validateLessonSchema("article", { ...validArticle, unexpected_field: 1 }).ok, false);
  assert.equal(validateLessonSchema("article", { ...validArticle, quiz: { questions: [] } }).ok, false);
  assert.equal(validateLessonSchema("video", { ...validVideoFallback, article: null }).ok, false);

  // 4. End-to-end runLesson patch-before-write (A-02) & write-before-write + schema retry (A-05)
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-s3-"));
  try {
    createMinimalSkillRepo(tmp);
    const skillDir = path.join(tmp, ".claude", "skills", "course-author");
    fs.writeFileSync(path.join(skillDir, "scripts", "lesson-lint.mjs"), "process.exit(0);\n", "utf8");
    fs.writeFileSync(path.join(skillDir, "scripts", "review-lint.mjs"), "process.exit(0);\n", "utf8");

    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "metadata.json"), JSON.stringify({ slug: "demo", title: "Demo" }));
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ audience: "devs", code_language: "typescript" }));
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            title: "M1",
            lessons: [
              { lesson_id: "L1-1", title: "Tieu de hop le", type: "article" },
              { lesson_id: "L1-2", title: "Bai fail 2 lan", type: "article" },
              { lesson_id: "L2-3", title: "Tieu de hop le", type: "code_exercise", code_mode: "fill" },
            ],
          },
        ],
      }),
    );

    // 4a. Patch-before-write on L2-3 (A-02: replace /code/instructions 0)
    const l23Path = path.join(courseDir, "lessons", "L2-3.json");
    const l23Initial = { ...validCodeFill, lesson_id: "L2-3" };
    fs.writeFileSync(l23Path, `${JSON.stringify(l23Initial, null, 2)}\n`, "utf8");
    const l23BeforeBytes = fs.readFileSync(l23Path);

    let l23Reviews = 0;
    let l23Patches = 0;
    let sawInstrErrInRetryPrompt = false;
    const l23Res = await runLesson(tmp, "demo", "L2-3", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async (_p, stepKey, _cwd, prompt) => {
        if (stepKey === "lesson-review") {
          l23Reviews += 1;
          if (l23Reviews === 1) {
            return {
              provider: "agy",
              model: "gemini-4-hydrogen-high",
              raw_output: "{}",
              parsed_json: {
                verdict: "needs_fix",
                checks: [{ criterion: "language", result: "issue", basis: "can ro hon", refs: ["code"] }],
                issues: [
                  {
                    location: "code.instructions",
                    criterion: "language",
                    problem: "Can ghi ro hon",
                    fix: "Sua instructions",
                    category: "clarity",
                    severity: "blocking",
                    rule_ref: "roles/05-lesson/code.md",
                  },
                ],
              },
              tokens: 10,
              duration_ms: 5,
            };
          }
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: makePassReview("code_exercise"),
            tokens: 10,
            duration_ms: 5,
          };
        }
        l23Patches += 1;
        if (l23Patches === 1) {
          assert.deepEqual(fs.readFileSync(l23Path), l23BeforeBytes);
          const badOps = [{ op: "replace", path: "/code/instructions", value: 0 }];
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: JSON.stringify({ patch: badOps }),
            parsed_json: { patch: badOps },
            tokens: 10,
            duration_ms: 5,
          };
        }
        sawInstrErrInRetryPrompt = /instructions/i.test(prompt);
        const goodOps = [{ op: "replace", path: "/code/instructions", value: "Dien so 1 vao cho trong." }];
        return {
          provider: "agy",
          model: "gemini-4-hydrogen-high",
          raw_output: JSON.stringify({ patch: goodOps }),
          parsed_json: { patch: goodOps },
          tokens: 10,
          duration_ms: 5,
        };
      },
    });
    assert.equal(l23Patches, 2);
    assert.equal(sawInstrErrInRetryPrompt, true);
    assert.equal(l23Res.final_status, "đạt");
    const turn1Cache = JSON.parse(
      fs.readFileSync(path.join(courseDir, ".cm-cache", "L2-3.patch.turn-1.json"), "utf8"),
    ) as { applied: boolean; guard_errors: string[] };
    assert.equal(turn1Cache.applied, false);
    assert.ok(turn1Cache.guard_errors.some((e) => e.includes("instructions")));

    // 4b. Write-before-write + 1 schema retry on L1-1
    const l11Path = path.join(courseDir, "lessons", "L1-1.json");
    let l11WriteCalls = 0;
    let l11SawSchemaErrInPrompt = false;
    const l11Res = await runLesson(tmp, "demo", "L1-1", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async (_p, stepKey, _cwd, prompt) => {
        if (stepKey === "lesson") {
          l11WriteCalls += 1;
          if (l11WriteCalls === 1) {
            assert.equal(fs.existsSync(l11Path), false);
            return {
              provider: "agy",
              model: "gemini-4-hydrogen-high",
              raw_output: "{}",
              parsed_json: {
                ...validArticle,
                title: "   ",
                article: { description_markdown: 123 },
              },
              tokens: 10,
              duration_ms: 5,
            };
          }
          assert.equal(fs.existsSync(l11Path), false);
          l11SawSchemaErrInPrompt =
            /description_markdown/i.test(prompt) && /title/i.test(prompt);
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: "{}",
            parsed_json: validArticle,
            tokens: 15,
            duration_ms: 5,
          };
        }
        return {
          provider: "agy",
          model: "gemini-4-hydrogen-high",
          raw_output: "{}",
          parsed_json: makePassReview("article"),
          tokens: 10,
          duration_ms: 5,
        };
      },
    });
    assert.equal(l11WriteCalls, 2);
    assert.equal(l11SawSchemaErrInPrompt, true);
    assert.equal(l11Res.final_status, "đạt");
    assert.ok(fs.existsSync(l11Path));

    // 4c. Both write attempts fail schema -> throws with .raw.txt and file NOT created
    const l12Path = path.join(courseDir, "lessons", "L1-2.json");
    let l12WriteCalls = 0;
    await assert.rejects(
      runLesson(tmp, "demo", "L1-2", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        execute: async () => {
          l12WriteCalls += 1;
          return {
            provider: "agy",
            model: "gemini-4-hydrogen-high",
            raw_output: '{"lesson_id":"L1-2","title":"   "}',
            parsed_json: { ...validArticle, lesson_id: "L1-2", title: "   " },
            tokens: 10,
            duration_ms: 5,
          };
        },
      }),
      /L1-2\.lesson\.raw\.txt/,
    );
    assert.equal(l12WriteCalls, 2);
    assert.equal(fs.existsSync(l12Path), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("S4: strict step schemas, validate/merge/lint-before-write for brief/research/curriculum/reviews", async () => {
  // Gemini/agy HTTP FunctionDeclaration API rejects any array schema node lacking non-empty items
  const schemasDir = path.join(REPO_ROOT, "scripts", "course-manager", "schemas");
  for (const file of fs.readdirSync(schemasDir).filter((f) => f.endsWith(".json"))) {
    const raw = JSON.parse(fs.readFileSync(path.join(schemasDir, file), "utf8")) as Record<string, unknown>;
    const walkSchema = (node: unknown, nodePath: string): void => {
      if (!node || typeof node !== "object") return;
      const rec = node as Record<string, unknown>;
      const t = rec.type;
      if (t === "array" || (Array.isArray(t) && t.includes("array"))) {
        assert.ok(
          rec.items && typeof rec.items === "object" && !Array.isArray(rec.items) && Object.keys(rec.items as object).length > 0,
          `${file} :: ${nodePath} có type "array" nhưng thiếu hoặc rỗng "items"`,
        );
      }
      for (const [k, v] of Object.entries(rec)) {
        if (v && typeof v === "object") walkSchema(v, `${nodePath}.${k}`);
      }
    };
    walkSchema(raw, "$");
  }

  assert.equal(validateStepSchema("research", { status: "needs_research", sources: [], topics: [], missing: [] }).ok, false);
  assert.equal(
    validateStepSchema("research", { status: "needs_research", sources: [], topics: [], missing: ["Thieu tai lieu"] }).ok,
    true,
  );
  assert.equal(
    validateStepSchema("curriculum", {
      curriculum: {
        outcomes: [{ outcome_id: "O1", text: "O1", check_lesson_ids: ["L1-1"] }],
        modules: [{ module_id: "M1", title: "Mod", lessons: [{ lesson_id: "L1-1", title: "Bai", type: "unknown_type" }] }],
      },
    }).ok,
    false,
  );
  assert.equal(validateStepSchema("course-review", { verdict: "invalid", checks: [], issues: [] }).ok, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-s4-"));
  try {
    const skillDir = createMinimalSkillRepo(tmp);
    const realScripts = path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts");
    for (const f of ["labels.mjs", "labels-lib.mjs", "curriculum-lint.mjs", "review-lint.mjs"]) {
      fs.copyFileSync(path.join(realScripts, f), path.join(skillDir, "scripts", f));
    }
    fs.mkdirSync(path.join(tmp, "src", "locales", "vi"), { recursive: true });
    fs.copyFileSync(
      path.join(REPO_ROOT, "src", "locales", "vi", "courses.json"),
      path.join(tmp, "src", "locales", "vi", "courses.json"),
    );

    const slug = "demo-s4";
    const courseDir = path.join(tmp, ".course-runs", slug);
    fs.mkdirSync(courseDir, { recursive: true });
    fs.writeFileSync(path.join(courseDir, "handoff.json"), JSON.stringify({ slug, title: "Demo S4" }));
    const profile = defaultAgentProfile();
    saveProfile(tmp, slug, profile, { includeDefaults: true });

    // 1. brief schema retry: 1st invalid (missing brief.status), 2nd valid -> writes metadata & brief
    let briefCalls = 0;
    let briefRetrySawErr = false;
    const briefRes = await runCourseStep(tmp, slug, "brief", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async (_p, _s, _c, prompt) => {
        briefCalls += 1;
        if (briefCalls === 1) {
          return {
            provider: "agy",
            model: "m",
            raw_output: '{"metadata":{},"brief":{}}',
            parsed_json: { metadata: {}, brief: {} },
            tokens: 10,
            duration_ms: 5,
          };
        }
        briefRetrySawErr = /status/i.test(prompt);
        return {
          provider: "agy",
          model: "m",
          raw_output: "{}",
          parsed_json: { metadata: { slug, risks: [] }, brief: { slug, status: "ready" } },
          tokens: 12,
          duration_ms: 6,
        };
      },
    });
    assert.equal(briefCalls, 2);
    assert.equal(briefRetrySawErr, true);
    assert.equal(briefRes.result, "ok");
    assert.ok(fs.existsSync(path.join(courseDir, "brief.json")));

    // 2. curriculum-review invalid schema twice -> throws without writing reviews/curriculum.json
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O0", text: "Old", check_lesson_ids: ["L1-1"] }],
        modules: [{ module_id: "M1", title: "Nen tang", lessons: [{ lesson_id: "L1-1", title: "Tong quan", type: "article" }] }],
      }),
    );
    await assert.rejects(
      runCourseStep(tmp, slug, "curriculum-review", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        execute: async () => ({
          provider: "agy",
          model: "m",
          raw_output: '{"verdict":"maybe"}',
          parsed_json: { verdict: "maybe", checks: [] },
          tokens: 10,
          duration_ms: 5,
        }),
      }),
      /vi phạm schema/,
    );
    assert.equal(fs.existsSync(path.join(courseDir, "reviews", "curriculum.json")), false);

    // 3. curriculum lint failure -> leaves curriculum.json & labels.json absent, writes .cm-cache
    const badCurrRes = await runCourseStep(tmp, slug, "curriculum", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "agy",
        model: "m",
        raw_output: "{}",
        parsed_json: {
          curriculum: {
            outcomes: [{ outcome_id: "O1", text: "New", check_lesson_ids: ["L1-1"] }],
            modules: [
              {
                module_id: "M1",
                title: "Module 1: Co so",
                lessons: [{ lesson_id: "L1-1", title: "Bài 1: Tong quan", type: "article" }],
              },
            ],
            no_video_reason: "khong co",
            no_code_reason: "khong co",
            unused_primary_videos: [],
            missing: [],
          },
          final_assignment: null,
          frame_md: null,
        },
        tokens: 10,
        duration_ms: 5,
      }),
    });
    assert.equal(badCurrRes.result, "cần_sửa");
    assert.ok(badCurrRes.lint_problems.length > 0);
    const diskCurr = JSON.parse(fs.readFileSync(path.join(courseDir, "curriculum.json"), "utf8")) as {
      outcomes: Array<{ outcome_id: string }>;
    };
    assert.equal(diskCurr.outcomes[0].outcome_id, "O0");
    assert.equal(fs.existsSync(path.join(courseDir, "labels.json")), false);
    assert.ok(fs.readdirSync(path.join(courseDir, ".cm-cache")).some((f) => f.startsWith("curriculum.failed-")));

    // 4. phased research duplicate source_id -> merge fails BEFORE writing research/p2.json or overwriting research.json
    const pSlug = "demo-s4-phased";
    const pDir = path.join(tmp, ".course-runs", pSlug);
    fs.mkdirSync(path.join(pDir, "research"), { recursive: true });
    fs.writeFileSync(
      path.join(pDir, "handoff.json"),
      JSON.stringify({
        slug: pSlug,
        phases: [
          { id: "p1", title: "P1", summary: "s1", target_topics: ["T1"] },
          { id: "p2", title: "P2", summary: "s2", target_topics: ["T2"] },
        ],
      }),
    );
    fs.mkdirSync(path.join(tmp, ".course-plan"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "backlog.json"),
      JSON.stringify({
        proposals: [{ slug: pSlug, produced_phases: ["p1"] }],
      }),
    );
    fs.writeFileSync(
      path.join(pDir, "brief.json"),
      JSON.stringify({ slug: pSlug, status: "ready" }),
    );
    fs.writeFileSync(
      path.join(pDir, "research", "p1.json"),
      JSON.stringify({
        status: "ready",
        sources: [{ source_id: "S01", url: "https://example.com/1", title: "S1", type: "official", access: "read" }],
        topics: [{ topic_id: "T01", title: "T1", key_points: [{ text: "k1", source_ids: ["S01"] }] }],
      }),
    );
    const sentinelRes = { status: "ready", sources: [{ source_id: "S01", url: "https://example.com/1", title: "S1", type: "official", access: "read" }], topics: [] };
    fs.writeFileSync(path.join(pDir, "research.json"), JSON.stringify(sentinelRes));
    saveProfile(tmp, pSlug, profile, { includeDefaults: true });
    const dupRes = await runCourseStep(tmp, pSlug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "agy",
        model: "m",
        raw_output: "{}",
        parsed_json: {
          status: "ready",
          sources: [{ source_id: "S01", url: "https://example.com/dup", title: "Dup", type: "official", access: "read" }],
          topics: [{ topic_id: "T02", title: "T2", key_points: [{ text: "k2", source_ids: ["S01"] }] }],
        },
        tokens: 10,
        duration_ms: 5,
      }),
    });
    assert.equal(dupRes.result, "cần_sửa");
    assert.equal(fs.existsSync(path.join(pDir, "research", "p2.json")), false);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pDir, "research.json"), "utf8")), sentinelRes);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("S5: unified run-log-lib writer/reader parity, A-08 result enum, A-09 token preservation on failures, and N-5 Object.hasOwn", async () => {
  // 1. N-5: prototype property keys do not match STEP_CAPABILITY_TABLE or AGY_SCHEMA_FILES
  assert.throws(
    () => getStepCapability("custom_unknown", { schemaKey: "toString" }),
    /Không có cấu hình capability/,
  );
  assert.throws(
    () => getStepCapability("custom_unknown", { schemaKey: "constructor" }),
    /Không có cấu hình capability/,
  );
  assert.deepEqual(
    getStepCapability("brief", { schemaKey: "constructor" }),
    getStepCapability("brief"),
  );
  assert.equal(selectAgySchemaFile("brief", { schemaKey: "constructor" }), null);
  assert.equal(selectAgySchemaFile("brief", { schemaKey: "__proto__" }), null);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-s5-"));
  try {
    createMinimalSkillRepo(tmp);
    const slug = "demo-s5";
    const courseDir = path.join(tmp, ".course-runs", slug);
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "handoff.json"), JSON.stringify({ slug, title: "Demo S5" }));
    saveProfile(tmp, slug, defaultAgentProfile(), { includeDefaults: true });

    // appendRunLogEntry rejects invalid end result
    assert.throws(
      () =>
        appendRunLogEntry(courseDir, {
          step: 1,
          lesson_id: null,
          role: "brief",
          model: "agy:m",
          action: "end",
          result: "unknown_status",
        }),
      /RUN_LOG_RESULTS|result cho action "end"/,
    );

    // 2. A-09: schema validation error preserves tokens + duration_ms on end log
    await assert.rejects(
      runCourseStep(tmp, slug, "brief", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        execute: async () => ({
          provider: "agy",
          model: "gemini-4-hydrogen-medium",
          raw_output: '{"bad":true}',
          parsed_json: { metadata: {} },
          tokens: 77,
          duration_ms: 19,
        }),
      }),
      /vi phạm schema/,
    );

    // 3. A-09: onAttemptError preserves ExecutionError tokens + duration_ms
    await assert.rejects(
      runCourseStep(tmp, slug, "brief", {
        dry_run: false,
        max_cycles: 3,
        timeout_secs: 30,
        force: false,
        execute: async (_p, _s, _c, _pr, _t, hooks) => {
          hooks?.onAttemptStart?.({ provider: "claude", model: "haiku" });
          const err = {
            message: "Tool bị từ chối ở bước 'brief': WebFetch.",
            is_rate_limit: false,
            permission_denials: ["WebFetch"],
            tokens: 55,
            duration_ms: 14,
          };
          hooks?.onAttemptError?.({ provider: "claude", model: "haiku" }, err);
          throw err;
        },
      }),
    );

    // 4. A-08: runCourseStep emits canonical enum (ok | needs_fix | needs_coordinator | error)
    await runCourseStep(tmp, slug, "brief", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "agy",
        model: "gemini-4-hydrogen-medium",
        raw_output: "{}",
        parsed_json: { metadata: { slug, risks: [] }, brief: { slug, status: "ready" } },
        tokens: 30,
        duration_ms: 10,
      }),
    });
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify({ status: "ready", sources: [], topics: [] }));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "O1", check_lesson_ids: ["L1-1"] }],
        modules: [{ module_id: "M1", title: "Nen tang", lessons: [{ lesson_id: "L1-1", title: "Tong quan", type: "article" }] }],
      }),
    );
    await runCourseStep(tmp, slug, "curriculum-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "agy",
        model: "gemini-4-hydrogen-high",
        raw_output: "{}",
        parsed_json: {
          verdict: "needs_fix",
          checks: [{ criterion: "alignment", result: "issue", basis: "Can chinh" }],
          issues: [{ severity: "minor", problem: "Chua ro" }],
        },
        tokens: 20,
        duration_ms: 8,
      }),
    });
    await runCourseStep(tmp, slug, "course-review", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "agy",
        model: "gemini-4-hydrogen-high",
        raw_output: "{}",
        parsed_json: {
          verdict: "needs_fix",
          checks: [{ criterion: "concept_order", result: "issue", basis: "Sai thu tu" }],
          issues: [
            {
              severity: "blocking",
              upstream: "curriculum",
              problem: "Sai thu tu module",
              criterion: "concept_order",
              category: "pedagogy_or_clarity",
            },
          ],
        },
        tokens: 25,
        duration_ms: 9,
      }),
    });

    const entries = fs
      .readFileSync(path.join(courseDir, "run-log.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { action?: string; result?: string | null; tokens?: number; duration_ms?: number; step?: number });
    const endEntries = entries.filter((e) => e.action === "end");
    assert.ok(endEntries.length >= 6);
    for (const e of endEntries) {
      assert.ok(
        typeof e.result === "string" && (RUN_LOG_RESULTS as readonly string[]).includes(e.result),
        `Invalid end result in run-log: ${String(e.result)}`,
      );
    }
    assert.ok(endEntries.some((e) => e.result === "error" && e.tokens === 77 && e.duration_ms === 19));
    assert.ok(endEntries.some((e) => e.result === "error" && e.tokens === 55 && e.duration_ms === 14));
    assert.ok(endEntries.some((e) => e.step === 4 && e.result === "needs_fix"));
    assert.ok(endEntries.some((e) => e.step === 7 && e.result === "needs_coordinator"));

    // 5. A-07: reader parity between cost-lib.mjs and state.ts on historical + modern results
    const parityDir = path.join(tmp, ".course-runs", "parity-s5");
    fs.mkdirSync(parityDir, { recursive: true });
    const t0 = Date.parse("2026-11-20T00:00:00Z");
    const logRows = [
      { timestamp: new Date(t0).toISOString(), step: 5, lesson_id: "L1", role: "05-lesson", model: "agy:m", action: "start", event: "start", result: null },
      { timestamp: new Date(t0 + 100).toISOString(), step: 5, lesson_id: "L1", role: "05-lesson", model: "agy:m", action: "end", event: "end", result: "đạt", tokens: 100, duration_ms: 50 },
      { timestamp: new Date(t0 + 200).toISOString(), step: 6, lesson_id: "L1", role: "lesson-review", model: "agy:m", action: "start", event: "start", result: null },
      { timestamp: new Date(t0 + 400).toISOString(), step: 6, lesson_id: "L1", role: "lesson-review", model: "agy:m", action: "end", event: "end", result: "cần_sửa", tokens: 40 },
      { timestamp: new Date(t0 + 500).toISOString(), step: 6, lesson_id: "L1", role: "lesson-review", model: "agy:m", action: "end", event: "end", result: "rerun", tokens: 20, duration_ms: 15 },
      { timestamp: new Date(t0 + 600).toISOString(), step: 6, lesson_id: "L1", role: "lesson-review", model: "agy:m", action: "end", event: "end", result: "fail", tokens: 10, duration_ms: 5 },
      { timestamp: new Date(t0 + 700).toISOString(), step: 7, lesson_id: null, role: "course-review", model: "agy:m", action: "start", event: "start", result: null },
    ];
    fs.writeFileSync(path.join(parityDir, "run-log.jsonl"), logRows.map((r) => JSON.stringify(r)).join("\n") + "\n");

    const costSummary = summarizeRunLog(parityDir);
    const stateReport = inspectCourse(tmp, parityDir, false);
    assert.deepEqual(stateReport.cost_totals, costSummary.totals);
    assert.equal(stateReport.cost_totals.retries, 3);
    assert.equal(stateReport.open_calls.length, costSummary.open_calls);
    assert.equal(stateReport.open_calls.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("S6: A-10 research supplement mode injects existing research/refs/requests and blocks dropping existing or referenced IDs", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-s6-"));
  try {
    createMinimalSkillRepo(tmp);
    const profile = defaultAgentProfile();

    // Legacy course tests (a)-(e)
    const slug = "demo-s6";
    const courseDir = path.join(tmp, ".course-runs", slug);
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "handoff.json"), JSON.stringify({ slug, title: "Demo S6" }));
    fs.writeFileSync(path.join(courseDir, "brief.json"), JSON.stringify({ slug, status: "ready" }));
    saveProfile(tmp, slug, profile, { includeDefaults: true });

    // (a) Initial research run -> no supplement section
    assert.equal(resolveResearchSupplementContext(courseDir, null), null);
    const initialBundle = buildCourseStepBundle(tmp, slug, "research");
    assert.equal(/CHẾ ĐỘ BỔ SUNG/.test(initialBundle.prompt), false);

    // Seed initial research, downstream curriculum/lesson references, and upstream review requests
    const initialResearch = {
      status: "ready",
      sources: [
        { source_id: "S01", url: "https://example.com/1", title: "Src 1", type: "official", access: "read" },
        { source_id: "S02", url: "https://example.com/2", title: "Src 2", type: "official", access: "read" },
      ],
      topics: [
        { topic_id: "T01", title: "Topic 1", key_points: [{ text: "k1", source_ids: ["S01"] }] },
        { topic_id: "T02", title: "Topic 2", key_points: [{ text: "k2", source_ids: ["S02"] }] },
      ],
    };
    fs.writeFileSync(path.join(courseDir, "research.json"), JSON.stringify(initialResearch, null, 2));
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "O1", check_lesson_ids: ["L1-1"] }],
        modules: [
          {
            module_id: "M1",
            title: "Nen tang",
            lessons: [{ lesson_id: "L1-1", title: "Bai 1", type: "article", source_ids: ["S01"], topic_ids: ["T01"] }],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({ lesson_id: "L1-1", title: "Bai 1", source_ids: ["S01"] }),
    );
    fs.writeFileSync(
      path.join(courseDir, "reviews", "curriculum.json"),
      JSON.stringify({
        verdict: "needs_fix",
        checks: [{ criterion: "sources_by_topic", result: "issue", basis: "Thieu nguon T03" }],
        issues: [{ severity: "blocking", upstream: "research", problem: "Bo sung nguon S03 cho API moi" }],
        needs_research: ["Kiem tra phien ban SDK v2"],
      }),
    );

    // (b) Rerun injects existing research, referenced IDs, and upstream review hints
    const supCtx = resolveResearchSupplementContext(courseDir, null);
    assert.ok(supCtx);
    assert.deepEqual(supCtx.referencedSourceIds, ["S01"]);
    assert.deepEqual(supCtx.referencedTopicIds, ["T01"]);
    assert.ok(supCtx.upstreamRequests.some((r) => r.includes("Kiem tra phien ban SDK v2")));
    assert.ok(supCtx.upstreamRequests.some((r) => r.includes("Bo sung nguon S03")));

    const rerunBundle = buildCourseStepBundle(tmp, slug, "research");
    assert.ok(rerunBundle.prompt.includes("CHẾ ĐỘ BỔ SUNG / CẬP NHẬT RESEARCH"));
    assert.ok(rerunBundle.prompt.includes("research.json hiện tại"));
    assert.ok(rerunBundle.prompt.includes("S01"));
    assert.ok(rerunBundle.prompt.includes("ID đang được tham chiếu downstream"));
    assert.ok(rerunBundle.prompt.includes("Kiem tra phien ban SDK v2"));

    // (c) Dropping existing unreferenced source S02 or topic T02 without --force -> blocked before write, logs needs_fix
    const dropRes = await runCourseStep(tmp, slug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: {
          status: "ready",
          sources: [{ source_id: "S01", url: "https://example.com/1", title: "Src 1", type: "official", access: "read" }],
          topics: [{ topic_id: "T01", title: "Topic 1", key_points: [{ text: "k1", source_ids: ["S01"] }] }],
        },
        tokens: 40,
        duration_ms: 12,
      }),
    });
    assert.equal(dropRes.result, "cần_sửa");
    assert.ok(dropRes.lint_problems.some((p) => p.includes('source_id "S02"')));
    assert.ok(dropRes.lint_problems.some((p) => p.includes('topic_id "T02"')));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(courseDir, "research.json"), "utf8")), initialResearch);
    assert.ok(fs.readdirSync(path.join(courseDir, ".cm-cache")).some((f) => f.startsWith("research.failed-")));
    const logLinesAfterDrop = fs
      .readFileSync(path.join(courseDir, "run-log.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { action?: string; result?: string });
    assert.equal(logLinesAfterDrop.at(-1)?.action, "end");
    assert.equal(logLinesAfterDrop.at(-1)?.result, "needs_fix");

    // (d) Keeping all existing IDs + appending S03/T03 -> succeeds
    const keepRes = await runCourseStep(tmp, slug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: {
          videos: CAPTIONED_RESEARCH_VIDEOS,
          status: "ready",
          sources: [
            ...initialResearch.sources,
            { source_id: "S03", url: "https://example.com/3", title: "Src 3", type: "official", access: "read" },
          ],
          topics: [
            ...initialResearch.topics,
            { topic_id: "T03", title: "Topic 3", key_points: [{ text: "k3", source_ids: ["S03"] }] },
          ],
        },
        tokens: 50,
        duration_ms: 15,
      }),
    });
    assert.equal(keepRes.result, "ok");
    const updatedResearch = JSON.parse(fs.readFileSync(path.join(courseDir, "research.json"), "utf8")) as {
      sources: Array<{ source_id: string }>;
    };
    assert.equal(updatedResearch.sources.length, 3);

    // (e) With --force: dropping unreferenced S03/S02/T02/T03 succeeds, while dropping referenced S01 STILL fails
    const forceDropRef = await runCourseStep(tmp, slug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: true,
      execute: async () => ({
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: {
          status: "ready",
          sources: [{ source_id: "S99", url: "https://example.com/99", title: "Src 99", type: "official", access: "read" }],
          topics: [{ topic_id: "T01", title: "Topic 1", key_points: [{ text: "k1", source_ids: ["S99"] }] }],
        },
        tokens: 30,
        duration_ms: 10,
      }),
    });
    assert.equal(forceDropRef.result, "cần_sửa");
    assert.ok(forceDropRef.lint_problems.some((p) => p.includes('source_id "S01"') && p.includes("tham chiếu")));

    const forceDropUnref = await runCourseStep(tmp, slug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: true,
      execute: async () => ({
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: {
          videos: CAPTIONED_RESEARCH_VIDEOS,
          status: "ready",
          sources: [{ source_id: "S01", url: "https://example.com/1", title: "Src 1", type: "official", access: "read" }],
          topics: [{ topic_id: "T01", title: "Topic 1", key_points: [{ text: "k1", source_ids: ["S01"] }] }],
        },
        tokens: 30,
        duration_ms: 10,
      }),
    });
    assert.equal(forceDropUnref.result, "ok");

    // (f) Phased mode: supplement context and ID stability work on research/<phaseId>.json
    const pSlug = "demo-s6-phased";
    const pDir = path.join(tmp, ".course-runs", pSlug);
    fs.mkdirSync(path.join(pDir, "research"), { recursive: true });
    fs.mkdirSync(path.join(pDir, "curriculum"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".course-plan"), { recursive: true });
    fs.writeFileSync(
      path.join(pDir, "handoff.json"),
      JSON.stringify({
        slug: pSlug,
        phases: [
          { id: "p1", title: "Phase 1", summary: "s1", target_topics: ["T1"] },
          { id: "p2", title: "Phase 2", summary: "s2", target_topics: ["T2"] },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmp, ".course-plan", "backlog.json"),
      JSON.stringify({ proposals: [{ slug: pSlug, produced_phases: ["p1"] }] }),
    );
    fs.writeFileSync(path.join(pDir, "brief.json"), JSON.stringify({ slug: pSlug, status: "ready" }));
    fs.writeFileSync(
      path.join(pDir, "research", "p1.json"),
      JSON.stringify({
        status: "ready",
        sources: [{ source_id: "S01", url: "https://example.com/p1", title: "P1", type: "official", access: "read" }],
        topics: [{ topic_id: "T01", title: "T1", key_points: [{ text: "k", source_ids: ["S01"] }] }],
      }),
    );
    const p2Initial = {
      status: "ready",
      sources: [{ source_id: "S02", url: "https://example.com/p2", title: "P2", type: "official", access: "read" }],
      topics: [{ topic_id: "T02", title: "T2", key_points: [{ text: "k2", source_ids: ["S02"] }] }],
    };
    fs.writeFileSync(path.join(pDir, "research", "p2.json"), JSON.stringify(p2Initial));
    saveProfile(tmp, pSlug, profile, { includeDefaults: true });

    const p2Bundle = buildCourseStepBundle(tmp, pSlug, "research");
    assert.ok(p2Bundle.prompt.includes("research/p2.json hiện tại"));
    assert.ok(p2Bundle.prompt.includes("S02"));

    const p2Drop = await runCourseStep(tmp, pSlug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: {
          status: "ready",
          sources: [{ source_id: "S03", url: "https://example.com/p3", title: "P3", type: "official", access: "read" }],
          topics: [{ topic_id: "T02", title: "T2", key_points: [{ text: "k2", source_ids: ["S03"] }] }],
        },
        tokens: 20,
        duration_ms: 8,
      }),
    });
    assert.equal(p2Drop.result, "cần_sửa");
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(pDir, "research", "p2.json"), "utf8")), p2Initial);

    const p2Keep = await runCourseStep(tmp, pSlug, "research", {
      dry_run: false,
      max_cycles: 3,
      timeout_secs: 30,
      force: false,
      execute: async () => ({
        provider: "claude",
        model: "haiku",
        raw_output: "{}",
        parsed_json: {
          videos: CAPTIONED_RESEARCH_VIDEOS,
          status: "ready",
          sources: [
            ...p2Initial.sources,
            { source_id: "S03", url: "https://example.com/p3", title: "P3", type: "official", access: "read" },
          ],
          topics: p2Initial.topics,
        },
        tokens: 22,
        duration_ms: 9,
      }),
    });
    assert.equal(p2Keep.result, "ok");
    const mergedP2 = JSON.parse(fs.readFileSync(path.join(pDir, "research.json"), "utf8")) as {
      sources: Array<{ source_id: string }>;
    };
    assert.deepEqual(
      mergedP2.sources.map((s) => s.source_id),
      ["S01", "S02", "S03"],
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("Audit-CM: curriculum model_refs[] schema & phased merge, --frames regex, and research Bash denial classification", () => {
  const makeCurrWithRefs = (refs: unknown) => ({
    curriculum: {
      outcomes: [{ outcome_id: "O1", text: "Outcome 1", check_lesson_ids: ["L1-1"] }],
      modules: [
        {
          module_id: "M1",
          title: "Module 1",
          model_refs: refs,
          lessons: [{ lesson_id: "L1-1", title: "Bai 1", type: "article" }],
        },
      ],
    },
  });

  assert.equal(validateStepSchema("curriculum", makeCurrWithRefs(["M1", "M2"])).ok, true);
  assert.equal(validateStepSchema("curriculum", makeCurrWithRefs(null)).ok, true);
  assert.equal(validateStepSchema("curriculum", makeCurrWithRefs(["   "])).ok, false);
  assert.equal(validateStepSchema("curriculum", makeCurrWithRefs([123])).ok, false);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-audit-refs-"));
  try {
    const phases = [
      { id: "p1", title: "Phase 1" },
      { id: "p2", title: "Phase 2" },
    ];
    fs.mkdirSync(path.join(tmp, "curriculum"), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, "curriculum", "p1.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "O1", check_lesson_ids: ["L1-1"] }],
        modules: [{ module_id: "M1", title: "Mod 1", model_refs: ["MM1", "MM2"], lessons: [{ lesson_id: "L1-1", title: "L1", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(tmp, "curriculum", "p2.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O2", text: "O2", check_lesson_ids: ["L2-1"] }],
        modules: [{ module_id: "M2", title: "Mod 2", model_refs: ["MM3"], lessons: [{ lesson_id: "L2-1", title: "L2", type: "article" }] }],
      }),
    );
    const merged = mergeCurriculumPhases(tmp, phases);
    assert.equal(merged.ok, true);
    const mergedMods = (merged.merged as { modules: Array<{ model_refs?: string[] }> }).modules;
    assert.deepEqual(mergedMods[0].model_refs, ["MM1", "MM2"]);
    assert.deepEqual(mergedMods[1].model_refs, ["MM3"]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }

  const settingsPath = path.join(REPO_ROOT, "scripts/course-manager/agy-settings-lesson.json");
  const settings = JSON.parse(fs.readFileSync(settingsPath, "utf8")) as { permissions?: { allow?: string[] } };
  const cmdRule = (settings.permissions?.allow ?? []).find((r) => r.startsWith("command(regex:"));
  assert.ok(cmdRule);
  const re = new RegExp(cmdRule.slice("command(regex:".length, -1));
  assert.equal(
    re.test('deno run -A --no-config scripts/studio/youtube-captions.ts --url "https://www.youtube.com/watch?v=LPZh9BOjkQs" --frames --range 33-95 --count 4'),
    true,
  );
  assert.equal(re.test('deno run -A --no-config scripts/studio/youtube-captions.ts --url "https://x" --frames; rm -rf /'), false);
  assert.equal(re.test('deno run -A --no-config scripts/studio/youtube-captions.ts --url "https://x" --frames && echo hi'), false);

  const prefixChain = classifyPermissionDenials(
    [{ tool_name: "Bash", tool_input: { command: "deno run -A --no-config scripts/studio/youtube-search.ts --query test; echo done" } }],
    "research",
  );
  assert.deepEqual(prefixChain.blockingDenied, ["Bash"]);

  const nonPrefixBash = classifyPermissionDenials(
    [
      { tool_name: "Bash", tool_input: { command: "scripts/studio/youtube-search.ts --query test" } },
      { tool_name: "Bash", tool_input: { command: "rm -rf /tmp/frames" } },
    ],
    "research",
  );
  assert.deepEqual(nonPrefixBash.blockingDenied, []);
  assert.deepEqual(nonPrefixBash.infoDenied, ["Bash"]);
});

test("multilingual schemas, profile keys, resolveTargetLocales, and runLocalizeCourse module review flow", async () => {
  assert.equal(normalizeStepKey("localize"), "localize");
  assert.equal(normalizeStepKey("8"), "localize");
  assert.equal(normalizeStepKey("localize-review"), "localize-review");
  assert.equal(normalizeStepKey("9"), "localize-review");
  assert.deepEqual(resolveTargetLocales("en"), ["zh-CN", "ko", "es", "zh-TW", "vi", "ja"]);
  assert.deepEqual(resolveTargetLocales("en", ["vi", "ja", "en"]), ["vi", "ja"]);
  assert.throws(() => resolveTargetLocales("en", []));
  assert.throws(() => resolveTargetLocales("en", ["  ", "en"]));

  assert.ok(selectAgySchemaFile("localize", { schemaKey: "localize-glossary" })?.endsWith("localize-glossary.json"));
  assert.ok(selectAgySchemaFile("localize", { schemaKey: "localize-lesson" })?.endsWith("localize-lesson.json"));
  assert.ok(selectAgySchemaFile("localize-review")?.endsWith("localize-review.json"));
  const agyArgs = buildAgyArgs({ model: "gemini-4-hydrogen" }, "localize", { schemaKey: "localize-lesson" });
  assert.ok(agyArgs.includes("--json-schema"));

  const validReviewPayload = {
    locale: "vi",
    module_id: "M1",
    verdict: "pass",
    checks: [
      { criterion: "native_phrasing", result: "ok", basis: "Tự nhiên" },
      { criterion: "register_and_glossary", result: "ok", basis: "Đúng glossary" },
      { criterion: "technical_accuracy", result: "ok", basis: "Chính xác" },
      { criterion: "pedagogical_clarity", result: "ok", basis: "Rõ ý" },
    ],
    issues: [],
  };
  assert.deepEqual(validateLocalizeReviewOutput(validReviewPayload, "vi", "M1", new Set(["L1-1"])), []);
  assert.ok(validateLocalizeReviewOutput({ ...validReviewPayload, module_id: "M2" }, "vi", "M1", new Set(["L1-1"])).length > 0);
  assert.ok(
    validateLocalizeReviewOutput(
      {
        ...validReviewPayload,
        checks: [
          { criterion: "native_phrasing", result: "issue", basis: "dup" },
          { criterion: "native_phrasing", result: "ok", basis: "dup" },
          { criterion: "technical_accuracy", result: "ok", basis: "ok" },
          { criterion: "pedagogical_clarity", result: "ok", basis: "ok" },
        ],
      },
      "vi",
      "M1",
      new Set(["L1-1"]),
    ).length > 0,
  );
  assert.ok(
    validateLocalizeReviewOutput(
      {
        ...validReviewPayload,
        issues: [{ lesson_id: "L9-9", location: "a", criterion: "native_phrasing", severity: "minor", problem: "p", original_excerpt: "o", suggested_rewrite: "r" }],
      },
      "vi",
      "M1",
      new Set(["L1-1"]),
    ).length > 0,
  );

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-localize-"));
  try {
    const slug = "demo-en-course";
    const cDir = path.join(tmp, ".course-runs", slug);
    fs.mkdirSync(path.join(cDir, "lessons"), { recursive: true });
    fs.writeFileSync(
      path.join(cDir, "brief.json"),
      JSON.stringify({ slug, title: "Demo API", language: "en" }, null, 2),
    );
    assert.equal(resolveCourseLocale(cDir), "en");

    fs.writeFileSync(
      path.join(cDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Send request" }],
        modules: [{ module_id: "M1", title: "Basics", description: "Module 1", lessons: [{ lesson_id: "L1-1", title: "Intro", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Intro",
        short_description: "Learn request format.",
        summary: "Requests stay stateless.",
        resources: [],
        article: {
          description_markdown: "Run it:\n\n```ts\nconsole.log(1);\n```",
          diagrams: [],
        },
        video: null,
        quiz: null,
        code: null,
        practice: null,
      }),
    );

    const gBundle = buildLocalizeGlossaryBundle(tmp, slug, "zh-TW");
    assert.match(fs.readFileSync(gBundle.bundle_path, "utf8"), /zh-TW/);

    // Simulate dryRun cleanly
    const dryOut = await runLocalizeCourse(tmp, slug, { locales: ["vi", "ja"], dryRun: true });
    assert.equal(dryOut.primary_locale, "en");
    assert.deepEqual(dryOut.target_locales, ["vi", "ja"]);
    assert.equal(dryOut.results[0].glossary_status, "dry_run");

    const curriculumPath = path.join(cDir, "curriculum.json");
    const originalCurriculum = fs.readFileSync(curriculumPath, "utf8");
    const phasedCurriculum = JSON.parse(originalCurriculum);
    phasedCurriculum.modules[0].phase_id = "p1";
    phasedCurriculum.modules.push({
      module_id: "M2", phase_id: "p2", title: "Later", lessons: [{ lesson_id: "L2-1", type: "article" }],
    });
    fs.writeFileSync(curriculumPath, JSON.stringify(phasedCurriculum));
    try {
      await assert.rejects(runLocalizeCourse(tmp, slug, { locales: ["vi"], dryRun: true }), /L2-1/);
      const phase = await runLocalizeCourse(tmp, slug, { locales: ["vi"], phaseId: "p1", dryRun: true });
      assert.deepEqual(phase.results[0].modules_reviewed.map((module) => module.module_id), ["M1"]);
    } finally {
      fs.writeFileSync(curriculumPath, originalCurriculum);
    }

    // Simulate full run with mock executor triggering 1 module review needs_fix -> targeted fix -> pass
    let reviewCalls = 0;
    const mockExecutor = async (_profile: unknown, stepKey: string, _cwd: string, prompt: string, _t: number, hooks?: { schemaKey?: string }) => {
      const sk = hooks?.schemaKey ?? stepKey;
      if (sk === "localize-glossary") {
        return {
          provider: "mock",
          model: "mock",
          raw_output: "{}",
          tokens: 10,
          duration_ms: 5,
          parsed_json: {
            glossary: { locale: "vi", terms: [{ en: "request", localized: "request", keep_en: true, note: "giữ nguyên" }] },
            course: {
              title: "API cơ bản",
              short_description: "Học cách gửi request cơ bản.",
              description: "Nắm vững cấu trúc request gửi lên server.",
              learning_outcomes: ["Gửi được request chuẩn"],
              final_assignment_title: null,
              final_assignment_description: null,
              final_assignment_instructions: null,
            },
            sections: [{ module_id: "M1", title: "Cơ bản", description: "Phần mở đầu" }],
          },
        };
      }
      if (sk === "localize-lesson") {
        const isFix = prompt.includes("Style Review Issues to Resolve");
        const lidMatch = prompt.match(/Transcreate lesson `([^`]+)`/);
        const respLessonId = lidMatch ? lidMatch[1] : "L1-1";
        return {
          provider: "mock",
          model: "mock",
          raw_output: "{}",
          tokens: 10,
          duration_ms: 5,
          parsed_json: {
            lesson_id: respLessonId,
            locale: "vi",
            title: "Giới thiệu",
            short_description: isFix ? "Hiểu cách client gửi request." : "Học cấu trúc request.",
            summary: "Request không tự giữ trạng thái.",
            resources: [],
            article: {
              description_markdown: isFix
                ? "Chạy đoạn mã sau:\n\n```ts\nconsole.log(1);\n```"
                : "Hãy chạy nó:\n\n```ts\nconsole.log(1);\n```",
              diagrams: [],
            },
            video: null,
            quiz: null,
            code: null,
            practice: null,
          },
        };
      }
      reviewCalls += 1;
      return {
        provider: "mock",
        model: "mock",
        raw_output: "{}",
        tokens: 10,
        duration_ms: 5,
        parsed_json: {
          locale: "vi",
          module_id: "M1",
          verdict: reviewCalls === 1 ? "needs_fix" : "pass",
          checks: [
            { criterion: "native_phrasing", result: reviewCalls === 1 ? "issue" : "ok", basis: "Kiểm tra văn phong" },
            { criterion: "register_and_glossary", result: "ok", basis: "Đúng chuẩn" },
            { criterion: "technical_accuracy", result: "ok", basis: "Đúng bản chất" },
            { criterion: "pedagogical_clarity", result: "ok", basis: "Rõ ý" },
          ],
          issues: reviewCalls === 1
            ? [
                {
                  lesson_id: "L1-1",
                  location: "article.description_markdown",
                  criterion: "native_phrasing",
                  severity: "blocking",
                  problem: "Dịch sát 'Run it'",
                  original_excerpt: "Hãy chạy nó:",
                  suggested_rewrite: "Chạy đoạn mã sau:",
                },
              ]
            : [],
        },
      };
    };

    const runOut = await runLocalizeCourse(tmp, slug, { locales: ["vi"], executor: mockExecutor });
    assert.equal(runOut.results[0].modules_reviewed[0].verdict, "pass");
    assert.equal(runOut.results[0].modules_reviewed[0].rounds, 2);
    assert.deepEqual(runOut.results[0].modules_reviewed[0].fixed_lessons, ["L1-1"]);
    const finalViLesson = JSON.parse(
      fs.readFileSync(path.join(cDir, "locales", "vi", "lessons", "L1-1.json"), "utf8"),
    ) as { article: { description_markdown: string } };
    assert.match(finalViLesson.article.description_markdown, /Chạy đoạn mã sau/);
    const revBundle = buildLocalizeModuleReviewBundle(tmp, slug, "M1", "vi");
    assert.match(revBundle.prompt, /M1/);
    const lesBundle = buildLocalizeLessonBundle(tmp, slug, "L1-1", "vi");
    assert.match(lesBundle.prompt, /request/);

    // Verify run-log recorded localize-fix start & end calls
    const runLogLines = fs.readFileSync(path.join(cDir, "run-log.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l) as { role: string; event: string; tokens?: number; result?: string });
    assert.ok(runLogLines.some((e) => e.role === "localize-fix" && e.event === "start"));
    assert.ok(runLogLines.some((e) => e.role === "localize-fix" && e.event === "end" && e.tokens === 10));

    // validateLocalizeReviewOutput rejects needs_fix without actionable issues
    assert.ok(
      validateLocalizeReviewOutput(
        {
          ...validReviewPayload,
          verdict: "needs_fix",
          checks: [
            { criterion: "native_phrasing", result: "issue", basis: "Cần sửa" },
            { criterion: "register_and_glossary", result: "ok", basis: "OK" },
            { criterion: "technical_accuracy", result: "ok", basis: "OK" },
            { criterion: "pedagogical_clarity", result: "ok", basis: "OK" },
          ],
          issues: [],
        },
        "vi",
        "M1",
        new Set(["L1-1"]),
      ).length > 0,
    );

    // dryRun does NOT create discoverable locales/ja directory before real run
    assert.equal(fs.existsSync(path.join(cDir, "locales", "ja")), false);

    // Re-run with unchanged inputs -> reuses L1-1 & glossary without LLM calls
    let extraCalls = 0;
    const reuseOut = await runLocalizeCourse(tmp, slug, {
      locales: ["vi"],
      skipReview: true,
      executor: async () => {
        extraCalls += 1;
        return mockExecutor({}, "localize", tmp, "", 1000, { schemaKey: "localize-lesson" });
      },
    });
    assert.equal(extraCalls, 0);
    assert.deepEqual(reuseOut.results[0].lessons_reused, ["L1-1"]);

    // Modify ONLY glossary.json -> invalidates lesson cache even with unchanged canonical lesson
    const viGlossaryPath = path.join(cDir, "locales", "vi", "glossary.json");
    const viGlossary = JSON.parse(fs.readFileSync(viGlossaryPath, "utf8")) as {
      terms: Array<{ en: string; localized: string; keep_en: boolean; note?: string }>;
    };
    viGlossary.terms = [{ en: "stateless", localized: "phi trạng thái", keep_en: false, note: "cập nhật" }];
    fs.writeFileSync(viGlossaryPath, `${JSON.stringify(viGlossary, null, 2)}\n`);
    const afterGlossaryChange = await runLocalizeCourse(tmp, slug, {
      locales: ["vi"],
      skipReview: true,
      executor: mockExecutor,
    });
    assert.deepEqual(afterGlossaryChange.results[0].lessons_localized, ["L1-1"]);

    // Modify ONLY curriculum labels/lesson count -> invalidates lesson cache without touching L1-1.json
    fs.writeFileSync(
      path.join(cDir, "lessons", "L1-2.json"),
      JSON.stringify({
        lesson_id: "L1-2",
        title: "Next step",
        short_description: "Follow up.",
        summary: "Next concept.",
        resources: [],
        article: { description_markdown: "Simple follow-up:\n\n```ts\nconsole.log(1);\n```", diagrams: [] },
        video: null,
        quiz: null,
        code: null,
        practice: null,
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Send request" }],
        modules: [
          {
            module_id: "M1",
            title: "Basics",
            description: "Module 1",
            lessons: [
              { lesson_id: "L1-2", title: "Next step", type: "article" },
              { lesson_id: "L1-1", title: "Intro", type: "article" },
            ],
          },
        ],
      }),
    );
    const afterLabelChange = await runLocalizeCourse(tmp, slug, {
      locales: ["vi"],
      skipReview: true,
      executor: mockExecutor,
    });
    assert.deepEqual(afterLabelChange.results[0].lessons_localized.sort(), ["L1-1", "L1-2"]);

    // Rejects glossary whose locale does not match target locale
    await assert.rejects(
      () =>
        runLocalizeCourse(tmp, slug, {
          locales: ["ja"],
          skipReview: true,
          executor: async () => ({
            provider: "mock",
            model: "mock",
            raw_output: "{}",
            tokens: 5,
            duration_ms: 2,
            parsed_json: {
              glossary: { locale: "ko", terms: [{ en: "request", localized: "요청", keep_en: false, note: "mismatch" }] },
              course: {
                title: "Demo",
                short_description: "Short",
                description: "Desc",
                learning_outcomes: ["O1"],
                final_assignment_title: null,
                final_assignment_description: null,
                final_assignment_instructions: null,
              },
              sections: [{ module_id: "M1", title: "Basics", description: "Desc" }],
            },
          }),
        }),
      /glossary\.locale/,
    );

    // Closes run-log entry with error when executor throws
    await assert.rejects(() =>
      runLocalizeCourse(tmp, slug, {
        locales: ["ko"],
        skipReview: true,
        executor: async () => {
          throw { message: "timed out", provider: "mock", model: "fail-m", tokens: 3, duration_ms: 99 };
        },
      }),
    );
    const closedErrLogs = fs
      .readFileSync(path.join(cDir, "run-log.jsonl"), "utf8")
      .trim()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l) as { lesson_id?: string; model?: string; event: string; result?: string });
    assert.ok(closedErrLogs.some((e) => e.lesson_id === "ko:glossary" && e.event === "start" && e.model === "mock:fail-m"));
    assert.ok(closedErrLogs.some((e) => e.lesson_id === "ko:glossary" && e.event === "end" && e.result === "error"));

    // Modify canonical L1-1 -> hash invalidates -> regenerates instead of reusing
    fs.writeFileSync(
      path.join(cDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Intro updated",
        short_description: "Updated desc.",
        summary: "Updated summary.",
        resources: [],
        article: { description_markdown: "Run it:\n\n```ts\nconsole.log(1);\n```", diagrams: [] },
        video: null,
        quiz: null,
        code: null,
        practice: null,
      }),
    );
    const regenOut = await runLocalizeCourse(tmp, slug, {
      locales: ["vi"],
      skipReview: true,
      executor: mockExecutor,
    });
    assert.ok(regenOut.results[0].lessons_localized.includes("L1-1"));

    // Missing or malformed brief.json fails closed before any provider call
    const savedBriefRaw = fs.readFileSync(path.join(cDir, "brief.json"), "utf8");
    fs.writeFileSync(path.join(cDir, "brief.json"), "{ invalid json");
    let calledOnBadBrief = 0;
    await assert.rejects(
      () =>
        runLocalizeCourse(tmp, slug, {
          locales: ["vi"],
          executor: async (...args) => {
            calledOnBadBrief += 1;
            return mockExecutor(...args);
          },
        }),
      /brief\.json/,
    );
    fs.unlinkSync(path.join(cDir, "brief.json"));
    await assert.rejects(
      () =>
        runLocalizeCourse(tmp, slug, {
          locales: ["vi"],
          executor: async (...args) => {
            calledOnBadBrief += 1;
            return mockExecutor(...args);
          },
        }),
      /brief\.json/,
    );
    assert.equal(calledOnBadBrief, 0);
    fs.writeFileSync(path.join(cDir, "brief.json"), savedBriefRaw);

    // Clear resolved fix errors across maxReviewRounds: 3 when round 1 fix fails lint but round 2 fix + round 3 review pass
    let r3Calls = 0;
    let fixAttempts = 0;
    const roundRecoveryOut = await runLocalizeCourse(tmp, slug, {
      locales: ["es"],
      maxReviewRounds: 3,
      executor: async (_p, stepKey, _cwd, prompt, _t, hooks) => {
        const sk = hooks?.schemaKey ?? stepKey;
        if (sk === "localize-glossary") {
          return {
            provider: "mock",
            model: "mock",
            raw_output: "{}",
            tokens: 5,
            duration_ms: 2,
            parsed_json: {
              glossary: { locale: "es", terms: [{ en: "request", localized: "petición", keep_en: false, note: "es" }] },
              course: {
                title: "API básica",
                short_description: "Aprende a enviar peticiones básicas.",
                description: "Comprende peticiones sin estado.",
                learning_outcomes: ["Enviar una petición válida"],
                final_assignment_title: null,
                final_assignment_description: null,
                final_assignment_instructions: null,
              },
              sections: [{ module_id: "M1", title: "Fundamentos", description: "Introducción al módulo" }],
            },
          };
        }
        if (sk === "localize-lesson") {
          const isFix = prompt.includes("Style Review Issues to Resolve");
          const lidMatch =
            prompt.match(/Transcreate lesson `([^`]+)`/) ??
            prompt.match(/localized lesson `([^`]+)`/);
          const respLessonId = lidMatch ? lidMatch[1] : "L1-1";
          if (isFix) fixAttempts += 1;
          // Round-1 fix fails lint twice (broken code fence), Round-2 fix succeeds
          const badCode = isFix && fixAttempts <= 2;
          return {
            provider: "mock",
            model: "mock",
            raw_output: "{}",
            tokens: 5,
            duration_ms: 2,
            parsed_json: {
              lesson_id: respLessonId,
              locale: "es",
              title: "Introducción",
              short_description: "Aprende el formato de petición.",
              summary: "Cada petición viaja completa.",
              resources: [],
              article: {
                description_markdown: badCode
                  ? "Ejecuta esto:\n\n```ts\nconsole.log(999);\n```"
                  : isFix
                    ? "Ejecuta el ejemplo:\n\n```ts\nconsole.log(1);\n```"
                    : "Hazlo ahora:\n\n```ts\nconsole.log(1);\n```",
                diagrams: [],
              },
              video: null,
              quiz: null,
              code: null,
              practice: null,
            },
          };
        }
        r3Calls += 1;
        const passNow = r3Calls >= 3;
        return {
          provider: "mock",
          model: "mock",
          raw_output: "{}",
          tokens: 5,
          duration_ms: 2,
          parsed_json: {
            locale: "es",
            module_id: "M1",
            verdict: passNow ? "pass" : "needs_fix",
            checks: [
              { criterion: "native_phrasing", result: passNow ? "ok" : "issue", basis: "check" },
              { criterion: "register_and_glossary", result: "ok", basis: "ok" },
              { criterion: "technical_accuracy", result: "ok", basis: "ok" },
              { criterion: "pedagogical_clarity", result: "ok", basis: "ok" },
            ],
            issues: passNow
              ? []
              : [
                  {
                    lesson_id: "L1-1",
                    location: "article.description_markdown",
                    criterion: "native_phrasing",
                    severity: "blocking",
                    problem: "Mejora redacción",
                    original_excerpt: "Hazlo ahora:",
                    suggested_rewrite: "Ejecuta el ejemplo:",
                  },
                ],
          },
        };
      },
    });
    assert.equal(roundRecoveryOut.results[0].modules_reviewed[0].verdict, "pass");
    assert.deepEqual(roundRecoveryOut.results[0].lint_problems, []);

    // Missing canonical lesson fails early
    fs.unlinkSync(path.join(cDir, "lessons", "L1-1.json"));
    await assert.rejects(() => runLocalizeCourse(tmp, slug, { locales: ["vi"] }), /Thiếu file bài học gốc/);

    // CLI fail-closed checks (unknown flags, missing values, extra positionals)
    const cliPath = path.join(REPO_ROOT, "scripts/course-manager/cli.ts");
    for (const args of [
      ["--repo", tmp, "localize", slug, "--locales="],
      ["--repo", tmp, "localize", slug, "--locale", "vi"],
      ["--repo", tmp, "localize", slug, "--module"],
      ["--repo", tmp, "localize", slug, "extra-arg"],
      ["--repo", tmp, "localize-lint", "nonexistent-slug", "vi"],
    ]) {
      const cliRes = spawnSync("node", [cliPath, ...args], { encoding: "utf8" });
      assert.notEqual(cliRes.status, 0, `Expected non-zero for: ${args.join(" ")}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("localize token optimizations: profile default_child inheritance, prompt projection, compact JSON, and delta round-2 review", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-loc-opt-"));
  try {
    // 1. localize step inherits default_child (e.g. agy:gemini-4-hydrogen:medium) when unpinned in steps
    const customGlobal = {
      default_child: { provider: "agy", model: "gemini-4-hydrogen", effort: "high" },
    };
    fs.mkdirSync(path.join(tmp, ".course-runs", "opt-demo", "lessons"), { recursive: true });
    fs.writeFileSync(path.join(tmp, ".course-runs", "agent-profile.json"), JSON.stringify(customGlobal, null, 2));
    const loaded = loadProfile(tmp, "opt-demo").profile;
    assert.deepEqual(resolveStepTarget(loaded, "localize"), {
      provider: "agy",
      model: "gemini-4-hydrogen",
      effort: "medium",
    });

    const slug = "opt-demo";
    const cDir = path.join(tmp, ".course-runs", slug);
    fs.writeFileSync(
      path.join(cDir, "brief.json"),
      JSON.stringify({
        slug,
        title: "Compact Prompt Course",
        topic: "API tokens",
        audience: "Developers",
        level: "beginner",
        language: "en",
        mental_models: ["Tokens measure work"],
        promise: "Cut token overhead safely",
        final_product: "Optimized CLI pipeline",
        goals: ["Trim prompt noise"],
        prerequisites: ["TypeScript basics"],
        research_notes: "INTERNAL_RESEARCH_ONLY",
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Understand token cost", check_lesson_ids: ["L1-2"] }],
        no_video_reason: "INTERNAL_NO_VIDEO",
        modules: [
          {
            module_id: "M1",
            title: "Token Basics",
            description: "Measure and trim prompts",
            model_refs: ["Tokens measure work"],
            lessons: [
              {
                lesson_id: "L1-1",
                title: "Strip metadata",
                type: "code_exercise",
                target_minutes: 10,
                source_ids: ["S99"],
              },
              {
                lesson_id: "L1-2",
                title: "Keep code context",
                type: "article",
                target_minutes: 8,
                source_ids: ["S98"],
              },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "final_assignment.json"),
      JSON.stringify({
        title: "Final Task",
        description: "Submit analysis",
        instructions: "Write summary",
        fields: [{ id: "repo_url", label: "URL", type: "url", required: true }],
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Strip metadata",
        short_description: "Learn what gets trimmed.",
        summary: "Trim metadata safely.",
        duration_seconds: 600,
        suggested_videos: ["vid_internal_1"],
        verification_plan: [{ id: "vp-1", kind: "static", action: "INTERNAL_VERIFY", expected: "OK", not_run_reason: null }],
        resources: [],
        article: null,
        video: null,
        quiz: null,
        code: {
          mode: "fill",
          language: "typescript",
          file_path: "index.ts",
          starter_source: "export const STARTER_SENTINEL = 1;",
          reference_solution: "export const REF_SOLUTION_SENTINEL = 2;",
          instructions: "Keep starter logic intact:\n\n```ts\nconst ok = true;\n```",
          hints: ["Preserve variable"],
          blanks: [{ id: "b1", accepted_answers: ["return 1;"], feedback: "Check return" }],
          tests: [],
        },
        practice: null,
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "lessons", "L1-2.json"),
      JSON.stringify({
        lesson_id: "L1-2",
        title: "Keep code context",
        short_description: "Clean article lesson.",
        summary: "Articles strip diagram layout coordinates only.",
        duration_seconds: 480,
        verification_plan: [{ id: "vp-2", kind: "static", action: "INTERNAL_VERIFY_ART", expected: "OK", not_run_reason: null }],
        resources: [],
        article: {
          description_markdown: "Read flow:\n\n```ts\nconst step = 2;\n```\n\n![Flow](diagram:d1)",
          diagrams: [
            {
              id: "d1",
              alt: "Simple flow",
              nodes: [
                { id: "n1", label: "Client", row: 0, col: 0, shape: "box" },
                { id: "n2", label: "API", row: 0, col: 1, shape: "box" },
              ],
              edges: [{ from: "n1", to: "n2", label: "POST", style: "solid", crossed: false }],
            },
          ],
        },
        video: null,
        quiz: null,
        code: null,
        practice: null,
      }),
    );

    // 2. Glossary bundle projects curriculum & brief cleanly without full writing.md
    const gBundle = buildLocalizeGlossaryBundle(tmp, slug, "vi");
    assert.doesNotMatch(gBundle.prompt, /INTERNAL_RESEARCH_ONLY|INTERNAL_NO_VIDEO|S99|model_refs|repo_url/);
    assert.doesNotMatch(gBundle.prompt, /# Writing & Formatting Standards/);
    assert.match(gBundle.prompt, /Understand token cost/);
    assert.match(gBundle.prompt, /Strip metadata/);
    assert.match(gBundle.prompt, /Cut token overhead safely/);
    assert.match(gBundle.prompt, /Optimized CLI pipeline/);
    assert.match(gBundle.prompt, /Trim prompt noise/);
    assert.match(gBundle.prompt, /TypeScript basics/);

    // 3. Lesson bundle strips internal verification_plan & diagram geometry, keeps starter + ref solution
    const l1Bundle = buildLocalizeLessonBundle(tmp, slug, "L1-1", "vi");
    assert.doesNotMatch(l1Bundle.prompt, /INTERNAL_VERIFY|vid_internal_1|# Writing & Formatting Standards/);
    assert.match(l1Bundle.prompt, /STARTER_SENTINEL/);
    assert.match(l1Bundle.prompt, /REF_SOLUTION_SENTINEL/);
    const l2Bundle = buildLocalizeLessonBundle(tmp, slug, "L1-2", "vi");
    assert.doesNotMatch(l2Bundle.prompt, /INTERNAL_VERIFY_ART|"row":0|"col":0|"shape":"box"/);

    // 4. Delta review in runLocalizeCourse: round 1 flags ONLY L1-1; round 2 sends full L1-1 and condenses L1-2
    const reviewPrompts: string[] = [];
    let revRound = 0;
    const optOut = await runLocalizeCourse(tmp, slug, {
      locales: ["vi"],
      maxReviewRounds: 2,
      executor: async (_p, stepKey, _cwd, prompt, _t, hooks) => {
        const sk = hooks?.schemaKey ?? stepKey;
        if (sk === "localize-glossary") {
          return {
            provider: "mock",
            model: "mock",
            raw_output: "{}",
            tokens: 5,
            duration_ms: 2,
            parsed_json: {
              glossary: { locale: "vi", terms: [{ en: "token", localized: "token", keep_en: true, note: "giữ" }] },
              course: {
                title: "Tối ưu token",
                short_description: "Tìm hiểu cách đo token.",
                description: "Giảm chi phí prompt an toàn.",
                learning_outcomes: ["Hiểu chi phí token"],
                final_assignment_title: "Bài cuối khóa",
                final_assignment_description: "Nộp bản tóm tắt",
                final_assignment_instructions: "Viết phân tích ngắn",
              },
              sections: [{ module_id: "M1", title: "Cơ bản token", description: "Đo và rút gọn prompt" }],
            },
          };
        }
        if (sk === "localize-lesson") {
          const isL1 = prompt.includes("`L1-1`");
          if (isL1) {
            const isFix = prompt.includes("Style Review Issues to Resolve");
            return {
              provider: "mock",
              model: "mock",
              raw_output: "{}",
              tokens: 5,
              duration_ms: 2,
              parsed_json: {
                lesson_id: "L1-1",
                locale: "vi",
                title: "Lược bỏ metadata",
                short_description: "Xem phần bị cắt.",
                summary: "Cắt metadata an toàn.",
                resources: [],
                article: null,
                video: null,
                quiz: null,
                code: {
                  instructions: isFix
                    ? "Giữ nguyên biến khởi tạo:\n\n```ts\nconst ok = true;\n```"
                    : "Giữ logic khởi tạo:\n\n```ts\nconst ok = true;\n```",
                  hints: ["Giữ nguyên tên biến"],
                  blanks: [{ id: "b1", feedback: "Kiểm tra giá trị trả về" }],
                  tests: [],
                },
                practice: null,
              },
            };
          }
          return {
            provider: "mock",
            model: "mock",
            raw_output: "{}",
            tokens: 5,
            duration_ms: 2,
            parsed_json: {
              lesson_id: "L1-2",
              locale: "vi",
              title: "Giữ ngữ cảnh code",
              short_description: "Bài đọc chuẩn.",
              summary: "Sơ đồ chỉ bỏ tọa độ bố cục.",
              resources: [],
              article: {
                description_markdown: "Đọc luồng xử lý:\n\n```ts\nconst step = 2;\n```\n\n![Luồng](diagram:d1)",
                diagrams: [
                  {
                    id: "d1",
                    alt: "Luồng đơn giản",
                    nodes: [
                      { id: "n1", label: "Client" },
                      { id: "n2", label: "API" },
                    ],
                    edges: [{ from: "n1", to: "n2", label: "POST" }],
                  },
                ],
              },
              video: null,
              quiz: null,
              code: null,
              practice: null,
            },
          };
        }
        reviewPrompts.push(prompt);
        revRound += 1;
        const passNow = revRound >= 2;
        return {
          provider: "mock",
          model: "mock",
          raw_output: "{}",
          tokens: 5,
          duration_ms: 2,
          parsed_json: {
            locale: "vi",
            module_id: "M1",
            verdict: passNow ? "pass" : "needs_fix",
            checks: [
              { criterion: "native_phrasing", result: passNow ? "ok" : "issue", basis: "check" },
              { criterion: "register_and_glossary", result: "ok", basis: "ok" },
              { criterion: "technical_accuracy", result: "ok", basis: "ok" },
              { criterion: "pedagogical_clarity", result: "ok", basis: "ok" },
            ],
            issues: passNow
              ? []
              : [
                  {
                    lesson_id: "L1-1",
                    location: "code.instructions",
                    criterion: "native_phrasing",
                    severity: "blocking",
                    problem: "Chỉnh cụm đầu",
                    original_excerpt: "Giữ logic khởi tạo:",
                    suggested_rewrite: "Giữ nguyên biến khởi tạo:",
                  },
                ],
          },
        };
      },
    });
    assert.equal(optOut.results[0].modules_reviewed[0].verdict, "pass");
    assert.equal(reviewPrompts.length, 2);
    // Round 1: strips reference_solution & verification_plan, keeps starter_source and full L1-2
    assert.doesNotMatch(reviewPrompts[0], /REF_SOLUTION_SENTINEL|INTERNAL_VERIFY/);
    assert.match(reviewPrompts[0], /STARTER_SENTINEL/);
    assert.match(reviewPrompts[0], /const step = 2;/);
    // Round 2: delta prompt focuses on L1-1, drops canonical for L1-2 while keeping L1-2 localized consistency context
    assert.match(reviewPrompts[1], /Delta re-review module `M1`.*focusing on updated lessons \[L1-1\]/);
    assert.match(reviewPrompts[1], /"lesson_id":"L1-1","canonical":/);
    assert.match(reviewPrompts[1], /"lesson_id":"L1-2","unchanged":true,"localized":/);
    assert.doesNotMatch(reviewPrompts[1], /"lesson_id":"L1-2","canonical":/);
    assert.doesNotMatch(reviewPrompts[1], /Articles strip diagram layout coordinates only/);
    assert.match(reviewPrompts[1], /Bài đọc chuẩn/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("course language toggling: brief.target_locales schema, resolveCourseTargetLocales, and cm languages CLI", async () => {
  // 1. brief schema validation for target_locales
  const baseBrief = { metadata: { slug: "lang-demo", title: "Demo" }, brief: { status: "ready", slug: "lang-demo", title: "Demo", language: "en" } };
  assert.equal(validateStepSchema("brief", baseBrief).ok, true);
  assert.equal(validateStepSchema("brief", { ...baseBrief, brief: { ...baseBrief.brief, target_locales: [] } }).ok, true);
  assert.equal(validateStepSchema("brief", { ...baseBrief, brief: { ...baseBrief.brief, target_locales: ["vi", "ja"] } }).ok, true);
  assert.equal(validateStepSchema("brief", { ...baseBrief, brief: { ...baseBrief.brief, target_locales: null } }).ok, true);
  assert.equal(validateStepSchema("brief", { ...baseBrief, brief: { ...baseBrief.brief, target_locales: ["fr"] } }).ok, false);

  // 2. resolveCourseTargetLocales resolution & CLI override
  assert.deepEqual(resolveCourseTargetLocales("en", {}), ["zh-CN", "ko", "es", "zh-TW", "vi", "ja"]);
  assert.deepEqual(resolveCourseTargetLocales("en", { target_locales: null }), ["zh-CN", "ko", "es", "zh-TW", "vi", "ja"]);
  assert.deepEqual(resolveCourseTargetLocales("en", { target_locales: [] }), []);
  assert.deepEqual(resolveCourseTargetLocales("en", { target_locales: ["vi", "en"] }), ["vi"]);
  assert.deepEqual(resolveCourseTargetLocales("en", { target_locales: [] }, ["ja"]), ["ja"]);
  assert.throws(() => resolveCourseTargetLocales("en", { target_locales: ["bad-loc"] }), /Locale không hợp lệ/);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-lang-toggle-"));
  try {
    const slug = "lang-toggle-demo";
    const cDir = path.join(tmp, ".course-runs", slug);
    fs.mkdirSync(cDir, { recursive: true });
    fs.writeFileSync(
      path.join(cDir, "brief.json"),
      JSON.stringify({ slug, title: "Lang Toggle Demo", language: "en" }, null, 2),
    );

    // Pre-content phase (only brief.json exists): --review-vi and --primary are allowed
    const cliPath = path.join(REPO_ROOT, "scripts/course-manager/cli.ts");
    const reviewViCli = spawnSync("node", [cliPath, "--repo", tmp, "--json", "languages", slug, "--review-vi"], { encoding: "utf8" });
    assert.equal(reviewViCli.status, 0, reviewViCli.stderr);
    const reviewViState = JSON.parse(reviewViCli.stdout) as {
      primary_locale: string;
      configured_target_locales: string[] | null;
      effective_target_locales: string[];
    };
    assert.equal(reviewViState.primary_locale, "vi");
    assert.deepEqual(reviewViState.configured_target_locales, []);
    assert.deepEqual(reviewViState.effective_target_locales, []);

    // Switching primary to the only configured target locale without --targets must fail closed
    updateCourseLanguages(tmp, slug, { primary: "en", targets: ["vi"] });
    assert.throws(
      () => updateCourseLanguages(tmp, slug, { primary: "vi" }),
      /làm rỗng brief\.target_locales/,
    );

    // Explicitly switch primary and restore review-vi before authoring content
    const backToEn = updateCourseLanguages(tmp, slug, { primary: "en", targets: ["vi", "ja"] });
    assert.equal(backToEn.primary_locale, "en");
    assert.deepEqual(backToEn.configured_target_locales, ["vi", "ja"]);
    const restoredVi = updateCourseLanguages(tmp, slug, { reviewVi: true });
    assert.equal(restoredVi.primary_locale, "vi");
    assert.deepEqual(restoredVi.configured_target_locales, []);

    // Post-content phase: create curriculum.json and lessons/L1-1.json
    fs.mkdirSync(path.join(cDir, "lessons"), { recursive: true });
    fs.writeFileSync(
      path.join(cDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Test" }],
        modules: [{ module_id: "M1", title: "Basics", description: "Intro", lessons: [{ lesson_id: "L1-1", title: "Intro", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Intro",
        short_description: "Short.",
        summary: "Summary.",
        resources: [],
        article: { description_markdown: "Simple prose.", diagrams: [] },
        video: null,
        quiz: null,
        code: null,
        practice: null,
      }),
    );

    let calledCount = 0;
    const disabledRun = await runLocalizeCourse(tmp, slug, {
      executor: async () => {
        calledCount += 1;
        throw new Error("Should not call provider when target_locales=[]");
      },
    });
    assert.equal(calledCount, 0);
    assert.deepEqual(disabledRun.target_locales, []);
    assert.deepEqual(disabledRun.results, []);

    const dryEmptyCli = spawnSync("node", [cliPath, "--repo", tmp, "localize", slug, "--dry-run"], { encoding: "utf8" });
    assert.equal(dryEmptyCli.status, 0, dryEmptyCli.stderr);
    assert.match(dryEmptyCli.stdout, /không có locale đích nào để dịch DRY-RUN/);

    // Changing primary after content exists is blocked and leaves brief.json unchanged
    assert.throws(
      () => updateCourseLanguages(tmp, slug, { primary: "en" }),
      /đã có nội dung soạn sẵn/,
    );
    const briefAfterBlockedPrimary = JSON.parse(fs.readFileSync(path.join(cDir, "brief.json"), "utf8")) as { language: string };
    assert.equal(briefAfterBlockedPrimary.language, "vi");

    // Adjusting --targets anytime still succeeds after content exists
    const selective = updateCourseLanguages(tmp, slug, { targets: ["en", "ja"] });
    assert.equal(selective.primary_locale, "vi");
    assert.deepEqual(selective.configured_target_locales, ["en", "ja"]);
    assert.deepEqual(selective.effective_target_locales, ["en", "ja"]);

    const dryOnlyEnJa = await runLocalizeCourse(tmp, slug, { dryRun: true });
    assert.deepEqual(dryOnlyEnJa.target_locales, ["en", "ja"]);

    const resetAll = updateCourseLanguages(tmp, slug, { targets: "all" });
    assert.equal(resetAll.configured_target_locales, null);
    assert.deepEqual(resetAll.effective_target_locales, ["en", "zh-CN", "ko", "es", "zh-TW", "ja"]);

    const setNone = updateCourseLanguages(tmp, slug, { targets: "none" });
    assert.deepEqual(setNone.configured_target_locales, []);
    assert.deepEqual(setNone.effective_target_locales, []);

    // Running --review-vi on an already-"vi" authored course remains allowed (mutates target_locales only)
    const idempotentVi = updateCourseLanguages(tmp, slug, { reviewVi: true });
    assert.equal(idempotentVi.primary_locale, "vi");
    assert.deepEqual(idempotentVi.configured_target_locales, []);

    // Running --review-vi on an already-authored "en" course must fail closed
    const enSlug = "en-authored-demo";
    const enDir = path.join(tmp, ".course-runs", enSlug);
    fs.mkdirSync(path.join(enDir, "lessons"), { recursive: true });
    fs.writeFileSync(path.join(enDir, "brief.json"), JSON.stringify({ slug: enSlug, title: "En Authored", language: "en" }, null, 2));
    fs.writeFileSync(path.join(enDir, "lessons", "L1-1.json"), JSON.stringify({ lesson_id: "L1-1" }));
    const blockedReviewVi = spawnSync("node", [cliPath, "--repo", tmp, "languages", enSlug, "--review-vi"], { encoding: "utf8" });
    assert.notEqual(blockedReviewVi.status, 0);
    assert.match(blockedReviewVi.stderr, /đã có nội dung soạn sẵn/);

    // Invalid CLI flags rejected before mutating brief
    for (const badArgs of [
      ["--repo", tmp, "languages", slug, "--review-vi", "--primary", "en"],
      ["--repo", tmp, "languages", slug, "--targets="],
      ["--repo", tmp, "languages", slug, "--primary", "fr"],
      ["--repo", tmp, "languages", slug, "--badflag"],
    ]) {
      const bad = spawnSync("node", [cliPath, ...badArgs], { encoding: "utf8" });
      assert.notEqual(bad.status, 0, `Expected failure for: ${badArgs.join(" ")}`);
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("localize severity filtering, validator, separate stepKeys (lesson-patch, localize-glossary), and phased course-review deduplication", async () => {
  // 1. validateLocalizeReviewOutput rejects needs_fix when checks has "issue" but all issues are minor
  const minorOnlyReview = {
    locale: "vi",
    module_id: "M1",
    verdict: "needs_fix",
    checks: [
      { criterion: "native_phrasing", result: "issue", basis: "Cần chỉnh nhẹ" },
      { criterion: "register_and_glossary", result: "ok", basis: "OK" },
      { criterion: "technical_accuracy", result: "ok", basis: "OK" },
      { criterion: "pedagogical_clarity", result: "ok", basis: "OK" },
    ],
    issues: [
      {
        lesson_id: "L1-1",
        location: "title",
        criterion: "native_phrasing",
        severity: "minor",
        problem: "Câu hơi dài",
        original_excerpt: "Tiêu đề mẫu dài",
        suggested_rewrite: "Tiêu đề gọn",
      },
    ],
  };
  const minorErrs = validateLocalizeReviewOutput(minorOnlyReview, "vi", "M1", new Set(["L1-1"]));
  assert.ok(minorErrs.some((e) => e.includes('không có lỗi "blocking"')));

  // 2. stepKey routing: lesson-patch, lesson-patch:<type>, and localize-glossary inheritance & overrides
  assert.equal(normalizeStepKey("lesson-patch"), "lesson-patch");
  assert.equal(normalizeStepKey("patch:article"), "lesson-patch:article");
  assert.equal(normalizeStepKey("localize-glossary"), "localize-glossary");
  assert.equal(normalizeStepKey("glossary"), "localize-glossary");

  const baseProfile = defaultAgentProfile();
  assert.deepEqual(
    resolveStepTarget(baseProfile, "lesson-patch", "article"),
    resolveStepTarget(baseProfile, "lesson", "article"),
  );
  assert.deepEqual(
    resolveStepTarget(baseProfile, "lesson-patch", "quiz"),
    resolveStepTarget(baseProfile, "lesson", "quiz"),
  );
  assert.deepEqual(
    resolveStepTarget(baseProfile, "localize-glossary"),
    resolveStepTarget(baseProfile, "localize"),
  );

  const customProfile = defaultAgentProfile();
  customProfile.steps["lesson-patch"] = { model: "sonnet" };
  customProfile.steps["lesson-patch:article"] = { effort: "medium" };
  customProfile.steps["localize-glossary"] = { provider: "claude", model: "sonnet", effort: "high" };
  assert.deepEqual(resolveStepTarget(customProfile, "lesson-patch", "article"), {
    provider: "claude",
    model: "sonnet",
    effort: "medium",
  });
  assert.deepEqual(resolveStepTarget(customProfile, "lesson-patch:article"), {
    provider: "claude",
    model: "sonnet",
    effort: "medium",
  });
  assert.deepEqual(resolveStepTarget(customProfile, "lesson-patch", "quiz"), {
    provider: "claude",
    model: "sonnet",
    effort: "high",
  });
  assert.deepEqual(resolveStepTarget(customProfile, "localize-glossary"), {
    provider: "claude",
    model: "sonnet",
    effort: "high",
  });
  assert.deepEqual(getStepCapability("localize-glossary").allowed, getStepCapability("localize").allowed);
  assert.deepEqual(
    getStepCapability("lesson-patch:article").allowed,
    getStepCapability("lesson-patch").allowed,
  );

  // 3. runLocalizeCourse: blocking+minor on L1-1 vs minor-only on L1-2 -> fixes ONLY L1-1 (with both issues)
  // and keeps L1-2 untouched + marked unchanged: true in round 2; glossary uses stepKey="localize-glossary"
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-sev-dedup-"));
  try {
    const slug = "sev-dedup-demo";
    const cDir = path.join(tmp, ".course-runs", slug);
    fs.mkdirSync(path.join(cDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(cDir, "curriculum"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".course-plan"), { recursive: true });

    fs.writeFileSync(
      path.join(tmp, ".course-plan", "backlog.json"),
      JSON.stringify({
        proposals: [{ slug, map: slug, status: "chosen", produced_phases: [] }],
      }),
    );

    fs.writeFileSync(
      path.join(cDir, "brief.json"),
      JSON.stringify({ slug, title: "Severity Demo", language: "en", target_locales: ["vi"] }),
    );
    fs.writeFileSync(
      path.join(cDir, "handoff.json"),
      JSON.stringify({
        slug,
        title: "Severity Demo",
        phases: [
          { id: "p1", title: "Phase 1", topics: [] },
          { id: "p2", title: "Phase 2", topics: [] },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "curriculum", "p1.json"),
      JSON.stringify({
        status: "draft",
        outcomes: [{ outcome_id: "O1", text: "Understand basics" }],
        no_video_reason: "P1_NO_VIDEO_UNIQUE",
        no_code_reason: "P1_NO_CODE_UNIQUE",
        unused_primary_videos: [{ video_id: "V1", reason: "P1_UNUSED_VID" }],
        missing: ["P1_MISSING_NOTE"],
        modules: [
          {
            module_id: "M1",
            title: "Module One",
            description: "Desc",
            lessons: [
              { lesson_id: "L1-1", title: "Lesson One", type: "article" },
              { lesson_id: "L1-2", title: "Lesson Two", type: "article" },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(cDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Understand basics" }],
        modules: [
          {
            module_id: "M1",
            title: "Module One",
            description: "Desc",
            lessons: [
              { lesson_id: "L1-1", title: "Lesson One", type: "article" },
              { lesson_id: "L1-2", title: "Lesson Two", type: "article" },
            ],
          },
        ],
      }),
    );
    for (const [lid, title] of [
      ["L1-1", "Lesson One"],
      ["L1-2", "Lesson Two"],
    ]) {
      fs.writeFileSync(
        path.join(cDir, "lessons", `${lid}.json`),
        JSON.stringify({
          lesson_id: lid,
          title,
          short_description: "Short.",
          summary: "Summary.",
          resources: [],
          article: { description_markdown: `Content for ${lid}.`, diagrams: [] },
          video: null,
          quiz: null,
          code: null,
          practice: null,
        }),
      );
    }

    // Check phased course-review bundle deduplication
    const crBundle = buildCourseStepBundle(tmp, slug, "course-review");
    assert.match(crBundle.prompt, /# Ngoại lệ & metadata riêng của phase \(p1\)/);
    assert.match(crBundle.prompt, /P1_NO_VIDEO_UNIQUE/);
    assert.match(crBundle.prompt, /P1_NO_CODE_UNIQUE/);
    assert.match(crBundle.prompt, /P1_UNUSED_VID/);
    assert.match(crBundle.prompt, /P1_MISSING_NOTE/);
    assert.doesNotMatch(crBundle.prompt, /# curriculum\/p1\.json/);
    const titleOccurrences = (crBundle.prompt.match(/"module_id":"M1"/g) ?? []).length;
    assert.equal(titleOccurrences, 1);

    const fixPrompts: string[] = [];
    const reviewPrompts: string[] = [];
    const glossaryStepKeys: string[] = [];
    let revRound = 0;

    const locOut = await runLocalizeCourse(tmp, slug, {
      locales: ["vi"],
      maxReviewRounds: 2,
      executor: async (_p, stepKey, _cwd, prompt, _t, hooks) => {
        const sk = hooks?.schemaKey ?? stepKey;
        if (sk === "localize-glossary") {
          glossaryStepKeys.push(stepKey);
          return {
            provider: "mock",
            model: "mock",
            raw_output: "{}",
            tokens: 5,
            duration_ms: 1,
            parsed_json: {
              glossary: { locale: "vi", terms: [{ en: "token", localized: "token", keep_en: true, note: "giữ" }] },
              course: {
                title: "Kiểm thử mức độ",
                short_description: "Mô tả ngắn.",
                description: "Mô tả đầy đủ.",
                learning_outcomes: ["Hiểu rõ quy trình"],
                final_assignment_title: null,
                final_assignment_description: null,
                final_assignment_instructions: null,
              },
              sections: [{ module_id: "M1", title: "Chương một", description: "Giới thiệu" }],
            },
          };
        }
        if (sk === "localize-lesson") {
          const isFix = prompt.includes("Style Review Issues to Resolve");
          if (isFix) fixPrompts.push(prompt);
          const lid = prompt.includes("`L1-1`") ? "L1-1" : "L1-2";
          return {
            provider: "mock",
            model: "mock",
            raw_output: "{}",
            tokens: 5,
            duration_ms: 1,
            parsed_json: {
              lesson_id: lid,
              locale: "vi",
              title: lid === "L1-1" ? (isFix ? "Bài một đã sửa" : "Bài một") : "Bài hai",
              short_description: "Tóm tắt ngắn.",
              summary: "Kết luận gọn.",
              resources: [],
              article: {
                description_markdown:
                  lid === "L1-1" && isFix
                    ? "Nội dung bài một đã sửa."
                    : lid === "L1-1"
                      ? "Nội dung bài một ban đầu."
                      : "Nội dung bài hai ban đầu.",
                diagrams: [],
              },
              video: null,
              quiz: null,
              code: null,
              practice: null,
            },
          };
        }
        reviewPrompts.push(prompt);
        revRound += 1;
        const passNow = revRound >= 2;
        return {
          provider: "mock",
          model: "mock",
          raw_output: "{}",
          tokens: 5,
          duration_ms: 1,
          parsed_json: {
            locale: "vi",
            module_id: "M1",
            verdict: passNow ? "pass" : "needs_fix",
            checks: [
              { criterion: "native_phrasing", result: passNow ? "ok" : "issue", basis: "check" },
              { criterion: "register_and_glossary", result: "ok", basis: "ok" },
              { criterion: "technical_accuracy", result: "ok", basis: "ok" },
              { criterion: "pedagogical_clarity", result: "ok", basis: "ok" },
            ],
            issues: passNow
              ? []
              : [
                  {
                    lesson_id: "L1-1",
                    location: "article.description_markdown",
                    criterion: "native_phrasing",
                    severity: "blocking",
                    problem: "L1_1_BLOCKING_FLAG",
                    original_excerpt: "Nội dung bài một ban đầu.",
                    suggested_rewrite: "Nội dung bài một đã sửa.",
                  },
                  {
                    lesson_id: "L1-1",
                    location: "title",
                    criterion: "native_phrasing",
                    severity: "minor",
                    problem: "L1_1_MINOR_FLAG",
                    original_excerpt: "Bài một",
                    suggested_rewrite: "Bài một đã sửa",
                  },
                  {
                    lesson_id: "L1-2",
                    location: "title",
                    criterion: "native_phrasing",
                    severity: "minor",
                    problem: "L1_2_MINOR_ONLY_FLAG",
                    original_excerpt: "Bài hai",
                    suggested_rewrite: "Bài hai gọn",
                  },
                ],
          },
        };
      },
    });

    assert.deepEqual(glossaryStepKeys, ["localize-glossary"]);
    assert.equal(fixPrompts.length, 1);
    assert.match(fixPrompts[0], /`L1-1`/);
    assert.match(fixPrompts[0], /L1_1_BLOCKING_FLAG/);
    assert.match(fixPrompts[0], /L1_1_MINOR_FLAG/);
    assert.doesNotMatch(fixPrompts[0], /L1_2_MINOR_ONLY_FLAG/);
    assert.deepEqual(locOut.results[0].modules_reviewed[0].fixed_lessons, ["L1-1"]);
    assert.equal(locOut.results[0].modules_reviewed[0].verdict, "pass");
    assert.equal(reviewPrompts.length, 2);
    assert.match(reviewPrompts[1], /focusing on updated lessons \[L1-1\]/);
    assert.match(reviewPrompts[1], /"lesson_id":"L1-2","unchanged":true/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("buildPlannerState & pnpm cm plan: unified map/catalog/phase/locale awareness table", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-planner-state-"));
  try {
    const planDir = path.join(tmp, ".course-plan");
    fs.mkdirSync(path.join(planDir, "paths"), { recursive: true });
    fs.mkdirSync(path.join(planDir, "evaluations"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".course-runs", "ai-engineer", "locales", "vi"), { recursive: true });

    fs.writeFileSync(
      path.join(planDir, "catalog-export.json"),
      JSON.stringify({
        exported_at: "2026-12-01T00:00:00Z",
        courses: [
          {
            slug: "solana-bootcamp",
            title: "Solana Bootcamp",
            modules: [],
            published_lessons: [{ title: "Intro" }],
            lesson_counts: { total: 205, published: 21 },
          },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(planDir, "paths", "ai-engineer.json"),
      JSON.stringify({
        slug: "ai-engineer",
        kind: "role",
        entry: "AI Engineer",
        title: "AI Engineer Path",
        goal: "Build reliable LLM apps.",
        status: "approved",
        sources: [{ url: "https://example.com/ai", quote: "AI Engineering", observed_on: "2026-12-01" }],
        phases: [
          {
            id: "p1",
            title: "Foundations",
            goal: "Understand API",
            topics: [
              {
                id: "t1",
                title: "Messages",
                mark: "essential",
                mental_model: "Stateless calls",
                app_use: ["Send history"],
                pitfalls: ["Overflow context"],
                sources: ["https://example.com/ai/1"],
              },
            ],
          },
          {
            id: "p2",
            title: "RAG",
            goal: "Build retrieval",
            topics: [
              {
                id: "t2",
                title: "Vector search",
                mark: "essential",
                mental_model: "Similarity + lexical",
                app_use: ["Hybrid search"],
                pitfalls: ["Chunk drift"],
                sources: ["https://example.com/ai/2"],
              },
            ],
          },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(planDir, "evaluations", "ai-engineer.json"),
      JSON.stringify({
        slug: "ai-engineer",
        map: "ai-engineer",
        evaluated_on: "2026-12-01",
        catalog_courses: ["solana-bootcamp"],
        compared_published_counts: { "solana-bootcamp": 21 },
        draft_lessons_ignored: 0,
        catalog: { verdict: "new", basis: "New AI track", refs: [] },
        feasibility: { verdict: "feasible", basis: "Supported" },
        evidence: [{ claim: "In demand", kind: "inferred", urls: ["https://example.com/ai"], observed_on: "2026-12-01" }],
        handoff: {
          title: "AI Engineer",
          language: "en",
          target_locales: ["vi", "ja"],
          audience: "Developers",
          level: "intermediate",
          promise: "Build LLM systems.",
          final_product: "GitHub repo + notes",
          out_of_scope: [],
        },
      }),
    );

    fs.writeFileSync(
      path.join(planDir, "backlog.json"),
      JSON.stringify({
        focus: {
          paths: [
            { path: "ai-engineer", kind: "role", entry: "AI Engineer" },
            { path: "solana", kind: "ecosystem", entry: "Solana" },
          ],
        },
        proposals: [
          {
            slug: "ai-engineer",
            map: "ai-engineer",
            title: "AI Engineer",
            status: "chosen",
            added_on: "2026-12-01",
            produced_phases: ["p1"],
          },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(tmp, ".course-runs", "ai-engineer", "brief.json"),
      JSON.stringify({ slug: "ai-engineer", title: "AI Engineer", language: "en", target_locales: ["vi", "ja"] }),
    );
    fs.writeFileSync(
      path.join(tmp, ".course-runs", "ai-engineer", "locales", "vi", "course.json"),
      JSON.stringify({ title: "Kỹ sư AI" }),
    );

    const state = buildPlannerState(tmp);
    assert.equal(state.focus_count, 2);
    assert.equal(state.catalog_export_status, "fresh");
    assert.equal(state.rows.length, 2);

    const aiRow = state.rows[0];
    assert.equal(aiRow.map_slug, "ai-engineer");
    assert.equal(aiRow.map_status, "approved");
    assert.equal(aiRow.phases_done, 1);
    assert.equal(aiRow.phases_total, 2);
    assert.equal(aiRow.next_phase?.id, "p2");
    assert.equal(aiRow.primary_locale, "en");
    assert.deepEqual(aiRow.localized_locales, ["vi"]);
    assert.equal(aiRow.next_action, "continue_phase");

    const solRow = state.rows[1];
    assert.equal(solRow.map_slug, "solana");
    assert.equal(solRow.map_status, "missing");
    assert.equal(solRow.next_action, "start");
    assert.deepEqual(solRow.related_db_courses, [{ slug: "solana-bootcamp", published: 21, total: 205 }]);

    const md = formatPlannerStateTable(state);
    assert.match(md, /\| ai-engineer \| role \| approved \(2p\) \| ai-engineer \(chosen\) \| 1\/2 \(next: p2\) \| en \(1\/2 loc\) \| — \| continue_phase \|/);
    assert.match(md, /\| solana \| ecosystem \| missing \| — \| — \| — \| solana-bootcamp \(21 pub\) \| start \|/);

    const cliPath = path.join(REPO_ROOT, "scripts/course-manager/cli.ts");
    const cliRes = spawnSync("node", [cliPath, "--repo", tmp, "--json", "plan"], { encoding: "utf8" });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const parsedCli = JSON.parse(cliRes.stdout) as { rows: Array<{ map_slug: string; next_action: string }> };
    assert.equal(parsedCli.rows[0].next_action, "continue_phase");
    assert.equal(parsedCli.rows[1].next_action, "start");

    // 2. Legacy brief without language falls back to "vi", and uncompared produced course makes buildPlannerState match decideNext -> "evaluate"
    fs.writeFileSync(
      path.join(tmp, ".course-runs", "ai-engineer", "brief.json"),
      JSON.stringify({ slug: "ai-engineer", title: "AI Engineer" }),
    );
    const extraDir = path.join(tmp, ".course-runs", "extra-produced-demo");
    fs.mkdirSync(path.join(extraDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(extraDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(extraDir, "brief.json"), JSON.stringify({ slug: "extra-produced-demo", title: "Extra" }));
    fs.writeFileSync(
      path.join(extraDir, "curriculum.json"),
      JSON.stringify({ modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1-1", title: "L1" }] }] }),
    );
    fs.writeFileSync(path.join(extraDir, "lessons", "L1-1.json"), JSON.stringify({ lesson_id: "L1-1" }));
    fs.writeFileSync(path.join(extraDir, "reviews", "L1-1.json"), JSON.stringify({ verdict: "pass" }));

    const blockedState = buildPlannerState(tmp);
    assert.equal(blockedState.rows[0].primary_locale, "vi");
    assert.equal(blockedState.rows[0].next_action, "evaluate");
    assert.ok(blockedState.warnings.some((w) => w.includes("extra-produced-demo")));

    // 3. Token boundary matching + local produced matching + solidity alias for ethereum
    fs.writeFileSync(
      path.join(planDir, "catalog-export.json"),
      JSON.stringify({
        exported_at: "2026-12-01T00:00:00Z",
        courses: [
          { slug: "solidity-developer", title: "Solidity", modules: [], published_lessons: [{ title: "L" }], lesson_counts: { total: 37, published: 37 } },
          { slug: "javascript-basics", title: "JS", modules: [], published_lessons: [{ title: "L" }], lesson_counts: { total: 10, published: 10 } },
          { slug: "go-concurrency", title: "Go", modules: [], published_lessons: [{ title: "L" }], lesson_counts: { total: 8, published: 8 } },
        ],
      }),
    );
    const localEthDir = path.join(tmp, ".course-runs", "ethereum-solidity-foundry");
    fs.mkdirSync(path.join(localEthDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(localEthDir, "reviews"), { recursive: true });
    fs.writeFileSync(path.join(localEthDir, "brief.json"), JSON.stringify({ slug: "ethereum-solidity-foundry", title: "Eth" }));
    fs.writeFileSync(
      path.join(localEthDir, "curriculum.json"),
      JSON.stringify({ modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1-1", title: "L1" }] }] }),
    );
    fs.writeFileSync(path.join(localEthDir, "lessons", "L1-1.json"), JSON.stringify({ lesson_id: "L1-1" }));
    fs.writeFileSync(path.join(localEthDir, "reviews", "L1-1.json"), JSON.stringify({ verdict: "pass" }));
    fs.writeFileSync(
      path.join(planDir, "backlog.json"),
      JSON.stringify({
        focus: {
          paths: [
            { path: "ethereum", kind: "ecosystem", entry: "Ethereum" },
            { path: "java", kind: "skill", entry: "Java" },
            { path: "go", kind: "skill", entry: "Go" },
          ],
        },
        proposals: [],
      }),
    );
    const tokState = buildPlannerState(tmp);
    const ethRow = tokState.rows.find((r) => r.map_slug === "ethereum");
    const javaRow = tokState.rows.find((r) => r.map_slug === "java");
    const goRow = tokState.rows.find((r) => r.map_slug === "go");
    assert.deepEqual(ethRow?.related_db_courses, [{ slug: "solidity-developer", published: 37, total: 37 }]);
    assert.deepEqual(ethRow?.related_local_courses, [{ slug: "ethereum-solidity-foundry", total: 1 }]);
    assert.deepEqual(javaRow?.related_db_courses, []);
    assert.deepEqual(goRow?.related_db_courses, [{ slug: "go-concurrency", published: 8, total: 8 }]);
    const tokMd = formatPlannerStateTable(tokState);
    assert.match(tokMd, /solidity-developer \(37 pub\), ethereum-solidity-foundry \(1 local\)/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("cm start preserves completed phases when adopting a backlog-backed run", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-backlog-progress-"));
  try {
    const slug = "existing-course";
    const courseDir = path.join(tmp, ".course-runs", slug);
    const planDir = path.join(tmp, ".course-plan");
    fs.mkdirSync(courseDir, { recursive: true });
    fs.mkdirSync(planDir);
    fs.writeFileSync(path.join(courseDir, "handoff.json"), JSON.stringify({
      phases: [{ id: "first" }, { id: "second" }],
    }));
    fs.writeFileSync(path.join(planDir, "backlog.json"), JSON.stringify({
      proposals: [{ slug, status: "chosen", produced_phases: ["first"] }],
    }));
    const before = resolveCoursePhaseState(tmp, slug);
    assert.equal(before.mode === "phased" && before.current_phase?.id, "second");
    startCourseRun(tmp, slug);
    assert.deepEqual(resolveCoursePhaseState(tmp, slug), before);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("V2 clean 2-role flow (zero backlog.json): cm plan -> cm start -> build-handoff -> phase-state.json -> phase-done", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-v2-clean-"));
  try {
    const planDir = path.join(tmp, ".course-plan");
    fs.mkdirSync(path.join(planDir, "paths"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs", "learn"), { recursive: true });
    fs.mkdirSync(path.join(tmp, ".claude", "skills", "course-author"), { recursive: true });
    fs.symlinkSync(
      path.join(REPO_ROOT, ".claude", "skills", "course-author", "scripts"),
      path.join(tmp, ".claude", "skills", "course-author", "scripts"),
      "junction",
    );

    fs.copyFileSync(
      path.join(REPO_ROOT, "docs", "learn", "learn-proposal.md"),
      path.join(tmp, "docs", "learn", "learn-proposal.md"),
    );
    fs.writeFileSync(
      path.join(planDir, "catalog-export.json"),
      JSON.stringify({
        exported_at: "2026-12-02T00:00:00Z",
        courses: [
          {
            slug: "solana-bootcamp",
            title: "Solana Bootcamp",
            modules: [],
            published_lessons: [{ title: "Intro" }],
            lesson_counts: { total: 21, published: 21 },
          },
          {
            slug: "rust-survival-kit",
            title: "Rust Survival Kit",
            modules: [],
            published_lessons: [],
            lesson_counts: { total: 0, published: 0 },
          },
        ],
      }),
    );

    const makeApprovedMap = (slug: string, kind: string, entry: string) => ({
      slug,
      kind,
      entry,
      title: `Track ${entry}`,
      goal: `Master ${entry} end to end.`,
      status: "approved",
      updated_on: "2026-12-02",
      sources: [{ url: `https://example.com/${slug}`, quote: `${entry} official docs`, observed_on: "2026-12-02" }],
      phases: [
        {
          id: "p1",
          title: "Phase 1",
          goal: "Build mental model for phase 1",
          topics: [
            {
              id: "t1",
              title: "Core Topic 1",
              mark: "essential",
              mental_model: "Core mental model 1",
              app_use: ["Use in app"],
              pitfalls: ["Pitfall 1"],
              sources: ["https://example.com/1"],
            },
            {
              id: "t1-opt",
              title: "Optional Topic 1",
              mark: "optional",
              mental_model: "Optional model",
              app_use: ["Optional use"],
              pitfalls: ["Optional pitfall"],
              sources: ["https://example.com/opt"],
            },
          ],
        },
        {
          id: "p2",
          title: "Phase 2",
          goal: "Build mental model for phase 2",
          topics: [
            {
              id: "t2",
              title: "Core Topic 2",
              mark: "essential",
              mental_model: "Core mental model 2",
              app_use: ["Use in app 2"],
              pitfalls: ["Pitfall 2"],
              sources: ["https://example.com/2"],
            },
          ],
        },
      ],
    });

    // Cached approved map only for ai-engineer; python has NO prebuilt map
    fs.writeFileSync(
      path.join(planDir, "paths", "ai-engineer.json"),
      JSON.stringify(makeApprovedMap("ai-engineer", "role", "AI Engineer")),
    );

    // 1. ZERO backlog.json -> buildPlannerState works via DEFAULT_FOCUS_PATHS (22 tracks)
    assert.equal(fs.existsSync(path.join(planDir, "backlog.json")), false);
    const state0 = buildPlannerState(tmp);
    assert.equal(state0.focus_count, 22);
    assert.equal(state0.catalog_export_status, "fresh");
    assert.equal(state0.rows.length, 22);
    const pyRow0 = state0.rows.find((r) => r.map_slug === "python");
    const aiRow0 = state0.rows.find((r) => r.map_slug === "ai-engineer");
    const solRow0 = state0.rows.find((r) => r.map_slug === "solana");
    const rustRow0 = state0.rows.find((r) => r.map_slug === "rust");
    assert.equal(aiRow0?.map_status, "approved");
    assert.equal(aiRow0?.next_action, "start");
    assert.equal(pyRow0?.map_status, "missing");
    assert.equal(pyRow0?.next_action, "start");
    assert.equal(solRow0?.next_action, "start");
    assert.equal(rustRow0?.related_db_courses.length, 0);
    // Uncovered tracks (including python with missing map!) must rank ahead of Prod-covered solana
    const pyIdx0 = state0.rows.findIndex((r) => r.map_slug === "python");
    const solIdx0 = state0.rows.findIndex((r) => r.map_slug === "solana");
    assert.ok(pyIdx0 >= 0 && solIdx0 > pyIdx0);

    // 2. cm start ai-engineer -> auto-reuses cached approved map
    const aiStart = startCourseRun(tmp, "ai-engineer");
    assert.equal(aiStart.map_reused, true);
    assert.ok(fs.existsSync(path.join(tmp, ".course-runs", "ai-engineer", "map.json")));
    assert.ok(fs.existsSync(path.join(tmp, ".course-runs", "ai-engineer", "order.json")));
    assert.deepEqual(readCoursePhaseStateFile(path.join(tmp, ".course-runs", "ai-engineer"))?.produced_phases, []);

    // 3. cm start python --review-vi (via CLI) -> no cached map, sets language=vi & target_locales=[]
    const cliPath = path.join(REPO_ROOT, "scripts/course-manager/cli.ts");
    const startCli = spawnSync(
      "node",
      [cliPath, "--repo", tmp, "--json", "start", "python", "--review-vi", "--scope", "Focus on backend Python"],
      { encoding: "utf8" },
    );
    assert.equal(startCli.status, 0, startCli.stderr);
    const pyStart = JSON.parse(startCli.stdout) as {
      map_reused: boolean;
      order: { kind: string; entry: string; language: string; target_locales: string[]; scope_note: string };
    };
    assert.equal(pyStart.map_reused, false);
    assert.equal(pyStart.order.kind, "skill");
    assert.equal(pyStart.order.entry, "Python");
    assert.equal(pyStart.order.language, "vi");
    assert.deepEqual(pyStart.order.target_locales, []);
    assert.equal(pyStart.order.scope_note, "Focus on backend Python");

    // Planner now elevates active blueprint runs to top
    const state1 = buildPlannerState(tmp);
    const pyRow1 = state1.rows.find((r) => r.map_slug === "python");
    assert.equal(pyRow1?.next_action, "blueprint");
    assert.equal(pyRow1?.primary_locale, "vi");
    assert.deepEqual(pyRow1?.target_locales, []);

    // 4. Generator Step 0: build-handoff rejects missing map / draft map / essential out_of_scope
    const pyDir = path.join(tmp, ".course-runs", "python");
    assert.throws(() => buildHandoffFromRun(tmp, "python"), /Thiếu file map/);

    const draftPyMap = { ...makeApprovedMap("python", "skill", "Python"), status: "draft" };
    fs.writeFileSync(path.join(pyDir, "map.json"), JSON.stringify(draftPyMap));
    assert.throws(() => buildHandoffFromRun(tmp, "python"), /chưa được duyệt/);

    // Approve map.json inside .course-runs/python/ (NOT in .course-plan/paths/)
    fs.writeFileSync(
      path.join(pyDir, "map.json"),
      JSON.stringify(makeApprovedMap("python", "skill", "Python")),
    );

    // Essential topic in out_of_scope must fail
    fs.writeFileSync(
      path.join(pyDir, "blueprint.json"),
      JSON.stringify({
        title: "Python Core",
        audience: "Developers",
        level: "beginner",
        promise: "Build Python apps.",
        final_product: "CLI app",
        out_of_scope: [{ topic_id: "t1", reason: "Try to skip essential" }],
      }),
    );
    assert.throws(() => buildHandoffFromRun(tmp, "python"), /essential/);

    // Valid compact blueprint (inherits language=vi & target_locales=[] from order.json!)
    fs.writeFileSync(
      path.join(pyDir, "blueprint.json"),
      JSON.stringify({
        title: "Python Core",
        audience: "Developers",
        level: "beginner",
        promise: "Build Python apps.",
        final_product: "CLI app",
        differentiation: "Mechanism-first Python",
        corelia_hook: "Corelia sandbox",
        out_of_scope: [{ topic_id: "t1-opt", reason: "Deferred optional topic" }],
      }),
    );
    assert.throws(() => buildHandoffFromRun(tmp, "python"), /cover_label/);
    const approvedMapPath = path.join(pyDir, "map.json");
    const approvedMap = JSON.parse(fs.readFileSync(approvedMapPath, "utf8"));
    fs.writeFileSync(approvedMapPath, JSON.stringify({ ...approvedMap, cover_label: "PYTHON CORE" }));
    const bhCli = spawnSync("node", [cliPath, "--repo", tmp, "--json", "build-handoff", "python"], {
      encoding: "utf8",
    });
    assert.equal(bhCli.status, 0, bhCli.stderr);
    const bhRes = JSON.parse(bhCli.stdout) as {
      phases_total: number;
      language: string;
      target_locales: string[];
    };
    assert.equal(bhRes.phases_total, 2);
    assert.equal(bhRes.language, "vi");
    assert.deepEqual(bhRes.target_locales, []);

    const generatedHandoff = JSON.parse(fs.readFileSync(path.join(pyDir, "handoff.json"), "utf8")) as {
      slug: string;
      language: string;
      target_locales: string[];
      phases: Array<{ id: string; topics: Array<{ id: string }> }>;
    };
    assert.equal(generatedHandoff.slug, "python");
    assert.equal(generatedHandoff.language, "vi");
    assert.deepEqual(generatedHandoff.target_locales, []);
    assert.deepEqual(generatedHandoff.phases[0].topics.map((t) => t.id), ["t1"]);

    // Planner now sees python as continue_phase (still ZERO backlog.json!)
    assert.equal(fs.existsSync(path.join(planDir, "backlog.json")), false);
    const state2 = buildPlannerState(tmp);
    const pyRow2 = state2.rows.find((r) => r.map_slug === "python");
    assert.equal(pyRow2?.next_action, "continue_phase");
    assert.equal(pyRow2?.map_status, "approved");
    assert.equal(pyRow2?.phases_done, 0);
    assert.equal(pyRow2?.phases_total, 2);

    // 5. Phase progression via phase-state.json WITHOUT backlog.json!
    fs.mkdirSync(path.join(pyDir, "curriculum"), { recursive: true });
    fs.mkdirSync(path.join(pyDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(pyDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      path.join(pyDir, "brief.json"),
      JSON.stringify({ slug: "python", title: "Python Core", language: "vi", target_locales: [], code_language: null }),
    );
    fs.writeFileSync(
      path.join(pyDir, "curriculum", "p1.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Do P1", check_lesson_ids: ["L1-1"] }],
        modules: [{ module_id: "M1", title: "Cơ chế thực thi", lessons: [{ lesson_id: "L1-1", title: "Cách Python chạy mã", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(pyDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O1", text: "Do P1", check_lesson_ids: ["L1-1"] }],
        modules: [{ module_id: "M1", phase_id: "p1", title: "Cơ chế thực thi", lessons: [{ lesson_id: "L1-1", title: "Cách Python chạy mã", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(pyDir, "lessons", "L1-1.json"),
      JSON.stringify({ lesson_id: "L1-1", title: "Cách Python chạy mã", article: { description_markdown: "## Cơ chế\nNội dung bài học rõ ràng." } }),
    );
    const currRevChecks = [
      "alignment",
      "outcome_coverage",
      "learning_flow",
      "practice_and_feedback",
      "review_and_application",
      "final_assignment",
      "sources_by_topic",
      "platform_formats",
    ].map((criterion) => ({ criterion, result: "ok", basis: "đạt trong phase", refs: ["M1"] }));
    const lessonRev = makePassReview("article");
    const courseRevChecks = [
      "terminology_consistency",
      "cross_lesson_contradiction",
      "recall_validity",
      "no_duplicate_teaching",
      "concept_order",
      "outcome_coverage",
      "contradictions",
      "tone_and_level",
      "frame_consistency",
    ].map((criterion) => ({ criterion, result: "ok", basis: "đạt trong phase", refs: ["M1"] }));

    fs.writeFileSync(
      path.join(pyDir, "reviews", "curriculum.p1.json"),
      JSON.stringify({ verdict: "pass", checks: currRevChecks, issues: [], needs_research: [] }),
    );
    fs.writeFileSync(path.join(pyDir, "reviews", "L1-1.json"), JSON.stringify(lessonRev));
    fs.writeFileSync(
      path.join(pyDir, "reviews", "course.p1.json"),
      JSON.stringify({ verdict: "pass", checks: courseRevChecks, issues: [] }),
    );
    // Fixture ghi tay thay cho output của cm: ghi provenance như cm để Gate 4 đạt.
    recordArtifacts(pyDir, listGatedArtifacts(pyDir), { source: "cm", step: "fixture" });

    const pd1 = completeCoursePhase(tmp, "python");
    assert.equal(pd1.ok, true, pd1.missing_gates.join("; "));
    assert.equal(pd1.phase_id, "p1");
    assert.equal(pd1.next_phase?.id, "p2");
    assert.equal(pd1.all_done, false);
    assert.deepEqual(readCoursePhaseStateFile(pyDir)?.produced_phases, ["p1"]);

    const { checkDraftQuality } = await import("./draft-quality.ts");
    const reviewScope = { phases: [{ id: "p1", lessons: [{ id: "L1-1", published: true }] }], course_locales: [] };
    assert.deepEqual(checkDraftQuality(tmp, pyDir, reviewScope).problems, []);
    const missingTranslation = checkDraftQuality(tmp, pyDir, { ...reviewScope, course_locales: [{ locale: "vi" }] });
    assert.ok(missingTranslation.problems.some((problem) => problem.includes("vi/M1: bản dịch chưa có review đạt")));
    const reviewed = path.join(pyDir, "reviews", "course.p1.json");
    fs.utimesSync(reviewed, 0, 0);
    assert.ok(checkDraftQuality(tmp, pyDir, reviewScope).problems.some((problem) => problem.includes("review lại sau khi sửa L1-1")));
    fs.utimesSync(reviewed, new Date(), new Date());
    const reReview = spawnSync("node", [cliPath, "--repo", tmp, "run-step", "python", "course-review", "--phase", "p1", "--dry-run"], { encoding: "utf8" });
    assert.equal(reReview.status, 0, reReview.stderr);
    assert.match(reReview.stdout, /step-course-review-p1/);
    assert.deepEqual(readCoursePhaseStateFile(pyDir)?.produced_phases, ["p1"]);

    // Verify course-status-lib.mjs reads phase-state.json cleanly without backlog.json
    const stAfterP1 = getCourseStatus(pyDir, { repoRoot: tmp, runLint: false });
    assert.equal(stAfterP1.phase?.current_phase?.id, "p2");
    assert.equal(stAfterP1.phase?.phases_done, 1);

    // Editing the planning map does not change the phases in the active handoff.
    const mapPath = path.join(pyDir, "map.json");
    const savedMap = fs.readFileSync(mapPath, "utf8");
    const editedMap = JSON.parse(savedMap);
    editedMap.phases.pop();
    fs.writeFileSync(mapPath, JSON.stringify(editedMap));
    const activeRow = buildPlannerState(tmp).rows.find((row) => row.map_slug === "python");
    assert.equal(activeRow?.next_action, "continue_phase");
    assert.equal(activeRow?.next_phase?.id, "p2");
    fs.writeFileSync(mapPath, savedMap);

    // Complete p2 -> all_done -> Planner shows "done" (since target_locales: [])
    fs.writeFileSync(
      path.join(pyDir, "curriculum", "p2.json"),
      JSON.stringify({
        outcomes: [{ outcome_id: "O2", text: "Do P2", check_lesson_ids: ["L2-1"] }],
        modules: [{ module_id: "M2", title: "Kiểm thử ứng dụng", lessons: [{ lesson_id: "L2-1", title: "Viết kiểm thử đơn vị", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(pyDir, "curriculum.json"),
      JSON.stringify({
        outcomes: [
          { outcome_id: "O1", text: "Do P1", check_lesson_ids: ["L1-1"] },
          { outcome_id: "O2", text: "Do P2", check_lesson_ids: ["L2-1"] },
        ],
        modules: [
          { module_id: "M1", phase_id: "p1", title: "Cơ chế thực thi", lessons: [{ lesson_id: "L1-1", title: "Cách Python chạy mã", type: "article" }] },
          { module_id: "M2", phase_id: "p2", title: "Kiểm thử ứng dụng", lessons: [{ lesson_id: "L2-1", title: "Viết kiểm thử đơn vị", type: "article" }] },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(pyDir, "lessons", "L2-1.json"),
      JSON.stringify({ lesson_id: "L2-1", title: "Viết kiểm thử đơn vị", article: { description_markdown: "## Kiểm thử\nNội dung tổng hợp." } }),
    );
    fs.writeFileSync(
      path.join(pyDir, "reviews", "curriculum.p2.json"),
      JSON.stringify({ verdict: "pass", checks: currRevChecks, issues: [], needs_research: [] }),
    );
    fs.writeFileSync(path.join(pyDir, "reviews", "L2-1.json"), JSON.stringify(lessonRev));
    fs.writeFileSync(
      path.join(pyDir, "reviews", "course.p2.json"),
      JSON.stringify({ verdict: "pass", checks: courseRevChecks, issues: [] }),
    );
    recordArtifacts(pyDir, listGatedArtifacts(pyDir), { source: "cm", step: "fixture" });

    const pd2 = completeCoursePhase(tmp, "python");
    assert.equal(pd2.ok, true, pd2.missing_gates.join("; "));
    assert.equal(pd2.phase_id, "p2");
    assert.equal(pd2.all_done, true);
    assert.deepEqual(readCoursePhaseStateFile(pyDir)?.produced_phases, ["p1", "p2"]);

    const resolvedFinal = resolveCoursePhaseState(tmp, "python");
    assert.equal(resolvedFinal.mode, "phased");
    if (resolvedFinal.mode === "phased") {
      assert.equal(resolvedFinal.all_done, true);
      assert.equal(resolvedFinal.proposal_error, null);
    }

    const stateDone = buildPlannerState(tmp);
    const pyRowDone = stateDone.rows.find((r) => r.map_slug === "python");
    assert.equal(pyRowDone?.next_action, "done");
    assert.equal(pyRowDone?.phases_done, 2);
    assert.equal(pyRowDone?.phases_total, 2);
    // Imported progress may already include a phase later in the handoff.
    fs.writeFileSync(path.join(pyDir, "phase-state.json"), JSON.stringify({ produced_phases: ["p2"] }));
    const remaining = completeCoursePhase(tmp, "python");
    assert.equal(remaining.ok, true, remaining.missing_gates.join("; "));
    assert.equal(remaining.all_done, true);
    assert.equal(remaining.next_phase, null);
    assert.equal(fs.existsSync(path.join(planDir, "backlog.json")), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

test("D1: isRateLimitError nhận lỗi hết credit của agy và Codex", () => {
  assert.equal(isRateLimitError("agy: RESOURCE_EXHAUSTED: credit balance too low"), true);
  assert.equal(isRateLimitError("Your credit balance is too low"), true);
  assert.equal(isRateLimitError('{"codex_error_info":"usage_limit_exceeded"}'), true);
  assert.equal(isRateLimitError("Your workspace is out of credits."), true);
  assert.equal(isRateLimitError("`codex` vượt quá timeout."), false);
});

test("D3: writeReviewWithHistory lưu bản review ghi ngoài cm trước khi ghi đè", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-d3-archive-"));
  try {
    const courseDir = path.join(tmp, "demo");
    const reviewsDir = path.join(courseDir, "reviews");
    fs.mkdirSync(reviewsDir, { recursive: true });

    // Vòng 1 qua cm, sau đó bị ghi đè ngoài cm (không có .r2).
    writeReviewWithHistory(courseDir, "L1-1", { lesson_id: "L1-1", round: 1, verdict: "needs_fix" });
    const outside = '{"verdict":"needs_fix","lesson_id":"L1-1","round":2}\n';
    fs.writeFileSync(path.join(reviewsDir, "L1-1.json"), outside);
    const saved = writeReviewWithHistory(courseDir, "L1-1", { lesson_id: "L1-1", round: 3, verdict: "pass" });
    assert.equal(saved.archivedPath, path.join(reviewsDir, "L1-1.r2.json"));
    assert.equal(fs.readFileSync(path.join(reviewsDir, "L1-1.r2.json"), "utf8"), outside);
    assert.equal(saved.round, 3);
    assert.equal(JSON.parse(fs.readFileSync(path.join(reviewsDir, "L1-1.json"), "utf8")).verdict, "pass");

    // Bản mới nhất đã có trong lịch sử (khác định dạng/thứ tự key) -> không lưu thêm.
    fs.writeFileSync(
      path.join(reviewsDir, "L1-1.json"),
      JSON.stringify({ verdict: "pass", round: 3, lesson_id: "L1-1" }),
    );
    const again = writeReviewWithHistory(courseDir, "L1-1", { lesson_id: "L1-1", round: 4, verdict: "pass" });
    assert.equal(again.archivedPath, null);
    assert.equal(again.round, 4);

    // File hỏng JSON vẫn được giữ nguyên byte.
    fs.writeFileSync(path.join(reviewsDir, "L2-1.json"), "{not json");
    const broken = writeReviewWithHistory(courseDir, "L2-1", { lesson_id: "L2-1", verdict: "pass" });
    assert.equal(fs.readFileSync(path.join(reviewsDir, "L2-1.r1.json"), "utf8"), "{not json");
    assert.equal(broken.round, 2);

    // Bản ghi ngoài trùng đúng bản sắp ghi -> chỉ tính một vòng.
    const same = { lesson_id: "L3-1", verdict: "pass" };
    fs.writeFileSync(path.join(reviewsDir, "L3-1.json"), JSON.stringify(same));
    const once = writeReviewWithHistory(courseDir, "L3-1", same);
    assert.equal(once.archivedPath, null);
    assert.equal(once.round, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("D2: recordExternalReview lưu vòng, chạy review-lint và ghi run-log", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-d2-record-"));
  try {
    createMinimalSkillRepo(tmp);
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), JSON.stringify({ lesson_id: "L1-1" }));
    // Bản cũ bị ghi thẳng ngoài cm.
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "reviews", "L1-1.json"),
      JSON.stringify({ lesson_id: "L1-1", verdict: "needs_fix", checks: [] }),
    );
    const review = {
      lesson_id: "L1-1",
      verdict: "pass",
      checks: [{ criterion: "factual_accuracy", result: "ok", basis: "nguồn" }],
      issues: [],
    };
    const out = recordExternalReview(tmp, "demo", "L1-1", review, {
      model: "coordinator:child",
      tokens: 1200,
      duration_ms: 5000,
    });
    assert.equal(out.role, "lesson-review");
    assert.ok(out.archived_path?.endsWith("L1-1.r1.json"));
    assert.equal(out.round, 2);
    assert.equal(out.result, out.verdict === "pass" && out.lint_problems.length === 0 ? "ok" : "needs_fix");

    const log = fs
      .readFileSync(path.join(courseDir, "run-log.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(log.length, 2);
    assert.equal(log[0].action, "start");
    assert.equal(log[1].action, "end");
    assert.equal(log[1].role, "lesson-review");
    assert.equal(log[1].lesson_id, "L1-1");
    assert.equal(log[1].model, "coordinator:child");
    assert.equal(log[1].result, out.result);
    assert.equal(log[1].tokens, 1200);
    assert.equal(log[1].duration_ms, 5000);
    assert.equal(Date.parse(log[1].timestamp) - Date.parse(log[0].timestamp), 5000);

    assert.throws(
      () => recordExternalReview(tmp, "demo", "L1-1", { ...review, lesson_id: "L9-9" }, { model: "x" }),
      /lesson_id/,
    );
    assert.throws(
      () => recordExternalReview(tmp, "demo", "L1-1", { lesson_id: "L1-1", verdict: "pass" }, { model: "x" }),
      /schema/,
    );
    assert.throws(() => recordExternalReview(tmp, "demo", "L1-1", review, { model: " " }), /--model/);
    assert.throws(() => recordExternalReview(tmp, "demo", "L5-5", review, { model: "x" }), /lessons\/L5-5/);
    // Lỗi đầu vào không được ghi thêm dòng log nào.
    assert.equal(fs.readFileSync(path.join(courseDir, "run-log.jsonl"), "utf8").trim().split("\n").length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("D3: course-status cảnh báo review thiếu lịch sử vòng mà không đổi status", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-d3-warn-"));
  try {
    const courseDir = path.join(tmp, "demo");
    const reviewsDir = path.join(courseDir, "reviews");
    fs.mkdirSync(reviewsDir, { recursive: true });
    fs.writeFileSync(path.join(reviewsDir, "L1-1.json"), JSON.stringify({ verdict: "pass", round: 2 }));
    assert.match(String(reviewHistoryWarning(courseDir, "L1-1")), /chưa có bản vòng/);

    fs.writeFileSync(path.join(reviewsDir, "L1-1.r1.json"), JSON.stringify({ verdict: "needs_fix", round: 1 }));
    assert.match(String(reviewHistoryWarning(courseDir, "L1-1")), /khác mọi bản/);

    fs.writeFileSync(path.join(reviewsDir, "L1-1.r1.json"), JSON.stringify({ round: 2, verdict: "pass" }));
    assert.match(String(reviewHistoryWarning(courseDir, "L1-1")), /round=2 nhưng chỉ có 1/);

    fs.writeFileSync(path.join(reviewsDir, "L1-1.r2.json"), JSON.stringify({ round: 2, verdict: "pass" }));
    assert.equal(reviewHistoryWarning(courseDir, "L1-1"), null);
    assert.equal(reviewHistoryWarning(courseDir, "L9-9"), null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
test("P1: classifyCapacityError tách hết quota khỏi giới hạn tốc độ", () => {
  assert.equal(classifyCapacityError("HTTP 429: insufficient_quota"), "quota");
  assert.equal(classifyCapacityError("You've hit your usage limit. Try again later."), "quota");
  assert.equal(classifyCapacityError("error: usage_limit_exceeded"), "quota");
  assert.equal(classifyCapacityError("429 Too Many Requests"), "rate_limit");
  assert.equal(classifyCapacityError("model is overloaded"), "rate_limit");
  assert.equal(classifyCapacityError("syntax error in prompt"), null);
  assert.equal(isRateLimitError("HTTP 429: insufficient_quota"), true);
  assert.equal(isRateLimitError("syntax error in prompt"), false);
});

test("P1: buildCliFailureError và errorKindOf trả đúng error_kind", () => {
  assert.equal(buildCliFailureError("codex", 1, "", "ERROR: usage_limit_exceeded", false).error_kind, "quota");
  assert.equal(buildCliFailureError("codex", 1, "", "429 Too Many Requests", false).error_kind, "rate_limit");
  assert.equal(
    buildCliFailureError("agy", 1, "", "error: failed to start conversation: backend returned an empty conversation id", true)
      .error_kind,
    "transient_startup",
  );
  assert.equal(buildCliFailureError("codex", 2, "", "panic: unexpected", false).error_kind, "other");

  assert.equal(errorKindOf({ message: "x", is_rate_limit: false, error_kind: "timeout" }), "timeout");
  assert.equal(errorKindOf({ message: "429 insufficient_quota", is_rate_limit: true }), "quota");
  assert.equal(errorKindOf({ message: "429 rate limit", is_rate_limit: true }), "rate_limit");
  assert.equal(errorKindOf({ message: "x", is_rate_limit: false, permission_denials: ["Bash"] }), "permission");
  assert.equal(errorKindOf({ message: "x", is_rate_limit: false, is_transient_startup: true }), "transient_startup");
  assert.equal(errorKindOf({ message: "x", is_rate_limit: false, error_kind: "bogus" }), "other");
  assert.equal(errorKindOf(new Error("plain")), "other");
});

test("P1: fallback chạy khi provider chính hết quota, bỏ qua fallback trùng target", async () => {
  const models: string[] = [];
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const model = String(JSON.parse(body).model);
      models.push(model);
      res.setHeader("Content-Type", "application/json");
      if (model === "primary") {
        res.statusCode = 429;
        res.end(JSON.stringify({ error: { code: "insufficient_quota", message: "quota exceeded" } }));
        return;
      }
      res.end(
        JSON.stringify({
          choices: [{ message: { content: JSON.stringify({ brief: { status: "ready" } }) } }],
          usage: { total_tokens: 7 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  try {
    const profile = defaultAgentProfile();
    profile.litellm_url = `http://127.0.0.1:${addr.port}`;
    profile.steps.brief = { provider: "litellm", model: "primary" };
    profile.fallback = { enabled: true, provider: "litellm", model: "backup", on_rate_limit: true };

    const errors: { kind: string; model: string }[] = [];
    const res = await executeWithProfile(profile, "brief", os.tmpdir(), "prompt", 5_000, {
      hasHandoff: true,
      onAttemptError: (target, error) => errors.push({ kind: errorKindOf(error), model: target.model }),
    });
    assert.equal(res.model, "backup");
    assert.deepEqual(models, ["primary", "backup"]);
    assert.deepEqual(errors, [{ kind: "quota", model: "primary" }]);

    // Fallback trùng provider+model với bước: không gọi lại target vừa hết quota.
    models.length = 0;
    profile.fallback = { enabled: true, provider: "litellm", model: "primary", on_rate_limit: true };
    await assert.rejects(
      () => executeWithProfile(profile, "brief", os.tmpdir(), "prompt", 5_000, { hasHandoff: true }),
      (err: unknown) => errorKindOf(err) === "quota",
    );
    assert.deepEqual(models, ["primary"]);
  } finally {
    server.close();
  }
});

test("P1: runCmd trả về khi process con thoát dù process cháu còn giữ handle output", () => {
  const script = [
    "const { spawn } = require('node:child_process');",
    "spawn(process.execPath, ['-e', 'setTimeout(() => {}, 6000)'], { stdio: 'inherit', detached: true }).unref();",
    "process.stdout.write('parent-done');",
  ].join("\n");
  const started = Date.now();
  const out = runCmd(process.execPath, ["-e", script], undefined, undefined, 20_000);
  const elapsed = Date.now() - started;
  assert.equal(out.timedOut, false);
  assert.equal(out.exitOk, true);
  assert.equal(out.stdout, "parent-done");
  assert.ok(elapsed < 4_000, `runCmd chờ ${elapsed}ms, lẽ ra trả về ngay khi process con thoát`);
});

test("P1: run-log ghi error_kind cho lượt error, từ chối giá trị sai hoặc lượt không phải error", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-p1-runlog-"));
  try {
    const base = { step: 5, lesson_id: "L1-1", role: "lesson", model: "codex:gpt-6.2-sol", action: "end" as const };
    const entry = appendRunLogEntry(tmp, { ...base, result: "error", error_kind: "quota" });
    assert.equal(entry.error_kind, "quota");
    assert.throws(() => appendRunLogEntry(tmp, { ...base, result: "error", error_kind: "bogus" as never }), /error_kind phải thuộc/);
    assert.throws(() => appendRunLogEntry(tmp, { ...base, result: "ok", error_kind: "quota" }), /chỉ hợp lệ khi result là "error"/);
    const lines = fs.readFileSync(path.join(tmp, "run-log.jsonl"), "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("P1: runCmd khi timeout kill cả process CLI nằm sau wrapper .cmd (Windows)", { skip: process.platform !== "win32" }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-p1-tree-"));
  try {
    // spawnSync chỉ kill `cmd`; process node chạy sau wrapper .cmd (giống codex.cmd, tsc.cmd) bị bỏ lại nếu không kill cây.
    const pidFile = path.join(tmp, "cli.pid");
    const scriptFile = path.join(tmp, "cli.js");
    fs.writeFileSync(
      scriptFile,
      `require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 30000);
`,
    );
    const wrapper = path.join(tmp, "cli.cmd");
    fs.writeFileSync(wrapper, `@"${process.execPath}" "${scriptFile}"
`);
    const out = runCmd(wrapper, [], tmp, undefined, 3_000);
    assert.equal(out.timedOut, true);
    const cliPid = Number(fs.readFileSync(pidFile, "utf8"));
    assert.ok(cliPid > 0);
    assert.throws(() => process.kill(cliPid, 0), (err: NodeJS.ErrnoException) => err.code === "ESRCH");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Provenance: chặn file không do cm ghi hoặc bị sửa sau khi ghi, accept-manual cần lý do", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "cm-provenance-"));
  try {
    const courseDir = path.join(tmp, ".course-runs", "demo");
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    // Chưa có file nào trong phạm vi kiểm: không có gì để xác minh
    assert.equal(checkProvenance(courseDir).ok, true);
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, ".cm-cache"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "research.json"), "{}\n");
    fs.writeFileSync(path.join(courseDir, "labels.json"), "{}\n");
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), '{"a":1}\n');
    fs.writeFileSync(path.join(courseDir, "reviews", "L1-1.r1.json"), "{}\n");
    fs.writeFileSync(path.join(courseDir, ".cm-cache", "x.json"), "{}\n");

    // Phạm vi kiểm: bỏ vòng review, labels, cache, locales
    assert.equal(isGatedArtifact("lessons/L1-1.json"), true);
    assert.equal(isGatedArtifact("reviews/L1-1.json"), true);
    assert.equal(isGatedArtifact("reviews/course.p1.json"), true);
    assert.equal(isGatedArtifact("reviews/L1-1.r1.json"), false);
    assert.equal(isGatedArtifact("labels.json"), false);
    assert.equal(isGatedArtifact(".cm-cache/x.json"), false);
    assert.equal(isGatedArtifact("locales/vi/lessons/L1-1.json"), false);
    assert.deepEqual(listGatedArtifacts(courseDir), ["lessons/L1-1.json", "research.json"]);

    // Thiếu provenance.jsonl: không đạt, chỉ hướng tới baseline do human chạy
    const noLedger = checkProvenance(courseDir);
    assert.equal(noLedger.ok, false);
    assert.equal(noLedger.ledger_present, false);
    assert.match(formatProvenanceProblems(noLedger, "demo")[0], /accept-manual demo --all/);

    // review ghi qua cm được ghi provenance, bản vòng .rN không
    writeReviewWithHistory(courseDir, "L1-1", { lesson_id: "L1-1", verdict: "pass" });
    recordArtifacts(courseDir, ["research.json", path.join(courseDir, "lessons", "L1-1.json"), "labels.json"], {
      source: "cm",
      step: "lesson",
    });
    const clean = checkProvenance(courseDir);
    assert.equal(clean.ok, true, JSON.stringify(clean));
    assert.equal(clean.checked, 3);
    assert.deepEqual(clean.manual, []);

    // Sửa sau khi cm ghi -> modified; file mới không qua cm -> untracked
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-1.json"), '{"a":2}\n');
    fs.writeFileSync(path.join(courseDir, "lessons", "L1-2.json"), '{"b":1}\n');
    const dirty = checkProvenance(courseDir);
    assert.equal(dirty.ok, false);
    assert.deepEqual(dirty.modified, ["lessons/L1-1.json"]);
    assert.deepEqual(dirty.untracked, ["lessons/L1-2.json"]);
    const probs = formatProvenanceProblems(dirty, "demo");
    assert.ok(probs.some((p) => p.includes("không do cm ghi") && p.includes("lessons/L1-2.json")));
    assert.ok(probs.some((p) => p.includes("bị sửa") && p.includes("lessons/L1-1.json")));

    // Gate 4 của phase-done dùng cùng kết quả
    const gate = evaluatePhaseGates(tmp, courseDir, "p1", []);
    assert.equal(gate.status.provenance, "chưa_đạt");
    assert.ok(gate.missing.some((m) => m.startsWith("Gate 4 (provenance)")));

    // accept-manual: bắt buộc lý do, từ chối file ngoài phạm vi, ghi source manual
    assert.throws(() => acceptManualArtifacts(courseDir, ["lessons/L1-2.json"], "  "), /lý do/);
    assert.throws(() => acceptManualArtifacts(courseDir, ["labels.json"], "x"), /phạm vi/);
    assert.throws(() => acceptManualArtifacts(courseDir, ["../outside.json"], "x"), /ngoài thư mục khóa/);
    const accepted = acceptManualArtifacts(courseDir, "all", "user duyệt bản sửa");
    assert.deepEqual(accepted.sort(), ["lessons/L1-1.json", "lessons/L1-2.json"]);
    const afterAccept = checkProvenance(courseDir);
    assert.equal(afterAccept.ok, true);
    assert.deepEqual(
      afterAccept.manual.map((m) => m.path).sort(),
      ["lessons/L1-1.json", "lessons/L1-2.json"],
    );
    assert.equal(evaluatePhaseGates(tmp, courseDir, "p1", []).status.provenance, "đạt");

    // cm ghi lại file -> trở về source cm
    recordArtifacts(courseDir, ["lessons/L1-1.json"], { source: "cm", step: "lesson-patch" });
    assert.deepEqual(checkProvenance(courseDir).manual.map((m) => m.path), ["lessons/L1-2.json"]);

    // Xóa provenance.jsonl không vượt được gate
    fs.rmSync(path.join(courseDir, "provenance.jsonl"));
    assert.equal(checkProvenance(courseDir).ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Research video gate: chặn research chưa chạy youtube-captions.ts", () => {
  assert.match(checkResearchVideoEvidence({ videos: [] }, "research/p1.json")[0], /không có ứng viên video/);
  assert.match(checkResearchVideoEvidence({}, "research.json")[0], /không có ứng viên video/);

  const noCaption = checkResearchVideoEvidence({
    videos: [
      { url: "u1", fit: "reject", visual_evidence: { method: "unavailable", observation: "trang không mở" } },
      { url: "u2", fit: "reject", caption_evidence: { cue_text_sha256: "" } },
    ],
  });
  assert.equal(noCaption.length, 1);
  assert.match(noCaption[0], /không ứng viên nào có `caption_evidence.cue_text_sha256`/);

  assert.deepEqual(
    checkResearchVideoEvidence({
      videos: [{ url: "u1", fit: "supplement", segments: [{ caption_evidence: { cue_text_sha256: "abc" } }] }],
    }),
    [],
  );

  const primaryNoCaption = checkResearchVideoEvidence({
    videos: [
      { url: "u1", fit: "reject", caption_evidence: { cue_text_sha256: "abc" } },
      { video_id: "V02", fit: "primary" },
    ],
  });
  assert.equal(primaryNoCaption.length, 1);
  assert.match(primaryNoCaption[0], /"V02" có fit "primary"/);
});
