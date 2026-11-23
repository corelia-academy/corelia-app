import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractJson, mergeJsonPatch } from "./adapter.ts";
import { buildCourseStepBundle, buildPromptBundle } from "./context.ts";
import { detectCoordinatorException } from "./orchestrator.ts";
import { extractQueueSlugs, proposalToHandoff } from "./planner.ts";
import { normalizeStepKey, parseAgentTarget } from "./profile.ts";
import { inspectCourse } from "./state.ts";
import {
  classifyTscOutput,
  evaluateEditTests,
  formatVerificationMarkdown,
  generateBoundedCombos,
  verifyLesson,
} from "./verify.ts";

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

test("verify: generates bounded combinations and checks edit tests schema", () => {
  const combos = generateBoundedCombos(
    [
      { id: "b1", choices: ["a", "b", "c"] },
      { id: "b2", choices: ["1", "2"] },
    ],
    4,
  );
  assert.equal(combos.length, 4);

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
      "Lệch curriculum so với mục tiêu",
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

test("planner: maps backlog proposal to handoff and extracts queue slugs", () => {
  const handoff = proposalToHandoff({
    slug: "devops-core",
    title: "DevOps",
    level: "intermediate",
    promise: "CI/CD",
    final_product: "Repo",
    corelia_hook: "Cert",
    path_nodes: { path: "devops" },
    starting_point: { knowledge: "Git", requires: [] },
    modules: [{ node: "ci", mechanism: "Auto", pitfalls: ["Slow"], outcome: "Fix" }],
  });
  assert.equal(handoff.slug, "devops-core");
  assert.equal(handoff.path, "devops");
  assert.equal(handoff.is_foundation, true);
  assert.deepEqual(extractQueueSlugs({ queue: ["a", { slug: "b" }] }), ["a", "b"]);
});
