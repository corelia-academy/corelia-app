import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runLintScript, runScript } from "../scripts/lint-runner.mjs";
import { getCourseStatus } from "../scripts/course-status-lib.mjs";

test("S1: lint-runner handles exit 0, valid lines, dotted IDs, crash, non-matching lines, missing, timeout, warnings, and runScript", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "s1-lint-runner-"));
  try {
    const okScript = path.join(tmpDir, "ok.mjs");
    fs.writeFileSync(okScript, 'console.log("ok: 1"); process.exit(0);\n');
    const okRes = runLintScript(okScript, []);
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.problems.size, 0);
      assert.deepEqual(okRes.lines, []);
    }

    const errScript = path.join(tmpDir, "err.mjs");
    fs.writeFileSync(
      errScript,
      'console.log("L1-1: r: d");\nconsole.error("curriculum.p1: r: d");\nprocess.exit(1);\n',
    );
    const errRes = runLintScript(errScript, []);
    assert.equal(errRes.ok, true);
    if (errRes.ok) {
      assert.deepEqual(errRes.problems.get("L1-1"), ["r: d"]);
      assert.deepEqual(errRes.problems.get("curriculum.p1"), ["r: d"]);
      assert.equal(errRes.lines.length, 2);
    }

    const crashScript = path.join(tmpDir, "crash.mjs");
    fs.writeFileSync(crashScript, 'throw new Error("boom");\n');
    const crashRes = runLintScript(crashScript, []);
    assert.equal(crashRes.ok, false);
    if (!crashRes.ok) {
      assert.match(crashRes.error, /crash\.mjs/);
    }

    const courseErrScript = path.join(tmpDir, "course-err.mjs");
    fs.writeFileSync(courseErrScript, 'console.log("research.json không đọc được: x"); process.exit(1);\n');
    const courseErrRes = runLintScript(courseErrScript, []);
    assert.equal(courseErrRes.ok, false);
    if (!courseErrRes.ok) {
      assert.match(courseErrRes.error, /research\.json không đọc được/);
    }

    const missingRes = runLintScript(path.join(tmpDir, "missing.mjs"), []);
    assert.equal(missingRes.ok, false);
    if (!missingRes.ok) {
      assert.match(missingRes.error, /Không tìm thấy script/);
    }

    const slowScript = path.join(tmpDir, "slow.mjs");
    fs.writeFileSync(slowScript, "setTimeout(() => {}, 5000);\n");
    const timeoutRes = runLintScript(slowScript, [], { timeoutMs: 150 });
    assert.equal(timeoutRes.ok, false);
    if (!timeoutRes.ok) {
      assert.match(timeoutRes.error, /timeout/);
    }

    const warnOnlyScript = path.join(tmpDir, "warn.mjs");
    fs.writeFileSync(warnOnlyScript, 'console.error("cảnh báo L1-1: r: d"); process.exit(0);\n');
    const warnOnlyRes = runLintScript(warnOnlyScript, []);
    assert.equal(warnOnlyRes.ok, true);
    if (warnOnlyRes.ok) {
      assert.equal(warnOnlyRes.problems.size, 0);
    }

    const helperFailScript = path.join(tmpDir, "helper-fail.mjs");
    fs.writeFileSync(helperFailScript, 'console.error("helper error line"); process.exit(1);\n');
    const runFailRes = runScript(helperFailScript, []);
    assert.equal(runFailRes.ok, false);
    if (!runFailRes.ok) {
      assert.match(runFailRes.error, /exit 1/);
    }
    const runOkRes = runScript(okScript, []);
    assert.equal(runOkRes.ok, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("S1: course-status-lib throws when lint reports non-lesson folder error (lessons: thư-mục: ...)", () => {
  const courseDir = fs.mkdtempSync(path.join(os.tmpdir(), "s1-status-folder-err-"));
  const fakeScripts = fs.mkdtempSync(path.join(os.tmpdir(), "s1-status-scripts-"));
  try {
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
    fs.writeFileSync(
      path.join(courseDir, "curriculum.json"),
      JSON.stringify({
        modules: [{ module_id: "M1", lessons: [{ lesson_id: "L1-1", title: "Bài 1", type: "article" }] }],
      }),
    );
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({ lesson_id: "L1-1", title: "Bài 1", article: { description_markdown: "Bạn hãy học." } }),
    );
    fs.writeFileSync(
      path.join(courseDir, "reviews", "L1-1.json"),
      JSON.stringify({ verdict: "pass", checks: [], issues: [] }),
    );
    fs.writeFileSync(
      path.join(fakeScripts, "lesson-lint.mjs"),
      'console.log("lessons: thư-mục: không tìm thấy thư mục lessons"); process.exit(1);\n',
    );
    fs.writeFileSync(path.join(fakeScripts, "review-lint.mjs"), "process.exit(0);\n");

    assert.throws(
      () => getCourseStatus(courseDir, { scriptsDir: fakeScripts }),
      /\(lessons\):.*thư-mục/,
    );
  } finally {
    fs.rmSync(courseDir, { recursive: true, force: true });
    fs.rmSync(fakeScripts, { recursive: true, force: true });
  }
});

test("V-23: getCourseStatus skips lesson-lint when lessons/ is missing or empty, and skips review-lint when reviews/ is missing", () => {
  const courseDir = fs.mkdtempSync(path.join(os.tmpdir(), "v23-course-status-"));
  try {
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
    fs.mkdirSync(path.join(courseDir, "reviews"), { recursive: true });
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

    // 1. Có curriculum + research + reviews/curriculum.p1.json, chưa có thư mục lessons/ -> không throw
    const noLessonsStatus = getCourseStatus(courseDir);
    assert.equal(noLessonsStatus.summary.total, 2);
    assert.equal(noLessonsStatus.summary["chưa_viết"], 2);
    assert.ok(noLessonsStatus.lessons.every((l) => l.status === "chưa_viết"));

    // 2. lessons/ tồn tại nhưng rỗng (hoặc chỉ có file không phải .json) -> không throw
    fs.mkdirSync(path.join(courseDir, "lessons"), { recursive: true });
    fs.writeFileSync(path.join(courseDir, "lessons", ".gitkeep"), "");
    const emptyLessonsStatus = getCourseStatus(courseDir);
    assert.equal(emptyLessonsStatus.summary.total, 2);
    assert.equal(emptyLessonsStatus.summary["chưa_viết"], 2);

    // 3. Có lessons/*.json nhưng không có reviews/ -> không throw, phân loại theo lesson-lint bình thường
    fs.rmSync(path.join(courseDir, "reviews"), { recursive: true, force: true });
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-1.json"),
      JSON.stringify({ lesson_id: "L1-1", title: "Bài 1", article: { description_markdown: "Bạn hãy học bài này." } }),
    );
    fs.writeFileSync(
      path.join(courseDir, "lessons", "L1-2.json"),
      JSON.stringify({ lesson_id: "L1-2", title: "Tiêu đề sai lệch", article: { description_markdown: "Bạn hãy học." } }),
    );
    const noReviewsStatus = getCourseStatus(courseDir);
    assert.equal(noReviewsStatus.summary.total, 2);
    assert.equal(noReviewsStatus.lessons.find((l) => l.lesson_id === "L1-1")?.status, "chờ_review");
    assert.equal(noReviewsStatus.lessons.find((l) => l.lesson_id === "L1-2")?.status, "cần_sửa");
  } finally {
    fs.rmSync(courseDir, { recursive: true, force: true });
  }
});
