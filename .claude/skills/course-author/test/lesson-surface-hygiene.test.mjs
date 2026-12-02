// Kiểm tra các luật rò nội bộ, thuật ngữ chuẩn, nhãn khung và chất lượng đề code_exercise (fill) trong lesson-lint.mjs.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const lintScript = path.resolve(__dirname, "../scripts/lesson-lint.mjs");

function runLintOnCourseCopy(mutate, lessonIds) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "author-hygiene-"));
  try {
    fs.cpSync(path.join(__dirname, "fixtures", "course-a"), tmpDir, { recursive: true });
    mutate(tmpDir);
    return spawnSync("node", [lintScript, tmpDir, ...lessonIds], { encoding: "utf8" });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function makeCleanArticle(base) {
  return {
    ...base,
    short_description: "Giải thích cách API LLM xử lý request stateless và cơ chế tính token ngữ cảnh.",
    summary: "Mỗi request gửi tới LLM API đều độc lập, nên ứng dụng phải chủ động truyền lại ngữ cảnh.",
    article: {
      description_markdown:
        "## Trước khi bắt đầu\n\nBạn cần nắm HTTP API cơ bản và JSON.\n\n## Tình huống mở đầu\n\nKhi gửi hai request tách biệt, lượt sau không nhận được thông tin lượt trước vì API là stateless.\n\n## Cơ chế hoạt động của mô hình stateless\n\nMô hình tư duy cốt lõi là máy chủ LLM API chỉ đọc đúng payload của request hiện tại.",
      diagrams: [],
    },
    resources: [{ title: "Anthropic - Messages API", url: "https://platform.claude.com/docs/en/api/messages" }],
  };
}

test("H-01: rò-nội-bộ bắt các dấu vết nghiên cứu, verification và hạn chế bộ chấm", () => {
  const res = runLintOnCourseCopy((tmpDir) => {
    const p = path.join(tmpDir, "lessons", "L1-1.json");
    const rec = makeCleanArticle(JSON.parse(fs.readFileSync(p, "utf8")));
    rec.resources = [{ title: "Anthropic - Messages API (phần đã đọc verbatim)", url: "https://example.com" }];
    rec.article.description_markdown +=
      "\n\nCác tài liệu OpenAI đã đọc ở bài hiện tại (trang tải chính thức không nêu chi tiết) chỉ ra hệ thống chỉ so khớp với tập đáp án.";
    fs.writeFileSync(p, JSON.stringify(rec));
  }, ["L1-1"]);
  assert.equal(res.status, 1);
  assert.ok(res.stdout.includes("rò-nội-bộ"));

  const clean = runLintOnCourseCopy((tmpDir) => {
    const p = path.join(tmpDir, "lessons", "L1-1.json");
    const rec = makeCleanArticle(JSON.parse(fs.readFileSync(p, "utf8")));
    fs.writeFileSync(p, JSON.stringify(rec));
  }, ["L1-1"]);
  assert.equal(clean.status, 0, clean.stdout);
});

test("H-02: thuật-ngữ bắt cụm dịch cứng và không bắt nhầm mô hình tư duy / mô hình stateless", () => {
  const bad = runLintOnCourseCopy((tmpDir) => {
    const p = path.join(tmpDir, "lessons", "L1-1.json");
    const rec = makeCleanArticle(JSON.parse(fs.readFileSync(p, "utf8")));
    rec.article.description_markdown += "\n\nTa gửi lên mô hình ngôn ngữ lớn qua lời gọi API và yêu cầu sinh văn bản rồi duyệt mù.";
    fs.writeFileSync(p, JSON.stringify(rec));
  }, ["L1-1"]);
  assert.equal(bad.status, 1);
  assert.ok(bad.stdout.includes("thuật-ngữ"));

  const ok = runLintOnCourseCopy((tmpDir) => {
    const p = path.join(tmpDir, "lessons", "L1-1.json");
    const rec = makeCleanArticle(JSON.parse(fs.readFileSync(p, "utf8")));
    rec.article.description_markdown += "\n\nTheo mô hình tư duy này, hệ thống tuân theo mô hình stateless hoàn toàn.";
    fs.writeFileSync(p, JSON.stringify(rec));
  }, ["L1-1"]);
  assert.equal(ok.status, 0, ok.stdout);
});

test("H-03: nhãn-khung-nội-bộ bắt Lời giải mẫu ở article và heading thô ## Mô hình tư duy", () => {
  const res = runLintOnCourseCopy((tmpDir) => {
    const p = path.join(tmpDir, "lessons", "L1-1.json");
    const rec = makeCleanArticle(JSON.parse(fs.readFileSync(p, "utf8")));
    rec.short_description = "Lời giải mẫu hướng dẫn cách đọc usage token.";
    rec.article.description_markdown += "\n\n## Mô hình tư duy: Trường usage\n\nNội dung giải thích.";
    fs.writeFileSync(p, JSON.stringify(rec));
  }, ["L1-1"]);
  assert.equal(res.status, 1);
  const lines = res.stdout.split(/\r?\n/);
  assert.ok(lines.some((l) => l.includes("nhãn-khung-nội-bộ") && l.includes("Lời giải mẫu")));
  assert.ok(lines.some((l) => l.includes("nhãn-khung-nội-bộ") && l.includes("Mô hình tư duy")));
});

test("H-04: quiz-trích-nguồn chặn câu dẫn nguồn trong prompt nhưng cho phép trong explanation", () => {
  const baseQuiz = (prompt, explanation) => ({
    lesson_id: "L1-2",
    title: "Kiểm tra cơ chế stateless",
    short_description: "Kiểm tra nhanh kiến thức API stateless.",
    summary: "Củng cố cách hoạt động của request stateless.",
    article: null,
    video: null,
    practice: null,
    code: null,
    quiz: {
      questions: [
        {
          id: "q1",
          prompt,
          options: [
            { id: "a", text: "Phương án đúng theo cơ chế stateless" },
            { id: "b", text: "Phương án sai thứ nhất cho tình huống này" },
            { id: "c", text: "Phương án sai thứ hai cho tình huống này" },
          ],
          correct_index: 0,
          explanation,
        },
      ],
    },
    resources: [],
  });

  const bad = runLintOnCourseCopy((tmpDir) => {
    const currPath = path.join(tmpDir, "curriculum.json");
    const curr = JSON.parse(fs.readFileSync(currPath, "utf8"));
    curr.modules[0].lessons[1].title = "Kiểm tra cơ chế stateless";
    fs.writeFileSync(currPath, JSON.stringify(curr));
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-2.json"),
      JSON.stringify(
        baseQuiz(
          "Như trong tài liệu thuật ngữ của Anthropic đã nêu, khi đặt temperature bằng 0 thì điều gì xảy ra?",
          "Đáp án a đúng vì lấy mẫu vẫn có thể dao động nhẹ giữa các request.",
        ),
      ),
    );
  }, ["L1-2"]);
  assert.equal(bad.status, 1);
  assert.ok(bad.stdout.includes("quiz-trích-nguồn"));

  const ok = runLintOnCourseCopy((tmpDir) => {
    const currPath = path.join(tmpDir, "curriculum.json");
    const curr = JSON.parse(fs.readFileSync(currPath, "utf8"));
    curr.modules[0].lessons[1].title = "Kiểm tra cơ chế stateless";
    fs.writeFileSync(currPath, JSON.stringify(curr));
    fs.writeFileSync(
      path.join(tmpDir, "lessons", "L1-2.json"),
      JSON.stringify(
        baseQuiz(
          "Khi đặt temperature bằng 0 cho request tóm tắt văn bản, vì sao đầu ra giữa hai lần chạy vẫn có thể lệch nhẹ dấu câu?",
          "Theo tài liệu của Anthropic, mức temperature bằng 0 vẫn không bảo đảm tất định hoàn toàn giữa các request.",
        ),
      ),
    );
  }, ["L1-2"]);
  assert.equal(ok.status, 0, ok.stdout);
});

