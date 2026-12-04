// .claude/skills/course-author/test/import-local-and-report.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { generateRunReport, sanitizeReport } from "../scripts/run-report.mjs";
import { getCourseStatus } from "../scripts/course-status-lib.mjs";
import {
  filterCurriculumByProducedPhases,
  planPhasedImport,
  resolveLocalSupabaseServiceKey,
  resolveSupabaseCliCandidates,
} from "../scripts/import-plan-lib.mjs";
import { listGatedArtifacts, recordArtifacts } from "../scripts/provenance-lib.mjs";

// Fixture ghi tay thay cho output của cm: ghi provenance như cm để import-local không chặn.
function recordFixtureProvenance(dir) {
  recordArtifacts(dir, listGatedArtifacts(dir), { source: "cm", step: "fixture" });
}

const IMPORT_SCRIPT = path.resolve(".claude/skills/course-author/scripts/import-local.ts");

const STANDARD_CHECKS = [
  { criterion: "factual_accuracy", result: "pass", basis: "đạt chuẩn" },
  { criterion: "tool_versions", result: "pass", basis: "đạt chuẩn" },
  { criterion: "outcome_and_level", result: "pass", basis: "đạt chuẩn" },
  { criterion: "lesson_flow", result: "pass", basis: "đạt chuẩn" },
  { criterion: "learnability", result: "pass", basis: "đạt chuẩn" },
  { criterion: "verification", result: "pass", basis: "đạt chuẩn" },
  { criterion: "diagrams", result: "pass", basis: "đạt chuẩn" },
  { criterion: "language", result: "pass", basis: "đạt chuẩn" },
  { criterion: "tone_and_flow", result: "pass", basis: "đạt chuẩn" },
];

function createFixture(targetDir, { l2Verdict = "pass", l2Cycles = 1 } = {}) {
  fs.mkdirSync(path.join(targetDir, "lessons"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "verification"), { recursive: true });

  fs.writeFileSync(
    path.join(targetDir, "brief.json"),
    JSON.stringify({
      slug: "fixture-course",
      title: "Khóa Thử Nghiệm",
      topic: "Kiến trúc hệ thống",
      audience: "Kỹ sư",
      level: "beginner",
    })
  );

  fs.writeFileSync(
    path.join(targetDir, "curriculum.json"),
    JSON.stringify({
      modules: [
        {
          module_id: "M1",
          title: "Module 1",
          description: "Mô tả module 1",
          lessons: [
            { lesson_id: "L1", title: "Bài 1 Đạt", type: "article" },
            { lesson_id: "L2", title: "Bài 2 Đánh Giá", type: "article" },
          ],
        },
      ],
    })
  );

  fs.writeFileSync(
    path.join(targetDir, "final_assignment.json"),
    JSON.stringify({
      title: "Bài tập cuối khóa",
      description: "Mô tả bài tập",
      instructions: "Hướng dẫn nộp bài",
      fields: ["github_url"],
    })
  );

  // L1: Luôn pass
  fs.writeFileSync(
    path.join(targetDir, "lessons", "L1.json"),
    JSON.stringify({
      lesson_id: "L1",
      title: "Bài 1 Đạt",
      short_description: "Mô tả bài học đầu tiên",
      article: { description_markdown: "Nội dung bài học số 1 không chứa code." },
    })
  );
  fs.writeFileSync(path.join(targetDir, "verification", "L1.md"), "# Verification L1\nĐầy đủ tiêu chí.");
  fs.writeFileSync(
    path.join(targetDir, "reviews", "L1.json"),
    JSON.stringify({ verdict: "pass", checks: STANDARD_CHECKS, issues: [] })
  );

  // L2: Có thể pass hoặc revise ở vòng 3
  fs.writeFileSync(
    path.join(targetDir, "lessons", "L2.json"),
    JSON.stringify({
      lesson_id: "L2",
      title: "Bài 2 Đánh Giá",
      short_description: "Mô tả bài học cần đánh giá",
      article: { description_markdown: "Nội dung bài học số 2 cần kiểm duyệt." },
    })
  );
  fs.writeFileSync(path.join(targetDir, "verification", "L2.md"), "# Verification L2\nĐầy đủ tiêu chí.");

  if (l2Verdict === "pass") {
    fs.writeFileSync(
      path.join(targetDir, "reviews", "L2.json"),
      JSON.stringify({ verdict: "pass", checks: STANDARD_CHECKS, issues: [] })
    );
  } else {
    fs.writeFileSync(
      path.join(targetDir, "reviews", "L2.json"),
      JSON.stringify({
        verdict: l2Verdict,
        checks: STANDARD_CHECKS,
        issues: [{ category: "factual_accuracy", severity: "blocking", rule_ref: "roles/05-lesson/common.md: đối chiếu nguồn", description: "Sai kiến thức kỹ thuật" }],
      })
    );
  }

  if (l2Cycles > 1) {
    const logs = [];
    for (let i = 0; i < l2Cycles; i++) {
      logs.push(JSON.stringify({ step: 6, lesson_id: "L2", event: "end" }));
    }
    fs.writeFileSync(path.join(targetDir, "run-log.jsonl"), logs.join("\n"));
  }
}

test("App export writes a repeatable typed bundle without resolving or writing a local course ID", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-course-export-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  createFixture(dir);
  recordFixtureProvenance(dir);
  const exportCourse = () => execFileSync(
    "deno", ["run", "-A", "--no-config", IMPORT_SCRIPT, dir, "--export-bundle"], { encoding: "utf8" },
  );
  const first = exportCourse();
  const bundle = JSON.parse(fs.readFileSync(path.join(dir, "app-import.json"), "utf8"));
  assert.match(bundle.source_id, /^[a-f0-9-]{36}$/);
  assert.equal(bundle.phases[0].id, "complete");
  assert.deepEqual(bundle.phases[0].lessons.map((lesson) => lesson.id), ["L1", "L2"]);
  assert.deepEqual(bundle.course.final_assignment_fields, ["github_url"]);
  assert.equal(fs.existsSync(path.join(dir, "course_id.txt")), false);
  assert.equal(exportCourse(), first);
});

test("App export keeps sort order fixed when an earlier phase closes later", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "app-course-export-phase-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  createFixture(dir);
  const write = (file, data) => fs.writeFileSync(path.join(dir, file), JSON.stringify(data));
  const { modules: [module] } = JSON.parse(fs.readFileSync(path.join(dir, "curriculum.json"), "utf8"));
  const [first, later] = module.lessons;
  const modules = [
    { ...module, phase_id: "first", lessons: [first] },
    { ...module, module_id: "M2", phase_id: "later", lessons: [later] },
  ];
  fs.mkdirSync(path.join(dir, "curriculum"));
  write("curriculum.json", { modules, outcomes: [] });
  write("curriculum/first.json", { outcomes: [] });
  write("curriculum/later.json", { outcomes: [] });
  write("handoff.json", { cover_label: "COURSE IMPORT", phases: [{ id: "first" }, { id: "later" }] });
  recordFixtureProvenance(dir);
  const exportCourse = (produced_phases) => {
    write("phase-state.json", { produced_phases });
    execFileSync("deno", ["run", "-A", "--no-config", IMPORT_SCRIPT, dir, "--export-bundle"]);
    return JSON.parse(fs.readFileSync(path.join(dir, "app-import.json"), "utf8"));
  };
  const partial = exportCourse(["later"]);
  const complete = exportCourse(["later", "first"]);
  assert.deepEqual(complete.phases.map((phase) => phase.id), ["first", "later"]);
  assert.equal(complete.phases[1].sections[0].sort_order, partial.phases[0].sections[0].sort_order);
  assert.equal(complete.phases[1].lessons[0].sort_order, partial.phases[0].lessons[0].sort_order);
  assert.ok(complete.phases[0].lessons[0].sort_order < complete.phases[1].lessons[0].sort_order);
});

