import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execSync } from "node:child_process";

const rootDir = path.resolve(".");
const scriptsDir = path.join(rootDir, ".claude/skills/course-author/scripts");

function run(cmd, opts = {}) {
  try {
    const stdout = execSync(cmd, {
      cwd: rootDir,
      encoding: "utf8",
      stdio: ["pipe", "pipe", "pipe"],
      ...opts,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (err) {
    return {
      status: err.status ?? 1,
      stdout: err.stdout?.toString() ?? "",
      stderr: err.stderr?.toString() ?? "",
    };
  }
}

test("AC2.1: course-digest trên hai fixtures: JSON hợp lệ, đủ số bài, kích thước < 30% thư mục lessons/", () => {
  const runs = [
    ".claude/skills/course-author/test/fixtures/course-a",
    ".claude/skills/course-author/test/fixtures/course-b",
  ];

  for (const dir of runs) {
    const res = run(`node ${path.join(scriptsDir, "course-digest.mjs")} ${dir}`);
    assert.equal(res.status, 0);

    const digest = JSON.parse(res.stdout);
    const curr = JSON.parse(fs.readFileSync(path.join(rootDir, dir, "curriculum.json"), "utf8"));
    let expectedLessons = 0;
    curr.modules.forEach((m) => (expectedLessons += m.lessons.length));

    assert.equal(digest.length, expectedLessons);

    let lessonDirSize = 0;
    const lessonFiles = fs.readdirSync(path.join(rootDir, dir, "lessons"));
    lessonFiles.forEach((f) => {
      lessonDirSize += fs.statSync(path.join(rootDir, dir, "lessons", f)).size;
    });

    const digestSize = Buffer.byteLength(res.stdout, "utf8");
    assert.ok(
      digestSize < lessonDirSize * 0.3,
      `Digest size ${digestSize} không nhỏ hơn 30% của ${lessonDirSize}`
    );
  }
});

test("AC2.2: test lint độ dài: 3.000 từ với target_minutes 10 -> lỗi, 1.800 từ -> ok, không target_minutes -> bỏ qua", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "length-lint-fixture-"));
  const lesDir = path.join(tmpDir, "lessons");
  fs.mkdirSync(lesDir, { recursive: true });

  const makeArticle = (wordsCount) => {
    const words = Array.from({ length: wordsCount }, (_, i) => `từ${i}`).join(" ");
    return {
      lesson_id: "L1-1",
      title: "Bài kiểm tra độ dài",
      short_description: "Mô tả ngắn",
      summary: "Tóm tắt",
      article: {
        description_markdown: `## Mở đầu\n\nBạn sẽ học bài này.\n\n${words}\n`,
      },
    };
  };

  // Case 1: 3000 từ với target_minutes: 10 -> lỗi
  fs.writeFileSync(
    path.join(tmpDir, "curriculum.json"),
    JSON.stringify({
      modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1-1", target_minutes: 10 }] }],
    })
  );
  fs.writeFileSync(path.join(lesDir, "L1-1.json"), JSON.stringify(makeArticle(3000)));

  const res3000 = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
  assert.equal(res3000.status, 1);
  assert.match(res3000.stdout, /L1-1: độ-dài: ước tính \d+ phút/);

  // Case 2: 1800 từ với target_minutes: 10 -> ok
  fs.writeFileSync(path.join(lesDir, "L1-1.json"), JSON.stringify(makeArticle(1800)));
  const res1800 = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
  assert.doesNotMatch(res1800.stdout, /độ-dài/);

  // Case 3: Không có target_minutes -> bỏ qua luật độ dài (kể cả 3000 từ)
  fs.writeFileSync(
    path.join(tmpDir, "curriculum.json"),
    JSON.stringify({
      modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1-1" }] }],
    })
  );
  fs.writeFileSync(path.join(lesDir, "L1-1.json"), JSON.stringify(makeArticle(3000)));
  const resNoTarget = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
  assert.doesNotMatch(resNoTarget.stdout, /độ-dài/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("AC2.3: lesson-lint trên 2 fixtures không phát sinh dòng độ-dài", () => {
  const resA = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${path.join(rootDir, ".claude/skills/course-author/test/fixtures/course-a")}`);
  assert.doesNotMatch(resA.stdout, /(?<!quiz-)độ-dài:/);

  const resB = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${path.join(rootDir, ".claude/skills/course-author/test/fixtures/course-b")}`);
  assert.doesNotMatch(resB.stdout, /(?<!quiz-)độ-dài:/);
});

test("AC2.4: bảng Các bước và bảng Model trong SKILL.md nhất quán với các file role", () => {
  const skillContent = fs.readFileSync(path.join(rootDir, ".claude/skills/course-author/SKILL.md"), "utf8");

  // Kiểm tra bảng Các bước
  assert.match(skillContent, /\| 7 \| `roles\/07-course-review\.md`/);

  // Kiểm tra bảng Model: đồng bộ T3 (effort bước 5 theo loại bài, reviewer medium, bước 5 Tầng 2 low)
  assert.match(skillContent, /\| Bước 1: metadata, brief \| `haiku` \| `luna` \| `low` \|/);
  assert.match(skillContent, /\| Bước 2: research \| `haiku` \| `luna` \| `medium` \|/);
  assert.match(skillContent, /\| Bước 3: curriculum \| `sonnet` \| `terra` \| `high` \|/);
  assert.match(skillContent, /\| Bước 4: review curriculum \| `sonnet` \| `terra` \| `high` \|/);
  assert.match(skillContent, /\| Bước 5: viết lesson \| `haiku` \| `luna` \| `xhigh` \(`article`, `video`, `code_exercise`\) \/ `high` \(`quiz`, `practice`\) \|/);
  assert.match(skillContent, /\| Bước 5 \(Tầng 2\): chạy kiểm chứng \(`## Tầng 2` trong `verification\/<id>\.md`\) \| `haiku` \| `luna` \| `low` \|/);
  assert.match(skillContent, /\| Bước 6: review lesson \| `sonnet` \| `terra` \| `medium`/);
  assert.match(skillContent, /\| Bước 7: review cấp khóa \| `sonnet` \| `terra` \| `medium` \|/);
  assert.match(skillContent, /defaultAgentProfile\(\)/);

  // File role 07 tồn tại
  assert.ok(fs.existsSync(path.join(rootDir, ".claude/skills/course-author/roles/07-course-review.md")));

  // Kiểm tra chế độ 1 model hydrogen với effort đồng bộ P-01 (ngoại lệ research qua claude xhigh)
  assert.match(skillContent, /Chế độ 1 model \(`hydrogen`\)/);
  assert.match(skillContent, /\| Bước 2: research \| `claude` \/ `haiku` \| `xhigh` \|/);
  assert.match(skillContent, /\| Bước 3: curriculum \| `agy` \/ `hydrogen` \| `high` \|/);
  assert.match(skillContent, /\| Bước 5: viết lesson \| `agy` \/ `hydrogen` \| `high` \|/);
  assert.match(skillContent, /\| Bước 5 \(Tầng 2\): chạy kiểm chứng \(`## Tầng 2` trong `verification\/<id>\.md`\) \| Child Tầng 2 \| `medium` \|/);
  assert.match(skillContent, /\| Bước 6: review lesson \| `agy` \/ `hydrogen` \| `high` \|/);
  assert.match(skillContent, /\| Bước 7: review cấp khóa \| `agy` \/ `hydrogen` \| `high` \|/);
});

test("Edge case 2.3: course-digest thoát mã 1 khi curriculum có lesson thiếu", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "digest-missing-"));
  fs.writeFileSync(
    path.join(tmpDir, "curriculum.json"),
    JSON.stringify({
      modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1-1" }, { lesson_id: "L1-2" }] }],
    })
  );
  fs.mkdirSync(path.join(tmpDir, "lessons"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, "lessons", "L1-1.json"),
    JSON.stringify({ lesson_id: "L1-1", title: "Tồn tại" })
  );
  // Thiếu L1-2.json

  const res = run(`node ${path.join(scriptsDir, "course-digest.mjs")} ${tmpDir}`);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Curriculum có lesson chưa viết: L1-2/);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("review-lint kiểm tra reviews/course.json", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "course-review-lint-"));
  const revDir = path.join(tmpDir, "reviews");
  fs.mkdirSync(revDir, { recursive: true });

  const courseChecks = [
    "terminology_consistency",
    "cross_lesson_contradiction",
    "recall_validity",
    "no_duplicate_teaching",
    "concept_order",
  ].map((c) => ({
    criterion: c,
    result: "ok",
    basis: "đạt",
    refs: ["L1-1"],
    verified_by: "reasoning",
  }));

  // Clean course review -> pass
  fs.writeFileSync(
    path.join(revDir, "course.json"),
    JSON.stringify({ verdict: "pass", checks: courseChecks, issues: [] }, null, 2)
  );

  const resOk = run(`node ${path.join(scriptsDir, "review-lint.mjs")} ${tmpDir} course`);
  assert.equal(resOk.status, 0);

  // Missing a check in course review -> fail
  const missingChecks = courseChecks.filter((c) => c.criterion !== "concept_order");
  fs.writeFileSync(
    path.join(revDir, "course.json"),
    JSON.stringify({ verdict: "pass", checks: missingChecks, issues: [] }, null, 2)
  );
  const resFail = run(`node ${path.join(scriptsDir, "review-lint.mjs")} ${tmpDir} course`);
  assert.equal(resFail.status, 1);
  assert.match(resFail.stdout, /course: checks: thiếu tiêu chí "concept_order"/);

  // T6: Hỗ trợ review theo phase (curriculum.<phase_id> và course.<phase_id>)
  const currChecks = [
    "alignment",
    "outcome_coverage",
    "learning_flow",
    "practice_and_feedback",
    "review_and_application",
    "final_assignment",
    "sources_by_topic",
    "platform_formats",
  ].map((c) => ({
    criterion: c,
    result: "ok",
    basis: "đạt trong phase",
    refs: ["M1"],
  }));
  fs.writeFileSync(
    path.join(revDir, "curriculum.p1.json"),
    JSON.stringify({ verdict: "pass", checks: currChecks, issues: [] }, null, 2),
  );
  fs.writeFileSync(
    path.join(revDir, "course.p1.json"),
    JSON.stringify({ verdict: "pass", checks: courseChecks, issues: [] }, null, 2),
  );
  const resPhaseCurr = run(`node ${path.join(scriptsDir, "review-lint.mjs")} ${tmpDir} curriculum.p1`);
  assert.equal(resPhaseCurr.status, 0);
  const resPhaseCourse = run(`node ${path.join(scriptsDir, "review-lint.mjs")} ${tmpDir} course.p1`);
  assert.equal(resPhaseCourse.status, 0);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test("V-14: lesson-lint checks output meta, adjacent unmarked output, output after illustrative, and tier 2 verification_plan", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "v14-lesson-lint-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "verification"), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, "verification", "L1-1.md"), "# Verification\n\n- ok\n", "utf8");

    const baseLesson = (md, verificationPlan, extra = {}) => ({
      lesson_id: "L1-1",
      title: "Kiem thu output",
      short_description: extra.short_description ?? "Mo ta ngan",
      summary: "Tom tat",
      article: { description_markdown: md },
      ...(verificationPlan !== undefined ? { verification_plan: verificationPlan } : {}),
    });

    // 1a. text output without tier: 2 -> fail
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify(
        baseLesson("```ts\nconsole.log(1);\n```\n\n```text output\n1\n```", [
          { id: "v1", kind: "shell", tier: 1, action: "tsc", expected: "0", not_run_reason: null },
        ]),
      ),
    );
    const noTier2 = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(noTier2.status, 1);
    assert.match(noTier2.stdout, /kiểm-chứng-tầng-2.*tier: 2/);

    // 1b. text output with tier: 2 and not_run_reason: null -> pass
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify(
        baseLesson("```ts\nconsole.log(1);\n```\n\n```text output\n1\n```", [
          { id: "v1", kind: "shell", tier: 2, action: "node run", expected: "1", not_run_reason: null },
        ]),
      ),
    );
    const okTier2 = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(okTier2.status, 0);

    // 1c. text output with tier: 2 and invalid reason "Cần cài package" -> fail
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify(
        baseLesson("```ts\nconsole.log(1);\n```\n\n```text output\n1\n```", [
          { id: "v1", kind: "shell", tier: 2, action: "node run", expected: "1", not_run_reason: "Cần cài package" },
        ]),
      ),
    );
    const badReason = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(badReason.status, 1);
    assert.match(badReason.stdout, /kiểm-chứng-tầng-2/);

    // 1d. text output with valid API key reason -> pass
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify(
        baseLesson("```ts\nconsole.log(1);\n```\n\n```text output\n1\n```", [
          { id: "v1", kind: "shell", tier: 2, action: "node run", expected: "1", not_run_reason: "Cần API key trả phí" },
        ]),
      ),
    );
    const validReason = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(validReason.status, 0);

    // 2a. ```ts immediately followed by ```text without output meta -> fail
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify(baseLesson("```ts\nconsole.log(1);\n```\n\n```text\n1\n```", undefined)),
    );
    const unmarkedOutput = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(unmarkedOutput.status, 1);
    assert.match(unmarkedOutput.stdout, /khối-output.*thiếu meta `output`/);

    // 2b. other visible markdown field (short_description) with unmarked adjacent shell-session -> fail
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify(
        baseLesson("Bai ngan", undefined, {
          short_description: "```bash\nls\n```\n```shell-session\nok\n```",
        }),
      ),
    );
    const unmarkedOtherField = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(unmarkedOtherField.status, 1);
    assert.match(unmarkedOtherField.stdout, /khối-output.*short_description/);

    // 2c. output block immediately after illustrative block -> fail
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify(
        baseLesson("```ts illustrative\nlet x = 1\n```\n\n```text output\n1\n```", [
          { id: "v1", kind: "shell", tier: 2, action: "node run", expected: "1", not_run_reason: null },
        ]),
      ),
    );
    const afterIllustrative = run(`node ${path.join(scriptsDir, "lesson-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(afterIllustrative.status, 1);
    assert.match(afterIllustrative.stdout, /output-sau-illustrative/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("V-15: review-lint rejects illustrative-only not_run for verification: unverified and accepts substantive not_run", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "v15-review-notrun-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "reviews"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "verification"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Minh hoa",
        article: { description_markdown: "```ts illustrative\nconst x = 1;\n```" },
      }),
    );

    const passWithUnverified = {
      verdict: "pass",
      checks: [
        "factual_accuracy",
        "tool_versions",
        "outcome_and_level",
        "lesson_flow",
        "learnability",
        "verification",
        "diagrams",
        "language",
        "tone_and_flow",
      ].map((criterion) => ({
        criterion,
        result: criterion === "verification" ? "unverified" : "ok",
        basis: criterion === "verification" ? "Chua chay" : "Dat",
        refs: ["article.description_markdown"],
        verified_by: "reasoning",
      })),
      issues: [],
    };
    fs.writeFileSync(path.join(tmpDir, "reviews", "L1-1.json"), JSON.stringify(passWithUnverified));

    // Only illustrative not_run line -> rejected
    fs.writeFileSync(
      path.join(tmpDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n## Tier-1 Checks\n\n- `md_article_1_ts` [kiểm tĩnh: ts] — not_run: Dòng 1: minh họa (illustrative)\n",
    );
    const resOnlyIllustrative = run(`node ${path.join(scriptsDir, "review-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(resOnlyIllustrative.status, 1);
    assert.match(resOnlyIllustrative.stdout, /L1-1: unverified: check "verification" ghi unverified/);

    // Illustrative + bare not_run without separated reason -> still rejected
    fs.writeFileSync(
      path.join(tmpDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n- `md_article_1_ts` [kiểm tĩnh: ts] — not_run: Dòng 1: minh họa (illustrative)\n- `v1` — not_run\n",
    );
    const resBareNotRun = run(`node ${path.join(scriptsDir, "review-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(resBareNotRun.status, 1);

    // Substantive not_run with separated reason -> accepted
    fs.writeFileSync(
      path.join(tmpDir, "verification", "L1-1.md"),
      "# Verification Report: L1-1\n\n- `md_article_1_ts` [kiểm tĩnh: ts] — not_run: Dòng 1: minh họa (illustrative)\n- `plan_v1` [Tầng 2] — not_run: Cần API key trả phí OpenAI\n",
    );
    const resSubstantive = run(`node ${path.join(scriptsDir, "review-lint.mjs")} ${tmpDir} L1-1`);
    assert.equal(resSubstantive.status, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