test("H-05: kiểm định chất lượng code_exercise fill (đọc hộ công thức, lộ đáp án, thiếu giao hoán)", () => {
  const makeFillLesson = (overrides = {}) => ({
    lesson_id: "L1-2",
    title: "Cắt ngắn lịch sử hội thoại theo ngưỡng token",
    short_description: "Viết logic kiểm tra ngưỡng context window và ước lượng chi phí token.",
    summary: "Củng cố tính ngưỡng ngân sách token và chi phí theo usage.",
    article: null,
    video: null,
    practice: null,
    quiz: null,
    resources: [],
    code: {
      mode: "fill",
      language: "typescript",
      file_path: "budget.ts",
      instructions:
        "Hoàn thiện hàm chuẩn bị ngữ cảnh lượt mới: tính chi phí ước lượng từ input và output usage với đơn giá tương ứng, đảm bảo không cộng trùng reasoning tokens.",
      starter_source: "const cost = {{blank:estimate_cost}};\n",
      reference_solution: "const cost = usage.input_tokens * rates.inputPerToken + usage.output_tokens * rates.outputPerToken;\n",
      hints: ["Kiểm tra lại thành phần nào đã bao gồm token suy luận theo quy tắc tính phí."],
      blanks: [
        {
          id: "estimate_cost",
          accepted_answers: [
            "usage.input_tokens * rates.inputPerToken + usage.output_tokens * rates.outputPerToken",
            "rates.inputPerToken * usage.input_tokens + rates.outputPerToken * usage.output_tokens",
          ],
          feedback: "Token suy luận đã nằm trong nhóm output nên dùng thẳng input và output nhân đơn giá.",
        },
      ],
      tests: [],
      ...overrides,
    },
  });

  const setupFill = (tmpDir, codeOverrides) => {
    const currPath = path.join(tmpDir, "curriculum.json");
    const curr = JSON.parse(fs.readFileSync(currPath, "utf8"));
    curr.modules[0].lessons[1].title = "Cắt ngắn lịch sử hội thoại theo ngưỡng token";
    fs.writeFileSync(currPath, JSON.stringify(curr));
    fs.writeFileSync(path.join(tmpDir, "verification", "L1-2.md"), "# V\n");
    fs.writeFileSync(path.join(tmpDir, "lessons", "L1-2.json"), JSON.stringify(makeFillLesson(codeOverrides)));
  };

  // 1. Công thức bị đọc hộ + thiếu giao hoán + hint chứa code block + instructions chứa đáp án
  const bad = runLintOnCourseCopy((tmpDir) => {
    setupFill(tmpDir, {
      instructions:
        "Tính chi phí bằng cách lấy usage.input_tokens nhân rates.inputPerToken rồi cộng với usage.output_tokens nhân rates.outputPerToken (tức là usage.input_tokens * rates.inputPerToken + usage.output_tokens * rates.outputPerToken).",
      hints: ["Gợi ý ```ts\nusage.input_tokens * rates.inputPerToken\n```"],
      blanks: [
        {
          id: "estimate_cost",
          accepted_answers: ["usage.input_tokens * rates.inputPerToken + usage.output_tokens * rates.outputPerToken"],
          feedback: "Xem lại usage.input_tokens * rates.inputPerToken + usage.output_tokens * rates.outputPerToken.",
        },
      ],
    });
  }, ["L1-2"]);
  assert.equal(bad.status, 1);
  assert.ok(bad.stdout.includes("fill-lộ-công-thức"), bad.stdout);
  assert.ok(bad.stdout.includes("fill-lộ-đáp-án"), bad.stdout);
  assert.ok(bad.stdout.includes("fill-thiếu-biến-thể"), bad.stdout);

  // 2. Đề fill sạch + có biến thể giao hoán -> pass
  const good = runLintOnCourseCopy((tmpDir) => setupFill(tmpDir, {}), ["L1-2"]);
  assert.equal(good.status, 0, good.stdout);
});