test("import-local: V-09 - tự nhận diện bài kẹt khi KHÔNG truyền cờ --stuck-lessons và giữ nguyên khi mọi bài pass", () => {
  // Case A: Fixture có 1 bài pass (L1) và 1 bài revise ở vòng 3 (L2) -> KHÔNG truyền --stuck-lessons
  const tmpStuck = fs.mkdtempSync(path.join(os.tmpdir(), "v09-stuck-"));
  try {
    createFixture(tmpStuck, { l2Verdict: "revise", l2Cycles: 3 });

    recordFixtureProvenance(tmpStuck);
    const outStuck = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpStuck, "--dry-run"],
      { encoding: "utf8" }
    );

    // Bài L2 kẹt: published = false
    assert.match(
      outStuck,
      /'L2','M1',\d+,'\{.*?\}'::jsonb,false\)/,
      "Bài L2 bị kẹt quá trần phải tự động có published = false"
    );

    // Bài L1 đạt: published = true
    assert.match(
      outStuck,
      /'L1','M1',\d+,'\{.*?\}'::jsonb,true\)/,
      "Bài L1 đạt phải có published = true"
    );

    // Khóa có is_updating: true trong data
    assert.match(
      outStuck,
      /"is_updating":\s*true/,
      "Khóa có bài kẹt phải có is_updating = true trong data"
    );

    // Khóa vẫn published = true do còn bài L1
    assert.match(
      outStuck,
      /INSERT INTO public\.courses \(.*?\) VALUES \('.*?','.*?',true,/,
      "Khóa còn bài không kẹt vẫn có published = true"
    );
  } finally {
    fs.rmSync(tmpStuck, { recursive: true, force: true });
  }

  // Case B: Fixture mọi bài pass -> SQL như cũ (không is_updating, mọi bài published = true)
  const tmpPass = fs.mkdtempSync(path.join(os.tmpdir(), "v09-pass-"));
  try {
    createFixture(tmpPass, { l2Verdict: "pass", l2Cycles: 1 });

    recordFixtureProvenance(tmpPass);
    const outPass = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpPass, "--dry-run"],
      { encoding: "utf8" }
    );

    assert.match(
      outPass,
      /'L1','M1',\d+,'\{.*?\}'::jsonb,true\)/,
      "Khi mọi bài pass, L1 có published = true"
    );
    assert.match(
      outPass,
      /'L2','M1',\d+,'\{.*?\}'::jsonb,true\)/,
      "Khi mọi bài pass, L2 có published = true"
    );
    assert.doesNotMatch(
      outPass,
      /"is_updating":\s*true/,
      "Khi mọi bài pass, khóa không có is_updating"
    );
    assert.match(
      outPass,
      /INSERT INTO public\.courses \(.*?\) VALUES \('.*?','.*?',true,/,
      "Khóa mọi bài pass có published = true"
    );
  } finally {
    fs.rmSync(tmpPass, { recursive: true, force: true });
  }

  // Case C: Cờ --stuck-lessons nếu truyền thì cộng thêm vào danh sách bài kẹt
  const tmpUnion = fs.mkdtempSync(path.join(os.tmpdir(), "v09-union-"));
  try {
    createFixture(tmpUnion, { l2Verdict: "revise", l2Cycles: 3 });

    // L2 đã tự động kẹt; truyền thêm --stuck-lessons=L1 -> cả 2 bài đều kẹt -> courses.published = false
    recordFixtureProvenance(tmpUnion);
    const outUnion = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpUnion, "--dry-run", "--stuck-lessons=L1"],
      { encoding: "utf8" }
    );

    assert.match(
      outUnion,
      /'L1','M1',\d+,'\{.*?\}'::jsonb,false\)/,
      "L1 được cộng thêm qua cờ CLI nên có published = false"
    );
    assert.match(
      outUnion,
      /'L2','M1',\d+,'\{.*?\}'::jsonb,false\)/,
      "L2 tự động kẹt nên vẫn có published = false"
    );
    assert.match(
      outUnion,
      /INSERT INTO public\.courses \(.*?\) VALUES \('.*?','.*?',false,/,
      "Mọi bài đều kẹt thì courses.published phải là false"
    );
  } finally {
    fs.rmSync(tmpUnion, { recursive: true, force: true });
  }
});

test("import-local: V-12 - reviews/ có file JSON hỏng -> import thoát mã khác 0, không in SQL", () => {
  const tmpBadJson = fs.mkdtempSync(path.join(os.tmpdir(), "v12-bad-json-"));
  try {
    createFixture(tmpBadJson, { l2Verdict: "pass" });

    // Ghi đè file reviews/L2.json với JSON hỏng cú pháp
    fs.writeFileSync(path.join(tmpBadJson, "reviews", "L2.json"), '{"verdict": "pass", INVALID_SYNTAX');

    recordFixtureProvenance(tmpBadJson);
    assert.throws(
      () => {
        execFileSync(
          "deno",
          ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpBadJson, "--dry-run"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        );
      },
      (err) => {
        assert.notEqual(err.status, 0);
        const stderr = (err.stderr ?? "").toString();
        const stdout = (err.stdout ?? "").toString();
        // Không in SQL
        assert.ok(!stdout.includes("INSERT INTO public.courses"));
        assert.ok(!stdout.includes("BEGIN;"));
        // Thông báo nêu nguyên nhân
        assert.ok(
          stderr.includes("lỗi cú pháp JSON") ||
            stderr.includes("không hợp lệ") ||
            stdout.includes("lỗi cú pháp JSON") ||
            stdout.includes("không hợp lệ")
        );
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpBadJson, { recursive: true, force: true });
  }
});

test("course-status: V-12 - lint script giả crash -> getCourseStatus ném lỗi kèm tên script", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "v12-crash-course-"));
  const tmpFakeScripts = fs.mkdtempSync(path.join(os.tmpdir(), "v12-fake-scripts-"));
  try {
    createFixture(tmpDir, { l2Verdict: "pass" });

    // Tạo script lesson-lint.mjs giả lập crash (ném lỗi trước khi in bất kỳ dòng <id>: ...)
    fs.writeFileSync(
      path.join(tmpFakeScripts, "lesson-lint.mjs"),
      'console.error("SyntaxError: Unexpected token in runtime"); process.exit(2);'
    );
    // review-lint.mjs bình thường
    fs.writeFileSync(path.join(tmpFakeScripts, "review-lint.mjs"), "process.exit(0);");

    assert.throws(
      () => {
        getCourseStatus(tmpDir, { scriptsDir: tmpFakeScripts });
      },
      (err) => {
        assert.match(err.message, /lesson-lint\.mjs/);
        assert.match(err.message, /thất bại/);
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    fs.rmSync(tmpFakeScripts, { recursive: true, force: true });
  }
});

test("import-local: V-12 - thư mục chưa có curriculum.json -> import dừng với thông báo rõ ràng", () => {
  const tmpNoCurr = fs.mkdtempSync(path.join(os.tmpdir(), "v12-no-curr-"));
  try {
    fs.writeFileSync(
      path.join(tmpNoCurr, "brief.json"),
      JSON.stringify({ slug: "no-curr", title: "Khóa thiếu curriculum" })
    );

    assert.throws(
      () => {
        execFileSync(
          "deno",
          ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpNoCurr, "--dry-run"],
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
        );
      },
      (err) => {
        assert.notEqual(err.status, 0);
        const stderr = (err.stderr ?? "").toString();
        const stdout = (err.stdout ?? "").toString();
        assert.ok(!stdout.includes("INSERT INTO public.courses"));
        assert.ok(stderr.includes("curriculum.json") || stdout.includes("curriculum.json"));
        return true;
      }
    );
  } finally {
    fs.rmSync(tmpNoCurr, { recursive: true, force: true });
  }
});