test("H-06: mật-độ-bài phát cảnh báo trên stderr khi article vượt trần mềm mà không chặn mã thoát", () => {
  const runDensity = (purpose, extraWords, codeBlockWords = 0) =>
    runLintOnCourseCopy((tmpDir) => {
      const p = path.join(tmpDir, "lessons", "L1-1.json");
      const rec = makeCleanArticle(JSON.parse(fs.readFileSync(p, "utf8")));
      if (extraWords > 0) {
        rec.article.description_markdown += "\n\n" + Array(extraWords).fill("chữ").join(" ");
      }
      if (codeBlockWords > 0) {
        rec.article.description_markdown +=
          "\n\n```ts\n// verbatim lời gọi API " + Array(codeBlockWords).fill("token").join(" ") + "\n```";
      }
      fs.writeFileSync(p, JSON.stringify(rec));
      const currPath = path.join(tmpDir, "curriculum.json");
      const curr = JSON.parse(fs.readFileSync(currPath, "utf8"));
      curr.modules[0].lessons[0].purpose = purpose;
      delete curr.modules[0].lessons[0].target_minutes;
      fs.writeFileSync(currPath, JSON.stringify(curr));
    }, ["L1-1"]);

  // explanation: > 1400 -> warn; <= 1400 -> no warn
  const warnExp = runDensity("explanation", 1450);
  assert.equal(warnExp.status, 0, warnExp.stdout);
  assert.match(warnExp.stderr, /cảnh báo L1-1: mật-độ-bài:/);

  const okExp = runDensity("explanation", 1250);
  assert.equal(okExp.status, 0, okExp.stdout);
  assert.doesNotMatch(okExp.stderr, /mật-độ-bài/);

  // worked_example: > 1300 -> warn 1300; <= 1300 -> no warn
  const warnWe = runDensity("worked_example", 1320);
  assert.equal(warnWe.status, 0, warnWe.stdout);
  assert.match(warnWe.stderr, /cảnh báo L1-1: mật-độ-bài:.*1300 cho worked_example/);

  const okWe = runDensity("worked_example", 1180);
  assert.equal(okWe.status, 0, okWe.stdout);
  assert.doesNotMatch(okWe.stderr, /mật-độ-bài/);

  // Code fences bị loại khỏi cả mật-độ-bài lẫn H-01/H-02
  const codeExcluded = runDensity("explanation", 400, 1300);
  assert.equal(codeExcluded.status, 0, codeExcluded.stdout);
  assert.doesNotMatch(codeExcluded.stderr, /mật-độ-bài/);
  assert.doesNotMatch(codeExcluded.stdout, /rò-nội-bộ|thuật-ngữ/);
});

test("H-07: edge case chất lượng fill (trùng solution, đáp án rỗng/trùng, cảnh báo ngắn, không báo oan đáp án <8 ký tự)", () => {
  const baseFill = (overrides = {}) => ({
    lesson_id: "L1-2",
    title: "Cắt ngắn lịch sử hội thoại theo ngưỡng token",
    short_description: "Hoàn thiện cấu trúc message gửi API giữ thẩm quyền developer.",
    summary: "Củng cố phân tách role developer trong payload.",
    article: null,
    video: null,
    practice: null,
    quiz: null,
    resources: [],
    code: {
      mode: "fill",
      language: "typescript",
      file_path: "payload.ts",
      instructions: "Chọn vai trò phù hợp trong mảng input để giữ chỉ dẫn hệ thống bền qua nhiều lượt gọi API.",
      starter_source: "const item = { role: {{blank:role_kind}} };\n",
      reference_solution: "const item = { role: \"developer\" };\n",
      hints: ["Gợi ý giữ quyền ưu tiên cao hơn user message trong payload."],
      blanks: [
        {
          id: "role_kind",
          accepted_answers: ["\"developer\"", "'developer'"],
          feedback: "Xem lại phân cấp thẩm quyền của role developer so với user.",
        },
      ],
      tests: [],
      ...overrides,
    },
  });

  const writeFill = (tmpDir, codeOverrides) => {
    const currPath = path.join(tmpDir, "curriculum.json");
    const curr = JSON.parse(fs.readFileSync(currPath, "utf8"));
    curr.modules[0].lessons[1].title = "Cắt ngắn lịch sử hội thoại theo ngưỡng token";
    fs.writeFileSync(currPath, JSON.stringify(curr));
    fs.writeFileSync(path.join(tmpDir, "verification", "L1-2.md"), "# V\n");
    fs.writeFileSync(path.join(tmpDir, "lessons", "L1-2.json"), JSON.stringify(baseFill(codeOverrides)));
  };

  // 1. Đáp án ngắn ('role' hoặc 'user' <8 ký tự) trong feedback ngắn -> không false-positive fill-lộ-đáp-án
  const shortOk = runLintOnCourseCopy((tmpDir) => {
    writeFill(tmpDir, {
      instructions: "Ngắn nhưng đủ.",
      starter_source: "const k = {{blank:short_k}};\n",
      reference_solution: "const k = \"role\";\n",
      blanks: [
        {
          id: "short_k",
          accepted_answers: ["\"role\"", "'role'"],
          feedback: "Thiếu role.",
        },
      ],
    });
  }, ["L1-2"]);
  assert.equal(shortOk.status, 0, shortOk.stdout);
  assert.match(shortOk.stderr, /fill-chất-lượng: blank "short_k": feedback quá ngắn/);
  assert.match(shortOk.stderr, /fill-chất-lượng: instructions quá ngắn/);

  // 2. starter_source === reference_solution và accepted_answers trùng lặp -> lỗi exit 1
  const sameSrc = runLintOnCourseCopy((tmpDir) => {
    writeFill(tmpDir, {
      starter_source: "const item = { role: {{blank:role_kind}} };\n",
      reference_solution: "const item = { role: {{blank:role_kind}} };\n",
      blanks: [
        {
          id: "role_kind",
          accepted_answers: ["\"developer\"", " \"developer\" "],
          feedback: "Xem lại phân cấp thẩm quyền giữa các vai trò trong mảng input.",
        },
      ],
    });
  }, ["L1-2"]);
  assert.equal(sameSrc.status, 1);
  assert.ok(sameSrc.stdout.includes("fill-đáp-án"), sameSrc.stdout);
  assert.ok(sameSrc.stdout.includes("starter_source trùng reference_solution"), sameSrc.stdout);
});