test("run-report: AC7 - mẫu run-report.md có đủ mục A6 và không chứa service key", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "report-test-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "reviews"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "verification"), { recursive: true });

    // Mock handoff
    fs.writeFileSync(
      path.join(tmpDir, "handoff.json"),
      JSON.stringify(
        {
          slug: "c-report-test",
          title: "Khóa Báo Cáo",
          map: "path-report-test",
          level: "beginner",
        },
        null,
        2
      )
    );

    // Mock curriculum
    fs.writeFileSync(
      path.join(tmpDir, "curriculum.json"),
      JSON.stringify(
        {
          modules: [
            {
              module_id: "M1",
              title: "Module 1",
              lessons: [
                { lesson_id: "L1-1", title: "Bài 1", type: "article" },
                { lesson_id: "L1-2", title: "Bài 2", type: "quiz" },
              ],
            },
          ],
        },
        null,
        2
      )
    );

    // Mock review (L1-2 bị kẹt)
    fs.writeFileSync(
      path.join(tmpDir, "reviews", "L1-2.json"),
      JSON.stringify(
        {
          verdict: "needs_fix",
          issues: [{ severity: "blocking", rule_ref: "roles/05-lesson/quiz.md: một đáp án đúng", summary: "Câu hỏi quiz sai đáp án" }],
        },
        null,
        2
      )
    );

    // Mock verification (L1-1 có not_run)
    fs.writeFileSync(
      path.join(tmpDir, "verification", "L1-1.md"),
      `
# Verification L1-1
- not_run: Cần ví testnet có số dư thật
`
    );

    // Mock research có open_questions
    fs.writeFileSync(
      path.join(tmpDir, "research.json"),
      JSON.stringify(
        {
          open_questions: ["Cần kiểm chứng phí gas trung bình trên Sepolia"],
        },
        null,
        2
      )
    );

    // Sinh báo cáo
    const { reportPath, content } = generateRunReport(tmpDir, {
      rank: 1,
      gateResult: "ĐẠT (Qua cả 6 Gate)",
      coordinatorModel: "claude-3-7-sonnet",
      defaultChildModelNotice: true,
      importResult: {
        course_id: "test-uuid-1234",
        published: true,
        lessons_published: 1,
        lessons_stuck: 1,
        is_updating: true,
      },
    });

    assert.ok(fs.existsSync(reportPath), "Phải ghi file run-report.md");

    // Kiểm tra đầy đủ các mục A6 & W1:
    assert.ok(content.includes("Khóa đã chọn & Rank") && content.includes("Rank 1"));
    assert.ok(content.includes("path-report-test"));
    assert.ok(content.includes("ĐẠT (Qua cả 6 Gate)"));
    assert.ok(content.includes("Model Coordinator") && content.includes("claude-3-7-sonnet"));
    assert.ok(content.includes("Ghi chú Model Child") && content.includes("toàn bộ child chạy bằng model mặc định"));
    assert.ok(content.includes("M1: Module 1"));
    assert.ok(content.includes("L1-1"));
    assert.ok(content.includes("L1-2"));
    assert.ok(content.includes("L1-2") && content.includes("Câu hỏi quiz sai đáp án"));
    assert.ok(content.includes("not_run") && content.includes("Cần ví testnet"));
    assert.ok(content.includes("open_questions") && content.includes("Cần kiểm chứng phí gas"));
    assert.ok(content.includes("Course ID") && content.includes("test-uuid-1234"));
    assert.ok(content.includes("Số bài publish") && content.includes("1"));
    assert.ok(content.includes("Số bài không publish") && content.includes("1"));
    assert.ok(content.includes("is_updating") && content.includes("true"));

    // Tuyệt đối không chứa service key hoặc chuỗi giống key JWT
    assert.doesNotMatch(content, /eyJ[a-zA-Z0-9_\-]{20,}\.[a-zA-Z0-9_\-]{20,}/);
    assert.doesNotMatch(content, /service_role\s*key\s*[:=]/i);

    // Kiểm tra sanitizeReport ném lỗi khi cố ý nhét service key JWT
    const fakeKey =
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJyb2xlIjoic2VydmljZV9yb2xlIn0.abcdefghijklmnopqrstuvwxyz1234567890";
    assert.throws(() => sanitizeReport(`Báo cáo có key: ${fakeKey}`), /Báo cáo vi phạm bảo mật/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

function createMultiModuleFixture(
  targetDir,
  {
    stuckLessonIds = [],
    l24Markdown = "Nội dung bài học tổng kết chuyên đề",
    l21Markdown = "Nội dung thực hành Part B",
  } = {}
) {
  fs.mkdirSync(path.join(targetDir, "lessons"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "reviews"), { recursive: true });
  fs.mkdirSync(path.join(targetDir, "verification"), { recursive: true });

  fs.writeFileSync(
    path.join(targetDir, "brief.json"),
    JSON.stringify({
      slug: "w2-fixture-course",
      title: "Khóa Kiểm Thử W2",
      topic: "Đồng bộ nhãn Part và Bài",
      audience: "Kỹ sư",
      level: "intermediate",
    })
  );

  fs.writeFileSync(
    path.join(targetDir, "curriculum.json"),
    JSON.stringify({
      outcomes: [
        { outcome_id: "O1", text: "Nắm vững Part B bài 2", check_lesson_ids: ["L2-2"] },
        { outcome_id: "O2", text: "Nắm vững Part B bài 1", check_lesson_ids: ["L2-1"] },
      ],
      modules: [
        {
          module_id: "M1",
          title: "Part A: Nhập môn",
          description: "Mô tả Part A",
          lessons: [
            { lesson_id: "L1-1", title: "Khái niệm mở đầu", type: "article" },
            { lesson_id: "L1-2", title: "Cơ sở thực thi", type: "article" },
          ],
        },
        {
          module_id: "M2",
          title: "Part B: Nâng cao",
          description: "Mô tả Part B",
          lessons: [
            { lesson_id: "L2-1", title: "Thực hành nền tảng", type: "article" },
            { lesson_id: "L2-2", title: "Kỹ thuật nâng cao", type: "article" },
            { lesson_id: "L2-3", title: "Tối ưu hóa hệ thống", type: "article" },
            { lesson_id: "L2-4", title: "Tổng kết chuyên đề", type: "article" },
          ],
        },
      ],
    })
  );

  fs.writeFileSync(
    path.join(targetDir, "final_assignment.json"),
    JSON.stringify({
      title: "Bài tập cuối khóa",
      description: "Mô tả bài tập",
      instructions: "Hướng dẫn nộp bài",
      fields: ["github_url"],
    })
  );

  const lessons = [
    { id: "L1-1", title: "Khái niệm mở đầu", md: "Nội dung khái niệm mở đầu không có code." },
    { id: "L1-2", title: "Cơ sở thực thi", md: "Nội dung cơ sở thực thi không có code." },
    { id: "L2-1", title: "Thực hành nền tảng", md: l21Markdown },
    { id: "L2-2", title: "Kỹ thuật nâng cao", md: "Nội dung kỹ thuật nâng cao không có code." },
    { id: "L2-3", title: "Tối ưu hóa hệ thống", md: "Nội dung tối ưu hóa không có code." },
    { id: "L2-4", title: "Tổng kết chuyên đề", md: l24Markdown },
  ];

  for (const les of lessons) {
    fs.writeFileSync(
      path.join(targetDir, "lessons", `${les.id}.json`),
      JSON.stringify({
        lesson_id: les.id,
        title: les.title,
        short_description: `Mô tả bài học về ${les.title}`,
        article: { description_markdown: les.md },
      })
    );
    fs.writeFileSync(path.join(targetDir, "verification", `${les.id}.md`), `# Verification ${les.id}\nĐạt.`);

    const isStuck = stuckLessonIds.includes(les.id);
    if (isStuck) {
      fs.writeFileSync(
        path.join(targetDir, "reviews", `${les.id}.json`),
        JSON.stringify({
          verdict: "needs_fix",
          checks: STANDARD_CHECKS,
          issues: [
            {
              category: "factual_accuracy",
              severity: "blocking",
              rule_ref: "roles/05-lesson/common.md: đối chiếu nguồn",
              summary: "Lỗi nghiêm trọng",
              location: "Đoạn 1",
              problem: "Sai kiến thức kỹ thuật",
              fix: "Sửa lại kiến thức",
            },
          ],
        })
      );
      const logs = [
        JSON.stringify({ step: 6, lesson_id: les.id, event: "end" }),
        JSON.stringify({ step: 6, lesson_id: les.id, event: "end" }),
        JSON.stringify({ step: 6, lesson_id: les.id, event: "end" }),
      ];
      fs.appendFileSync(path.join(targetDir, "run-log.jsonl"), logs.join("\n") + "\n");
    } else {
      fs.writeFileSync(
        path.join(targetDir, "reviews", `${les.id}.json`),
        JSON.stringify({ verdict: "pass", checks: STANDARD_CHECKS, issues: [] })
      );
    }
  }
}

test("import-local: W2 - Bài 2 Part B kẹt -> bài khác có 'Part B, Bài 3' đổi thành 'Part B, Bài 2'", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w2-single-"));
  try {
    createMultiModuleFixture(tmpDir, {
      stuckLessonIds: ["L2-2"],
      l24Markdown: "Xem thêm tại Part B, Bài 3 để hiểu rõ chi tiết.",
    });

    recordFixtureProvenance(tmpDir);
    const out = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpDir, "--dry-run"],
      { encoding: "utf8" }
    );

    // Bài L2-2 bị kẹt: published = false
    assert.match(out, /'L2-2','M2',\d+,'\{.*?\}'::jsonb,false\)/);
    // Bài L2-4 được publish và tham chiếu đã đổi thành "Part B, Bài 2"
    assert.ok(out.includes("Xem thêm tại Part B, Bài 2 để hiểu rõ chi tiết."));
    assert.ok(!out.includes("Part B, Bài 3"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("import-local: W2 - Dạng gộp 'Part B (Bài 1, Bài 3)' đổi thành 'Part B (Bài 1, Bài 2)'", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w2-group-"));
  try {
    createMultiModuleFixture(tmpDir, {
      stuckLessonIds: ["L2-2"],
      l24Markdown: "Ôn lại kiến thức tại Part B (Bài 1, Bài 3) trước khi làm bài tập.",
    });

    recordFixtureProvenance(tmpDir);
    const out = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpDir, "--dry-run"],
      { encoding: "utf8" }
    );

    assert.ok(out.includes("Part B (Bài 1, Bài 2)"));
    assert.ok(!out.includes("Part B (Bài 1, Bài 3)"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("import-local: W2 - Bài có 'Part B, Bài 2' (trỏ bài kẹt) -> bài đó cũng thành kẹt (published = false)", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w2-cascade-"));
  try {
    createMultiModuleFixture(tmpDir, {
      stuckLessonIds: ["L2-2"],
      l24Markdown: "Như đã chứng minh ở Part B, Bài 2, kết quả là hoàn toàn chính xác.",
    });

    recordFixtureProvenance(tmpDir);
    const out = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpDir, "--dry-run"],
      { encoding: "utf8" }
    );

    // L2-2 kẹt do review
    assert.match(out, /'L2-2','M2',\d+,'\{.*?\}'::jsonb,false\)/);
    // L2-4 kẹt do lan truyền (tham chiếu tới L2-2)
    assert.match(out, /'L2-4','M2',\d+,'\{.*?\}'::jsonb,false\)/);
    // L2-1 và L2-3 không tham chiếu bài kẹt -> published = true
    assert.match(out, /'L2-1','M2',\d+,'\{.*?\}'::jsonb,true\)/);
    assert.match(out, /'L2-3','M2',\d+,'\{.*?\}'::jsonb,true\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("import-local: W2 - Toàn bộ Part A kẹt -> nhãn 'Part B' trong bài publish đổi thành 'Part A'", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w2-part-shift-"));
  try {
    createMultiModuleFixture(tmpDir, {
      stuckLessonIds: ["L1-1", "L1-2"],
      l21Markdown: "Chào mừng các bạn đến với Part B của khóa học.",
    });

    recordFixtureProvenance(tmpDir);
    const out = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpDir, "--dry-run"],
      { encoding: "utf8" }
    );

    // Part A đều kẹt (published = false)
    assert.match(out, /'L1-1','M1',\d+,'\{.*?\}'::jsonb,false\)/);
    assert.match(out, /'L1-2','M1',\d+,'\{.*?\}'::jsonb,false\)/);

    // L2-1 được publish và Part B được đổi thành Part A
    assert.match(out, /'L2-1','M2',\d+,'\{.*?\}'::jsonb,true\)/);
    assert.ok(out.includes("Chào mừng các bạn đến với Part A của khóa học."));

    // Tiêu đề module M2 trong course_sections cũng đổi thành "Part A: Nâng cao"
    assert.ok(out.includes("Part A: Nâng cao"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("import-local: W2 - Không bài kẹt -> SQL giống hệt trước, giữ nguyên nhãn gốc", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w2-all-pass-"));
  try {
    createMultiModuleFixture(tmpDir, {
      stuckLessonIds: [],
      l24Markdown: "Tham khảo Part B (Bài 1, Bài 3) và Part B, Bài 3 trong Part B.",
    });

    recordFixtureProvenance(tmpDir);
    const out = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpDir, "--dry-run"],
      { encoding: "utf8" }
    );

    // Mọi bài published = true
    assert.match(out, /'L1-1','M1',\d+,'\{.*?\}'::jsonb,true\)/);
    assert.match(out, /'L1-2','M1',\d+,'\{.*?\}'::jsonb,true\)/);
    assert.match(out, /'L2-1','M2',\d+,'\{.*?\}'::jsonb,true\)/);
    assert.match(out, /'L2-2','M2',\d+,'\{.*?\}'::jsonb,true\)/);
    assert.match(out, /'L2-3','M2',\d+,'\{.*?\}'::jsonb,true\)/);
    assert.match(out, /'L2-4','M2',\d+,'\{.*?\}'::jsonb,true\)/);

    // Không có cờ is_updating
    assert.doesNotMatch(out, /"is_updating":\s*true/);

    // SQL giữ nguyên vẹn nội dung
    assert.ok(out.includes("Tham khảo Part B (Bài 1, Bài 3) và Part B, Bài 3 trong Part B."));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("import-local & run-report: W2 - Outcome có check_lesson_ids toàn bài kẹt ghi nhận vào unverified_outcomes và report", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "w2-unverified-outcome-"));
  try {
    createMultiModuleFixture(tmpDir, {
      stuckLessonIds: ["L2-2"],
    });

    recordFixtureProvenance(tmpDir);
    const out = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpDir, "--dry-run"],
      { encoding: "utf8" }
    );

    // Summary JSON có unverified_outcomes chứa O1
    const summaryMatch = out.match(/\{[\s\S]*?"dry_run":\s*true[\s\S]*?\n\}/);
    assert.ok(summaryMatch, "Phải xuất JSON summary");
    const summary = JSON.parse(summaryMatch[0]);
    assert.ok(Array.isArray(summary.unverified_outcomes));
    assert.equal(summary.unverified_outcomes.length, 1);
    assert.equal(summary.unverified_outcomes[0], "O1");

    // Sinh báo cáo run-report.md
    const { reportPath, content } = generateRunReport(tmpDir, {
      importResult: summary,
    });
    assert.ok(fs.existsSync(reportPath));
    assert.ok(content.includes("Mục tiêu học tập mất bài kiểm chứng (Unverified Outcomes)"));
    assert.ok(content.includes("O1"));
    assert.ok(content.includes("Nắm vững Part B bài 2"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T4-E1 & D3: run-report tách riêng Code chưa kiểm chứng tĩnh, Bước Tầng 2 not_run, not_run chưa phân loại; code_exercise not_run pass đạt", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "t4-report-split-"));
  try {
    fs.mkdirSync(path.join(tmpDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "reviews"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "verification"), { recursive: true });

    fs.writeFileSync(
      path.join(tmpDir, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            title: "Module 1",
            lessons: [
              { lesson_id: "L1-1", title: "Solidity contract", type: "code_exercise" },
              { lesson_id: "L1-2", title: "Bài cũ", type: "article" },
            ],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-1.json"),
      JSON.stringify({
        lesson_id: "L1-1",
        title: "Solidity contract",
        code: { mode: "fill", language: "solidity", starter_source: "contract {{blank:b1}} {}", reference_solution: "contract A {}", blanks: [{ id: "b1", accepted_answers: ["A"] }], tests: [] },
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-2.json"),
      JSON.stringify({ lesson_id: "L1-2", title: "Bài cũ", article: { description_markdown: "Bạn đọc." } }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "reviews", "L1-1.json"),
      JSON.stringify({
        verdict: "pass",
        checks: [
          "factual_accuracy",
          "tool_versions",
          "outcome_and_level",
          "lesson_flow",
          "answers",
          "verification",
          "language",
          "tone_and_flow",
        ].map((criterion) => ({ criterion, result: criterion === "verification" ? "unverified" : "ok" })),
        issues: [],
      }),
    );
    fs.writeFileSync(
      path.join(tmpDir, "reviews", "L1-2.json"),
      JSON.stringify({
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
        ].map((criterion) => ({ criterion, result: criterion === "verification" ? "unverified" : "ok" })),
        issues: [],
      }),
    );

    // L1-1 có đồng thời not_run Tầng 1 ([kiểm tĩnh: solidity]) và not_run Tầng 2 ([Tầng 2] + ## Tầng 2)
    fs.writeFileSync(
      path.join(tmpDir, "verification", "L1-1.md"),
      [
        "# Verification Report: L1-1",
        "",
        "## Tier-1 Checks",
        "- `tier1_reference_compile` [kiểm tĩnh: solidity] — not_run: Chưa hỗ trợ kiểm chứng tĩnh cho ngôn ngữ 'solidity'.",
        "- `plan_v2` [Tầng 2] — not_run: Cần ví testnet thật",
        "",
        "## Tầng 2",
        "- `v3` — not_run: Mạng testnet không khả dụng",
      ].join("\n"),
    );
    // L1-2 file verification cũ không nhãn
    fs.writeFileSync(
      path.join(tmpDir, "verification", "L1-2.md"),
      "# Verification L1-2\n- not_run: Lý do cũ không nhãn\n",
    );

    const statusOut = execFileSync(
      "node",
      [path.join(path.dirname(IMPORT_SCRIPT), "course-status.mjs"), tmpDir, "--json"],
      { encoding: "utf8" },
    );
    const statusData = JSON.parse(statusOut);
    assert.equal(statusData.lessons.find((l) => l.lesson_id === "L1-1").status, "đạt");

    const { content } = generateRunReport(tmpDir);
    const sec4Start = content.indexOf("## 4. Code chưa kiểm chứng tĩnh");
    const sec5Start = content.indexOf("## 5. Bước Tầng 2 not_run");
    const sec6Start = content.indexOf("## 6. not_run chưa phân loại");
    const sec7Start = content.indexOf("## 7.");
    assert.ok(sec4Start >= 0 && sec5Start > sec4Start && sec6Start > sec5Start && sec7Start > sec6Start);

    const sec4 = content.slice(sec4Start, sec5Start);
    const sec5 = content.slice(sec5Start, sec6Start);
    const sec6 = content.slice(sec6Start, sec7Start);

    assert.ok(sec4.includes("L1-1") && sec4.includes("tier1_reference_compile") && sec4.includes("solidity"));
    assert.ok(!sec4.includes("Cần ví testnet"));
    assert.ok(sec5.includes("Cần ví testnet thật"));
    assert.ok(sec5.includes("Mạng testnet không khả dụng"));
    assert.ok(sec6.includes("L1-2") && sec6.includes("Lý do cũ không nhãn"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("T7: planPhasedImport & filterCurriculumByProducedPhases xử lý đủ các edge case phased import", () => {
  const handoffPhases = [
    { id: "p1", title: "Phase 1" },
    { id: "p2", title: "Phase 2" },
    { id: "p3", title: "Phase 3" },
  ];
  const brief = { slug: "phased-course", title: "Phased" };
  const courseId = "22222222-2222-4222-8222-222222222222";

  const fullCurriculumWithDraftP3 = {
    outcomes: [
      { outcome_id: "O1", text: "Out 1", check_lesson_ids: ["L1-1"] },
      { outcome_id: "O2", text: "Out 2", check_lesson_ids: ["L2-1"] },
      { outcome_id: "O3", text: "Out 3", check_lesson_ids: ["L3-1"] },
      { outcome_id: "O4", text: "Out 4", check_lesson_ids: ["L4-1"] },
    ],
    modules: [
      {
        module_id: "M1",
        phase_id: "p1",
        title: "Part A: Nhập môn",
        description: "Mô tả Part A",
        lessons: [{ lesson_id: "L1-1", title: "L1-1", type: "article" }],
      },
      {
        module_id: "M2",
        phase_id: "p1",
        title: "Part B: Cốt lõi",
        description: "Mô tả Part B",
        lessons: [
          { lesson_id: "L2-1", title: "L2-1", type: "article" },
          { lesson_id: "L2-2", title: "L2-2", type: "article" },
        ],
      },
      {
        module_id: "M3",
        phase_id: "p2",
        title: "Part C: Thực chiến",
        description: "Mô tả Part C",
        lessons: [{ lesson_id: "L3-1", title: "L3-1", type: "article" }],
      },
      {
        module_id: "M4",
        phase_id: "p3",
        title: "Part D: Đang làm dở",
        description: "Chưa chốt",
        lessons: [{ lesson_id: "L4-1", title: "L4-1", type: "article" }],
      },
    ],
  };

  const outcomesByPhase = {
    p1: [{ outcome_id: "O1", text: "Out 1", check_lesson_ids: ["L1-1"] }],
    p2: [{ outcome_id: "O2", text: "Out 2", check_lesson_ids: ["L3-1"] }],
    p3: [{ outcome_id: "O3", text: "Out 3", check_lesson_ids: ["L4-1"] }],
  };

  const rawLessons = new Map([
    ["L1-1", { lesson_id: "L1-1", article: { description_markdown: "Nội dung kẹt ở M1." } }],
    ["L2-1", { lesson_id: "L2-1", article: { description_markdown: "Chào mừng đến Part B." } }],
    ["L2-2", { lesson_id: "L2-2", article: { description_markdown: "Kẹt riêng bài L2-2." } }],
    ["L3-1", { lesson_id: "L3-1", article: { description_markdown: "Ôn lại Part B, Bài 1 và cả Part C." } }],
    ["L4-1", { lesson_id: "L4-1", article: { description_markdown: "Bài phase 3 đang làm dở." } }],
  ]);

  // 1. Lọc curriculum khi mới chốt p1 (loại bỏ M3 của p2 và M4 của p3)
  const filteredP1 = filterCurriculumByProducedPhases({
    curriculum: fullCurriculumWithDraftP3,
    handoffPhases,
    producedPhases: ["p1"],
    outcomesByPhase,
  });
  assert.equal(filteredP1.isLastPhase, false);
  assert.deepEqual(
    filteredP1.committedCurriculum.modules.map((m) => m.module_id),
    ["M1", "M2"],
  );
  assert.deepEqual(
    filteredP1.committedCurriculum.outcomes.map((o) => o.outcome_id),
    ["O1"],
  );

  // Import lần đầu cho p1: M1 kẹt toàn bộ (L1-1 kẹt) + L2-2 kẹt + L4-1 từ fileStuckIds (phải bị loại vì thuộc p3)
  const plan1 = planPhasedImport({
    committedCurriculum: filteredP1.committedCurriculum,
    committedPhaseIds: filteredP1.committedPhaseIds,
    isLastPhase: false,
    brief,
    courseId,
    hasCourseIdFile: false,
    dbState: { courseBySlug: null, courseById: null, sections: [], lessons: [] },
    fileStuckIds: ["L1-1", "L2-2", "L4-1"],
    rawLessonsMap: rawLessons,
    hasFinalAssignment: false,
  });
  assert.equal(plan1.isFirstImport, true);
  assert.equal(plan1.coursePublished, false);
  assert.equal(plan1.isUpdating, true);
  assert.deepEqual(plan1.importedPhaseIds, []);
  assert.deepEqual(plan1.pendingPhaseIds, ["p1"]);
  assert.equal(plan1.sectionsToInsert.map((s) => s.module_id).join(","), "M1,M2");
  assert.equal(plan1.lessonsToInsert.map((l) => l.lesson_id).join(","), "L1-1,L2-1,L2-2");
  assert.equal(plan1.effectiveStuckSet.has("L4-1"), false);
  assert.equal(plan1.relabelText("Part B"), "Part A"); // M1 kẹt hết -> M2 (Part B) dồn thành Part A

  // 2. Sau khi import p1 xong: DB có M1 (0), M2 (1); L1-1=false, L2-1=true, L2-2=false.
  const dbAfterP1 = {
    courseBySlug: { id: courseId, slug: brief.slug, published: false, data: {} },
    courseById: { id: courseId, slug: brief.slug, published: false, data: {} },
    sections: [
      { id: "M1", sort_order: 0, data: {} },
      { id: "M2", sort_order: 1, data: {} },
    ],
    lessons: [
      { id: "L1-1", section_id: "M1", sort_order: 0, published: false, data: {} },
      { id: "L2-1", section_id: "M2", sort_order: 1, published: true, data: {} },
      { id: "L2-2", section_id: "M2", sort_order: 2, published: false, data: {} },
    ],
  };

  // Chạy lại ngay (chưa chốt p2) -> No-op, kể cả khi file L1-1, L2-2 giờ đã "đạt" (db vẫn false -> vẫn coi là kẹt)
  const noopPlan = planPhasedImport({
    committedCurriculum: filteredP1.committedCurriculum,
    committedPhaseIds: filteredP1.committedPhaseIds,
    isLastPhase: false,
    brief,
    courseId,
    hasCourseIdFile: true,
    dbState: dbAfterP1,
    fileStuckIds: [], // file sạch hoàn toàn nhưng DB vẫn false
    rawLessonsMap: rawLessons,
    hasFinalAssignment: false,
  });
  assert.equal(noopPlan.isNoop, true);
  assert.equal(noopPlan.stuckCount, 2);
  assert.ok(noopPlan.effectiveStuckSet.has("L1-1"));
  assert.ok(noopPlan.effectiveStuckSet.has("L2-2"));

  // 3. Chốt p2 (còn p3 làm dở) -> M4 vẫn bị loại; M3 tiếp nối thành Part B sau Part A của M2
  const filteredP2 = filterCurriculumByProducedPhases({
    curriculum: fullCurriculumWithDraftP3,
    handoffPhases,
    producedPhases: ["p1", "p2"],
    outcomesByPhase,
  });
  const plan2 = planPhasedImport({
    committedCurriculum: filteredP2.committedCurriculum,
    committedPhaseIds: filteredP2.committedPhaseIds,
    isLastPhase: false,
    brief,
    courseId,
    hasCourseIdFile: true,
    dbState: dbAfterP1,
    fileStuckIds: [],
    rawLessonsMap: rawLessons,
    hasFinalAssignment: false,
  });
  assert.equal(plan2.isFirstImport, false);
  assert.equal(plan2.isNoop, false);
  assert.deepEqual(plan2.importedPhaseIds, ["p1"]);
  assert.deepEqual(plan2.pendingPhaseIds, ["p2"]);
  assert.deepEqual(plan2.sectionsToInsert.map((s) => `${s.module_id}:${s.sort_order}`), ["M3:2"]);
  assert.deepEqual(plan2.lessonsToInsert.map((l) => `${l.lesson_id}:${l.sort_order}`), ["L3-1:3"]);
  assert.equal(plan2.relabelText("Ôn Part B và sang Part C"), "Ôn Part A và sang Part B");

  // 4. L3-1 ở phase 2 tham chiếu L2-2 (published=false trong DB) -> L3-1 thành kẹt!
  const refStuckLessons = new Map(rawLessons);
  refStuckLessons.set("L3-1", {
    lesson_id: "L3-1",
    article: { description_markdown: "Nhắc tới Part B, Bài 2 bị kẹt." },
  });
  const plan2Cascade = planPhasedImport({
    committedCurriculum: filteredP2.committedCurriculum,
    committedPhaseIds: filteredP2.committedPhaseIds,
    isLastPhase: false,
    brief,
    courseId,
    hasCourseIdFile: true,
    dbState: dbAfterP1,
    fileStuckIds: [],
    rawLessonsMap: refStuckLessons,
    hasFinalAssignment: false,
  });
  assert.equal(plan2Cascade.effectiveStuckSet.has("L3-1"), true);

  // 5. Phase cuối (p3): thiếu final_assignment -> lỗi; đủ final_assignment và có bài kẹt DB -> published=true, is_updating=true
  const filteredP3 = filterCurriculumByProducedPhases({
    curriculum: fullCurriculumWithDraftP3,
    handoffPhases,
    producedPhases: ["p1", "p2", "p3"],
    outcomesByPhase,
  });
  assert.equal(filteredP3.isLastPhase, true);
  assert.throws(
    () =>
      planPhasedImport({
        committedCurriculum: filteredP3.committedCurriculum,
        committedPhaseIds: filteredP3.committedPhaseIds,
        isLastPhase: true,
        brief,
        courseId,
        hasCourseIdFile: true,
        dbState: dbAfterP1,
        fileStuckIds: [],
        rawLessonsMap: rawLessons,
        hasFinalAssignment: false,
      }),
    /thiếu file final_assignment\.json/,
  );

  const planLastWithStuck = planPhasedImport({
    committedCurriculum: filteredP3.committedCurriculum,
    committedPhaseIds: filteredP3.committedPhaseIds,
    isLastPhase: true,
    brief,
    courseId,
    hasCourseIdFile: true,
    dbState: dbAfterP1,
    fileStuckIds: [],
    rawLessonsMap: rawLessons,
    hasFinalAssignment: true,
  });
  assert.equal(planLastWithStuck.coursePublished, true);
  assert.equal(planLastWithStuck.isUpdating, true);

  // Phase cuối khi mọi bài đều đạt (0 bài kẹt trong DB và file) -> published=true, is_updating=false tường minh
  const cleanDb = {
    ...dbAfterP1,
    lessons: dbAfterP1.lessons.map((l) => ({ ...l, published: true })),
  };
  const planLastClean = planPhasedImport({
    committedCurriculum: filteredP3.committedCurriculum,
    committedPhaseIds: filteredP3.committedPhaseIds,
    isLastPhase: true,
    brief,
    courseId,
    hasCourseIdFile: true,
    dbState: cleanDb,
    fileStuckIds: [],
    rawLessonsMap: rawLessons,
    hasFinalAssignment: true,
  });
  assert.equal(planLastClean.coursePublished, true);
  assert.equal(planLastClean.isUpdating, false);

  // 6. Các lỗi an toàn bắt buộc dừng
  // 6a. Thiếu course_id.txt khi khóa đã tồn tại theo slug
  assert.throws(
    () =>
      planPhasedImport({
        committedCurriculum: filteredP2.committedCurriculum,
        committedPhaseIds: filteredP2.committedPhaseIds,
        isLastPhase: false,
        brief,
        courseId: "99999999-9999-4999-8999-999999999999",
        hasCourseIdFile: false,
        dbState: { courseBySlug: dbAfterP1.courseBySlug, courseById: null, sections: [], lessons: [] },
        fileStuckIds: [],
        rawLessonsMap: rawLessons,
        hasFinalAssignment: false,
      }),
    /thiếu file course_id\.txt/,
  );

  // 6b. Khóa trùng slug nhưng id khác course_id.txt
  assert.throws(
    () =>
      planPhasedImport({
        committedCurriculum: filteredP2.committedCurriculum,
        committedPhaseIds: filteredP2.committedPhaseIds,
        isLastPhase: false,
        brief,
        courseId: "99999999-9999-4999-8999-999999999999",
        hasCourseIdFile: true,
        dbState: { courseBySlug: dbAfterP1.courseBySlug, courseById: null, sections: [], lessons: [] },
        fileStuckIds: [],
        rawLessonsMap: rawLessons,
        hasFinalAssignment: false,
      }),
    /khác course_id\.txt/,
  );

  // 6c. Lệch sort_order trên row cũ
  assert.throws(
    () =>
      planPhasedImport({
        committedCurriculum: filteredP2.committedCurriculum,
        committedPhaseIds: filteredP2.committedPhaseIds,
        isLastPhase: false,
        brief,
        courseId,
        hasCourseIdFile: true,
        dbState: {
          ...dbAfterP1,
          lessons: [
            dbAfterP1.lessons[0],
            { ...dbAfterP1.lessons[1], sort_order: 99 },
            dbAfterP1.lessons[2],
          ],
        },
        fileStuckIds: [],
        rawLessonsMap: rawLessons,
        hasFinalAssignment: false,
      }),
    /L2-1.*lệch sort_order/,
  );

  // 6d. Một phase chỉ có một phần lesson trong DB
  assert.throws(
    () =>
      planPhasedImport({
        committedCurriculum: filteredP2.committedCurriculum,
        committedPhaseIds: filteredP2.committedPhaseIds,
        isLastPhase: false,
        brief,
        courseId,
        hasCourseIdFile: true,
        dbState: {
          ...dbAfterP1,
          lessons: dbAfterP1.lessons.slice(0, 2), // thiếu L2-2 của p1
        },
        fileStuckIds: [],
        rawLessonsMap: rawLessons,
        hasFinalAssignment: false,
      }),
    /Phase "p1" chỉ mới có 2\/3 lesson/,
  );

  // 6e. Lan truyền ngược biến bài published=true trong DB sang kẹt -> dừng
  const reverseCascadeLessons = new Map(rawLessons);
  reverseCascadeLessons.set("L2-1", {
    lesson_id: "L2-1",
    article: { description_markdown: "Tham chiếu tới Part C, Bài 1 bị kẹt ở phase mới." },
  });
  assert.throws(
    () =>
      planPhasedImport({
        committedCurriculum: filteredP2.committedCurriculum,
        committedPhaseIds: filteredP2.committedPhaseIds,
        isLastPhase: false,
        brief,
        courseId,
        hasCourseIdFile: true,
        dbState: cleanDb,
        fileStuckIds: ["L3-1"],
        rawLessonsMap: reverseCascadeLessons,
        hasFinalAssignment: false,
      }),
    /ảnh hưởng tới lesson đã import với published=true \("L2-1"\)/,
  );
});

test("T8b: import-local - V-02 sơ đồ chỉ có gợi ý bố cục không throw và ghi diagram_hints; lỗi checkDiagram vẫn throw", () => {
  // 1. Legacy dry-run với sơ đồ chỉ có layoutIssues (không lỗi checkDiagram) -> PASS & có diagram_hints
  const tmpHint = fs.mkdtempSync(path.join(os.tmpdir(), "import-v02-hint-"));
  try {
    createFixture(tmpHint, { l2Verdict: "pass" });
    fs.writeFileSync(
      path.join(tmpHint, "lessons", "L1.json"),
      JSON.stringify({
        lesson_id: "L1",
        title: "Bài 1 Đạt",
        short_description: "Mô tả bài học có sơ đồ gợi ý bố cục",
        article: {
          description_markdown: "Xem ![sơ đồ luồng](diagram:d_hint).",
          diagrams: [
            {
              id: "d_hint",
              alt: "Client gọi Server rớt xuống hàng 1",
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

    recordFixtureProvenance(tmpHint);
    const out = execFileSync(
      "deno",
      ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpHint, "--dry-run"],
      { encoding: "utf8" },
    );
    const summaryMatch = out.match(/\{[\s\S]*?"dry_run":\s*true[\s\S]*?\n\}/);
    assert.ok(summaryMatch, "Phải xuất JSON summary khi chỉ có gợi ý bố cục");
    const summary = JSON.parse(summaryMatch[0]);
    assert.ok(Array.isArray(summary.diagram_hints));
    assert.equal(summary.diagram_hints.length, 1);
    assert.equal(summary.diagram_hints[0].lesson_id, "L1");
    assert.equal(summary.diagram_hints[0].diagram_id, "d_hint");
    assert.ok(summary.diagram_hints[0].hints.length > 0);
  } finally {
    fs.rmSync(tmpHint, { recursive: true, force: true });
  }

  // 2. Sơ đồ có lỗi checkDiagram (hai node cùng ô) -> vẫn throw
  const tmpErr = fs.mkdtempSync(path.join(os.tmpdir(), "import-v02-err-"));
  try {
    createFixture(tmpErr, { l2Verdict: "pass" });
    fs.writeFileSync(
      path.join(tmpErr, "lessons", "L1.json"),
      JSON.stringify({
        lesson_id: "L1",
        title: "Bài 1 Lỗi sơ đồ",
        short_description: "Mô tả bài học có sơ đồ lỗi",
        article: {
          description_markdown: "Xem ![sơ đồ lỗi](diagram:d_err).",
          diagrams: [
            {
              id: "d_err",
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

    recordFixtureProvenance(tmpErr);
    assert.throws(
      () =>
        execFileSync(
          "deno",
          ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpErr, "--dry-run"],
          { encoding: "utf8", stdio: "pipe" },
        ),
      /sơ đồ không hợp lệ.*hai node cùng ô/,
    );
  } finally {
    fs.rmSync(tmpErr, { recursive: true, force: true });
  }
});

test("V-25: resolveSupabaseCliCandidates & resolveLocalSupabaseServiceKey prefer local node_modules binary, fall back to global, and fail closed", async () => {
  // 1. Windows candidate order with and without project binary
  const winRepo = "C:\\repo";
  const winExpected = "C:\\repo\\node_modules\\supabase\\bin\\supabase.exe";
  assert.deepEqual(
    resolveSupabaseCliCandidates(winRepo, {
      platform: "win32",
      existsSync: (p) => p === winExpected,
    }),
    [winExpected, "supabase"],
  );
  assert.deepEqual(
    resolveSupabaseCliCandidates(winRepo, {
      platform: "win32",
      existsSync: () => false,
    }),
    ["supabase"],
  );

  // 2. Non-Windows candidate order with and without project binary
  const nixRepo = "/workspace/repo";
  const nixExpected = "/workspace/repo/node_modules/supabase/bin/supabase";
  assert.deepEqual(
    resolveSupabaseCliCandidates(nixRepo, {
      platform: "linux",
      existsSync: (p) => p === nixExpected,
    }),
    [nixExpected, "supabase"],
  );
  assert.deepEqual(
    resolveSupabaseCliCandidates(nixRepo, {
      platform: "darwin",
      existsSync: () => false,
    }),
    ["supabase"],
  );

  // 3. Env SERVICE_KEY bypasses CLI completely
  let cliCalls = 0;
  const fromEnv = await resolveLocalSupabaseServiceKey({
    repoRoot: nixRepo,
    envServiceKey: "env-key-123",
    platform: "linux",
    existsSync: () => true,
    targetDir: "/tmp/course",
    runCommand: async () => {
      cliCalls += 1;
      return { ok: true, stdout: "{}" };
    },
  });
  assert.equal(fromEnv, "env-key-123");
  assert.equal(cliCalls, 0);

  // 4. Uses local binary first when env SERVICE_KEY is absent
  const invoked = [];
  const fromLocalCli = await resolveLocalSupabaseServiceKey({
    repoRoot: winRepo,
    envServiceKey: undefined,
    platform: "win32",
    existsSync: (p) => p === winExpected,
    targetDir: "C:\\tmp\\course",
    runCommand: async (cli, args) => {
      invoked.push([cli, ...args]);
      if (cli === winExpected && args.includes("json")) {
        return { ok: true, stdout: JSON.stringify({ SERVICE_ROLE_KEY: "local-role-key" }) };
      }
      return { ok: false, stdout: "" };
    },
  });
  assert.equal(fromLocalCli, "local-role-key");
  assert.deepEqual(invoked, [[winExpected, "status", "-o", "json"]]);

  // 5. Fails closed with clear error when local stack is stopped / no candidate returns a key
  await assert.rejects(
    () =>
      resolveLocalSupabaseServiceKey({
        repoRoot: winRepo,
        envServiceKey: undefined,
        platform: "win32",
        existsSync: (p) => p === winExpected,
        targetDir: "C:\\tmp\\course",
        runCommand: async () => ({ ok: false, stdout: "" }),
      }),
    /Không lấy được SERVICE_KEY từ local Supabase stack/,
  );
});

test("import-local: chặn khi thiếu provenance hoặc file bị sửa ngoài cm, cho qua khi human đã accept-manual", async () => {
  const { acceptManualArtifacts } = await import("../scripts/provenance-lib.mjs");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-provenance-"));
  const runImport = () =>
    execFileSync("deno", ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpDir, "--dry-run"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const expectBlocked = (needle) =>
    assert.throws(runImport, (err) => {
      assert.notEqual(err.status, 0);
      const stderr = (err.stderr ?? "").toString();
      assert.ok(stderr.includes("provenance"), stderr);
      assert.ok(stderr.includes(needle), stderr);
      assert.ok(!(err.stdout ?? "").toString().includes("INSERT INTO public.courses"));
      return true;
    });
  try {
    fs.cpSync(path.resolve(".claude/skills/course-author/test/fixtures/course-a"), tmpDir, { recursive: true });
    fs.rmSync(path.join(tmpDir, "provenance.jsonl"), { force: true });

    // Khóa chưa có provenance.jsonl
    expectBlocked("accept-manual");

    // cm ghi xong rồi agent sửa bài ngoài cm
    recordFixtureProvenance(tmpDir);
    const lessonPath = path.join(tmpDir, "lessons", "L2-2.json");
    const lesson = JSON.parse(fs.readFileSync(lessonPath, "utf8"));
    lesson.title = `${lesson.title} (sửa ngoài cm)`;
    fs.writeFileSync(lessonPath, JSON.stringify(lesson));
    expectBlocked("lessons/L2-2.json");

    // Human duyệt bản sửa tay -> import chạy, log liệt kê file sửa tay
    acceptManualArtifacts(tmpDir, ["lessons/L2-2.json"], "user duyệt đổi tiêu đề");
    const out = runImport();
    assert.match(out, /\[provenance\] sửa tay đã duyệt: lessons\/L2-2\.json \(user duyệt đổi tiêu đề\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("import-local: import lần đầu sinh ảnh bìa từ handoff.cover_label, nhãn sai thì dừng", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "import-cover-"));
  const runImport = () =>
    execFileSync("deno", ["run", "-A", "--no-config", IMPORT_SCRIPT, tmpDir, "--dry-run"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  const writeHandoff = (extra) =>
    fs.writeFileSync(
      path.join(tmpDir, "handoff.json"),
      JSON.stringify({ slug: "course-a", title: "Khóa A", map: "backend", ...extra }, null, 2),
    );
  try {
    fs.cpSync(path.resolve(".claude/skills/course-author/test/fixtures/course-a"), tmpDir, { recursive: true });
    recordFixtureProvenance(tmpDir);
    const courseId = fs.readFileSync(path.join(tmpDir, "course_id.txt"), "utf8").trim();

    // Không có handoff.json: khóa không đi qua planner, không sinh ảnh bìa
    const noHandoff = runImport();
    assert.ok(!noHandoff.includes('"cover_label"'));
    assert.match(noHandoff, /"thumbnail_url":""/);

    // Có handoff và nhãn hợp lệ: ảnh bìa ở cdn/course-thumbnails/<id>/cover.png
    writeHandoff({ cover_label: "BACKEND ENGINEER" });
    const out = runImport();
    const expectedUrl = `http://127.0.0.1:54321/storage/v1/object/public/cdn/course-thumbnails/${courseId}/cover.png`;
    assert.match(out, /"cover_label": "BACKEND ENGINEER"/);
    assert.ok(out.includes(`"thumbnail_url":"${expectedUrl}"`), out.slice(0, 2000));

    // Có handoff nhưng thiếu hoặc sai nhãn: dừng trước khi in SQL
    for (const extra of [{}, { cover_label: "Kỹ sư Backend" }]) {
      writeHandoff(extra);
      assert.throws(runImport, (err) => {
        assert.notEqual(err.status, 0);
        assert.ok((err.stderr ?? "").toString().includes("cover_label"), (err.stderr ?? "").toString());
        assert.ok(!(err.stdout ?? "").toString().includes("INSERT INTO public.courses"));
        return true;
      });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