test("H-08: nhãn-bài chặn lặp cùng Part chưa gộp cho cả vi và en, nhưng cho phép gộp hoặc khác Part", () => {
  // 1. vi: lặp cùng Part -> lỗi
  const viBad = runLintOnCourseCopy((tmpDir) => {
    const l1Path = path.join(tmpDir, "lessons", "L1-1.json");
    const l1 = makeCleanArticle(JSON.parse(fs.readFileSync(l1Path, "utf8")));
    l1.article.description_markdown += "\n\nBạn đã thấy cách tính ở Part A, Bài 1 và Part A, Bài 2 trước đó.";
    fs.writeFileSync(l1Path, JSON.stringify(l1));
  }, ["L1-1"]);
  assert.equal(viBad.status, 1, viBad.stdout);
  assert.match(viBad.stdout, /nhãn-bài.*lặp cùng Part/);

  // 2. vi: đã gộp hoặc khác Part -> đạt
  const viGood = runLintOnCourseCopy((tmpDir) => {
    const l1Path = path.join(tmpDir, "lessons", "L1-1.json");
    const l1 = makeCleanArticle(JSON.parse(fs.readFileSync(l1Path, "utf8")));
    l1.article.description_markdown += "\n\nXem lại Part A (Bài 1, Bài 2) hoặc đối chiếu Part A, Bài 2 và Part B, Bài 1.";
    fs.writeFileSync(l1Path, JSON.stringify(l1));
  }, ["L1-1"]);
  assert.equal(viGood.status, 0, viGood.stdout);

  // 3. en: lặp cùng Part -> lỗi; gộp / khác Part -> đạt
  const tmpEn = fs.mkdtempSync(path.join(os.tmpdir(), "hygiene-en-part-"));
  try {
    fs.mkdirSync(path.join(tmpEn, "lessons"), { recursive: true });
    fs.mkdirSync(path.join(tmpEn, "verification"), { recursive: true });
    fs.writeFileSync(path.join(tmpEn, "brief.json"), JSON.stringify({ slug: "en-demo", title: "Demo", language: "en" }));
    fs.writeFileSync(
      path.join(tmpEn, "curriculum.json"),
      JSON.stringify({
        modules: [
          {
            module_id: "M1",
            title: "Module A",
            lessons: [
              { lesson_id: "L1-1", title: "First", type: "article" },
              { lesson_id: "L1-2", title: "Second", type: "article" },
            ],
          },
          {
            module_id: "M2",
            title: "Module B",
            lessons: [{ lesson_id: "L2-1", title: "Third", type: "article" }],
          },
        ],
      }),
    );
    fs.writeFileSync(
      path.join(tmpEn, "labels.json"),
      JSON.stringify({
        lessons: {
          "L1-1": "Part A, Lesson 1",
          "L1-2": "Part A, Lesson 2",
          "L2-1": "Part B, Lesson 1",
        },
      }),
    );
    fs.writeFileSync(path.join(tmpEn, "verification", "L1-1.md"), "# V\n");

    const writeEnLesson = (md) => {
      fs.writeFileSync(
        path.join(tmpEn, "lessons", "L1-1.json"),
        JSON.stringify({
          lesson_id: "L1-1",
          title: "First",
          short_description: "Summary.",
          summary: "Done.",
          resources: [],
          article: { description_markdown: md, diagrams: [] },
          video: null,
          quiz: null,
          code: null,
          practice: null,
        }),
      );
    };

    writeEnLesson("Compare Part A, Lesson 1 and Part A, Lesson 2 before proceeding.");
    const enBad = spawnSync("node", [lintScript, tmpEn, "L1-1"], { encoding: "utf8" });
    assert.equal(enBad.status, 1, enBad.stdout);
    assert.match(enBad.stdout, /nhãn-bài.*repeats the same Part/);

    writeEnLesson("Compare Part A (Lesson 1, Lesson 2) with Part A, Lesson 2 and Part B, Lesson 1.");
    const enGood = spawnSync("node", [lintScript, tmpEn, "L1-1"], { encoding: "utf8" });
    assert.equal(enGood.status, 0, enGood.stdout);
  } finally {
    fs.rmSync(tmpEn, { recursive: true, force: true });
  }
});
